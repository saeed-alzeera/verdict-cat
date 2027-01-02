/*
 * gastat-data-aggregator sync + book storage.
 *
 * Replaces the GitHub gist (progress/regions/snippets sync) and the GitHub
 * Contents API (book uploads) so the site no longer depends on a personal
 * access token that can expire or be revoked.
 *
 *   Auth: writes (and all /sync reads) need  Authorization: Bearer <key>.
 *         <key> is either the owner key (SYNC_KEY Worker secret; full access,
 *         data in the original unprefixed namespaces) or a per-user key
 *         "vck_<uid>_<secret>" created at signup. A user key only ever reads and
 *         writes that user's own sync namespaces. Book catalogue and files are
 *         public to read, matching the public repo they used to live in.
 *
 *   POST   /auth/signup            { username, password, invite } -> { key, username }
 *   POST   /auth/login             { username, password }         -> { key, username }
 *   GET    /auth/me                -> { username, owner }
 *   GET    /auth/names             -> { users: [username, ...] }  enabled accounts (any valid key; used by Scrabble's player list)
 *   POST   /auth/password          { password }  (key required)  set a new password
 *   POST   /auth/rotate            { password }  (key required)  new key, old one dies
 *   DELETE /auth/account           (key required) deletes the account and its sync data
 *   GET/POST /admin/invites, DELETE /admin/invites/:code, GET /admin/users,
 *   POST /admin/users { username, password }, POST /admin/users/:name/password { password }, POST /admin/users/:name/(admin|unadmin) (owner key only; admin users can use the rest of /admin but not Clyde or the owner's data), DELETE /admin/users/:name, POST /admin/users/:name/(disable|enable)   owner key only
 *
 *   GET    /briefing               -> { dates: [YYYY-MM-DD, ...] }   newest first (owner key)
 *   GET    /briefing/:date         -> { edition, votes }             (owner key)
 *   PUT    /briefing/:date         { sections: [...] }               owner key or BRIEFING_PUBLISH_KEY
 *   POST   /briefing/:date/vote    { story, vote: 1 | -1 | 0 }       owner key
 *   GET    /briefing/feedback      -> recent votes with headlines    owner key or BRIEFING_PUBLISH_KEY
 *
 *   GET    /ping                   auth check
 *   GET    /sync/:ns               -> { entries: { key: { value, ts } } }
 *   POST   /sync/:ns               { entries: { key: { value, ts } } }
 *                                  last-writer-wins per key; returns merged ns
 *   GET    /progress?since=<rev>   -> { now, rev, records: [{ slug, cfi, pct, at, rev }] }
 *                                  reading positions changed after <rev> (0 = all)
 *   POST   /progress               { records: [{ slug, cfi, pct, at }] } -> { now, rev, records }
 *                                  newest `at` wins per book; `at` is clamped to
 *                                  the server clock; returns the winning record
 *                                  for every slug sent
 *   DELETE /progress/:slug         forget one book's position
 *   GET    /books                  -> { books: [...] }  (key required; includes hidden markers)
 *   PUT    /books/:slug            multipart: title, author, epub, [cover]
 *   DELETE /books/:slug            removes files; for a slug with no upload
 *                                  (a book baked into library.html) records a
 *                                  "hidden" marker instead
 *   GET    /files/*                epub / cover bytes (key required)
 */
import { DurableObject } from 'cloudflare:workers';

// Files are stored as 1 MiB chunks in the Durable Object's SQLite (a row is
// limited to 2 MB), and move to/from the DO in one RPC message (32 MiB limit).
const CHUNK_BYTES = 1024 * 1024;
const MAX_EPUB_BYTES = 25 * 1024 * 1024;
const MAX_COVER_BYTES = 8 * 1024 * 1024;
// Audiobooks (m4b) are uploaded in 4 MiB parts (each part = 4 chunks) and
// streamed back with Range support, a few chunks per DO call, so a book never
// has to fit in memory.
const AUDIO_PART_BYTES = 4 * CHUNK_BYTES;
const MAX_AUDIO_BYTES = 1536 * 1024 * 1024;
const AUDIO_BATCH_CHUNKS = 4;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,150}$/;
const CLYDE_MAX_RESULT = 100000;
const CLYDE_THREAD_TURNS = 5;     // earlier turns handed to a follow-up
const CLYDE_TURN_PROMPT_CHARS = 4000;
const CLYDE_TURN_RESULT_CHARS = 6000;
const CLYDE_TIMEOUT_MS = 10 * 60 * 1000;
const CLYDE_KEEP_MS = 30 * 24 * 3600 * 1000;
const BRIEFING_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BRIEFING_ID_RE = /^[a-z0-9][a-z0-9-]{0,60}$/;
const BRIEFING_MAX_BYTES = 200000;
const PROGRESS_MAX_BATCH = 100;
const PROGRESS_MAX_CFI = 4000;
const NS_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const USERNAME_RE = /^[a-z0-9][a-z0-9_-]{2,23}$/;
const USER_KEY_RE = /^vck_([0-9a-f]{16})_([A-Za-z0-9_-]{32})$/;
// Cloudflare Workers caps WebCrypto PBKDF2 at 100,000 iterations.
const PBKDF2_ITER = 100000;
const LOGIN_FREE_FAILS = 5;            // failures allowed before lockout starts
const LOGIN_LOCK_MAX_MS = 15 * 60 * 1000;
const SIGNUP_PER_HOUR = 5;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Clyde-Secret, Range, If-Range',
  'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length',
  'Access-Control-Max-Age': '86400',
};

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS, ...extra },
  });
}

function fail(status, message) {
  return json({ error: message }, status);
}

function randomHex(bytes) {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Accounts (besides the owner key) allowed to read and vote on the Daily Briefing.
const BRIEFING_VIEWERS = ['salzeera'];

async function sameSecret(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(x, y);
}

function wrapPrompt(prompt, resultUrl, secret) {
  return [
    'This request comes from the Clyde page. Carry out the task at the bottom.',
    '',
    'When you are finished, send your final answer back by writing it to a temporary file and running:',
    `curl -sS -X POST '${resultUrl}' -H 'X-Clyde-Secret: ${secret}' -H 'Content-Type: text/markdown' --data-binary @<file>`,
    '',
    'Rules for the answer:',
    '- Markdown format, plain text only.',
    '- Never include hyperlinks. Do not write [text](url) links or clickable URLs; if a URL matters, write it inside backticks.',
    '- Do not mention the posting step. If the task fails, post a short explanation of why instead.',
    '',
    'Task:',
    prompt,
  ].join('\n');
}

// ── Accounts ────────────────────────────────────────────────────────────
const enc = new TextEncoder();

function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function toB64(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s);
}
function fromB64(str) {
  const s = atob(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
function randomB64url(bytes) {
  return toB64(crypto.getRandomValues(new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function sha256Hex(text) {
  return toHex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}
async function sha256Bytes(...parts) {
  const chunks = parts.map((p) => (typeof p === 'string' ? enc.encode(p) : new Uint8Array(p)));
  const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let off = 0;
  for (const c of chunks) { all.set(c, off); off += c.length; }
  return new Uint8Array(await crypto.subtle.digest('SHA-256', all));
}

// One PBKDF2 run per login yields dk. From it: a verifier (proves the
// password) and a wrapping key (decrypts the user's sync key, which is never
// stored in the clear, so a login on a new device can hand the same key back).
async function derive(password, salt) {
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const dk = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITER }, base, 256);
  return {
    verifier: toHex(await sha256Bytes('verify', dk)),
    wrapRaw: await sha256Bytes('wrap', dk),
  };
}
async function wrapKey(wrapRaw, plaintext) {
  const k = await crypto.subtle.importKey('raw', wrapRaw, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, enc.encode(plaintext)));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv); out.set(ct, 12);
  return toB64(out);
}
async function unwrapKey(wrapRaw, blob) {
  const k = await crypto.subtle.importKey('raw', wrapRaw, 'AES-GCM', false, ['decrypt']);
  const all = fromB64(blob);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12) }, k, all.slice(12));
  return new TextDecoder().decode(pt);
}
function newUserKey(uid) {
  return 'vck_' + uid + '_' + randomB64url(24);
}
async function credentialRecord(password, key) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const { verifier, wrapRaw } = await derive(password, salt);
  const secret = USER_KEY_RE.exec(key)[2];  // the secret may itself contain '_'
  return {
    salt: toB64(salt), pw_verifier: verifier,
    key_hash: await sha256Hex(secret), key_wrapped: await wrapKey(wrapRaw, key),
  };
}

