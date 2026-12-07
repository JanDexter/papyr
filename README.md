<p align="center">
  <img src="public/papyr_icon.svg" alt="Papyr" width="84" height="84" />
</p>

<h1 align="center">Papyr</h1>

<p align="center">
  A local-first research and thesis-writing app: a PDF library with highlights, notes and citations, a multi-file LaTeX editor, local AI, and end-to-end encrypted co-editing on a server you run yourself.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-0.2.0-blue?style=flat-square" alt="version 0.2.0">
  <img src="https://img.shields.io/badge/license-AGPL--3.0-green?style=flat-square" alt="AGPL-3.0">
  <img src="https://img.shields.io/badge/self--hosted-Docker%20%7C%20amd64%20%7C%20arm64-2496ed?style=flat-square&logo=docker" alt="Docker, amd64 and arm64">
</p>

<p align="center">
  <a href="https://papyr.jandexter.me"><strong>papyr.jandexter.me</strong></a> · <a href="#download-papyr">Download</a> · <a href="#quick-setup--how-to-guide">Setup Guide</a> · <a href="#self-hosting">Self-Hosting</a>
</p>

<div align="center">
  <a href="https://ko-fi.com/I5D22BZXBY">
    <img src="https://ko-fi.com/img/githubbutton_sm.svg" alt="ko-fi" />
  </a>
</div>

</p>

---

## Download Papyr

