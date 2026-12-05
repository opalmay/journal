# journal

A private journal: a day-per-day record of text, tags, media and mood, with AI-written
titles and summaries — and a webhook so a wearable can file entries on its own.

- **Records** are timestamped entries holding text, tags and media. The timestamp
  defaults to now, and decides which day the record belongs to (in `JOURNAL_TZ`,
  not UTC).
- **Days** collect their records and carry their own tags, a 1–5 mood, and a note.
  A day does not end at midnight: it runs to `JOURNAL_DAY_START_HOUR` the next
  morning — see below.
- **Titles** for both are written by Claude in a background job; the app works
  fully without an API key, titles simply stay empty. Each AI feature has its
  own switch in Settings — see below.
- **The ring webhook** accepts the device's `multipart/form-data` POST and turns
  each delivery into a record, keeping the audio and flagging the source.

Theme: Catppuccin Macchiato.

## Layout

```
packages/shared   zod schemas, DTO types, and the timestamp → day-key rule
apps/api          Fastify + node:sqlite backend, media storage, AI worker
apps/web          React + Vite + Tailwind front end
data/             SQLite database and media files (gitignored)
```

## Running it

```bash
npm install
cp .env.example .env

# set a password, then paste the hash into AUTH_PASSWORD_HASH
npm run hash-password -- 'your password'

# fill in SESSION_SECRET and WEBHOOK_TOKEN too:
openssl rand -hex 32

npm run dev          # api on :3000, web on :5173 (proxying /api)
```

For production, `npm run build` then `npm start` — the API serves the built web
app and falls back to `index.html` so client-side routes survive a reload.

Set `ANTHROPIC_API_KEY` to turn on AI titles and summaries. Without it,
`/api/settings` reports `aiEnabled: false` and no jobs run.

## Paying for the AI

With a key set, **Settings → AI** has a switch per feature, all on to begin with:

| switch | what it costs |
|---|---|
| *entry titles* | one `AI_TITLE_MODEL` call per entry — the cheap one |
| *day summaries* | the day's title, summary and tags |
| *auto metrics* | mood, sleep and the rest, read out of the day's entries |

The last two share **one** `AI_DAY_MODEL` call per day, re-run after every edit,
with every entry of that day as input. So turning **both** of them off is what
stops that call being made at all — that is where the bill is. Turning only one
off shrinks what the model is asked to write but still sends the day's entries,
so it saves much less.

The `↻` buttons ignore the switches: with day summaries off, `↻ Summary` still
summarizes the day you are looking at, and with entry titles off an entry's `↻`
still titles it. Off means "stop doing this on its own", not "never".

Turning a switch back on does not go back over old entries — the next edit to a
day, or a tap of `↻`, brings it up to date.

## Where a day ends

Days run from `JOURNAL_DAY_START_HOUR` (default `4`, i.e. 04:00 in `JOURNAL_TZ`)
to the same hour the next morning. Something written at 01:30 is part of the day
you have been up for, not of the one that has just started, so it is filed under
the day before — which is also what the mood, sleep and energy in it describe.
Everything follows from that one rule: which day an entry lands on, what *Today*
and *Yesterday* mean, which day the trends and the calendar end on, and which day
the reminder asks about. `0` puts the boundary back at midnight.

Entries written before the setting changed keep the day they were filed under.
To move the small hours onto the day before and re-summarize the days on both
sides of each move:

```bash
npm run rehome-records             # lists what would move
npm run rehome-records -- --apply  # moves it
```

Values you set by hand are never touched; only entries change day, and the AI
title, summary and extracted metrics of the affected days are queued again —
subject to the switches above, so re-homing never buys work you turned off.

## Installing it as an app

The web app is a PWA: on a deployed instance (HTTPS is required — `localhost`
also counts) the browser offers *Install* / *Add to Home Screen*, and it then
launches without browser chrome, with its own icon and the Macchiato base
colour as the system theme.

The service worker caches **the app shell and static assets only**. Nothing
under `/api` is ever stored. That is a deliberate trade: `CacheStorage`
outlives a logged-out session, so caching entries would leave a readable copy
of the journal on any device it was opened on. Offline therefore gives you the
app, not your data.

Icons are generated from code rather than committed as opaque binaries:

```bash
node scripts/generate-icons.mjs
```

## Daily reminders