// Resolves a request to { uid, owner, prefix } or null. The owner key is the
// original SYNC_KEY secret; its data stays in the unprefixed namespaces.
async function authenticate(request, env, store) {
  const header = request.headers.get('Authorization') || '';
  const given = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!given) return null;
  if (env.SYNC_KEY && (await sameSecret(given, env.SYNC_KEY))) {
    return { uid: 'owner', owner: true, prefix: '', username: null };
  }
  const m = USER_KEY_RE.exec(given);
  if (!m) return null;
  const user = await store.userByUid(m[1]);
  if (!user || user.disabled) return null;
  if (!(await sameSecret(await sha256Hex(m[2]), user.key_hash))) return null;
  return { uid: user.uid, owner: false, admin: !!user.admin, prefix: 'u' + user.uid + ':', username: user.username };
}

function clientIp(request) {
  return request.headers.get('CF-Connecting-IP') || 'unknown';
}

async function readJson(request) {
  try { return await request.json(); } catch (e) { return null; }
}

// Validates and trims a briefing edition: { sections: [{ id, title, stories:
// [{ id, headline, url, body, sources? }] }] }. Returns the clean object, or an
// error string. Only http(s) links are kept, so a story can't carry javascript: URLs.
function cleanEdition(b) {
  if (!b || !Array.isArray(b.sections) || !b.sections.length || b.sections.length > 20) return 'sections: 1 to 20 required';
  const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const link = (v) => { try { const u = new URL(v); return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : ''; } catch (e) { return ''; } };
  const sections = [];
  for (const sec of b.sections) {
    if (!sec || !BRIEFING_ID_RE.test(sec.id || '') || !str(sec.title, 80)) return 'Each section needs an id and title';
    if (!Array.isArray(sec.stories) || sec.stories.length > 60) return 'stories: at most 60 per section';
    const stories = [];
    const seen = new Set();
    for (const st of sec.stories) {
      if (!st || !BRIEFING_ID_RE.test(st.id || '') || seen.has(st.id)) return 'Each story needs a unique id';
      seen.add(st.id);
      const headline = str(st.headline, 300), text = str(st.body, 4000);
      if (!headline || !text) return 'Each story needs a headline and body';
      const sources = Array.isArray(st.sources)
        ? st.sources.slice(0, 6).map((x) => ({ name: str(x && x.name, 80), url: link(x && x.url) })).filter((x) => x.url)
        : [];
      stories.push({ id: st.id, headline, body: text, url: link(st.url), source: str(st.source, 80), sources });
    }
    sections.push({ id: sec.id, title: str(sec.title, 80), stories });
  }
  return { sections, note: str(b.note, 500) };
}

