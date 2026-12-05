# Self-hosting Papyr

Papyr runs without any account or cloud service. A self-hosted install is
one container. It serves the web app and runs the **relay**, which carries
end-to-end encrypted edits between people working on the same document.
Desktop users can also point the app at any relay, including one you run.

Tracking issues: #92, #99, #112.

A self-hosted install contacts nobody but itself. The fonts and icons ship
with the app. The only other server a page talks to is a local AI server, if
you configure one. The end-to-end run checks this on every request.

## Quick start

From a clone:

```bash
docker compose up -d
# open http://localhost:8787
```

Each tagged release also publishes a ready-made image for amd64 and arm64
(`ghcr.io/jandexter/papyr`), so no clone or account is needed.

```bash
docker run -d --name papyr -p 8787:8787 -v papyr-data:/data --restart unless-stopped ghcr.io/jandexter/papyr:0.2.0-beta.1
```

Each release is tagged with its version. Stable releases also get
`<major>.<minor>` and `latest`. The README has a complete Compose setup for
the image with HTTPS.

That is enough to try it on one machine. Browsers only allow the
cryptography that secure links need on HTTPS pages or on `localhost`. To
use it from other machines, put it behind HTTPS:

```bash
DOMAIN=papyr.example.org docker compose --profile https up -d
# open https://papyr.example.org
```

