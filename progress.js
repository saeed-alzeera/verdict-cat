/*
 * Reading-position sync (replaces the old per-key localStorage + timestamp scheme).
 *
 * Model
 *   - One record per book: { cfi, pct, at }.  `at` is when the page was turned,
 *     in server time: every response carries the server clock, and we keep the
 *     offset, so a phone with a wrong clock still orders its turns correctly.
 *   - Newest `at` wins, on the server and here.
 *   - Everything lives in ONE localStorage entry (STORE), written synchronously on
 *     every page turn. Records not yet confirmed by the server carry dirty:true;
 *     that set is the outbox. It survives reloads, offline and crashes.
 *   - Pushing is retried with backoff until the server confirms, and is also
 *     triggered by: coming online, the tab becoming visible, and (with
 *     keepalive) the tab being hidden or closed.
 *   - Pulling asks the server only for changes after the last `rev` we saw, so
 *     it is cheap enough to run on open, on focus and once a minute.
 *
 * Public API (window.Progress)
 *   get(slug)                      -> { cfi, pct, at } | null
 *   record(slug, cfi, pct)         remember a page turn and queue it for upload
 *   pull()                         -> Promise<string[]>  slugs whose position changed
 *   flush(opts)                    -> Promise<boolean>   true when nothing is left to upload
 *   sync()                         -> Promise<{ ok, changed, pending }>
 *   forget(slug)                   drop a book's position everywhere
 *   status()                       -> { pending, lastError, lastOkAt, signedIn }
 *   onRemote(fn) / onStatus(fn)    fn(slugs) after a pull changed things / fn(status)
 *   reset()                        wipe local state (sign-out)
 */
