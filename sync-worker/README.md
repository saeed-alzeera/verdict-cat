# verdict-cat-sync

Cloudflare Worker that replaces the GitHub gist (progress / regions / snippets
sync) and the GitHub Contents API (book uploads), so nothing in the site
depends on a GitHub personal access token any more.

- **Sync state** — SQLite-backed Durable Object (`SyncStore`). Merged
  last-writer-wins per key on the server, so a stale device can't overwrite
  newer data.
- **Books** — epubs and covers are stored as 1 MiB chunks in the same
  Durable Object (so everything runs on Cloudflare's free plan; no R2 and no
  card needed). Uploads are capped at 25 MB. Reads and writes both need a
  valid key: books are private. The Pages login proxies `/files/*` with the
  session key so `<img>` and the epub reader work same-origin.
- **Auth** — `Authorization: Bearer <key>`. Two kinds of key:
  - the **owner key**, the `SYNC_KEY` Worker secret. Full access, and its data
    stays in the original namespaces; only this key can use Clyde, create
    invites and manage accounts.
  - a **per-user key** `vck_<uid>_<secret>`, generated at signup. It only reads
    and writes that user's own sync namespaces (stored as `u<uid>:<ns>`).
    Only `SHA-256(secret)` is stored for checking requests; the key itself is
    stored AES-GCM-encrypted under a key derived from the user's password, so
    logging in on a new device returns the same key.

## One-time setup

1. Make sure the `CLOUDFLARE_API_TOKEN` repo secret can edit **Workers
   Scripts** (this also covers Durable Objects).
2. Generate a key and set it as a Worker secret:

   ```sh
   openssl rand -hex 24                      # copy this value
   cd sync-worker && npx wrangler secret put SYNC_KEY
   ```

   (The secret can be set before or after the first deploy; run the workflow
   once from the Actions tab, or merge to `main`.)
3. On each device, open the hub → **Sync Key**, paste the key, save.
4. The old GitHub-gist fallback and "Import from old gist" were removed.

## Accounts

Signup is invite-only. Create an invite in `admin.html` (owner key), send the
code privately, and the person picks a username and password on the Library or
hub page. There is no email and no password reset: someone still signed in on a
device can change the password; otherwise a lost password means the account
cannot be signed into on a new device. Passwords are PBKDF2-SHA256 (100,000
iterations, the Workers maximum) with a per-user salt. Login is rate limited
(5 free failures per username and per IP, then exponential lockout up to
15 minutes) and signup is limited to 5 per hour per IP. Books are one shared
catalogue; users can delete only what they uploaded, the owner can delete any.
No storage quota. Existing data stays with the owner key; accounts start empty.

## API

| Method | Path | Auth | |
| --- | --- | --- | --- |
| GET | `/ping` | key | check a key |
| POST | `/auth/signup` | invite | `{username, password, invite}` -> `{key}` |
| POST | `/auth/login` | – | `{username, password}` -> `{key}` |
| GET | `/auth/me` | key | `{username, owner}` |
| POST | `/auth/password` | key | `{password}` set a new password |
| POST | `/auth/rotate` | key | `{password}` new key; old key stops working |
| DELETE | `/auth/account` | key | delete account and its sync data |
| GET/POST | `/admin/invites` | owner | list / create invite codes |
| DELETE | `/admin/invites/:code` | owner | revoke an unused invite |
| GET | `/admin/users` | owner | list accounts |
| POST | `/admin/users` | owner | `{username, password}` create an account without an invite (see `create-users.mjs`) |
| POST | `/admin/users/:name/(disable\|enable)` | owner | block / unblock an account |
| GET | `/sync/:ns` | key | all entries `{ key: { value, ts } }` |
| POST | `/sync/:ns` | key | `{ entries }` merged LWW; returns merged namespace |
| GET | `/progress?since=<rev>` | key | reading positions changed after `rev` (0 = all) -> `{now, rev, records}` |
| POST | `/progress` | key | `{records: [{slug, cfi, pct, at}]}`; newest `at` wins per book; returns the winning record for each slug |
| DELETE | `/progress/:slug` | key | forget one book's position |
| GET | `/books` | key | catalogue (includes `hidden` markers) |
| PUT | `/books/:slug` | key | multipart `title`, `author`, `epub`, optional `cover` |
| DELETE | `/books/:slug` | key | removes an upload; for a book baked into `library.html` records a hidden marker |
| GET | `/files/*` | key | epub / cover bytes |
| GET | `/audiobooks` | key | audiobook catalogue (title, author, duration, chapters, urls) |
| PUT | `/audiobooks/:slug/part/:n` | key | raw bytes, up to 4 MiB; part 0 clears any previous copy |
| PUT | `/audiobooks/:slug` | key | JSON `{title, author, size, duration, chapters}`; publishes once the parts add up to `size` |
| PUT | `/audiobooks/:slug/cover` | key | raw jpeg/png |
| DELETE | `/audiobooks/:slug` | key | owner, or the uploader |