The `https` profile adds [Caddy](https://caddyserver.com) with
`deploy/Caddyfile`. It gets and renews a Let's Encrypt certificate, sends
HSTS, compresses responses, and passes WebSocket upgrades through. `DOMAIN`
must resolve to the machine, and ports 80 and 443 must be reachable.
`DOMAIN=localhost` uses Caddy's own local CA, which is how the end-to-end
run tests HTTPS.

Any other reverse proxy works too. It must forward WebSocket upgrades on
`/rooms/…`. It should send HSTS and compress responses, because the relay
does neither itself. Leave the relay's own security headers in place, and
refuse `/metrics` (see [Monitoring](#monitoring)).

Without Docker (Rust + Node 20+ for the web build):

```bash
npm ci && VITE_SELF_HOSTED=1 VITE_RELAY_URL=same-origin npm run build
cargo build --release --bin papyr-relay
STATIC_DIR=dist DATA_DIR=./relay-data ./target/release/papyr-relay
```

The relay on its own, for desktop users only, needs no web build:
`cargo run --release --bin papyr-relay`.

## Sharing a document

In the LaTeX editor, choose **Secure link**, check the relay address, and
choose **Start sharing**. You are now the owner of a member-access room
(#107). To add someone:

1. Under **Invite someone**, type who it is for, choose **Can edit** or
   **Can view**, optionally an expiry, and choose **Create invite**.
2. Send the invite link to that person privately. It works once: the first
   device to open it gets the access.
3. They open it, choose **Open document**, and appear under **People with
   access** with the name you gave them and their role. They also see their
   role in their own **Secure link** dialog.

Each person has a key of their own, made on their device when they open the
invite. You can **Remove** a member at any time (see below). An invite that
has not been used yet can be cancelled the same way.

**Older links.** Rooms shared before this (`e1.` edit and `v1.` view links)
keep working as they did, and the dialog labels them "legacy". They have no
member list: anyone holding a legacy link has its access, and the only
remedy is to move the room. A legacy room can be moved to member access
with **Switch to member access…**: the document moves to a new room, the old
links keep showing the document as it is at that moment but no later edits,
and you invite the people who should keep access.

The desktop app has no web address, so invite links point at the relay.
Anyone can also paste a link into **Secure link → Join with a link**.

## How it is secured

A member room has an **owner**, and the owner's Ed25519 key is the room's
identity: the room id is `SHA-256("papyr-room-v2" || ownerPublicKey)`, and
the relay checks that a client's key matches the room it asks for. The
owner's key never leaves the owner's device. Each member has their own
Ed25519 signing key and X25519 key, generated locally when they open an
invite.

**The member list.** The owner signs a list of `{ member key, role, label }`
(role is `editor` or `viewer`; the label is the name the owner gave the
person), the open invites, and the current key epoch. Every list has a
`version` that only goes up. The relay keeps the highest version it has seen
and refuses a lower one, so a recorded list cannot be replayed to bring a
removed member back. Peers verify the owner's signature and refuse an older
list than one they have already seen, so a hostile relay cannot roll the
list back for them either.

**Admission.** At connect the relay sends a random challenge. The client
answers by signing it with its member key. The relay lets in only the
owner, a listed member, or someone who presents a listed, unexpired,
unused invite together with that invite key's signature over their member
key. That last path is how an invitee is admitted while the owner is
offline; the owner's client moves them into the signed list the next time
it is online. A connection that does not answer within 10 seconds is
closed.

**Writes.** The relay stores a document frame only if the connection's own
key signed it, that key belongs to an editor (or the owner), and the frame
is for the current key epoch. A viewer therefore cannot write, and one
member cannot replay another's signed frames as their own. Peers check the
same signatures and the list themselves, so view-only holds because of the
keys, not because a server says so.

**Removing a member.** The owner publishes a new list version without them.
The relay closes their open connections at once and refuses them when they
reconnect, with their key or with their old invite. The owner's client also
starts a new **key epoch**. Content keys are random, one per epoch, and
travel inside the signed list, wrapped separately for each remaining
member (X25519 and HKDF, with a fresh ephemeral key), for the owner, and
for open invites. Everyone left receives the new key; the removed member
does not. Frames carry their epoch, so the relay refuses a write under an
old key.

*What a removed member keeps.* Their local copy of the document, and every
key up to the epoch they were removed in, which opens everything written
before that. Removal does not take that back, and nothing can. It stops
them receiving or reading what is written afterwards. An editor's earlier
edits stay valid in the document history.

**Presence.** Cursors and names are encrypted and signed with the sender's
member key. Peers drop presence signed by a key that is not in the list,
and an awareness client id belongs to the first member who used it. The
name shown for a member is the label the owner gave them, not one they
choose, so nobody can show up as someone else.

**Padding.** Before encryption every payload is padded to a size bucket
(256 bytes, then powers of two up to 64 KiB, then multiples of 64 KiB), so
the relay cannot tell a keystroke from a short paragraph, only roughly how
much was sent.

Everything else from before still holds:

- Every edit is encrypted with the content key before it leaves the device.
  The relay stores and forwards ciphertext only.
- The relay cannot merge encrypted edits. Instead, an editor periodically
  uploads a signed snapshot, and the relay replaces the old log with it. A
  snapshot names the log position it covers. The relay refuses one that is
  older than the room's current state, so a recorded snapshot cannot be
  replayed later to roll the document back.
- Desktop compiles run `pdflatex -no-shell-escape`. A file written by a
  collaborator cannot make your machine run programs.
- The keys are in the page, so the page is locked down. The relay serves
  the app with a Content Security Policy that runs only its own scripts
  (plus WebAssembly), loads no third-party styles or fonts, and forbids
  framing (`frame-ancestors 'none'`). It also sends `nosniff`,
  `no-referrer`, COOP and a Permissions-Policy. `connect-src` stays open to
  any `ws:`/`http(s):` host, because the relay and the local AI server are
  addresses you type in.

### Legacy links

Rooms made with `e1.` and `v1.` links (#92) work as before: the link is the
key. Its part after `#` holds the keys, and browsers never send that part to
a server.

| | Edit link | View link |
|---|---|---|
| Content key (AES-256-GCM) | yes | yes |
| Signing key (Ed25519, private) | yes | no |
| Public key | derived | yes |

The relay stores edits only from a connection that proves it holds the
signing key. While a room has no member list, only these rules apply, and
their limits are real: anyone with a link has its access, a link cannot be
revoked (you can only move the room to member access, which leaves the old links behind), and cursors and names in
legacy rooms are encrypted but not signed, so any link holder can show a
cursor under any name. Legacy rooms are not padded. Move to member access
if you need any of these.

### What it does not protect against

Read this before sharing anything sensitive.

- **A removed member keeps what they already had**: their copy of the
  document, and the keys for everything written up to their removal.
  Removal protects what is written afterwards. If they copied the text,
  they can share it, as with any document you have shown someone.
- **An invite is a bearer secret until it is used.** Whoever opens it first
  gets the access, so send it privately. Once opened it is useless to
  anyone else, and you can see who took it.
- **The owner's device is the root of trust.** Whoever holds the owner key
  (kept in the app's local storage) controls the list. If it is lost, the
  room cannot be administered; start a new one.
- **An editor can damage the document** with legitimate edits, just as in
  any shared editor. Keep backups. Your local files are a copy.
- **The relay sees metadata**: room ids, member keys, IP addresses,
  connection times, who is a member and their role, and the size of edits
  to the nearest bucket and their timing. It cannot see text, file names or
  the project name. A hostile relay can withhold or delay edits, or serve
  an older state. It cannot forge or alter edits, and it cannot get a frame
  or list accepted from a key the owner did not list.
- **Device storage holds the keys.** The keys for your shared projects are
  kept in the app's local storage, next to the documents themselves.
- **How much a browser keeps.** The web app stores LaTeX projects in
  IndexedDB and copies a joined project up to a share of the browser's free
  storage (at least 50 MB when that much is free, at most 256 MB and 1000
  files). Larger projects are not truncated silently: the editor names the
  files it did not keep, and they stay in the shared project. The app asks
  for persistent storage; a browser that declines may evict the data under
  disk pressure. The desktop app writes to disk and keeps up to 64 MB and
  2000 files.
- PDFs, the library and notes are not shared this way. Only LaTeX projects
  are.

## Relay configuration

Environment variables for `papyr-relay`:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` / `HOST` | `8787` / `0.0.0.0` | Listen address. |
| `DATA_DIR` | `./relay-data` | Where room logs are stored (ciphertext). |
| `STATIC_DIR` | *(empty)* | Serve the web build from here. Empty means relay only. |
| `RELAY_ACCESS_TOKEN` | *(empty)* | Require `?t=<token>`. Then use `wss://host/?t=<token>` as the relay address. It is then part of every link. |
| `ALLOWED_ORIGINS` | *(any)* | Comma-separated `Origin`s allowed to connect. |
| `MAX_ROOM_BYTES` | 128 MiB | Per-document storage cap. |
| `MAX_TOTAL_BYTES` | 4 GiB | Cap across all rooms. |
| `MAX_UPDATE_BYTES` / `MAX_SNAPSHOT_BYTES` | 1 MiB / 16 MiB | Per-frame caps. |
| `MAX_PEERS_PER_ROOM` / `MAX_CONNECTIONS` | 64 / 1000 | Connection caps. Connections still being set up count too. |
| `MAX_CONNECTIONS_PER_IP` | 32 | Open and pending connections per client address; more get `429`. `0` turns the cap off. |
| `TRUST_PROXY` | *(off)* | Set to `1` only behind a reverse proxy that appends the client address to `X-Forwarded-For` (the bundled Caddy does; in nginx, `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for`). The relay then takes the right-most entry as the client address. Off, it uses the socket address and ignores the header, which a client can write itself. Behind a proxy with it off, every client shares the proxy's address and so one per-IP cap. |
| `MESSAGES_PER_SECOND` | 60 | Per-connection rate limit. |
| `METRICS_TOKEN` | *(empty)* | Turns on `GET /metrics`, which then needs `Authorization: Bearer <token>`. At least 16 characters. See [Monitoring](#monitoring). |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` or `silent`. See [Logs](#logs). |
| `LOG_CLIENT_IP` | *(off)* | `1` adds the client address to logged upgrade rejects. |

A peer that stops reading is not buffered for without limit: the relay
hands it frames only while its socket keeps up, and drops a connection
that makes no progress for 30 seconds. The client reconnects and catches up.

A public relay lets anyone create rooms, up to the storage caps. Set
`RELAY_ACCESS_TOKEN` to keep a relay to your own group.

Web build variables: `VITE_SELF_HOSTED=1` removes the Google sign-in gate and
the account features. `VITE_RELAY_URL` sets the default relay
(`same-origin` means the server the page came from). `VITE_APP_URL`
overrides the base of the links this install hands out.

## Running it

### What is stored

The relay keeps nothing but ciphertext, in `DATA_DIR` (`/data` in the
container, the `papyr-data` volume in Compose). Each shared document has a
`<room>.log` (its encrypted edits) and, once an editor has compacted it, a
`<room>.snap`. There is no database and no account data. The relay copy is
a convenience: every collaborator holds the full document, and an editor
who rejoins an empty relay uploads it again.

### Monitoring

`GET /healthz` answers `ok` whenever the relay is up. The image's
`HEALTHCHECK` uses it, so `docker compose ps` shows `healthy`.

`GET /metrics` serves Prometheus metrics (#112). It is **off** unless
`METRICS_TOKEN` is set. Then every request needs
`Authorization: Bearer <METRICS_TOKEN>`. Without the token the answer is
`401`. With no `METRICS_TOKEN` it is `404`, like any unknown path. The token
must be at least 16 characters (`openssl rand -hex 24`). There is only this
one scheme. A loopback-only mode would not help in a container: Docker's
port forwarding and Caddy both connect from non-loopback addresses.

Scrape it from the machine (`127.0.0.1:8787`) or from the Compose network
(`papyr:8787`), never through the public site. The bundled
`deploy/Caddyfile` answers `/metrics` with `404` even when the token is
right, so a leaked token alone does not expose it. If you use your own
Caddyfile, add the same line before `reverse_proxy`:

```caddyfile
	respond /metrics* 404
```

In nginx, add `location /metrics { return 404; }`.

```bash
curl -s -H "Authorization: Bearer $METRICS_TOKEN" http://127.0.0.1:8787/metrics
```

```yaml
# prometheus.yml, with Prometheus on the same Compose network
scrape_configs:
  - job_name: papyr
    static_configs: [{ targets: ["papyr:8787"] }]
    authorization: { credentials_file: /etc/prometheus/papyr-metrics-token }
```

| Metric | Type | Meaning |
|---|---|---|
| `papyr_relay_open_connections` | gauge | Open WebSocket connections. |
| `papyr_relay_pending_upgrades` | gauge | Connections past the first checks, not yet open. |
| `papyr_relay_max_connections` | gauge | `MAX_CONNECTIONS`, for ratios. |
| `papyr_relay_loaded_rooms` | gauge | Documents held in memory (with at least one peer). |
| `papyr_relay_rooms_on_disk` | gauge | Documents with files in `DATA_DIR`. Read at scrape time. |
| `papyr_relay_stored_bytes` | gauge | Bytes of room files, as counted against `MAX_TOTAL_BYTES`. |
| `papyr_relay_max_total_bytes` | gauge | `MAX_TOTAL_BYTES`. |
| `papyr_relay_frames_received_total{kind}` | counter | Frames from clients: `update`, `snapshot`, `awareness`, `proof`, `other`. |
| `papyr_relay_frames_rejected_total{reason}` | counter | Frames refused: `malformed`, `bad_signature`, `too_large`, `room_full`, `stale_snapshot`, `rate_limited`, `not_editor`. |
| `papyr_relay_bytes_received_total` / `papyr_relay_bytes_sent_total` | counter | WebSocket payload bytes in and out. |
| `papyr_relay_connections_accepted_total` | counter | WebSocket connections opened. |
| `papyr_relay_connections_terminated_total{cause}` | counter | Connections the relay dropped: `stall` (no progress for 30 s), `backlog` (send queue over its cap), `heartbeat` (no pong). |
| `papyr_relay_upgrade_rejects_total{status}` | counter | Refused connections by HTTP status: `401` bad token, `403` origin or key, `404` bad path, `429` per-IP cap, `503` connection or room cap. |
| `papyr_relay_process_resident_memory_bytes` | gauge | RSS of the relay process (Linux `/proc/self/statm`). |
| `papyr_relay_uptime_seconds` | gauge | Seconds since start. |

No metric is labelled by room, address or token, so the number of series
stays fixed whatever clients send.

Suggested alerts:

| Alert | Rule (PromQL) |
|---|---|
| Relay down | `/healthz` failing for 2 minutes (blackbox probe), or `up{job="papyr"} == 0`. |
| Memory near the container limit | `papyr_relay_process_resident_memory_bytes > 0.8 * 1073741824` for 10 m (the Compose file sets `mem_limit: 1g`). |
| Storage near the cap | `papyr_relay_stored_bytes / papyr_relay_max_total_bytes > 0.8`. Past the cap, edits are refused with `room_full`. Also watch the host disk itself. |
| Rejects spike | `sum(rate(papyr_relay_frames_rejected_total[5m])) > 1` or `sum(rate(papyr_relay_upgrade_rejects_total[5m])) > 1`. A burst of `401`s is someone guessing the token. `429`/`503` means a cap is being hit. |
| Peers being dropped | `rate(papyr_relay_connections_terminated_total{cause=~"stall|backlog"}[15m]) > 0.1`. |

### Logs

The relay writes one JSON object per line to stdout, so
`docker compose logs papyr` (or journald, Loki, …) can filter them:

```json
{"time":"2026-11-23T10:48:08.374Z","level":"info","msg":"relay listening","event":"start","config":{"port":8787,"accessTokenRequired":true,"metricsEnabled":true,…}}
{"time":"…","level":"info","msg":"upgrade rejected","event":"upgrade_rejected","status":401,"reason":"bad_token","room":"3f9a0c1e"}
```

Every line has `time`, `level`, `msg` and `event`. The events are `start`
(with a summary of the configuration), `stop`, `upgrade_rejected`
(`status`, `reason`), `upgrade_error`, `frame_error`, `metrics_error`,
`room_log_dropped`, `config_error` and `fatal`. With `LOG_LEVEL=debug`,
`connection_open` and `connection_close` are logged too. `LOG_LEVEL` is
`debug`, `info` (the default), `warn`, `error` or `silent`.

Logs never contain the access token, the metrics token, keys, document
contents or full room ids. The start line says whether a token is set,
not what it is. A room appears as `room`: 8 hex characters of a SHA-256 of
its id. That is enough to tell rooms apart, and gives no way back to the
room or its link. As a second guard, each line is scrubbed of both tokens
and of anything shaped like a room id or key. Client addresses are logged,
in `upgrade_rejected` only, when you set `LOG_CLIENT_IP=1`. They are
personal data in many places, so they are off by default.

Docker keeps container logs until the container is removed. To cap them,
add to the service in `docker-compose.yml`:

```yaml
    logging:
      driver: json-file
      options: { max-size: "10m", max-file: "5" }
```

### Backups

The `backup` profile adds a service that snapshots the `papyr-data` volume
on a schedule. Each snapshot is a timestamped `papyr-data-<UTC time>.tar.gz`
in `BACKUP_DIR`, and only the newest `BACKUP_KEEP` are kept:

```bash
mkdir -p backups
docker compose --profile backup up -d
docker compose logs backup        # {"event":"backup_written","file":"papyr-data-20261123T104844Z.tar.gz","files":8,…}
```

| Variable | Default | Meaning |
|---|---|---|
| `BACKUP_DIR` | `./backups` | Host directory for the archives. Copy it off the machine as well; a backup on the same disk does not survive the disk. |
| `BACKUP_INTERVAL_SECONDS` | `21600` (6 h) | Time between snapshots. One is taken at start. |
| `BACKUP_KEEP` | `28` (7 days at 6 h) | How many archives to keep. |
| `BACKUP_UID` / `BACKUP_GID` | `1000` | The user the service runs as. It must be able to read the room files (the relay runs as uid 1000) and write `BACKUP_DIR`. On Linux, `chown 1000:1000 backups`, or set these to the directory's owner if that user can still read the volume. |

The service runs `deploy/backup.sh` in a pinned Alpine image. It mounts the
volume read-only, has no network, no Linux capabilities and a 256 MB
memory cap. An interrupted archive stays a hidden `.partial` file. It is
never taken for a complete backup and never counts toward `BACKUP_KEEP`.

Snapshots are taken while the relay runs, and that is safe:

- Snapshot files, and logs rewritten by compaction, are replaced
  atomically (write a temporary file, then rename). An archive holds the
  old file or the new one, never part of each. Temporary files are skipped.
- Otherwise logs only grow at the end. An archive holds a log as it was
  when it was read. An edit appended at that moment can be cut off; the
  relay drops a torn last record when it loads the room, just as after a
  crash. That edit is missing from the backup, which is not corrupt.
- Each room's log is archived before its snapshot. Compaction writes the
  snapshot first, so the only possible mix is an older log with a newer
  snapshot, and loading skips the entries the snapshot covers.

So a backup is each room as it was at some moment during the run, not one
instant across all rooms. Rooms are independent, so that is enough.

A backup is only as private as the links. Anyone with a backup and a link
can read that document, just as they could from the live relay.

Without the profile, a one-off copy works too, even though the image has no
shell: `docker compose cp papyr:/data ./papyr-backup-$(date +%F)`.

### Restoring a backup

A restore replaces everything in the volume with one archive. Stop the
relay first, so it is not holding room logs open:

```bash
docker compose stop papyr
BACKUP_FILE=papyr-data-20261123T105000Z.tar.gz docker compose --profile restore run --rm restore
docker compose start papyr
```

The `restore` service checks that the archive reads in full before it
deletes anything, then extracts it as uid 1000. On a new server, run
`docker compose up -d papyr` once first. The volume is then created with
the relay as its owner. Then stop it and restore. Into a volume that does
not exist yet, the restore refuses and says so: Docker would create the
volume owned by root, and the relay could not write to it.

Check the result with `curl -s -H "Authorization: Bearer $METRICS_TOKEN"
http://127.0.0.1:8787/metrics | grep rooms_on_disk`, and by opening a
document.

After a restore the relay's copy of each document is as old as the
backup. Collaborators keep their own full copy. An editor who opens a
document the relay has lost entirely uploads it again. A document that is
only older on the relay gets every new edit. Late joiners, though, see the
edits made between the backup and the restore only once an editor who has
them compacts the document. The app does that on its own after about 400
edits.

Tested with Docker Desktop: 8 documents were written, the volume was
backed up while the relay ran and then deleted, and after the restore
`rooms_on_disk` was 8 and all 8 documents opened with their text.

### Upgrades and rollbacks

Pin a version and keep the previous one, so a bad upgrade is one command
to undo:

- **Published image:** set the tag in `docker-compose.yml`, or with
  `PAPYR_IMAGE=ghcr.io/jandexter/papyr:<version>` in `.env`. Use an exact
  version, not `latest`. To upgrade, change it, then
  `docker compose pull && docker compose up -d`. To roll back, set the
  previous version again and `docker compose up -d`.
- **From a clone:** tag what runs before rebuilding, then upgrade:

  ```bash
  docker tag papyr-selfhost papyr-selfhost:previous
  git pull && docker compose up -d --build
  # roll back:
  PAPYR_IMAGE=papyr-selfhost:previous docker compose up -d
  ```

Take a backup before an upgrade (`docker compose --profile backup run --rm
backup once`). `/data` is kept across upgrades either way.

**Data compatibility.** The room files (`<room>.log`, `<room>.snap`) have
not changed format since the relay was introduced, so rolling back to any
earlier image reads the same volume. The image runs as uid 1000, as it
always has, so files written by one version stay writable by the other.
If a release ever changes the format or the user, its release notes will
say so and say whether a rollback needs the backup you took.

Open pages reconnect on their own and catch up. Pages loaded before the
upgrade keep running the old app until they are reloaded. The wire format
is versioned (`ver=1` in every frame) for that reason.

### Moving to another server

Copy `/data` as in a backup, start the new server with it, and point the
domain at it. Links contain the relay address. If the address stays the
same, every existing link keeps working. If it changes, collaborators can
paste their link into **Join with a link** and correct the relay address,
or the owner can send new invites from a member-access room.

### Capacity

`npm run test:relay-load` runs the real client (encrypted, signed, batched)
against a relay. Two figures for the Docker image on a desktop machine:

- **80 editors** in 20 documents, each typing 5 characters a second for
  30 s: median **144 ms** from keystroke to the other editors' screens, p95
  175 ms, p99 200 ms, about 45 MB of memory. Every keystroke arrived.
- **200 editors** in 50 documents, each typing 10 characters a second
  without pause, 2,000 edits a second in all (the clients ran in two
  processes): every keystroke arrived, median about 0.18 s, p95 under 2 s.
  The relay used about 1.3 CPU cores and under 100 MB.

Most of the median is the client's deliberate 80 ms batching. Point the
test at your own install to measure it:
`PAPYR_LOAD_RELAY=wss://papyr.example.org ROOMS=20 PEERS=4 npm run test:relay-load`.

### Production checklist

Before you hand out links to an install other people rely on:

- [ ] **HTTPS.** `DOMAIN=… docker compose --profile https up -d`, or your
      own proxy with HSTS. Port 8787 stays on loopback, as in the Compose
      file.
- [ ] **Access token.** `RELAY_ACCESS_TOKEN=$(openssl rand -hex 16)` in
      `.env`, so only your group can store documents.
- [ ] **Backups.** `docker compose --profile backup up -d`, with
      `BACKUP_DIR` also copied off the machine. Do one test restore on a
      spare machine.
- [ ] **Monitoring.** Set `METRICS_TOKEN` and scrape over loopback or the
      Compose network. Set alerts for relay down, memory, storage and
      rejects ([Monitoring](#monitoring)). Check that `/metrics` returns
      404 at your public address.
- [ ] **Updates.** Pin an exact image version, keep the previous one, and
      watch the releases for security fixes
      ([Upgrades and rollbacks](#upgrades-and-rollbacks)).
- [ ] **Resource limits.** `mem_limit` (1 GB by default) fits your largest
      open documents. `MAX_TOTAL_BYTES` is below the free disk. Container
      logs are capped ([Logs](#logs)).
- [ ] **Hardening kept.** `read_only`, `cap_drop: [ALL]` and
      `no-new-privileges` stay in your Compose file. Keep `TRUST_PROXY=1`
      only while nothing but your proxy can reach 8787.

## Compiling LaTeX in the browser

The web app compiles LaTeX itself, with pdfTeX running in a Web Worker in the
visitor's browser (#35). Your server provides the files; nobody else is
contacted, and the self-hosted end-to-end run checks that. The details,
measurements and limits are in [browser-latex.md](browser-latex.md).

**What the image contains.** A Dockerfile stage downloads TeX Live 2025
packages from a frozen archive mirror, checks every file against the
SHA-256 sums in `scripts/texlive/texlive-lock.json`, builds the LaTeX format
with the engine itself, and puts the result in `/texlive/`:

| Part | Size |
|---|---|
| Engine (`engine/swiftlatexpdftex.wasm` + script) | 1.9 MB (0.7 MB gzip) |
| LaTeX format (`pdftex/swiftlatexpdftex.fmt`) | 13.9 MB (3.1 MB gzip) |
| TeX tree: 232 packages, 8,184 files, flat in `pdftex/` | about 150 MiB on disk |
| Added to the image | about 170 MB |

A browser downloads only what it uses: the engine and format on its first
compile (about 3.8 MB over the wire, the server gzips them), then the few
dozen TeX files the document needs (0.7 MB for an article with amsmath,
graphicx, hyperref and BibTeX). A repeat visit downloads almost nothing.

**Offline caching.** The format and every TeX file the engine fetched are
stored in the browser's IndexedDB, keyed by the tree's version
(`manifest.json`). A later session starts the engine from that cache, and a
document that compiled once compiles again with the server unreachable. The
page itself still has to load, so this is not an offline app.

**TeX files.** `node scripts/fetch-texlive.mjs --update-lock` re-resolves the
package list from the pinned TeX Live database; edit `ROOTS` in
`scripts/fetch-texlive.mjs` to add a package, then rebuild. The result is a
flat directory, so any file TeX looks up by name is served from
`/texlive/pdftex/<name>`, and `index.json` is the list of names. To add one
file without a rebuild, copy it into that directory and add its name to
`index.json`; it is picked up on the next cold start. Browsers that compiled
before keep the old tree until `manifest.json`'s version changes, which
happens on a rebuild but not when files are copied in.

**Licences and source.** The engine is AGPL-3.0 object code built from
SwiftLaTeX, with pdfTeX under the GPL, so the image offers its source:
`/source/swiftlatex-v20022022-source.tar.gz` (the tagged release from the
official repository, pinned by SHA-256) and `/source/papyr-engine-patch.tar.gz`
(the engine's JavaScript file as released, as served, and the script that
changes one into the other), listed in `/source/README.txt` beside Papyr's own
source. `/THIRD_PARTY_LICENSES.txt` names the licence of each TeX Live package
(LPPL, GPL, OFL, MIT, public domain and others) and carries the full text of
each distinct licence once. Every TeX Live file is served unmodified, as the
LPPL requires; the few files Papyr generates (`pdftex.map`, `language.dat`,
the format, the index and manifest) say they are Papyr's, not TeX Live's.

**Building without it.** `docker build --build-arg TEXLIVE=0 .` skips the
stage. The app still works; Recompile stays off and the editor says the
server provides no compiler. The same happens to a build served without
`dist/texlive/`.

**Developing.** `npm run dev` serves `public/texlive/`, which is ignored by
git: run `node scripts/fetch-texlive.mjs` once (needs `tar` and `xz` on
`PATH`). Downloads are cached in `.texlive-cache/` (`TEXLIVE_CACHE`
overrides it). `npm run test:e2e:selfhost` builds the tree into its output
folder unless `PAPYR_TEXLIVE_DIR` points at one already built.

## Local AI

Settings → AI Engine → **Local** takes any server with the OpenAI-compatible
chat API (`/v1/chat/completions`): Ollama, LM Studio, or llama.cpp's
`llama-server`. A browser page calls the server directly, so the server must
allow the page's origin. `llama-server` does by default. For Ollama, set
`OLLAMA_ORIGINS`.

## End-to-end test

`npm run test:e2e:selfhost` builds the self-hosted app, serves it from the
relay, and drives every web feature in headless Chromium. That covers the
library with the PDFs in `docs/example`, reading, highlights, notes,
citations, search, the knowledge graph, local AI (sidebar chat, AI Expand,
dashboard synthesis), the LaTeX editor, and secure links with editors,
viewers and replaced links. It also compiles a document with pdfLaTeX and
BibTeX in the browser and checks the PDF's text, and reports a LaTeX error.
It also covers export and persistence. All output goes to `PAPYR_E2E_DIR`.

```bash
PAPYR_E2E_DIR=C:/papyr-e2e \
PAPYR_LLAMA_SERVER=C:/papyr-e2e/llama/llama-server.exe \
PAPYR_LLAMA_MODEL=C:/papyr-e2e/models/qwen2.5-0.5b-instruct-q2_k.gguf \
npm run test:e2e:selfhost
```

Add `-- --headed` to watch it in a browser window. To test the Docker image
instead of a native relay, start it with `docker compose up -d` and set
`PAPYR_E2E_URL=http://localhost:8787`. The run then uses that install and
does not start its own relay.

The runner starts `llama-server` CPU-only (`-ngl 0`). Any small model will
do, because the test checks the wiring and not the quality of the answers.
Without a model, the AI tests are skipped and the run says so.

### The desktop app

`npm run test:e2e:desktop` (Windows) drives the built desktop app itself.
It covers importing through the real file dialog, reading, annotations in
SQLite, local AI through the Rust backend, native `pdflatex` with the preview,
shell escape staying off, a secure link with a browser collaborator whose
edit the desktop then compiles, export, and quitting and relaunching. It takes
the same `PAPYR_*` variables:

```bash
npm run tauri build -- --debug --no-bundle    # builds target/debug/papyr-app.exe
PAPYR_E2E_DIR=C:/papyr-e2e npm run test:e2e:desktop
```

The app keeps its data in fixed per-user folders. The run moves any existing
ones aside first and puts them back afterwards, also when it fails or is
interrupted, so it never touches real data. Native file dialogs are answered
through Windows UI Automation. The run opens real windows, so leave the
machine alone while it runs.

## Wire format

Defined in `papyr-core/src/p2p.rs` (canonical Rust verification used by `papyr-relay`) and `src/p2p/frames.ts` / `src/p2p/membership.ts` (browser/desktop client), with the legacy Node.js mirror in `relay/frames.mjs` and `relay/members.mjs`. Member rooms use version 2 (first below); legacy rooms use version 1.

### Member rooms (version 2, #107)

```
update     [ver=2][0][epoch u32][signer 32]          [sig 64][iv 12][AES-GCM ciphertext]
awareness  [ver=2][1][epoch u32][signer 32]          [sig 64][iv 12][AES-GCM ciphertext]
snapshot   [ver=2][2][epoch u32][signer 32][upTo u32][sig 64][iv 12][AES-GCM ciphertext]
auth       [ver=2][4][who 32][sig 64][bind 128, optional]
list       [ver=2][5][sig 64][member list, JSON]
```

The plaintext is `[length u32][payload][zeros]`, padded to a size bucket
before it is encrypted. The additional data and signatures cover the same
things as version 1: domain, room id and header. The `signer` is the
sender's member key, and the relay checks it equals the key that signed in
on that connection.

The relay's challenge `[0x16][nonce 32]` is answered by an `auth` frame:
`who` signs `"papyr-auth-v2" || roomId || nonce || who || bind`. `bind` is
`[member X25519 32][invite id 32][invite signature 64]` and is present
while the member has not yet been moved from the invite list to the member
list. The invite key signs `"papyr-bind-v2" || roomId || member || x`, and
the relay keeps that statement for the owner to read.

A `list` is signed by the owner over `"papyr-list-v2" || roomId || json`.
Its JSON is `{ v: 2, room, version, epoch, ownerLabel, members: [{ id, x,
role, label }], invites: [{ id, role, label, expires, n }], former: [{ id,
until }], keys: [{ to, eph?, iv, ct }] }`. `keys` holds the content keys of
every epoch up to `epoch`, wrapped for one recipient per entry. They are
inside the signed list so a relay cannot substitute a key of its own.
`former` lists removed editors and the epoch from which their frames stop
being accepted.

Extra relay to client messages: `0x17` members `[json { list, bindings }]`
(the stored list frame and the invites members have taken) and `0x18`
denied `[code u8]` (1 not a member, 2 invite expired, 3 invite already
used, 4 removed, 5 bad proof, 6 timed out), after which the relay closes
the connection. Extra reject codes: `8` list refused, `9` old key epoch,
`10` older list.

### Legacy rooms (version 1)

```
update     [ver=1][0]          [sig 64][iv 12][AES-GCM ciphertext]
awareness  [ver=1][1]                  [iv 12][AES-GCM ciphertext]
snapshot   [ver=1][2][upTo u32][sig 64][iv 12][AES-GCM ciphertext]
proof      [ver=1][3]          [sig 64]
```

The additional data is the domain, room id and header. The signature covers
the domain, room id, header, iv and ciphertext.

The relay's first message on every connection is a challenge,
`[0x16][nonce 32]`. A client with the edit link answers with a proof frame
signing `"papyr-proof-v1" || roomId || nonce`, before it sends any update;
viewers ignore the challenge. The relay checks one proof per connection, in
order with the connection's other frames, and refuses update and snapshot
frames from a connection without a valid one (reject code 7). The nonce is
fresh per connection, so a proof seen on the wire is no use on another.

Relay → client messages: `0x10` entry `[seq u32][frame]`, `0x11` awareness,
`0x12` snapshot `[base u32][frame]`, `0x13` synced `[base u32][head u32]`,
`0x14` ack `[seq u32]`, `0x15` reject `[code u8]`, `0x16` challenge.

A project is one Y.Doc:
`meta` (name), `files` (file list) and one `Y.Text` per file, `f:<name>`.