export class SyncStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv (
        ns TEXT NOT NULL, key TEXT NOT NULL, value TEXT, ts INTEGER NOT NULL,
        PRIMARY KEY (ns, key)
      );
      CREATE TABLE IF NOT EXISTS blob_meta (
        key TEXT PRIMARY KEY, type TEXT NOT NULL, size INTEGER NOT NULL, etag TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS blob_chunks (
        key TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL,
        PRIMARY KEY (key, idx)
      );
      CREATE TABLE IF NOT EXISTS books (
        slug TEXT PRIMARY KEY, title TEXT, author TEXT,
        epub_key TEXT, cover_key TEXT, hidden INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audiobooks (
        slug TEXT PRIMARY KEY, title TEXT NOT NULL, author TEXT NOT NULL,
        duration REAL NOT NULL DEFAULT 0, chapters TEXT NOT NULL DEFAULT '[]',
        audio_key TEXT NOT NULL, cover_key TEXT,
        created_at INTEGER NOT NULL, uploader TEXT
      );
      CREATE TABLE IF NOT EXISTS users (
        uid TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE,
        salt TEXT NOT NULL, pw_verifier TEXT NOT NULL,
        key_hash TEXT NOT NULL, key_wrapped TEXT NOT NULL,
        disabled INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS invites (
        code TEXT PRIMARY KEY, label TEXT, created_at INTEGER NOT NULL,
        used_by TEXT, used_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS progress (
        owner TEXT NOT NULL, slug TEXT NOT NULL, cfi TEXT NOT NULL, pct REAL,
        at INTEGER NOT NULL, rev INTEGER NOT NULL,
        PRIMARY KEY (owner, slug)
      );
      CREATE INDEX IF NOT EXISTS progress_rev ON progress (owner, rev);
      CREATE TABLE IF NOT EXISTS progress_meta (
        owner TEXT PRIMARY KEY, rev INTEGER NOT NULL DEFAULT 0, imported INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS attempts (
        k TEXT PRIMARY KEY, count INTEGER NOT NULL, first_ts INTEGER NOT NULL, until INTEGER NOT NULL DEFAULT 0
      );
    `);
    // Who uploaded a book (null for books that predate accounts).
    try { this.sql.exec('ALTER TABLE books ADD COLUMN uploader TEXT'); } catch (e) { /* already there */ }
    try { this.sql.exec('ALTER TABLE users ADD COLUMN admin INTEGER NOT NULL DEFAULT 0'); } catch (e) { /* already there */ }
  }

  // ── Accounts ───────────────────────────────────────────────────────────
  userByUid(uid) {
    return [...this.sql.exec('SELECT * FROM users WHERE uid = ?', uid)][0] || null;
  }
  userByName(username) {
    return [...this.sql.exec('SELECT * FROM users WHERE username = ?', username)][0] || null;
  }
  listUsers() {
    return [...this.sql.exec('SELECT uid, username, disabled, admin, created_at FROM users ORDER BY created_at')];
  }
  // Atomically spends an invite and creates the account. Returns an error string or null.
  createUser(u, invite) {
    let err = null;
    this.ctx.storage.transactionSync(() => {
      const inv = [...this.sql.exec('SELECT used_by FROM invites WHERE code = ?', invite)][0];
      if (!inv || inv.used_by) { err = 'Invite code is invalid or already used'; return; }
      if (this.userByName(u.username)) { err = 'That username is taken'; return; }
      this.sql.exec(
        `INSERT INTO users (uid, username, salt, pw_verifier, key_hash, key_wrapped, disabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
        u.uid, u.username, u.salt, u.pw_verifier, u.key_hash, u.key_wrapped, Date.now()
      );
      this.sql.exec('UPDATE invites SET used_by = ?, used_at = ? WHERE code = ?', u.username, Date.now(), invite);
    });
    return err;
  }
  // Owner-created account (no invite). Returns an error string or null.
  createUserDirect(u) {
    let err = null;
    this.ctx.storage.transactionSync(() => {
      if (this.userByName(u.username)) { err = 'That username is taken'; return; }
      this.sql.exec(
        `INSERT INTO users (uid, username, salt, pw_verifier, key_hash, key_wrapped, disabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
        u.uid, u.username, u.salt, u.pw_verifier, u.key_hash, u.key_wrapped, Date.now()
      );
    });
    return err;
  }
  setCredentials(uid, c) {
    this.sql.exec(
      'UPDATE users SET salt = ?, pw_verifier = ?, key_hash = ?, key_wrapped = ? WHERE uid = ?',
      c.salt, c.pw_verifier, c.key_hash, c.key_wrapped, uid
    );
  }
  setAdmin(username, flag) {
    this.sql.exec('UPDATE users SET admin = ? WHERE username = ?', flag ? 1 : 0, username);
    return this.sql.exec('SELECT 1 FROM users WHERE username = ?', username).toArray().length > 0;
  }
  setDisabled(username, flag) {
    this.sql.exec('UPDATE users SET disabled = ? WHERE username = ?', flag ? 1 : 0, username);
    return this.sql.exec('SELECT 1 FROM users WHERE username = ?', username).toArray().length > 0;
  }
  deleteUser(uid) {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM kv WHERE ns LIKE ?', 'u' + uid + ':%');
      this.sql.exec('DELETE FROM progress WHERE owner = ?', uid);
      this.sql.exec('DELETE FROM progress_meta WHERE owner = ?', uid);
      this.sql.exec('DELETE FROM users WHERE uid = ?', uid);
    });
  }
  createInvite(code, label) {
    this.sql.exec('INSERT INTO invites (code, label, created_at) VALUES (?, ?, ?)', code, label, Date.now());
  }
  listInvites() {
    return [...this.sql.exec('SELECT code, label, created_at, used_by, used_at FROM invites ORDER BY created_at DESC')];
  }
  deleteInvite(code) {
    this.sql.exec('DELETE FROM invites WHERE code = ? AND used_by IS NULL', code);
  }

  // ── Rate limits ────────────────────────────────────────────────────────
  // Seconds a login on any of these keys must still wait (0 = allowed).
  lockWait(keys) {
    const now = Date.now();
    let wait = 0;
    for (const k of keys) {
      const r = [...this.sql.exec('SELECT until FROM attempts WHERE k = ?', k)][0];
      if (r && r.until > now) wait = Math.max(wait, Math.ceil((r.until - now) / 1000));
    }
    return wait;
  }
  loginFailed(keys) {
    const now = Date.now();
    for (const k of keys) {
      const r = [...this.sql.exec('SELECT count FROM attempts WHERE k = ?', k)][0];
      const count = (r ? r.count : 0) + 1;
      const over = count - LOGIN_FREE_FAILS;
      const until = over >= 0 ? now + Math.min(LOGIN_LOCK_MAX_MS, 30000 * Math.pow(2, over)) : 0;
      this.sql.exec(
        `INSERT INTO attempts (k, count, first_ts, until) VALUES (?, ?, ?, ?)
         ON CONFLICT (k) DO UPDATE SET count = excluded.count, until = excluded.until`,
        k, count, now, until
      );
    }
  }
  loginOk(keys) {
    for (const k of keys) this.sql.exec('DELETE FROM attempts WHERE k = ?', k);
  }
  // Counts a signup attempt for this IP; false when over the hourly limit.
  signupAllowed(ip) {
    const k = 'signup:' + ip, now = Date.now();
    const r = [...this.sql.exec('SELECT count, first_ts FROM attempts WHERE k = ?', k)][0];
    if (!r || now - r.first_ts > 3600000) {
      this.sql.exec(
        `INSERT INTO attempts (k, count, first_ts, until) VALUES (?, 1, ?, 0)
         ON CONFLICT (k) DO UPDATE SET count = 1, first_ts = excluded.first_ts`, k, now);
      return true;
    }
    if (r.count >= SIGNUP_PER_HOUR) return false;
    this.sql.exec('UPDATE attempts SET count = count + 1 WHERE k = ?', k);
    return true;
  }

  getNs(ns) {
    const out = {};
    for (const r of this.sql.exec('SELECT key, value, ts FROM kv WHERE ns = ?', ns)) {
      out[r.key] = { value: r.value === null ? null : JSON.parse(r.value), ts: r.ts };
    }
    return out;
  }

  mergeNs(ns, entries) {
    this.ctx.storage.transactionSync(() => {
      for (const [key, e] of Object.entries(entries)) {
        this.sql.exec(
          `INSERT INTO kv (ns, key, value, ts) VALUES (?, ?, ?, ?)
           ON CONFLICT (ns, key) DO UPDATE SET value = excluded.value, ts = excluded.ts
           WHERE excluded.ts >= kv.ts`,
          ns, key, JSON.stringify(e.value ?? null), e.ts
        );
      }
    });
    return this.getNs(ns);
  }

  // ── Daily briefing ─────────────────────────────────────────────────────
  // Editions live in the kv table (ns 'briefing', key = date), votes in ns
  // 'briefing-votes' (key = date + '/' + story id). Owner-only, unprefixed.
  briefingDates() {
    return [...this.sql.exec("SELECT key FROM kv WHERE ns = 'briefing' ORDER BY key DESC")].map((r) => r.key);
  }
  briefingGet(date) {
    const r = [...this.sql.exec("SELECT value FROM kv WHERE ns = 'briefing' AND key = ?", date)][0];
    return r && r.value ? JSON.parse(r.value) : null;
  }
  briefingPut(date, edition) {
    this.sql.exec(
      `INSERT INTO kv (ns, key, value, ts) VALUES ('briefing', ?, ?, ?)
       ON CONFLICT (ns, key) DO UPDATE SET value = excluded.value, ts = excluded.ts`,
      date, JSON.stringify(edition), Date.now()
    );
  }
  briefingVotes(date) {
    const out = {};
    for (const r of this.sql.exec("SELECT key, value FROM kv WHERE ns = 'briefing-votes' AND key LIKE ?", date + '/%')) {
      out[r.key.slice(date.length + 1)] = JSON.parse(r.value);
    }
    return out;
  }
  briefingVote(date, story, vote) {
    const key = date + '/' + story;
    if (vote === 0) this.sql.exec("DELETE FROM kv WHERE ns = 'briefing-votes' AND key = ?", key);
    else {
      this.sql.exec(
        `INSERT INTO kv (ns, key, value, ts) VALUES ('briefing-votes', ?, ?, ?)
         ON CONFLICT (ns, key) DO UPDATE SET value = excluded.value, ts = excluded.ts`,
        key, JSON.stringify(vote), Date.now()
      );
    }
  }
  briefingFeedback(limit) {
    const out = [];
    const rows = [...this.sql.exec("SELECT key, value, ts FROM kv WHERE ns = 'briefing-votes' ORDER BY ts DESC LIMIT ?", limit)];
    for (const r of rows) {
      const i = r.key.indexOf('/');
      const date = r.key.slice(0, i), story = r.key.slice(i + 1);
      const ed = this.briefingGet(date);
      let found = null;
      if (ed) for (const sec of ed.sections) for (const st of sec.stories) if (st.id === story) found = { section: sec.title, headline: st.headline, url: st.url };
      out.push({ date, story, vote: JSON.parse(r.value), ...(found || {}) });
    }
    return out;
  }

  // ── Reading progress ───────────────────────────────────────────────────
  // One row per (owner, book). `rev` is a per-owner counter that only goes up
  // (it never repeats, even after deletes), so a client can ask for "everything
  // after the rev I last saw" and cannot miss a change. Conflicts are settled by
  // `at` (the reader's skew-corrected time of the page turn): newest wins.
  progressMeta(owner) {
    this.sql.exec('INSERT OR IGNORE INTO progress_meta (owner) VALUES (?)', owner);
    return [...this.sql.exec('SELECT rev, imported FROM progress_meta WHERE owner = ?', owner)][0];
  }
  progressNextRev(owner) {
    this.sql.exec('UPDATE progress_meta SET rev = rev + 1 WHERE owner = ?', owner);
    return [...this.sql.exec('SELECT rev FROM progress_meta WHERE owner = ?', owner)][0].rev;
  }
  // Brings in positions from the old key-value 'progress' namespace, once per owner.
  // Must run inside a transaction.
  progressImportLegacy(owner, legacyNs, now) {
    if (this.progressMeta(owner).imported) return;
    for (const r of [...this.sql.exec('SELECT key, value, ts FROM kv WHERE ns = ?', legacyNs)]) {
      if (!r.key.startsWith('epub-progress:') || r.value === null) continue;
      const slug = r.key.slice('epub-progress:'.length);
      let cfi;
      try { cfi = JSON.parse(r.value); } catch (e) { continue; }
      if (typeof cfi !== 'string' || !cfi || cfi.length > PROGRESS_MAX_CFI || !SLUG_RE.test(slug)) continue;
      this.sql.exec(
        'INSERT OR IGNORE INTO progress (owner, slug, cfi, pct, at, rev) VALUES (?, ?, ?, NULL, ?, ?)',
        owner, slug, cfi, Math.min(Math.max(Number(r.ts) || 0, 0), now), this.progressNextRev(owner)
      );
    }
    this.sql.exec('UPDATE progress_meta SET imported = 1 WHERE owner = ?', owner);
  }
  progressRows(owner, since) {
    return [...this.sql.exec(
      'SELECT slug, cfi, pct, at, rev FROM progress WHERE owner = ? AND rev > ? ORDER BY rev', owner, since
    )];
  }
  progressList(owner, legacyNs, since) {
    const now = Date.now();
    let out;
    this.ctx.storage.transactionSync(() => {
      this.progressImportLegacy(owner, legacyNs, now);
      out = { now, rev: this.progressMeta(owner).rev, records: this.progressRows(owner, since) };
    });
    return out;
  }
  // Applies a batch (already validated by the caller). Returns the stored record
  // for every slug in the batch, whether or not the incoming one won.
  progressPut(owner, legacyNs, records) {
    const now = Date.now();
    let out;
    this.ctx.storage.transactionSync(() => {
      this.progressImportLegacy(owner, legacyNs, now);
      const slugs = [];
      for (const r of records) {
        const at = Math.min(Math.max(Math.floor(r.at), 0), now);
        const cur = [...this.sql.exec('SELECT cfi, at FROM progress WHERE owner = ? AND slug = ?', owner, r.slug)][0];
        slugs.push(r.slug);
        if (cur && (cur.at > at || (cur.at === at && cur.cfi === r.cfi))) continue;  // stale, or a retry of what we have
        this.sql.exec(
          `INSERT INTO progress (owner, slug, cfi, pct, at, rev) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (owner, slug) DO UPDATE SET cfi = excluded.cfi, pct = excluded.pct, at = excluded.at, rev = excluded.rev`,
          owner, r.slug, r.cfi, r.pct, at, this.progressNextRev(owner)
        );
      }
      const marks = slugs.map(() => '?').join(',');
      out = {
        now, rev: this.progressMeta(owner).rev,
        records: [...this.sql.exec(
          `SELECT slug, cfi, pct, at, rev FROM progress WHERE owner = ? AND slug IN (${marks})`, owner, ...slugs
        )],
      };
    });
    return out;
  }
  progressDelete(owner, slug) {
    this.sql.exec('DELETE FROM progress WHERE owner = ? AND slug = ?', owner, slug);
  }

  // ── Clyde runs (kv rows in ns 'clyde-run') ─────────────────────────────
  getRun(id) {
    const r = [...this.sql.exec("SELECT value FROM kv WHERE ns = 'clyde-run' AND key = ?", id)][0];
    return r ? JSON.parse(r.value) : null;
  }

  putRun(id, rec) {
    this.sql.exec(
      `INSERT INTO kv (ns, key, value, ts) VALUES ('clyde-run', ?, ?, ?)
       ON CONFLICT (ns, key) DO UPDATE SET value = excluded.value, ts = excluded.ts`,
      id, JSON.stringify(rec), Date.now()
    );
  }

  deleteRun(id) {
    this.sql.exec("DELETE FROM kv WHERE ns = 'clyde-run' AND key = ?", id);
  }

  pruneRuns(olderThanMs) {
    this.sql.exec("DELETE FROM kv WHERE ns = 'clyde-run' AND ts < ?", Date.now() - olderThanMs);
  }

  // ── File storage (epubs, covers) ───────────────────────────────────────
  putBlob(key, type, bytes) {
    const buf = bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes).buffer;
    const etag = '"' + Date.now().toString(36) + '-' + buf.byteLength.toString(36) + '"';
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM blob_chunks WHERE key = ?', key);
      for (let off = 0, idx = 0; off < buf.byteLength || idx === 0; off += CHUNK_BYTES, idx++) {
        this.sql.exec('INSERT INTO blob_chunks (key, idx, data) VALUES (?, ?, ?)', key, idx, buf.slice(off, off + CHUNK_BYTES));
      }
      this.sql.exec(
        `INSERT INTO blob_meta (key, type, size, etag) VALUES (?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET type = excluded.type, size = excluded.size, etag = excluded.etag`,
        key, type, buf.byteLength, etag
      );
    });
  }

  // Returns { type, etag, size } and, unless metaOnly, the bytes as an ArrayBuffer.
  getBlob(key, metaOnly) {
    const meta = [...this.sql.exec('SELECT type, size, etag FROM blob_meta WHERE key = ?', key)][0];
    if (!meta) return null;
    if (metaOnly) return { type: meta.type, etag: meta.etag, size: meta.size };
    const out = new Uint8Array(meta.size);
    let off = 0;
    for (const r of this.sql.exec('SELECT data FROM blob_chunks WHERE key = ? ORDER BY idx', key)) {
      const chunk = new Uint8Array(r.data);
      out.set(chunk, off);
      off += chunk.byteLength;
    }
    return { type: meta.type, etag: meta.etag, size: meta.size, bytes: out.buffer };
  }

  deleteBlobs(keys) {
    this.ctx.storage.transactionSync(() => {
      for (const key of keys) {
        this.sql.exec('DELETE FROM blob_chunks WHERE key = ?', key);
        this.sql.exec('DELETE FROM blob_meta WHERE key = ?', key);
      }
    });
  }

  // ── Audiobooks ─────────────────────────────────────────────────────────
  // Parts are written straight to the final key. Part 0 clears the old copy
  // first, and the book only appears in the catalogue once finishAudio() has
  // checked every chunk is present.
  putAudioPart(key, part, bytes) {
    const buf = bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes).buffer;
    const per = AUDIO_PART_BYTES / CHUNK_BYTES;
    this.ctx.storage.transactionSync(() => {
      if (part === 0) {
        this.sql.exec('DELETE FROM blob_chunks WHERE key = ?', key);
        this.sql.exec('DELETE FROM blob_meta WHERE key = ?', key);
      }
      for (let off = 0, i = 0; off < buf.byteLength; off += CHUNK_BYTES, i++) {
        this.sql.exec(
          'INSERT OR REPLACE INTO blob_chunks (key, idx, data) VALUES (?, ?, ?)',
          key, part * per + i, buf.slice(off, off + CHUNK_BYTES)
        );
      }
    });
  }

  // Confirms the stored chunks add up to `size` bytes, then publishes the file.
  finishAudio(key, type, size) {
    const row = [...this.sql.exec(
      'SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(data)), 0) AS bytes, COALESCE(MAX(idx), -1) AS top FROM blob_chunks WHERE key = ?', key
    )][0];
    if (row.bytes !== size || row.n !== row.top + 1) return false;
    const etag = '"' + Date.now().toString(36) + '-' + size.toString(36) + '"';
    this.sql.exec(
      `INSERT INTO blob_meta (key, type, size, etag) VALUES (?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET type = excluded.type, size = excluded.size, etag = excluded.etag`,
      key, type, size, etag
    );
    return true;
  }

  // Chunks [first, last] of a stored file, in order.
  readChunks(key, first, last) {
    return [...this.sql.exec(
      'SELECT data FROM blob_chunks WHERE key = ? AND idx >= ? AND idx <= ? ORDER BY idx', key, first, last
    )].map((r) => r.data);
  }

  listAudiobooks() {
    return [...this.sql.exec(
      `SELECT a.* FROM audiobooks a JOIN blob_meta m ON m.key = a.audio_key ORDER BY a.created_at`
    )];
  }

  getAudiobook(slug) {
    return [...this.sql.exec('SELECT * FROM audiobooks WHERE slug = ?', slug)][0] || null;
  }

  putAudiobook(a) {
    this.sql.exec(
      `INSERT INTO audiobooks (slug, title, author, duration, chapters, audio_key, cover_key, created_at, uploader)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (slug) DO UPDATE SET title = excluded.title, author = excluded.author,
         duration = excluded.duration, chapters = excluded.chapters,
         audio_key = excluded.audio_key, cover_key = COALESCE(excluded.cover_key, audiobooks.cover_key)`,
      a.slug, a.title, a.author, a.duration, a.chapters, a.audio_key, a.cover_key, a.created_at, a.uploader
    );
  }

  setAudiobookCover(slug, coverKey) {
    this.sql.exec('UPDATE audiobooks SET cover_key = ? WHERE slug = ?', coverKey, slug);
  }

  removeAudiobook(slug) {
    const row = this.getAudiobook(slug);
    if (row) this.sql.exec('DELETE FROM audiobooks WHERE slug = ?', slug);
    return row;
  }

  listBooks() {
    return [...this.sql.exec(
      'SELECT slug, title, author, epub_key, cover_key, hidden, created_at FROM books ORDER BY created_at'
    )];
  }

  getBook(slug) {
    return [...this.sql.exec('SELECT * FROM books WHERE slug = ?', slug)][0] || null;
  }

  putBook(b) {
    this.sql.exec(
      `INSERT INTO books (slug, title, author, epub_key, cover_key, hidden, created_at, uploader)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)
       ON CONFLICT (slug) DO UPDATE SET title = excluded.title, author = excluded.author,
         epub_key = excluded.epub_key, cover_key = excluded.cover_key, hidden = 0,
         uploader = excluded.uploader`,
      b.slug, b.title, b.author, b.epub_key, b.cover_key, b.created_at, b.uploader
    );
  }

  // Returns the removed row (so the caller can delete its files), or
  // null if there was none — in which case a hidden marker is recorded.
  removeBook(slug) {
    const row = this.getBook(slug);
    if (row && !row.hidden) {
      this.sql.exec('DELETE FROM books WHERE slug = ?', slug);
      return row;
    }
    this.sql.exec(
      `INSERT INTO books (slug, title, author, epub_key, cover_key, hidden, created_at)
       VALUES (?, '', '', NULL, NULL, 1, ?) ON CONFLICT (slug) DO NOTHING`,
      slug, Date.now()
    );
    return null;
  }
}

function bookJson(row, origin) {
  const file = (k) => (k ? origin + '/files/' + k : null);
  return {
    slug: row.slug, title: row.title, author: row.author,
    epub: file(row.epub_key), cover: file(row.cover_key),
    hidden: !!row.hidden, createdAt: row.created_at,
  };
}

function audiobookJson(row, origin) {
  const file = (k) => (k ? origin + '/files/' + k : null);
  let chapters = [];
  try { chapters = JSON.parse(row.chapters); } catch (e) { /* keep [] */ }
  return {
    slug: row.slug, title: row.title, author: row.author,
    duration: row.duration, chapters,
    audio: file(row.audio_key), cover: file(row.cover_key),
    createdAt: row.created_at,
  };
}

// Serves a stored file with Range support, streaming a few chunks at a time.
async function serveRanged(store, key, meta, request, headers) {
  const size = meta.size;
  headers.set('Accept-Ranges', 'bytes');
  let start = 0, end = size - 1, status = 200;
  const range = request.headers.get('Range');
  const ifRange = request.headers.get('If-Range');
  if (range && (!ifRange || ifRange === meta.etag)) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m || (m[1] === '' && m[2] === '')) {
      headers.set('Content-Range', 'bytes */' + size);
      return new Response(null, { status: 416, headers });
    }
    if (m[1] === '') {
      start = Math.max(0, size - parseInt(m[2], 10));
    } else {
      start = parseInt(m[1], 10);
      if (m[2] !== '') end = Math.min(end, parseInt(m[2], 10));
    }
    if (start > end || start >= size) {
      headers.set('Content-Range', 'bytes */' + size);
      return new Response(null, { status: 416, headers });
    }
    status = 206;
    headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + size);
  }
  headers.set('Content-Length', String(end - start + 1));
  if (request.method === 'HEAD') return new Response(null, { status, headers });

  let pos = start;
  const body = new ReadableStream({
    async pull(ctrl) {
      if (pos > end) { ctrl.close(); return; }
      const first = Math.floor(pos / CHUNK_BYTES);
      const last = Math.min(Math.floor(end / CHUNK_BYTES), first + AUDIO_BATCH_CHUNKS - 1);
      const bufs = await store.readChunks(key, first, last);
      for (let i = 0; i < bufs.length; i++) {
        const base = (first + i) * CHUNK_BYTES;
        const u = new Uint8Array(bufs[i]);
        const s = Math.max(pos - base, 0);
        const e = Math.min(end - base + 1, u.length);
        if (e > s) ctrl.enqueue(u.subarray(s, e));
      }
      pos = (last + 1) * CHUNK_BYTES;
    },
  });
  return new Response(body, { status, headers });
}

function extFor(file) {
  if (/png/i.test(file.type) || /\.png$/i.test(file.name || '')) return 'png';
  return 'jpg';
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const store = env.STORE.get(env.STORE.idFromName('main'));
    const origin = url.origin;
    const isRead = request.method === 'GET' || request.method === 'HEAD';

    // Catalogue and files need a valid key: books are not public.
    if (isRead && (parts[0] === 'files' || parts[0] === 'books' || parts[0] === 'audiobooks')) {
      if (!(await authenticate(request, env, store))) return fail(401, 'Sign in required');
    }
    if (isRead && parts[0] === 'files' && parts.length > 1) {
      const key = parts.slice(1).join('/');
      const meta = await store.getBlob(key, true);
      if (!meta) return fail(404, 'Not found');
      const headers = new Headers(CORS);
      headers.set('Content-Type', meta.type);
      headers.set('ETag', meta.etag);
      headers.set('Cache-Control', 'private, max-age=3600');
      // Revalidating clients skip the (comparatively expensive) chunk read.
      if (request.headers.get('If-None-Match') === meta.etag) return new Response(null, { status: 304, headers });
      if (key.startsWith('audio/')) return serveRanged(store, key, meta, request, headers);
      if (request.method === 'HEAD') {
        headers.set('Content-Length', String(meta.size));
        return new Response(null, { headers });
      }
      const file = await store.getBlob(key);
      return new Response(file.bytes, { headers });
    }
    if (isRead && parts[0] === 'audiobooks' && parts.length === 1) {
      const rows = await store.listAudiobooks();
      return json({ audiobooks: rows.map((r) => audiobookJson(r, origin)) });
    }
    if (isRead && parts[0] === 'books' && parts.length === 1) {
      const rows = await store.listBooks();
      return json({ books: rows.map((r) => bookJson(r, origin)) });
    }

    // Clyde result callback: authenticated by the per-run secret, not the sync key.
    if (parts[0] === 'clyde' && parts[1] === 'result' && parts.length === 3 && request.method === 'POST') {
      const run = await store.getRun(parts[2]);
      // The secret travels in X-Clyde-Secret: some sandboxes' proxies rewrite the
      // Authorization header with the sync key, so that header can't carry it.
      // A valid sync key in Authorization is accepted too.
      const given = request.headers.get('X-Clyde-Secret') || url.searchParams.get('s') || '';
      const who0 = given ? null : await authenticate(request, env, store);
      const ok = run && ((given && (await sameSecret(given, run.secret))) || (who0 && who0.owner));
      if (!ok) return fail(401, 'Invalid run or secret');
      if (run.status !== 'running') return fail(409, 'Run already finished');
      let text;
      if ((request.headers.get('Content-Type') || '').includes('application/json')) {
        try { const b = await request.json(); text = b && typeof b.result === 'string' ? b.result : ''; }
        catch (e) { return fail(400, 'Invalid JSON'); }
      } else {
        text = await request.text();
      }
      text = text.trim();
      if (!text) return fail(400, 'Empty result');
      if (text.length > CLYDE_MAX_RESULT) text = text.slice(0, CLYDE_MAX_RESULT) + '\n\n(truncated)';
      await store.putRun(parts[2], { ...run, status: 'done', result: text, finished: Date.now() });
      return json({ ok: true });
    }

    // ── Account creation / login (no key yet) ────────────────────────────
    if (parts[0] === 'auth' && parts.length === 2 && request.method === 'POST' &&
        (parts[1] === 'signup' || parts[1] === 'login')) {
      const body = await readJson(request);
      const username = body && typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
      const password = body && typeof body.password === 'string' ? body.password : '';
      if (!USERNAME_RE.test(username)) return fail(400, 'Username must be 3-24 characters: a-z, 0-9, - or _');
      if (!password) return fail(400, 'Password required');
      if (password.length > 256) return fail(400, 'Password too long');
      const ip = clientIp(request);

      if (parts[1] === 'signup') {
        const invite = body && typeof body.invite === 'string' ? body.invite.trim().toLowerCase() : '';
        if (!invite) return fail(400, 'Invite code required');
        if (!(await store.signupAllowed(ip))) return fail(429, 'Too many signups from this network. Try again later.');
        const uid = randomHex(8);
        const key = newUserKey(uid);
        const rec = { uid, username, ...(await credentialRecord(password, key)) };
        const err = await store.createUser(rec, invite);
        if (err) return fail(err.startsWith('That') ? 409 : 403, err);
        return json({ ok: true, username, key });
      }

      // login
      const lockKeys = ['login:u:' + username, 'login:ip:' + ip];
      const wait = await store.lockWait(lockKeys);
      if (wait) return json({ error: `Too many attempts. Try again in ${wait} seconds.` }, 429, { 'Retry-After': String(wait) });
      const user = await store.userByName(username);
      // Unknown usernames still pay for a hash, so timing doesn't reveal them.
      const salt = user ? fromB64(user.salt) : new Uint8Array(16);
      const { verifier, wrapRaw } = await derive(password, salt);
      if (!user || user.disabled || !(await sameSecret(verifier, user.pw_verifier))) {
        await store.loginFailed(lockKeys);
        return fail(401, 'Wrong username or password');
      }
      await store.loginOk(lockKeys);
      let key;
      try { key = await unwrapKey(wrapRaw, user.key_wrapped); } catch (e) { return fail(500, 'Could not recover key'); }
      return json({ ok: true, username, key });
    }

    // ── Daily briefing (owner only; a separate publish key may write editions) ──
    if (parts[0] === 'briefing') {
      const header = request.headers.get('Authorization') || '';
      const given = header.startsWith('Bearer ') ? header.slice(7) : '';
      const publisher = !!(given && env.BRIEFING_PUBLISH_KEY && (await sameSecret(given, env.BRIEFING_PUBLISH_KEY)));
      const owner = !publisher && (await authenticate(request, env, store));
      const isOwner = !!(owner && (owner.owner || BRIEFING_VIEWERS.includes(owner.username)));
      if (!publisher && !isOwner) return fail(isOwner || owner ? 403 : 401, owner ? 'Owner only' : 'Invalid or missing key');

      if (parts.length === 1 && request.method === 'GET') {
        if (!isOwner) return fail(403, 'Owner only');
        return json({ dates: await store.briefingDates() });
      }
      if (parts[1] === 'feedback' && parts.length === 2 && request.method === 'GET') {
        const n = Math.min(Math.max(Number(url.searchParams.get('limit')) || 200, 1), 1000);
        return json({ feedback: await store.briefingFeedback(n) });
      }
      const date = parts[1];
      if (!BRIEFING_DATE_RE.test(date || '')) return fail(400, 'Bad date (use YYYY-MM-DD)');
      if (parts.length === 2 && request.method === 'GET') {
        if (!isOwner) return fail(403, 'Owner only');
        const edition = await store.briefingGet(date);
        if (!edition) return fail(404, 'No edition for that date');
        return json({ edition, votes: await store.briefingVotes(date) });
      }
      if (parts.length === 2 && request.method === 'PUT') {
        const raw = await request.text();
        if (raw.length > BRIEFING_MAX_BYTES) return fail(413, 'Edition too large');
        let body;
        try { body = JSON.parse(raw); } catch (e) { return fail(400, 'Invalid JSON'); }
        const clean = cleanEdition(body);
        if (typeof clean === 'string') return fail(400, clean);
        await store.briefingPut(date, { ...clean, date, published: Date.now() });
        return json({ ok: true, date });
      }
      if (parts.length === 3 && parts[2] === 'vote' && request.method === 'POST') {
        if (!isOwner) return fail(403, 'Owner only');
        const body = await readJson(request);
        if (!body || typeof body.story !== 'string' || !BRIEFING_ID_RE.test(body.story)) return fail(400, 'Bad story id');
        if (![1, -1, 0].includes(body.vote)) return fail(400, 'vote must be 1, -1 or 0');
        if (!(await store.briefingGet(date))) return fail(404, 'No edition for that date');
        await store.briefingVote(date, body.story, body.vote);
        return json({ ok: true });
      }
      return fail(404, 'Not found');
    }

    // Everything below needs a key.
    const who = await authenticate(request, env, store);
    if (!who) return fail(401, 'Invalid or missing sync key');

    if (parts[0] === 'ping' && parts.length === 1) return json({ ok: true });

    if (parts[0] === 'auth') {
      if (parts[1] === 'me' && parts.length === 2 && request.method === 'GET') {
        return json({ username: who.username, owner: who.owner, admin: who.owner || !!who.admin });
      }
      if (parts[1] === 'names' && parts.length === 2 && request.method === 'GET') {
        const users = (await store.listUsers()).filter((u) => !u.disabled).map((u) => u.username);
        return json({ users });
      }
      if (who.owner) return fail(400, 'The owner key is not an account');
      if (parts[1] === 'password' && parts.length === 2 && request.method === 'POST') {
        const body = await readJson(request);
        const password = body && typeof body.password === 'string' ? body.password : '';
        if (!password) return fail(400, 'Password required');
        if (password.length > 256) return fail(400, 'Password too long');
        const key = (request.headers.get('Authorization') || '').slice(7);
        await store.setCredentials(who.uid, await credentialRecord(password, key));
        return json({ ok: true });
      }
      if (parts[1] === 'rotate' && parts.length === 2 && request.method === 'POST') {
        const body = await readJson(request);
        const password = body && typeof body.password === 'string' ? body.password : '';
        const user = await store.userByUid(who.uid);
        const { verifier } = await derive(password, fromB64(user.salt));
        if (!password || !(await sameSecret(verifier, user.pw_verifier))) return fail(401, 'Wrong password');
        const key = newUserKey(who.uid);
        await store.setCredentials(who.uid, await credentialRecord(password, key));
        return json({ ok: true, key });
      }
      if (parts[1] === 'account' && parts.length === 2 && request.method === 'DELETE') {
        await store.deleteUser(who.uid);
        return json({ ok: true });
      }
      return fail(404, 'Not found');
    }

    // Owner-only: invites, user management, Clyde.
    if (parts[0] === 'admin') {
      if (!who.owner && !who.admin) return fail(403, 'Admin only');
      if (parts[1] === 'users' && parts.length === 4 && request.method === 'POST' &&
          (parts[3] === 'admin' || parts[3] === 'unadmin')) {
        if (!who.owner) return fail(403, 'Owner only');
        const found = await store.setAdmin(parts[2], parts[3] === 'admin');
        return found ? json({ ok: true }) : fail(404, 'No such user');
      }
      if (parts[1] === 'invites' && parts.length === 2 && request.method === 'GET') {
        return json({ invites: await store.listInvites() });
      }
      if (parts[1] === 'invites' && parts.length === 2 && request.method === 'POST') {
        const body = await readJson(request);
        const label = body && typeof body.label === 'string' ? body.label.trim().slice(0, 60) : '';
        const hex = randomHex(8);
        const code = hex.match(/.{4}/g).join('-');
        await store.createInvite(code, label);
        return json({ ok: true, code });
      }
      if (parts[1] === 'invites' && parts.length === 3 && request.method === 'DELETE') {
        await store.deleteInvite(parts[2]);
        return json({ ok: true });
      }
      if (parts[1] === 'users' && parts.length === 2 && request.method === 'GET') {
        return json({ users: await store.listUsers() });
      }
      if (parts[1] === 'users' && parts.length === 2 && request.method === 'POST') {
        const body = await readJson(request);
        const username = body && typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
        const password = body && typeof body.password === 'string' ? body.password : '';
        if (!USERNAME_RE.test(username)) return fail(400, 'Username must be 3-24 characters: a-z, 0-9, - or _');
        if (!password || password.length > 256) return fail(400, 'Password required (max 256 characters)');
        const uid = randomHex(8);
        const rec = { uid, username, ...(await credentialRecord(password, newUserKey(uid))) };
        const err = await store.createUserDirect(rec);
        if (err) return fail(409, err);
        return json({ ok: true, username });
      }
      if (parts[1] === 'users' && parts.length === 4 && parts[3] === 'password' && request.method === 'POST') {
        const body = await readJson(request);
        const password = body && typeof body.password === 'string' ? body.password : '';
        if (!password || password.length > 256) return fail(400, 'Password required (max 256 characters)');
        const user = await store.userByName(parts[2]);
        if (!user) return fail(404, 'No such user');
        // The old key is wrapped under the old password, so a reset issues a new key
        // and signs the user out everywhere else.
        await store.setCredentials(user.uid, await credentialRecord(password, newUserKey(user.uid)));
        return json({ ok: true });
      }
      if (parts[1] === 'users' && parts.length === 3 && request.method === 'DELETE') {
        const user = await store.userByName(parts[2]);
        if (!user) return fail(404, 'No such user');
        await store.deleteUser(user.uid);
        return json({ ok: true });
      }
      if (parts[1] === 'users' && parts.length === 4 && request.method === 'POST' &&
          (parts[3] === 'disable' || parts[3] === 'enable')) {
        const found = await store.setDisabled(parts[2], parts[3] === 'disable');
        return found ? json({ ok: true }) : fail(404, 'No such user');
      }
      return fail(404, 'Not found');
    }
    if (parts[0] === 'clyde' && !who.owner) return fail(403, 'Owner only');

    // Clyde: forward a prompt to a Claude Code routine, which starts a new
    // session that reads and executes it, then posts its answer back to
    // /clyde/result/:id. The routine token lives only here as a Worker secret.
    if (parts[0] === 'clyde' && parts[1] === 'run' && parts.length === 2 && request.method === 'POST') {
      if (!env.CLYDE_ROUTINE_ID || !env.CLYDE_ROUTINE_TOKEN) {
        return fail(503, 'Clyde is not configured yet (CLYDE_ROUTINE_ID / CLYDE_ROUTINE_TOKEN secrets missing)');
      }
      let body;
      try { body = await request.json(); } catch (e) { return fail(400, 'Invalid JSON'); }
      const prompt = body && typeof body.prompt === 'string' ? body.prompt.trim() : '';
      if (!prompt) return fail(400, 'prompt required');
      if (prompt.length > 20000) return fail(413, 'Prompt too long (max 20,000 characters)');

      // A reply continues a thread: each run is a fresh session, so the earlier
      // prompts and answers are handed over as context.
      let parent = null, task = prompt;
      if (body.parent != null) {
        if (typeof body.parent !== 'string') return fail(400, 'Bad parent');
        const turns = [];
        let cur = body.parent;
        for (let n = 0; cur && n < CLYDE_THREAD_TURNS; n++) {
          const r = await store.getRun(cur);
          if (!r) { if (n === 0) return fail(404, 'Unknown parent run'); break; }
          if (n === 0) parent = body.parent;
          turns.unshift(
            `User: ${String(r.prompt || '').slice(0, CLYDE_TURN_PROMPT_CHARS)}\n\nAnswer: ${String(r.result || '(no answer)').slice(0, CLYDE_TURN_RESULT_CHARS)}`
          );
          cur = r.parent;
        }
        task = `Earlier in this conversation (oldest first):\n\n${turns.join('\n\n---\n\n')}\n\n=====\nNew message from the user (this is what to answer now):\n${prompt}`;
      }

      const id = crypto.randomUUID();
      const secret = randomHex(24);
      await store.pruneRuns(CLYDE_KEEP_MS);
      await store.putRun(id, { status: 'running', secret, created: Date.now(), result: null, prompt, parent });

      const text = wrapPrompt(task, `${origin}/clyde/result/${id}`, secret);
      let resp;
      try {
        resp = await fetch(
          `https://api.anthropic.com/v1/claude_code/routines/${encodeURIComponent(env.CLYDE_ROUTINE_ID)}/fire`,
          {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${env.CLYDE_ROUTINE_TOKEN}`,
              'anthropic-version': '2023-06-01',
              'anthropic-beta': 'experimental-cc-routine-2026-04-01',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ text }),
          }
        );
      } catch (e) {
        await store.deleteRun(id);
        return fail(502, 'Could not reach the runner');
      }
      let data = null;
      try { data = await resp.json(); } catch (e) {}
      if (!resp.ok) {
        await store.deleteRun(id);
        const msg = (data && data.error && data.error.message) || `Runner returned ${resp.status}`;
        return fail(resp.status === 401 || resp.status === 403 ? 502 : resp.status, msg);
      }
      return json({ ok: true, id });
    }

    if (parts[0] === 'clyde' && parts[1] === 'run' && parts.length === 3 && request.method === 'GET') {
      const run = await store.getRun(parts[2]);
      if (!run) return fail(404, 'Unknown run');
      let status = run.status;
      if (status === 'running' && Date.now() - run.created > CLYDE_TIMEOUT_MS) status = 'timeout';
      return json({ status, result: run.result || null, created: run.created });
    }

    // Reading progress: one record per book, newest `at` wins, delta reads by rev.
    if (parts[0] === 'progress') {
      const legacyNs = who.prefix + 'progress';
      if (parts.length === 1 && request.method === 'GET') {
        const since = Number(url.searchParams.get('since') || 0);
        if (!Number.isInteger(since) || since < 0) return fail(400, 'Bad since');
        return json(await store.progressList(who.uid, legacyNs, since));
      }
      if (parts.length === 1 && request.method === 'POST') {
        const body = await readJson(request);
        const list = body && body.records;
        if (!Array.isArray(list) || !list.length || list.length > PROGRESS_MAX_BATCH) return fail(400, 'records: 1 to ' + PROGRESS_MAX_BATCH + ' required');
        const seen = new Set(), clean = [];
        for (const r of list) {
          if (!r || typeof r.slug !== 'string' || !SLUG_RE.test(r.slug)) return fail(400, 'Bad slug');
          if (typeof r.cfi !== 'string' || !r.cfi || r.cfi.length > PROGRESS_MAX_CFI) return fail(400, 'Bad position');
          if (!Number.isFinite(r.at)) return fail(400, 'Each record needs a numeric at');
          const pct = Number.isFinite(r.pct) ? Math.min(Math.max(r.pct, 0), 1) : null;
          if (seen.has(r.slug)) continue;
          seen.add(r.slug);
          clean.push({ slug: r.slug, cfi: r.cfi, pct, at: r.at });
        }
        return json(await store.progressPut(who.uid, legacyNs, clean));
      }
      if (parts.length === 2 && request.method === 'DELETE') {
        if (!SLUG_RE.test(parts[1])) return fail(400, 'Bad slug');
        await store.progressDelete(who.uid, parts[1]);
        return json({ ok: true });
      }
      return fail(404, 'Not found');
    }

    if (parts[0] === 'sync' && parts.length === 2) {
      const ns = parts[1];
      if (!NS_RE.test(ns) || ns === 'clyde-run') return fail(400, 'Bad namespace');
      const scoped = who.prefix + ns;
      if (request.method === 'GET') return json({ entries: await store.getNs(scoped) });
      if (request.method === 'POST') {
        let body;
        try { body = await request.json(); } catch (e) { return fail(400, 'Invalid JSON'); }
        const entries = body && body.entries;
        if (!entries || typeof entries !== 'object') return fail(400, 'entries required');
        for (const e of Object.values(entries)) {
          if (!e || !Number.isFinite(e.ts)) return fail(400, 'Each entry needs a numeric ts');
        }
        return json({ entries: await store.mergeNs(scoped, entries) });
      }
    }

    if (parts[0] === 'books' && parts.length === 2) {
      const slug = parts[1];
      if (!SLUG_RE.test(slug)) return fail(400, 'Bad slug');

      if (request.method === 'PUT') {
        let form;
        try { form = await request.formData(); } catch (e) { return fail(400, 'Expected multipart form'); }
        const epub = form.get('epub');
        const cover = form.get('cover');
        const title = String(form.get('title') || '').trim();
        const author = String(form.get('author') || '').trim();
        if (!title || !author) return fail(400, 'title and author are required');
        if (!epub || typeof epub === 'string') return fail(400, 'epub file is required');
        if (epub.size > MAX_EPUB_BYTES) return fail(413, 'epub too large');
        if (cover && typeof cover !== 'string' && cover.size > MAX_COVER_BYTES) return fail(413, 'cover too large');

        const existing = await store.getBook(slug);
        if (!who.owner && existing && !existing.hidden && existing.uploader !== who.uid) {
          return fail(403, 'That slug belongs to another upload');
        }
        const epubKey = 'books/' + slug + '.epub';
        await store.putBlob(epubKey, 'application/epub+zip', await epub.arrayBuffer());

        let coverKey = existing && !existing.hidden ? existing.cover_key : null;
        if (cover && typeof cover !== 'string' && cover.size > 0) {
          const ext = extFor(cover);
          const newKey = 'covers/' + slug + '.' + ext;
          await store.putBlob(newKey, ext === 'png' ? 'image/png' : 'image/jpeg', await cover.arrayBuffer());
          if (coverKey && coverKey !== newKey) await store.deleteBlobs([coverKey]);
          coverKey = newKey;
        }

        await store.putBook({
          slug, title, author, epub_key: epubKey, cover_key: coverKey,
          created_at: existing && !existing.hidden ? existing.created_at : Date.now(),
          uploader: who.uid,
        });
        return json({ book: bookJson(await store.getBook(slug), origin) });
      }

      if (request.method === 'DELETE') {
        if (!who.owner) {
          const row = await store.getBook(slug);
          if (!row || row.hidden || row.uploader !== who.uid) return fail(403, 'You can only delete books you uploaded');
        }
        const removed = await store.removeBook(slug);
        if (removed) {
          const keys = [removed.epub_key, removed.cover_key].filter(Boolean);
          if (keys.length) await store.deleteBlobs(keys);
        }
        return json({ ok: true, hidden: !removed });
      }
    }

    if (parts[0] === 'audiobooks' && parts.length >= 2) {
      const slug = parts[1];
      if (!SLUG_RE.test(slug)) return fail(400, 'Bad slug');
      const existing = await store.getAudiobook(slug);
      const mayWrite = who.owner || !existing || existing.uploader === who.uid;
      const audioKey = 'audio/' + slug + '.m4b';

      // PUT /audiobooks/:slug/part/:n  raw bytes, at most 4 MiB, n = 0, 1, 2, ...
      if (parts[2] === 'part' && parts.length === 4 && request.method === 'PUT') {
        if (!mayWrite) return fail(403, 'That slug belongs to another upload');
        const n = Number(parts[3]);
        if (!Number.isInteger(n) || n < 0 || n * AUDIO_PART_BYTES >= MAX_AUDIO_BYTES) return fail(400, 'Bad part number');
        const buf = await request.arrayBuffer();
        if (buf.byteLength === 0 || buf.byteLength > AUDIO_PART_BYTES) return fail(400, 'Part must be 1 byte to 4 MiB');
        await store.putAudioPart(audioKey, n, buf);
        return json({ ok: true });
      }

      // PUT /audiobooks/:slug/cover  raw jpeg/png
      if (parts[2] === 'cover' && parts.length === 3 && request.method === 'PUT') {
        if (!existing) return fail(404, 'Finish the audiobook upload first');
        if (!mayWrite) return fail(403, 'That slug belongs to another upload');
        const type = /png/i.test(request.headers.get('Content-Type') || '') ? 'image/png' : 'image/jpeg';
        const buf = await request.arrayBuffer();
        if (buf.byteLength === 0 || buf.byteLength > MAX_COVER_BYTES) return fail(400, 'Cover must be 1 byte to 8 MiB');
        const coverKey = 'covers/audio-' + slug + (type === 'image/png' ? '.png' : '.jpg');
        await store.putBlob(coverKey, type, buf);
        if (existing.cover_key && existing.cover_key !== coverKey) await store.deleteBlobs([existing.cover_key]);
        await store.setAudiobookCover(slug, coverKey);
        return json({ audiobook: audiobookJson(await store.getAudiobook(slug), origin) });
      }

      // PUT /audiobooks/:slug  JSON { title, author, size, duration, chapters } once every part is up
      if (parts.length === 2 && request.method === 'PUT') {
        if (!mayWrite) return fail(403, 'That slug belongs to another upload');
        const body = await readJson(request);
        const title = String((body && body.title) || '').trim();
        const author = String((body && body.author) || '').trim();
        const size = body && body.size;
        if (!title || !author) return fail(400, 'title and author are required');
        if (!Number.isInteger(size) || size < 1 || size > MAX_AUDIO_BYTES) return fail(400, 'size must be the file size in bytes');
        const chapters = Array.isArray(body.chapters)
          ? body.chapters.slice(0, 2000).map((c) => ({ title: String(c.title || '').slice(0, 200), start: Number(c.start) || 0 }))
          : [];
        if (!(await store.finishAudio(audioKey, 'audio/mp4', size))) return fail(409, 'Uploaded parts do not add up to size');
        await store.putAudiobook({
          slug, title, author, duration: Number(body.duration) || 0, chapters: JSON.stringify(chapters),
          audio_key: audioKey, cover_key: null,
          created_at: existing ? existing.created_at : Date.now(), uploader: existing ? existing.uploader : who.uid,
        });
        return json({ audiobook: audiobookJson(await store.getAudiobook(slug), origin) });
      }

      if (parts.length === 2 && request.method === 'DELETE') {
        if (!existing) return fail(404, 'Not found');
        if (!who.owner && existing.uploader !== who.uid) return fail(403, 'You can only delete audiobooks you uploaded');
        const removed = await store.removeAudiobook(slug);
        await store.deleteBlobs([removed.audio_key, removed.cover_key].filter(Boolean));
        return json({ ok: true });
      }
    }

    return fail(404, 'Not found');
  },
};