(function(w) {
  var STORE = 'vc-progress:v2';
  var LEGACY = 'epub-progress:';
  var PUSH_DELAY_MS = 2000;
  var BACKOFF_MS = [2000, 5000, 15000, 30000, 60000];
  var POLL_MS = 60000;

  var state = load();
  var lastError = null, lastOkAt = 0;
  var pushTimer = null, retryTimer = null, retries = 0, pushing = null;
  var remoteFns = [], statusFns = [], lastPullAt = 0;

  function load() {
    var s = null;
    try { s = JSON.parse(localStorage.getItem(STORE)); } catch (e) {}
    if (!s || typeof s !== 'object') s = {};
    return { since: s.since || 0, offset: s.offset || 0, books: s.books || {}, gone: s.gone || [] };
  }
  function save() {
    try { localStorage.setItem(STORE, JSON.stringify(state)); } catch (e) {}
  }
  function api() { return w.Gist.workerUrl; }
  function signedIn() { return !!w.Gist.syncKey(); }
  function now() { return Date.now() + state.offset; }
  function pending() {
    var n = state.gone.length;
    for (var k in state.books) if (state.books[k].dirty) n++;
    return n;
  }
  function status() {
    return { pending: pending(), lastError: lastError, lastOkAt: lastOkAt, signedIn: signedIn() };
  }
  function emitStatus() { var st = status(); statusFns.forEach(function(f) { try { f(st); } catch (e) {} }); }

  // Learn the server's clock from a response (corrects for the request's own latency).
  function learnClock(serverNow, sentAt) {
    if (!isFinite(serverNow)) return;
    state.offset = serverNow - Math.round((sentAt + Date.now()) / 2);
  }

  async function request(path, opts) {
    opts = opts || {};
    var sentAt = Date.now();
    var resp = await fetch(api() + path, {
      method: opts.method || 'GET',
      headers: Object.assign({ 'Authorization': 'Bearer ' + w.Gist.syncKey() },
        opts.body ? { 'Content-Type': 'application/json' } : {}),
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      keepalive: !!opts.keepalive,
      cache: 'no-store'
    });
    if (resp.status === 401) { var e401 = new Error('Sync key rejected. Sign in again.'); e401.fatal = true; throw e401; }
    var data = null;
    try { data = await resp.json(); } catch (e) {}
    if (!resp.ok) {
      var e = new Error((data && data.error) || ('Sync server error (' + resp.status + ').'));
      e.fatal = resp.status >= 400 && resp.status < 500 && resp.status !== 408 && resp.status !== 429;
      throw e;
    }
    if (data) learnClock(data.now, sentAt);
    return data || {};
  }

  // Applies a server record. Returns true when it replaced the local position.
  function merge(rec) {
    if (!rec || typeof rec.slug !== 'string' || typeof rec.cfi !== 'string') return false;
    var cur = state.books[rec.slug];
    if (cur && cur.at > rec.at) return false;                       // ours is newer; it stays queued
    if (cur && cur.at === rec.at && cur.cfi === rec.cfi) { cur.dirty = false; return false; }
    if (state.gone.indexOf(rec.slug) !== -1) return false;           // we are deleting it
    var changed = !cur || cur.cfi !== rec.cfi;
    state.books[rec.slug] = { cfi: rec.cfi, pct: rec.pct == null ? null : rec.pct, at: rec.at, dirty: false };
    return changed;
  }

  // ── Push ────────────────────────────────────────────────────────────────
  function schedulePush(delay) {
    if (pushTimer || !signedIn()) return;
    pushTimer = setTimeout(function() { pushTimer = null; flush(); }, delay == null ? PUSH_DELAY_MS : delay);
  }
  function scheduleRetry() {
    if (retryTimer) return;
    var d = BACKOFF_MS[Math.min(retries, BACKOFF_MS.length - 1)];
    retries++;
    retryTimer = setTimeout(function() { retryTimer = null; flush(); }, d);
  }

  async function pushOnce(keepalive) {
    // Deletions first, then positions.
    var gone = state.gone.slice();
    for (var i = 0; i < gone.length; i++) {
      await request('/progress/' + encodeURIComponent(gone[i]), { method: 'DELETE', keepalive: keepalive });
      state.gone = state.gone.filter(function(s) { return s !== gone[i]; });
      save();
    }
    var sent = [];
    for (var slug in state.books) {
      var b = state.books[slug];
      if (b.dirty) sent.push({ slug: slug, cfi: b.cfi, pct: b.pct, at: b.at });
      if (sent.length >= 100) break;
    }
    if (!sent.length) return;
    var data = await request('/progress', { method: 'POST', body: { records: sent }, keepalive: keepalive });
    // The server answers with the winning record for each slug we sent. Anything
    // we sent that is still the current local value is now safely stored.
    sent.forEach(function(s) {
      var b = state.books[s.slug];
      if (b && b.at === s.at && b.cfi === s.cfi) b.dirty = false;
    });
    var changed = [];
    (data.records || []).forEach(function(r) { if (merge(r)) changed.push(r.slug); });
    save();
    if (changed.length) emitRemote(changed);
  }

  // Resolves true when the outbox is empty. Never rejects.
  // keepalive:true (page hiding) bypasses the single-flight guard so the final
  // request is not skipped just because an earlier one is still in the air.
  function flush(opts) {
    opts = opts || {};
    if (!signedIn()) return Promise.resolve(pending() === 0);
    if (pushing && !opts.keepalive) return pushing;
    clearTimeout(pushTimer); pushTimer = null;
    var run = (async function() {
      try {
        for (var guard = 0; guard < 20 && pending() > 0; guard++) await pushOnce(!!opts.keepalive);
        retries = 0; lastError = null; lastOkAt = Date.now();
        clearTimeout(retryTimer); retryTimer = null;
        return true;
      } catch (e) {
        lastError = e && e.message || 'Could not reach the sync server.';
        if (!(e && e.fatal)) scheduleRetry();
        return false;
      } finally {
        if (pushing === run) pushing = null;
        save(); emitStatus();
        if (pending() > 0 && !retryTimer && !pushTimer && lastError == null) schedulePush();
      }
    })();
    pushing = run;
    return run;
  }

  // ── Pull ────────────────────────────────────────────────────────────────
  // Resolves with the slugs whose position changed. Never rejects.
  async function pull() {
    if (!signedIn()) return [];
    var changed = [];
    try {
      var data = await request('/progress?since=' + state.since);
      (data.records || []).forEach(function(r) { if (merge(r)) changed.push(r.slug); });
      if (isFinite(data.rev)) state.since = data.rev;
      lastError = null; lastOkAt = Date.now(); lastPullAt = Date.now();
      save();
    } catch (e) {
      lastError = e && e.message || 'Could not reach the sync server.';
    }
    emitStatus();
    if (changed.length) emitRemote(changed);
    return changed;
  }
  function emitRemote(slugs) { remoteFns.forEach(function(f) { try { f(slugs); } catch (e) {} }); }

  // ── Public ──────────────────────────────────────────────────────────────
  function get(slug) {
    var b = state.books[slug];
    return b ? { cfi: b.cfi, pct: b.pct, at: b.at } : null;
  }

  function record(slug, cfi, pct) {
    if (!slug || !cfi) return;
    var prev = state.books[slug];
    var at = now();
    if (prev && at <= prev.at) at = prev.at + 1;       // strictly increasing per book
    state.books[slug] = { cfi: cfi, pct: typeof pct === 'number' && isFinite(pct) ? pct : (prev ? prev.pct : null), at: at, dirty: true };
    state.gone = state.gone.filter(function(s) { return s !== slug; });
    save();
    schedulePush();
  }

  function forget(slug) {
    delete state.books[slug];
    if (state.gone.indexOf(slug) === -1) state.gone.push(slug);
    save();
    return flush();
  }

  async function sync() {
    var pushed = await flush();
    var changed = await pull();
    return { ok: pushed && !lastError, changed: changed, pending: pending() };
  }

  function reset() {
    clearTimeout(pushTimer); clearTimeout(retryTimer); pushTimer = retryTimer = null;
    state = { since: 0, offset: 0, books: {}, gone: [] };
    lastError = null;
    try { localStorage.removeItem(STORE); } catch (e) {}
  }

  // One-time move of the old per-key progress (epub-progress:<slug> + :ts).
  function migrateLegacy() {
    var keys = [];
    try { for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (k && k.indexOf(LEGACY) === 0 && !/:ts$/.test(k)) keys.push(k); } } catch (e) { return; }
    keys.forEach(function(k) {
      var slug = k.slice(LEGACY.length), cfi = localStorage.getItem(k);
      var ts = parseInt(localStorage.getItem(k + ':ts') || '0', 10) || 0;
      if (cfi && slug && !state.books[slug]) state.books[slug] = { cfi: cfi, pct: null, at: ts, dirty: true };
      localStorage.removeItem(k); localStorage.removeItem(k + ':ts');
    });
    if (keys.length) save();
  }

  function onVisible() {
    if (document.visibilityState === 'visible') {
      if (pending()) flush();
      if (Date.now() - lastPullAt > 5000) pull();
    } else {
      if (pending()) flush({ keepalive: true });
    }
  }

  migrateLegacy();
  document.addEventListener('visibilitychange', onVisible);
  w.addEventListener('pagehide', function() { if (pending()) flush({ keepalive: true }); });
  w.addEventListener('online', function() { retries = 0; flush(); pull(); });
  setInterval(function() {
    if (document.visibilityState !== 'visible' || !signedIn()) return;
    if (pending()) flush();
    pull();
  }, POLL_MS);
  // Anything left from a previous page load goes out right away.
  if (pending()) schedulePush(500);

  w.Progress = {
    get: get, record: record, pull: pull, flush: flush, sync: sync, forget: forget,
    status: status, reset: reset,
    onRemote: function(fn) { remoteFns.push(fn); },
    onStatus: function(fn) { statusFns.push(fn); }
  };
})(window);