Settings → Reminders sends a daily nudge through [ntfy](https://ntfy.sh), and
skips it on days you have already written something. Setup is in the app:

1. **Subscribe in ntfy** opens the ntfy app on the journal's topic. The server
   generates the topic on first use, with 128 random bits, and stores it in
   the database. On a desktop, **Open in browser** shows the same topic in
   ntfy's web client.
2. **Send test**, then confirm it arrived. That turns the reminder on. ntfy
   doesn't report subscribers, so the server can't check for you.
3. Pick the time. It is read in `JOURNAL_TZ`. Tapping a notification opens
   the journal at the address you set it up from.

The topic works like a password: anyone holding it can read the notifications.
That is why they never contain journal text. **New topic** replaces it and
turns reminders off until you subscribe again. `NTFY_URL` and `NTFY_TOKEN`
point at a self-hosted or access-controlled ntfy server instead of ntfy.sh.

## The ring webhook

`POST /api/webhooks/ring`, `multipart/form-data`, authenticated with the shared
secret in an `X-Webhook-Token` header or a `?token=` query parameter:

| field | notes |
|---|---|
| `audio` | `audio/mp4`, optional — only sent when the device is set to *audio* or *both* |
| `transcription` | the text of the recording |
| `recordedAt` | epoch milliseconds; becomes the record's timestamp |
| `client` | `"ring"`; stored on the record alongside `source: "ring"` |

```bash
curl -X POST https://your-host/api/webhooks/ring \
  -H "X-Webhook-Token: $WEBHOOK_TOKEN" \
  -F "audio=@recording.m4a;type=audio/mp4" \
  -F "transcription=walked by the river, felt good" \
  -F "recordedAt=$(date +%s000)" \
  -F "client=ring"
```

Deliveries are deduplicated on `sha256(recordedAt + transcription)`, so a device
that retries gets `200 {"deduped": true}` rather than a second record.

## MCP (claude.ai and other clients)

`POST /mcp` is a read-only MCP server (Streamable HTTP, stateless) with three tools:

| tool | returns |
|---|---|
| `get_entries(from, to)` | each day's title, summary, note, mood, energy, sleep and tags, with its entries (≤ 92 days) |
| `get_daily_series(from, to, fields)` | one number per date per field, `null` where nothing was recorded (≤ 366 days) |
| `search_entries(query, limit?)` | entries matching keywords; `#tag` (or a tag's exact name) also finds tagged days |

It is guarded by OAuth, not by the webhook token: that one can only add entries,
and lives in the ring's settings. To connect claude.ai, add a custom connector
with the URL `https://your-host/mcp`. Claude registers itself, you sign in with
the journal password and approve it, and it gets its own tokens (an hour each,
refreshed for up to 90 days). Settings lists connected apps with a *revoke* link.

## Deploying to Fly.io

One Machine, one volume, one region — SQLite and the media directory need a
single writer, so the app does not scale horizontally.

```bash
# once
curl -L https://fly.io/install.sh | sh
fly auth login

# edit fly.toml first: `app` must be globally unique, `primary_region`
# should be near you, and JOURNAL_TZ should be your timezone
fly launch --no-deploy --copy-config

# the journal's data lives here and nowhere else
fly volumes create journal_data --size 3 --region fra

fly secrets set \
  SESSION_SECRET="$(openssl rand -hex 32)" \
  WEBHOOK_TOKEN="$(openssl rand -hex 32)" \
  AUTH_PASSWORD_HASH="$(npm run --silent hash-password -- 'your password')" \
  ANTHROPIC_API_KEY="sk-ant-..."

npm run deploy
```

`fly secrets set` triggers a redeploy on its own, so the first deploy may
report there is nothing to do. Read the webhook URL off the Settings page once
you can log in, and point the ring at it.

**Deploy with `npm run deploy`**, not `fly deploy` — it is the same command with
the current commit and the build time passed in as build args, and `/api/health`
reports them back, so you can tell what is actually running:

```bash
curl -s https://your-host/api/health
# {"ok":true,"commit":"0e0c339","builtAt":"2026-11-07T09:12:03Z"}
```

A `-dirty` suffix on the commit means that deploy was built from a working tree
that did not match it. Plain `fly deploy` still works, the commit just reads
`null` afterwards. The endpoint is public, so it carries those three fields and
nothing else.

**The volume is the whole journal.** Every deploy replaces the container
filesystem; anything outside `/data` is gone. Verify it survives a deploy
before you trust it with real entries.

Useful afterwards:

```bash
fly logs                          # includes the AI worker's failures
fly ssh console -C "ls /data/media"
fly volumes snapshots list <vol_id>  # id from `fly volumes list`, not the name
fly scale memory 1024             # if 512MB turns out to be tight
```

**Scale-to-zero** halves the bill but costs you two things: a cold start on the
first ring delivery after an idle period, and day summaries that slip past
their five-minute debounce until something else wakes the Machine (they are
queued in SQLite, so they run late rather than being lost). To enable it, set
`auto_stop_machines = "stop"` and `min_machines_running = 0`.

**Backups.** Fly snapshots volumes daily, keeping 5 days by default. Raise it
to the 60-day maximum; snapshots are incremental, so a journal this size stays
inside the free snapshot storage:

```bash
fly volumes update <vol_id> --snapshot-retention 60
```

Snapshots live in the same Fly account as the app. For a copy outside it, pull
the database and media down yourself. The runtime image has no `sqlite3` CLI,
so the copy goes through `node:sqlite`; `VACUUM INTO` stays consistent while
the app keeps writing:

```bash
fly ssh console
# on the Machine:
node -e "new (require('node:sqlite').DatabaseSync)('/data/journal.db').exec(\"VACUUM INTO '/data/backup.db'\")"
tar czf /data/media.tgz -C /data media
exit

fly sftp get /data/backup.db ./journal-$(date +%F).db
fly sftp get /data/media.tgz ./media-$(date +%F).tgz
fly ssh console -C "rm /data/backup.db /data/media.tgz"
```

## Tests

```bash
npm test
```

Covers day-key derivation across DST, local midnight and the day boundary, the webhook contract
(audio, no audio, replay, bad token), record and day CRUD, byte-range media
serving, the AI job queue's debouncing, retries and backoff, what each AI
switch stops being asked for, and when daily
reminders fire, skip and retry, and the MCP endpoint: its OAuth flow (PKCE,
single-use codes, refresh rotation, revoking) and each tool.
