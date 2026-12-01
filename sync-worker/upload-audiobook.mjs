// Uploads an .m4b audiobook to the sync Worker's private storage so it shows up
// on audiobooks.html. Needs ffprobe/ffmpeg on PATH (chapters, duration, cover).
//
//   KEY=<sync key> node sync-worker/upload-audiobook.mjs <file.m4b> [--slug s] [--title t] [--author a]
//
// Title/author default to the file's tags. Re-running with the same slug
// replaces the book. WORKER_URL overrides the Worker address.
import { open, readFile, stat, mkdtemp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';

const WORKER = process.env.WORKER_URL || 'https://verdict-cat-sync.saeed-a-alzeera.workers.dev';
const key = process.env.KEY || process.env.OWNER_KEY;
const PART = 4 * 1024 * 1024;

const args = process.argv.slice(2);
const file = args.find((a, i) => !a.startsWith('--') && !(args[i - 1] || '').startsWith('--'));
const opt = (name) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : undefined; };
if (!key || !file) { console.error('Usage: KEY=... node upload-audiobook.mjs <file.m4b> [--slug s] [--title t] [--author a]'); process.exit(1); }

const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_chapters', '-of', 'json', file], { maxBuffer: 1 << 26 }).toString());
const tags = Object.fromEntries(Object.entries(probe.format.tags || {}).map(([k, v]) => [k.toLowerCase(), v]));
const title = opt('title') || tags.title || tags.album || basename(file).replace(/\.m4b$/i, '');
const author = opt('author') || tags.artist || tags.album_artist || 'Unknown';
const slug = opt('slug') || title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100);
const duration = parseFloat(probe.format.duration) || 0;
const chapters = (probe.chapters || []).map((c) => ({ title: (c.tags && c.tags.title) || '', start: Math.round(parseFloat(c.start_time) * 1000) / 1000 }));
const size = (await stat(file)).size;

const call = async (path, method, body, headers = {}) => {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(WORKER + path, { method, body, headers: { Authorization: 'Bearer ' + key, ...headers } });
      if (r.ok) return r.json();
      if (r.status < 500 || attempt >= 5) throw new Error(r.status + ' ' + (await r.text()));
    } catch (e) {
      if (/^\d{3} /.test(e.message) || attempt >= 5) throw e;
    }
    await new Promise((res) => setTimeout(res, 1000 * attempt));
  }
};

console.log(`${title} — ${author} (${slug}), ${(size / 1048576).toFixed(0)} MiB, ${chapters.length} chapters`);
const fh = await open(file, 'r');
const buf = Buffer.alloc(PART);
const parts = Math.ceil(size / PART);
for (let n = 0; n < parts; n++) {
  const { bytesRead } = await fh.read(buf, 0, PART, n * PART);
  await call(`/audiobooks/${slug}/part/${n}`, 'PUT', buf.subarray(0, bytesRead), { 'Content-Type': 'application/octet-stream' });
  process.stdout.write(`\r  part ${n + 1}/${parts}`);
}
await fh.close();
console.log();
await call(`/audiobooks/${slug}`, 'PUT', JSON.stringify({ title, author, size, duration, chapters }), { 'Content-Type': 'application/json' });
console.log('  published');

// Embedded cover art, if any.
const dir = await mkdtemp(join(tmpdir(), 'm4b-cover-'));
try {
  const out = join(dir, 'cover.jpg');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', file, '-an', '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=600:-2', out]);
  await call(`/audiobooks/${slug}/cover`, 'PUT', await readFile(out), { 'Content-Type': 'image/jpeg' });
  console.log('  cover uploaded');
} catch (e) {
  console.log('  no cover uploaded (' + (e.message || e).toString().split('\n')[0] + ')');
} finally {
  await rm(dir, { recursive: true, force: true });
}