`/files/audio/*` supports `Range` requests, so audiobooks stream and seek.

Namespaces in use: `regions`, `docs`.

## Reading progress

Handled by `/progress` and `progress.js`, not the generic `/sync/:ns` store.

- One row per (account, book): `cfi`, `pct`, `at`, and a `rev` from a per-account
  counter that only goes up. A client asks for "everything after the rev I last
  saw", so it cannot miss a change, and polling is cheap.
- `at` is the time of the page turn in **server time**: each response carries the
  server clock and the client keeps the offset, so a device with a wrong clock
  still orders its turns correctly. The server also clamps `at` to its own clock.
  Newest `at` wins; a retried request that changes nothing does not bump `rev`.
- The client writes every page turn synchronously to one localStorage entry and
  marks it unsent until the server confirms. Unsent records are retried with
  backoff, and again when the device comes online, the tab is shown, or (with
  `keepalive`) hidden or closed. The reader's Sync button shows how many are unsent.
- The first `/progress` call per account imports that account's old `progress`
  namespace once. Existing device-local positions (`epub-progress:*`) are moved
  into the new store on first load.


## Audiobooks

`audiobooks.html` plays `.m4b` files streamed from the same Durable Object
storage (up to 1.5 GiB each, stored as 1 MiB chunks, read back a few chunks at
a time). Add one from a machine with ffmpeg:

```sh
KEY=<sync key> node sync-worker/upload-audiobook.mjs path/to/book.m4b
```

Title, author, chapters, duration and embedded cover art come from the file.

## Clyde (send prompts to Claude Code)

`POST /clyde/run` with `{ "prompt": "...", "parent": "<run id, optional>" }` (owner key required) fires a
Claude Code routine, starting a new session, and returns `{ ok, id }`. The
prompt is wrapped with instructions to answer in plain-text Markdown and to
POST the final answer to `/clyde/result/:id` (authorised by a one-time per-run
secret in an `X-Clyde-Secret` header, or by the sync key). The page polls `GET /clyde/run/:id` (sync key) for
`{ status: running|done|timeout, result }`; runs time out after 10 minutes and
are pruned after 30 days. The routine's environment must be allowed to reach
`verdict-cat-sync.saeed-a-alzeera.workers.dev`. One-time setup:

1. At claude.ai/code/routines create a routine for this repo (prompt e.g.
   "Carry out the request that follows.") and add an **API** trigger; copy the
   routine id (`trig_...`) and the token (shown once).
2. `cd sync-worker && npx wrangler secret put CLYDE_ROUTINE_ID` and
   `npx wrangler secret put CLYDE_ROUTINE_TOKEN`.

A reply passes `parent`. Each run is still a fresh session, so the worker
prepends the previous prompts and answers in the thread (up to 5 turns, each
truncated) to the new task.

## Loading the original books

`books-manifest.json` lists the 20 books that used to live in `books/` in the
repo. To load them into the private store from a folder holding the original
files (`<dir>/*.epub` and `<dir>/covers/*`):

```sh
OWNER_KEY=<owner sync key> node sync-worker/upload-books.mjs /path/to/books
```

It is safe to re-run; each book is a PUT to `/books/:slug`.