For the easiest download and step-by-step setup experience, visit **[papyr.jandexter.me](https://papyr.jandexter.me)**, or grab the `v0.2.0` installers directly below:

| Windows x64 | macOS (Intel and Apple silicon) | Linux x64 |
|---|---|---|
| [Download installer](https://github.com/JanDexter/papyr/releases/download/v0.2.0/Papyr_0.2.0_x64-setup.exe) | [Download DMG](https://github.com/JanDexter/papyr/releases/download/v0.2.0/Papyr_0.2.0_universal.dmg) | [AppImage](https://github.com/JanDexter/papyr/releases/download/v0.2.0/Papyr_0.2.0_amd64.AppImage) · [DEB](https://github.com/JanDexter/papyr/releases/download/v0.2.0/Papyr_0.2.0_amd64.deb) |

**First run:** Windows and macOS may show an unsigned-app warning. See the [desktop install notes](#desktop-releases).

**Desktop builds from this source include pdfLaTeX and BibTeX for offline compilation.** In **Settings → Compiler**, **Automatic** uses an installed `pdflatex` if available and falls back to the bundled compiler. **Bundled** always uses the included [TeX packages](docs/browser-latex.md). The v0.2.0 downloads above still require [TeX Live](https://tug.org/texlive/) or [MiKTeX](https://miktex.org/) with `pdflatex` on `PATH`.

[papyr.jandexter.me](https://papyr.jandexter.me) · [All releases](https://github.com/JanDexter/papyr/releases) · [Self-host with Docker](#self-hosting)

## Contents

- [What Papyr is](#what-papyr-is)
- [Screenshots](#screenshots)
- [Quick Setup & How-To Guide](#quick-setup--how-to-guide)
- [Status](#status)
- [Self-hosting](#self-hosting)
  - [What you need](#what-you-need)
  - [Option A: the published image](#option-a-the-published-image)
  - [Option B: from a clone with Docker Compose](#option-b-from-a-clone-with-docker-compose)
  - [Option C: without Docker](#option-c-without-docker)
  - [HTTPS](#https)
  - [Check that it works](#check-that-it-works)
  - [Configuration](#configuration)
  - [Monitoring and logs](#monitoring-and-logs)
  - [Backups, upgrades and moving servers](#backups-upgrades-and-moving-servers)
  - [Production checklist](#production-checklist)
  - [Troubleshooting](#troubleshooting)
- [Using Papyr](#using-papyr)
  - [Sharing a document with secure links](#sharing-a-document-with-secure-links)
  - [Local AI](#local-ai)
  - [The desktop app](#the-desktop-app): [Desktop releases](#desktop-releases)
- [Security model](#security-model)
- [Privacy policy](PRIVACY.md)
- [Development](#development)
- [Open Core & Contributing](#open-core--contributing)
- [Project layout](#project-layout)
- [License](#license)

---

## What Papyr is

| Feature | Web (self-hosted) | Desktop |
|---|---|---|
| **PDF library**: import, read, page, zoom | ✓ (stored in the browser) | ✓ (stored on disk, SQLite) |
| **Highlights, notes and citations** from a text selection, BibTeX export | ✓ | ✓ |
| **Notes view, global search, knowledge graph** | ✓ | ✓ |
| **LaTeX editor**: CodeMirror, multi-file projects | ✓ | ✓ |
| **Compile LaTeX to PDF**, with a live preview | ✓ (pdfLaTeX and BibTeX in the browser, from TeX files your server provides; [limits](#status)) | ✓ (bundled pdfLaTeX and BibTeX or an installed `pdflatex`) |
| **Secure links**: end-to-end encrypted co-editing of LaTeX projects | ✓ | ✓ |
| **Local AI**: sidebar chat, expanding notes, synthesis over your notes | ✓ | ✓ |
| **Export** the whole workspace | ✓ | ✓ |

**Your workspace stays on your device by default.** Secure links and any AI or hosted services you use have their own data flows. Self-hosted builds serve fonts and icons from the same server as the app. See the [privacy policy](PRIVACY.md).

---

## Screenshots

### Multi-File LaTeX Editor & In-Browser pdfLaTeX / BibTeX Compilation
Compiles multi-file LaTeX projects and BibTeX references on your device. The web and desktop apps share a pdfLaTeX and BibTeX engine. Desktop also supports an installed `pdflatex` for a wider package selection and SyncTeX.

![Papyr LaTeX Editor with in-browser pdfLaTeX and BibTeX live preview](docs/screenshots/latex-editor.png)

### End-to-End Encrypted Co-Editing (Two Independent Instances)
Two separate browser sessions co-editing the same project live through the pure-Rust `papyr-relay` (`AES-256-GCM` ciphertext, `Ed25519` signed frames, padded payloads, single-use invites, and live epoch key rotation on removal).

![Two independent Papyr browser instances co-editing via E2EE Rust relay](docs/screenshots/e2ee-collaboration.png)

### Local PDF Library, Reader, Highlights, Notes & Citations
PDFs stay on your machine (OPFS + IndexedDB in the browser; SQLite + disk on desktop). Select any passage to create highlights, conceptual notes, and BibTeX citations.

![Papyr PDF reader with highlights, notes, and citations](docs/screenshots/pdf-reader.png)

---

## Quick Setup & How-To Guide

### Step 1 — Run Papyr Locally

Pick whichever edition fits your workflow:

1. **Desktop app (Windows / macOS / Linux).** [Download Papyr](#download-papyr), then open **Library** to import a PDF or **LaTeX Editor** to start writing.

2. **Self-hosted web app + Rust relay (Docker).**
   ```bash
   docker run -d --name papyr \
     -p 127.0.0.1:8787:8787 \
     -v papyr-data:/data \
     --restart unless-stopped \
     ghcr.io/jandexter/papyr:0.2.0
   # Open http://localhost:8787
   ```
   For multi-device LAN/internet access (required by browser Web Crypto for Secure Links), use Docker Compose + Caddy HTTPS (`DOMAIN=papyr.example.org docker compose --profile https up -d`). See [Self-hosting](#self-hosting) below.

3. **From source (Rust + Node.js):**
   ```bash
   git clone https://github.com/JanDexter/papyr.git && cd papyr
   npm ci
   VITE_SELF_HOSTED=1 VITE_RELAY_URL=same-origin npm run build
   node scripts/fetch-texlive.mjs --out dist/texlive
   STATIC_DIR=dist DATA_DIR=./relay-data PORT=8787 cargo run --release --bin papyr-relay
   ```

### Step 2 — Set Up Local Private AI (Gemma 4 via Ollama or `llama.cpp`)

Papyr uses the standard OpenAI-compatible chat endpoint (`/v1/chat/completions`), so any lightweight local Gemma 4 setup works out of the box on laptops with ~4 GB+ VRAM or unified memory:

**Option 1: Ollama (recommended for everyday use)**
1. Install [Ollama](https://ollama.com) and pull a lightweight Gemma 4 model:
   ```bash
   ollama pull hf.co/unsloth/gemma-4-E2B-it-GGUF:Q4_K_M   # ~3.1 GB, great for 4-8 GB GPUs
   # Or use Ollama's default tag on 8+ GB systems:
   ollama pull gemma4:e2b
   ```
2. Allow your browser origin to call Ollama (CORS) before starting `ollama serve`:
   - **Linux / macOS:**
     ```bash
     OLLAMA_ORIGINS="http://localhost:8787,https://papyr.example.org" ollama serve
     ```
   - **Windows PowerShell:**
     ```powershell
     $env:OLLAMA_ORIGINS = "http://localhost:8787"
     ollama serve
     ```
3. In Papyr, open **Settings → AI Engine → Local (Private)**, set **Local AI server** to `http://localhost:11434`, set **Model** to `hf.co/unsloth/gemma-4-E2B-it-GGUF:Q4_K_M` (or `gemma4:e2b`), and click **Save Settings**.

**Option 2: `llama.cpp` (`llama-server`)**
1. Start `llama-server` pointing at any GGUF weight (for example `gemma-4-E2B-it-UD-IQ2_M.gguf` or `gemma-4-E2B-it-Q4_K_M.gguf`; `llama-server` enables CORS automatically):
   ```bash
   llama-server -m gemma-4-E2B-it-UD-IQ2_M.gguf --host 127.0.0.1 --port 8080 -ngl 99 -c 4096 --alias gemma-4-E2B --no-webui
   # Add -ngl 0 if running CPU-only without a GPU
   ```
2. In Papyr **Settings → AI Engine → Local (Private)**, enter `http://localhost:8080` and model `gemma-4-E2B`, then click **Save Settings**.
3. Open **LaTeX Editor** (or **AI Insights**) → right sidebar **AI** tab to chat with your local model, use **AI Expand** on cards in **Notes**, and click **Generate Synthesis** on **Dashboard** once you have 5+ notes.

### Step 3 — Share & Co-Edit Across Two Devices/Browsers (E2EE Secure Links)

1. On **Instance 1 (Owner)**, open **LaTeX Editor** and click **Secure link**.
2. Confirm the **Relay** address (`ws://localhost:8787` when running locally, or `wss://papyr.example.org` behind HTTPS), then click **Start sharing**.
3. Under **Invite someone**, enter a collaborator label (for example `Alex`), pick **Can edit** or **Can view**, optionally choose an expiry, and click **Create invite**.
4. Send the generated single-use invite URL (`/s#c=i2...`) privately to **Instance 2 (Collaborator)** — opening it in a second browser window, incognito profile, or another machine immediately strips the secret fragment from the address bar.
5. Click **Open document** on Instance 2: edits sync live both ways in milliseconds, multi-file additions replicate automatically, the relay stores only encrypted ciphertext, and removing a member immediately rotates the room's content key epoch (`Access revoked`).

### Step 4 — Build Your Local Research Library & Knowledge Graph

1. Open **Library → Upload Document** (or drop PDFs into the sidebar) to store PDFs locally (`OPFS` + `IndexedDB` in browser, SQLite on desktop).
2. Open any PDF, highlight text spans to create **Highlights**, **Notes** (`AI Expand` supported), or **BibTeX Citations** (exportable or insertable directly into LaTeX), and explore connections in **Knowledge Graph**.
   **Trace a citation back to its source.** Choose **Cite** on a selected passage, add the exported BibTeX entry to your project’s bibliography, and compile. In the preview, click the in-text citation or the first line of its bibliography entry to open the original PDF at the saved passage. Older projects can use **Enable citation links** in the preview to add `hyperref` and recompile. The source PDF must be in your local library.
   Click a cited highlight in the source PDF to jump to the citation command in your draft. If several locations use the passage, Papyr lets you choose the project, file, and line.
3. Use **Settings → Export Workspace** at any time to download a complete local backup (`.json` on web, `.zip` on desktop).

---

## Status

**0.2.0 — Papyr Open Core (`AGPL-3.0-only`).** Self-hosting is the default way to run Papyr for individuals and teams: one distroless Rust container (`papyr-relay`) serves the web app, in-browser TeX tree, and end-to-end encrypted relay, while all PDF rendering, LaTeX compilation, and workspace storage run locally on each user's machine.

What is tested on every change (CI) or before each release:

- The web app and relay as one Docker image: built, started and tested in CI. The end-to-end suite runs against it, checking security headers, that no third party is contacted, the editor, secure links (editors, viewers, replaced links), export and reload.
- The full self-hosted suite with real PDFs, in-browser pdfLaTeX/BibTeX compilation, two-instance E2EE room co-editing (`papyr-relay`), and local OpenAI-compatible AI servers (Ollama, `llama.cpp`, LM Studio), over HTTP and HTTPS through Caddy.
- The desktop app end to end: the real app with native file dialogs, SQLite, `pdflatex` with the preview, local AI through Rust, and a secure link with a browser collaborator.
- Relay load: 80 editors typing in 20 documents, edits arrive in a median of 144 ms (p99 200 ms) with about 45 MB of memory.

Known limits:

- **The bundled compiler uses a fixed subset of TeX Live** ([details](docs/browser-latex.md)): pdfLaTeX and BibTeX with 232 packages chosen for articles and theses. You can add package files to your project or use an installed desktop TeX distribution for extra packages, Biber and SyncTeX. The bundled engine also has no XeTeX, LuaTeX or shell escape. Desktop includes the compiler files in the installer. On the web, the browser downloads files from your server and caches them. Build the Docker image with `--build-arg TEXLIVE=0` to omit its compiler files.
- **Only LaTeX projects are shared.** PDFs, highlights and notes stay on each device.
- **The web app stores your workspace in the browser** (IndexedDB + Origin Private File System). A joined secure-link project is copied there up to a share of the browser's free storage: at least 50 MB when that much is free, at most 256 MB and 1000 files. Past that, the editor says which files are not kept on this device; they stay in the shared project. Papyr asks the browser to keep its storage persistent. If the browser declines, it may clear the data under disk pressure, so export a copy or use the desktop app for work you cannot lose.
- **Desktop installers are not OS code-signed yet**, so Windows SmartScreen and macOS Gatekeeper warn on first run. Auto-updates are signed with Tauri's Ed25519 updater key and activate automatically on stable (non-pre-release) releases.
- **HTTPS has been tested with Caddy's local CA only**, not yet with a public domain and Let's Encrypt.

---

## Self-hosting

A self-hosted Papyr is **one container**. It serves the web app and runs the **relay**, which carries end-to-end encrypted edits between people working on the same document. There is no database, no account system and no outside service. The relay stores only ciphertext it cannot read.

### What you need

- A machine with **Docker** and the **Compose plugin**, on Linux x86_64 or arm64 (a Raspberry Pi 4 works). Windows or macOS with Docker Desktop also works.
- About **1 CPU core and 256 MB of RAM** for a group of a few dozen people, plus disk for the encrypted documents (a few MB each).
- **For use from other machines:** a domain name pointing at the machine, and ports **80 and 443** open, for HTTPS. Browsers only allow the cryptography that secure links use on `https://` pages or on `localhost`.

### Option A: the published image

Each release publishes `ghcr.io/jandexter/papyr` for amd64 and arm64. Pulling it needs no account.

**Try it on one machine:**

```bash
docker run -d --name papyr \
  -p 127.0.0.1:8787:8787 \
  -v papyr-data:/data \
  --restart unless-stopped \
  ghcr.io/jandexter/papyr:0.2.0
# open http://localhost:8787
```

`127.0.0.1:` keeps it to this machine. Other machines need HTTPS anyway, which the next setup adds.

**Run it for a group, with HTTPS.** Make a folder with these two files:

`docker-compose.yml`

```yaml
services:
  papyr:
    image: ghcr.io/jandexter/papyr:0.2.0
    restart: unless-stopped
    environment:
      # Recommended on the internet: only people who know this token can
      # use your relay (see below).
      RELAY_ACCESS_TOKEN: ${RELAY_ACCESS_TOKEN:-}
      # Only Caddy can reach the relay here, so the client address Caddy
      # puts in X-Forwarded-For can be trusted for the per-IP limit.
      TRUST_PROXY: "1"
    volumes:
      - papyr-data:/data
    # Hardening: the relay writes only to /data and needs no privileges.
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    mem_limit: 1g

  caddy:
    image: caddy:2.11.9
    restart: unless-stopped
    depends_on: [papyr]
    ports: ["80:80", "443:443", "443:443/udp"]
    environment:
      DOMAIN: ${DOMAIN}
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data

volumes:
  papyr-data:
  caddy-data:
```

`Caddyfile`

```caddyfile
{$DOMAIN} {
	encode zstd gzip
	header {
		Strict-Transport-Security "max-age=31536000"
		-Server
	}
	# Metrics are for this machine, not the internet.
	respond /metrics* 404
	reverse_proxy papyr:8787
}
```

Then start it:

```bash
DOMAIN=papyr.example.org docker compose up -d
# open https://papyr.example.org
```

Caddy gets and renews a Let's Encrypt certificate on its own. Put `DOMAIN=…` in a `.env` file next to `docker-compose.yml` so you do not have to type it again.

**Keep the relay to your group (recommended).** Without a token, anyone who can reach your server can store encrypted documents on it, up to the storage caps. Add a token to `.env`:

```bash
echo "RELAY_ACCESS_TOKEN=$(openssl rand -hex 16)" >> .env
docker compose up -d
```

Then, in Papyr, set **Settings → Secure links → Relay** to `wss://papyr.example.org/?t=<your token>`. The token becomes part of every link you create, so only people you send links to can use the relay.

Image tags: each release is tagged with its version, such as `0.2.0-beta.1`. Stable releases (from 0.2.0 on) also get `0.2` and `latest`.

### Option B: from a clone with Docker Compose

```bash
git clone https://github.com/JanDexter/papyr.git
cd papyr

# One machine:
docker compose up -d
# open http://localhost:8787

# Or with HTTPS for a group (uses deploy/Caddyfile):
DOMAIN=papyr.example.org docker compose --profile https up -d
# open https://papyr.example.org
```

This builds the image from the source you have checked out. The `https` profile adds Caddy as in option A.

### Option C: without Docker

Rust (for `papyr-relay`) and Node.js 20+ (to build the web frontend):

```bash
npm ci
VITE_SELF_HOSTED=1 VITE_RELAY_URL=same-origin npm run build
cargo build --release --bin papyr-relay
STATIC_DIR=dist DATA_DIR=./relay-data PORT=8787 ./target/release/papyr-relay
```

Run it under a process manager (`systemd`, etc.) and put a reverse proxy with HTTPS in front (see below).

**A relay only, for desktop users:** the desktop app has its own interface, so a relay for it needs no web build: `cargo run --release --bin papyr-relay` (or the Docker image with `STATIC_DIR=` left empty).

### HTTPS

Caddy (options A and B) is the tested setup. Any reverse proxy works if it:

- **forwards WebSocket upgrades** on `/rooms/…` (the encrypted edits travel over them);
- sends **HSTS** and **compresses** responses, because the relay does neither itself;
- leaves the relay's own security headers (`Content-Security-Policy` and the rest) in place.

An nginx example:

```nginx
location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 1h;
}
add_header Strict-Transport-Security "max-age=31536000" always;
gzip on;
gzip_types text/css application/javascript application/wasm;
```

### Check that it works

```bash
curl -s https://papyr.example.org/healthz                        # → ok
curl -sI https://papyr.example.org/ | grep -i content-security   # the CSP is there
```

Then, in two browsers (or a normal and a private window):

1. Open your Papyr, go to **LaTeX Editor**, write something, choose **Secure link**, then **Create links**.
2. Open the **Can edit** link in the other browser and choose **Open document**.
3. Type in either window: the text appears in the other within a fraction of a second. The status next to the file tabs shows **Synced**.

### Configuration

Environment variables of the container (or of `papyr-relay`):

| Variable | Default | Meaning |
|---|---|---|
| `PORT` / `HOST` | `8787` / `0.0.0.0` | Where the relay listens. |
| `DATA_DIR` | `/data` in the image | Where the encrypted documents are stored. |
| `STATIC_DIR` | the web app, in the image | Serve the web app from here. Empty means relay only. |
| `RELAY_ACCESS_TOKEN` | empty | Require `?t=<token>`. Then the relay address in Papyr is `wss://your.host/?t=<token>`, and the token is part of every link. |
| `ALLOWED_ORIGINS` | any | Comma-separated `Origin`s allowed to connect, for example `https://papyr.example.org`. |
| `MAX_ROOM_BYTES` | 128 MiB | Storage cap per document. |
| `MAX_TOTAL_BYTES` | 4 GiB | Storage cap for the whole relay. |
| `MAX_UPDATE_BYTES` / `MAX_SNAPSHOT_BYTES` | 1 MiB / 16 MiB | Size caps per edit and per snapshot. |
| `MAX_PEERS_PER_ROOM` / `MAX_CONNECTIONS` | 64 / 1000 | Connection caps. Connections still being set up count too. |
| `MAX_CONNECTIONS_PER_IP` | 32 | Connections per client address; more get `429`. `0` turns the cap off. |
| `TRUST_PROXY` | off (the Compose files here set `1`) | Set to `1` only behind a reverse proxy that appends the client address to `X-Forwarded-For` (Caddy does; in nginx add `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`). The relay then counts the right-most entry as the client. Off, it ignores the header, which clients can write themselves. |
| `MESSAGES_PER_SECOND` | 60 | Rate limit per connection. |
| `METRICS_TOKEN` | empty | Turns on `GET /metrics`, which then needs `Authorization: Bearer <token>` (16+ characters). |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` or `silent`. |
| `LOG_CLIENT_IP` | off | `1` adds client addresses to logged connection rejects. |

A relay without `RELAY_ACCESS_TOKEN` lets anyone who can reach it create documents, up to the storage caps. Set a token to keep it to your group.

Build-time variables, for building the web app yourself: Open Core / self-hosted mode (no sign-in, no account features) is the default; set `VITE_SELF_HOSTED=0` or `VITE_EDITION=hosted` to opt in to hosted account features, `VITE_RELAY_URL` (the default relay; `same-origin` means the server the page came from), and `VITE_APP_URL` (the base of the links it hands out, if not where it is served).

### Monitoring and logs

- **Health:** `GET /healthz` answers `ok`. The image's healthcheck uses it.
- **Metrics:** `GET /metrics` serves Prometheus metrics: connections, rooms
  loaded and on disk, stored bytes against `MAX_TOTAL_BYTES`, frames by
  kind, rejects by reason and status, dropped peers, bytes in and out,
  memory and uptime. It is off unless `METRICS_TOKEN` is set (16+
  characters). Then it needs `Authorization: Bearer <token>`:

  ```bash
  echo "METRICS_TOKEN=$(openssl rand -hex 24)" >> .env && docker compose up -d
  curl -s -H "Authorization: Bearer <token>" http://127.0.0.1:8787/metrics
  ```

  Scrape it on the machine or the Compose network (`papyr:8787`). The
  bundled `deploy/Caddyfile` answers `/metrics` with 404 even with the
  token. With your own Caddyfile, add `respond /metrics* 404` before
  `reverse_proxy`.
- **Alerts worth setting:** relay down (`/healthz`), memory near
  `mem_limit`, `stored_bytes` near `MAX_TOTAL_BYTES`, and a spike in
  rejects. The PromQL is in
  [`docs/self-hosting.md`](docs/self-hosting.md#monitoring).
- **Logs:** one JSON object per line on stdout (`docker compose logs
  papyr`), with `time`, `level`, `msg` and `event`. `LOG_LEVEL` filters
  them. Tokens, keys, document contents and room ids never appear; a room
  shows as a short hash. Client addresses appear only with
  `LOG_CLIENT_IP=1`.

### Backups, upgrades and moving servers

**What is stored:** only ciphertext, in `/data` (the `papyr-data` volume). Each shared document is a `<room>.log` of encrypted edits and, once compacted, a `<room>.snap`. Every collaborator also holds the full document. If the relay loses a document, the next editor who opens it uploads it again.

**Scheduled backups** (from a clone, option B): the `backup` profile snapshots the volume every 6 hours into `./backups/papyr-data-<UTC time>.tar.gz` and keeps the newest 28. It is safe while the relay runs. Change the schedule with `BACKUP_INTERVAL_SECONDS`, `BACKUP_KEEP` and `BACKUP_DIR`.

```bash
mkdir -p backups && docker compose --profile backup up -d
```

Copy `backups/` off the machine as well. A one-off copy works with any setup: `docker compose cp papyr:/data ./papyr-backup-$(date +%F)`.

**Restore** (stop the relay first; this replaces the volume's contents):

```bash
docker compose stop papyr
BACKUP_FILE=papyr-data-20261123T105000Z.tar.gz docker compose --profile restore run --rm restore
docker compose start papyr
```

On a new server, run `docker compose up -d papyr` once before restoring, so the volume is created with the relay as its owner.

**Upgrade and roll back:** pin an exact version (`ghcr.io/jandexter/papyr:0.2.0`, not `latest`) and note the one you are leaving. Take a backup, change the tag, then `docker compose pull && docker compose up -d`. To roll back, put the old tag back and `docker compose up -d`. From a clone, `docker tag papyr-selfhost papyr-selfhost:previous` before `git pull && docker compose up -d --build`, and `PAPYR_IMAGE=papyr-selfhost:previous docker compose up -d` rolls back. The room file format and the container user (uid 1000) have not changed between versions, so either direction reads the same volume. Open pages reconnect and catch up on their own; a reload picks up the new app.

**Move to another server:** back up, restore on the new server, then point the domain at it. Links contain the relay's address, so they keep working if the address stays the same.

### Production checklist

- **HTTPS** in front (the `https` profile or your own proxy), with 8787 on loopback.
- **`RELAY_ACCESS_TOKEN`** set, so only your group can use the relay.
- **Backups** scheduled and copied off the machine, and one test restore done.
- **Monitoring:** `METRICS_TOKEN` set, alerts for down, memory, storage and rejects, and `/metrics` returning 404 at the public address.
- **Updates:** an exact image version pinned, the previous one kept, releases watched.
- **Limits:** `mem_limit`, `MAX_TOTAL_BYTES` below the free disk, and capped container logs.

More detail, including the metrics list, the capacity measurements and the wire format: [`docs/self-hosting.md`](docs/self-hosting.md).

### Troubleshooting

| Symptom | Cause and fix |
|---|---|
| "Secure links need this page to be served over HTTPS (or from localhost)" | Put the page behind HTTPS. |
| A link opens but the document never loads; the status stays **Connecting…** | The proxy does not forward WebSocket upgrades on `/rooms/…`, or the relay address in **Settings → Secure links** is wrong. It should be `wss://your.host`. |
| `caddy: set DOMAIN=your.host for the https profile` | Start with `DOMAIN=…` set, or put it in `.env`. |
| Caddy cannot get a certificate | `DOMAIN` must resolve to this machine, and ports 80 and 443 must be reachable from the internet. |
| Local AI: "Failed to fetch" or a CORS error | The model server does not allow the page's origin. For Ollama set `OLLAMA_ORIGINS=https://papyr.example.org`. `llama-server` allows any origin by default. |
| `docker pull` says "denied" or "not found" | Check the tag (`0.2.0`, no `v`). If the image is not public yet, log in first: `docker login ghcr.io` with a GitHub token that has `read:packages`. |

---

## Using Papyr

### Sharing a document with secure links

In the **LaTeX Editor**, choose **Secure link**, check the relay address (your server, prefilled), and choose **Start sharing**. Then invite each person with a link of their own:

- Under **Invite someone**, say who it is for, choose **Can edit** or **Can view**, optionally an expiry, and choose **Create invite**.
- Send the link to that person privately. It works once, and they get their own key when they open it. They appear under **People with access** with the name you gave them and their role, and see their role too.
- To cut someone off, choose **Remove…** next to them. They are disconnected now and cannot connect again, and the document moves to a new key for everyone left. The dialog explains what that does not do: they keep the copy and keys they already had.
- To stop, use **Stop sharing from this device**; someone who joined uses **Leave (keep a local copy)**.

Documents shared with the older edit and view links keep working and are labelled as legacy. They have no list of people and cannot be revoked. Use **Switch to member access…** to move a legacy room to a new member-access room; the old links then show the document as it was, with no later edits. See [`docs/self-hosting.md`](docs/self-hosting.md#sharing-a-document).

### Local AI

Papyr talks to any server with the OpenAI-compatible chat API (`/v1/chat/completions`): [Ollama](https://ollama.com), [LM Studio](https://lmstudio.ai) or llama.cpp's `llama-server`. In **Settings → AI Engine**, choose **Local (Private)** and enter the server address and the model name:

| Server | Address | Model example | Note |
|---|---|---|---|
| Ollama | `http://localhost:11434` | `llama3.2` | Set `OLLAMA_ORIGINS` to your Papyr's address for the web app. |
| llama.cpp | `http://localhost:8080` | any name | `llama-server -m model.gguf`; add `-ngl 0` to run on the CPU only. |
| LM Studio | `http://localhost:1234` | the loaded model | Enable the local server and CORS. |

The browser calls the model server directly; nothing goes through your Papyr server. Small models work for the sidebar and for expanding notes. Larger ones give better syntheses.

### The desktop app

#### Desktop releases

Each release on the [releases page](https://github.com/JanDexter/papyr/releases) has:

| System | Download | Notes |
|---|---|---|
| Windows 10/11 (x64) | `Papyr_<version>_x64-setup.exe` | Per-user installer, no admin rights needed. |
| macOS (Intel and Apple silicon) | `Papyr_<version>_universal.dmg` | Drag Papyr to Applications. |
| Linux x64 | `Papyr_<version>_amd64.AppImage` or `Papyr_<version>_amd64.deb` | AppImage: `chmod +x` and run. The deb needs WebKitGTK 4.1 (Ubuntu 22.04+, Debian 12+). |

The `.sig` and `.app.tar.gz` files on a release are for the built-in updater, not for downloading by hand.

**Unsigned builds.** Until the project has a Windows code-signing certificate and an Apple Developer ID, the installers are not code-signed, and the operating system warns before the first launch:

- Windows SmartScreen: **More info → Run anyway**.
- macOS Gatekeeper: "Papyr cannot be opened because the developer cannot be verified." Right-click Papyr in Applications, choose **Open**, then **Open** again (on macOS 15, **System Settings → Privacy & Security → Open Anyway**).
- Linux: no warning; AppImage and deb are not signed at the OS level on any distribution.

The release workflow logs `unsigned build: <reason>` for each platform it could not sign.

**Where data lives.** Your library, notes and projects are in `papyr.db` and the files next to it in `%APPDATA%\com.papyr.app` (Windows), `~/Library/Application Support/com.papyr.app` (macOS) or `~/.local/share/com.papyr.app` (Linux). Uninstalling leaves this folder alone; delete it yourself to remove everything. A Google sign-in is kept in the system keychain (Windows Credential Manager, macOS Keychain, Secret Service on Linux), not in that folder.

**Auto-update status.** The app checks GitHub Releases for a newer signed release once at launch and shows an update banner only when one is found and its Ed25519 signature verifies against the built-in public key. The updater endpoint uses GitHub's `/releases/latest/download/latest.json`, which skips pre-releases: beta tags such as `v0.2.0-beta.1` are published as pre-releases and are installed by hand, while stable releases (from `v0.2.0` onward) are offered automatically.

On Windows, installing an update closes Papyr and runs the new installer. On macOS and Linux, the new version replaces the old one and the banner asks you to restart Papyr.

#### Using the desktop app

- **Compiling** uses the bundled desktop compiler or your installed `pdflatex`. Papyr disables shell escape for both.
- **Sharing:** in **Settings → Secure links**, set the relay to your server, `wss://papyr.example.org`. Desktop and browser users can edit the same document.
- **Data** lives in `%APPDATA%\com.papyr.app` (Windows), `~/Library/Application Support/com.papyr.app` (macOS) or `~/.local/share/com.papyr.app` (Linux).

---

## Security model

Each person who joins has an Ed25519 key of their own, made on their device. The owner's key signs a versioned list of members and their roles, and the relay and every peer enforce it. The content key (AES-256-GCM) never reaches the relay.

- Every edit is **encrypted** before it leaves the device; the relay stores and forwards ciphertext only. Payloads are **padded** to size buckets first, so the relay sees roughly how much was sent, not keystroke sizes.
- Every edit is **signed** by the member's own key; every peer and the relay drop anything from a key that is not an editor in the owner's list. View-only holds because of the keys, not because a server says so.
- **The member list cannot be rolled back.** It carries a version that only goes up; the relay and the peers refuse an older one, and refuse a list the owner did not sign.
- **Removal is real going forward.** Removing a member disconnects them at once, refuses them when they reconnect, and starts a new content key that is wrapped only for those who remain, so they cannot read what is written after. **They keep what they already had:** their copy of the document and the keys for everything up to their removal.
- **Presence is signed.** Cursors and names are signed by the member's key; unknown or unsigned presence is dropped, and the name shown is the one the owner gave the person.
- The relay checks that a client's key belongs to the room it asks for, refuses replayed snapshots, and caps storage, rate, connections per client address, and how much it will buffer for a client that stops reading.
- **Untrusted input is handled as such:** names and colours from other people's cursors are validated, PDFs open with pdf.js script evaluation disabled, and nothing from a document is rendered as HTML.
- The web app is served with a strict **Content Security Policy** (only its own scripts and WebAssembly, no third-party styles or fonts, no framing), plus `nosniff`, `no-referrer`, COOP and a Permissions-Policy.

**Legacy links.** Rooms shared with the older `e1.`/`v1.` links keep working, without any of the member features: anyone with a link has its access, a link can be replaced but not revoked, and presence is unsigned and unpadded. New shares do not use them.

**What it does not protect against.** Read this before sharing anything sensitive.

- **A removed member keeps their copy and the old keys**, so everything written before removal. Removal protects what comes after.
- **An invite is a secret until it is used.** Whoever opens it first gets the access; send it privately.
- **The owner's device is the root of trust.** Lose the owner key and the room cannot be administered.
- **An editor can damage the document** with legitimate edits. Keep backups; your local copy is one.
- **The relay sees metadata:** who connects, when, their member keys and roles, and the timing and rough size of edits. It cannot read text, file names or project names.
- **Device storage holds the keys** for your shared projects.

The full threat model and wire format are in [`docs/self-hosting.md`](docs/self-hosting.md#how-it-is-secured).

---

## Development

Requirements: **Node.js 20** (CI uses it; the unit tests need it), **Rust** (pinned by `rust-toolchain.toml`), and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for the desktop app. Desktop builds also need `tar` with .tar.xz support to prepare the bundled compiler.

```bash
npm ci
npm run dev                      # the Open Core web app on http://localhost:1420 (no sign-in gate)
npm run tauri dev                # desktop app, stages the bundled compiler on first run
npm run relay                    # a relay on :8787 for local secure-link testing
# For hosted/enterprise sign-in builds only: VITE_EDITION=hosted npm run dev
```

Tests:

```bash
npx vitest run                   # unit tests (jsdom)
npx tsc --noEmit
npm run test:e2e                 # Playwright against the dev server
npm run test:e2e:selfhost        # the self-hosted build served by the relay
npm run test:e2e:desktop         # the real desktop app (Windows; build it first: npm run tauri build -- --debug --no-bundle)
npm run test:relay-load          # relay load test (ROOMS, PEERS, SECONDS, PAPYR_LOAD_RELAY)

cargo test --workspace
cargo test -p papyr-core --features jwt
cargo test -p papyr-core --features p2p
cargo clippy --workspace --all-targets -- -D warnings
```

The end-to-end suites read optional settings from the environment:

| Variable | Meaning |
|---|---|
| `PAPYR_E2E_DIR` | Where builds, relay data and reports go. |
| `PAPYR_EXAMPLES` | A folder of PDFs for the library tests; without one they are skipped. |
| `PAPYR_LLAMA_SERVER` and `PAPYR_LLAMA_MODEL` | Start `llama-server` CPU-only for the AI tests. |
| `PAPYR_LOCAL_AI_URL` | Or use a model server that is already running. |
| `PAPYR_E2E_URL` | Test an install that is already up, such as the Docker image, instead of building one. |

Conventions: every change has a GitHub issue and a branch named `issue-<N>-<slug>`; commits follow Conventional Commits with a scope (`fix(relay): …`); tests come first where practical.

---

## Open Core & Contributing

Papyr is a **Rust-first Open Core** project licensed under `AGPL-3.0-only`. Browser LaTeX compilation and PDF rendering execute locally on the user's own machine resources, with zero server-side rendering or compilation.

- [`docs/open-core.md`](docs/open-core.md) — Open Core vs. Commercial (`papyr-pro`) boundary, Rust-first architecture, local-machine rendering commitment, and roadmap.
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — CLA terms, coding conventions, privacy/CSP rules, and verification checklist.

---

## Project layout

| Path | What |
|---|---|
| `src/` | The React 19 + TypeScript frontend (Vite). `src/api/` hides whether it runs in the browser (`web.ts`) or in the desktop app (`tauri.ts`). |
| `src/p2p/` | Secure links: capabilities, encrypted and signed frames, the sync client, the project session. |
| `papyr-relay/` | The pure-Rust E2EE relay and hardened static file server (`tokio` + `hyper` + `tokio-tungstenite`), compiled into the distroless Docker image with Open Core extension traits (`hooks.rs`). |
| `relay/` | Legacy Node.js relay reference and load-test harness (`relay/load/`). |
| `deploy/Caddyfile` | HTTPS in front of the container. |
| `Dockerfile`, `docker-compose.yml` | The self-hosted distroless Rust image and Compose profiles (`https`, `backup`, `restore`). |
| `Cargo.toml` | Root Rust Cargo workspace uniting `papyr-core`, `papyr-relay`, and `src-tauri`. |
| `src-tauri/` | The desktop app (Tauri v2, Rust): SQLite, `pdflatex` + SyncTeX, local AI calls. |
| `papyr-core/` | Shared Rust crate (LaTeX pass planner, log parsing, SyncTeX, BibTeX, DOI extraction, E2EE wire verification), also built to WebAssembly into `src/wasm*/`. |
| `src/compiler/` | The in-browser compile pipeline: a worker running SwiftLaTeX's pdfTeX, the BibTeX and multi-pass sequence in `texEngine.ts`, the offline file cache ([docs/browser-latex.md](docs/browser-latex.md)). |
| `scripts/fetch-texlive.mjs`, `scripts/texlive/` | Fetches and builds the engine, TeX tree and LaTeX format, pinned by SHA-256 in `texlive-lock.json`. The Dockerfile runs it; for `npm run dev`, run it once to fill `public/texlive/` (ignored by git). |
| `e2e/`, `e2e-selfhost/`, `e2e-desktop/` | Playwright suites: dev server, self-hosted install, desktop app. |
| `docs/self-hosting.md` | The self-hosting reference: threat model, configuration, operations, wire format. |
| `docs/open-core.md` | Open Core boundaries (`papyr` vs. `papyr-pro`), Rust-first architecture, local-resource rendering, and roadmap. |
| `docs/screenshots/` | Verified v0.2.0 application screenshots (LaTeX editor, two-instance E2EE sync, PDF reader). |
| `SECURITY.md` | Private vulnerability reporting policy and security architecture summary. |

---

## License

Every image serves its own source code in `/source/` (`/source/README.txt` lists each archive: Papyr's own `papyr-source.tar.gz` and, in images with the in-browser TeX engine, the SwiftLaTeX source it was built from and Papyr's patch to it), with the license at `/LICENSE.txt` and the third-party notices at `/THIRD_PARTY_LICENSES.txt`; the app's About dialog links them.

Papyr is licensed under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`). You may run, study, change and share it. If you offer a modified version to others over a network, you must offer them its source as well.

<p align="center">Built by <a href="https://github.com/JanDexter">Jan Dexter</a></p>
