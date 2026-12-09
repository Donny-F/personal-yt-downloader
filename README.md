<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-stacked-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-stacked-light.svg">
    <img alt="Personal YT Downloader" src="docs/assets/logo-stacked-light.svg" width="240">
  </picture>
</p>

# Personal YouTube Downloader

Full-stack YouTube Downloader API and web workspace (**Personal YT Downloader**) built with **FastAPI**, **yt-dlp**, **FFmpeg (bundled fallback included)**, **SQLAlchemy (SQLite by default, PostgreSQL-ready)**, **Next.js (App Router)**, **shadcn/ui**, and **Turborepo**.

## Quick Start (One-Click — Recommended)

No `pnpm`, `uv`, Python, Docker, or FFmpeg pre-installation required.

### Windows
1. Clone this repository (or click **Code → Download ZIP** and extract it).
2. Double-click **`start.bat`**.

On first run, `start.bat` (via `scripts/start.ps1`) automatically:
- Checks **Node.js** (installs LTS via `winget` if missing) and sets up **`pnpm`** (falls back to `npx pnpm` if needed).
- Installs standalone **`uv`**, which automatically downloads **Python 3.11+** and syncs backend dependencies (including **`yt-dlp`** and **bundled FFmpeg** via `imageio-ffmpeg`).
- Creates `.env` from `.env.example` if missing.
- Starts both the web UI and FastAPI backend, prints your PC + phone LAN URLs, and opens **`http://localhost:3000`** in your browser.

Optional flags:
```bat
start.bat -SetupOnly   :: Install tools & dependencies without starting servers
start.bat -NoBrowser   :: Start servers without auto-opening a browser tab
start.bat -NoPause     :: Exit immediately on error without waiting for a keypress
```

### macOS / Linux
1. Ensure **Node.js 20+** is installed (`brew install node` on macOS, or from [nodejs.org](https://nodejs.org/)).
2. Run:
   ```bash
   ./start.sh
   ```
   *(Optional flags: `--setup-only`, `--no-browser`, `--help`)*

---

## Architecture

```text
personal-yt-downloader/
├── apps/
│   ├── api/                 # FastAPI + uv + SQLAlchemy (async) + Alembic + yt-dlp + bundled FFmpeg
│   └── web/                 # Next.js App Router + Tailwind CSS v4 + shadcn/ui
├── packages/
│   └── shared/              # Shared TypeScript API contracts & formatting helpers
├── scripts/
│   └── start.ps1            # Windows PowerShell 5.1 bootstrap & launcher
├── storage/                 # Created at runtime (gitignored): SQLite DB, cached media & ZIPs
├── start.bat                # Windows one-click launcher
├── start.sh                 # macOS / Linux one-click launcher
├── .env.example             # Root environment template (shared by both web & api)
├── docker-compose.yml       # Optional PostgreSQL 17 (if opting out of local SQLite)
├── turbo.json
└── AGENTS.md                # UI component, DB portability & stack conventions
```

## Features

- **Video & Playlist Inspection (`POST /api/v1/info`)**:
  - Supports single videos (`watch`, `youtu.be`, `shorts`, `music.youtube.com`) and playlists.
  - Single videos return metadata (`title`, `description`, `thumbnail`, `duration`, `channel`, `view_count`), the 4 MP3 bitrates (`96kbps`, `128kbps`, `256kbps`, `320kbps`), and **only the exact native MP4 resolutions** available on that video (with remux vs. H.264 transcode indicators).
  - Playlists use fast `extract_flat` listing so entries appear immediately; individual tracks can be inspected or selected for batch conversion.
  - Active/upcoming livestreams are rejected cleanly.
- **Smart FFmpeg Pipeline (with Bundled Fallback)**:
  - Uses system `ffmpeg` from `PATH` if installed, and automatically falls back to the **bundled `imageio-ffmpeg` binary** (including passing `ffmpeg_location` to `yt-dlp`) — zero manual FFmpeg installation needed.
  - **MP3**: Encodes with `libmp3lame` at `96 / 128 / 256 / 320 kbps`. Requests outside the standard tiers (e.g. `360kbps`) automatically map to the closest valid MP3 tier (`320kbps`) and return `matched_quality`.
  - **MP4**: Remux-first for native H.264 + AAC streams (`-c:v copy -movflags +faststart`), falling back to `libx264` + `aac` only when the chosen resolution is VP9/AV1/Opus. **Never upscales or resizes video.**
  - Embeds title, channel/artist, and cover thumbnail art (`mutagen` ID3v2 / MP4 atoms) and serves downloads with sanitized human-readable filenames.
- **Async Jobs, Live SSE Progress & Bounded Caching**:
  - Bounded in-process async worker pool (`MAX_CONCURRENT_JOBS=3`) backed by SQLAlchemy (`jobs`, `batches`, `media_cache`) — defaults to zero-setup local SQLite (`./storage/yt_downloader.db` with WAL mode), with zero-code-change PostgreSQL support via `DATABASE_URL`.
  - Live Server-Sent Events (`/api/v1/jobs/{id}/events`, `/api/v1/batches/{id}/events`) plus REST status snapshots.
  - Instant disk cache reuse for identical `(video_id, type, matched_quality)` while files are within TTL (default `1h`), with bounded disk cache caps (`MAX_CACHE_SIZE_MB=2048`, `MAX_CACHE_FILES=200`) and automatic periodic cleanup (`CLEANUP_INTERVAL_MINUTES=5`).
  - Playlist batches produce individual download links plus an on-demand **Download All as ZIP** endpoint (`/api/v1/batches/{id}/zip`).
- **Personal Live Queue & Shared History**:
  - **Personal Queue (browser-scoped):** Each browser/device tracks only the jobs and batches it queued via `localStorage` (synced across tabs). Items automatically dismiss 2 minutes after you click Download (or on page reload once downloaded), with manual dismiss and **Clear finished** controls.
  - **Download History (server-backed):** Paginated, searchable, filterable history across sessions; expired or evicted files stay in history and can be re-queued in one click.
- **Next.js + shadcn/ui Workspace**:
  - Built exclusively with official `shadcn/ui` primitives (`apps/web/src/components/ui/*`), with Light/Dark/System theme switching and live API + FFmpeg health status.
  - Add more components anytime with: `pnpm --filter web dlx shadcn@latest add <component>`

## Manual Setup (For Developers)

If you already have **Node.js 20+**, **pnpm**, and **uv** installed and prefer running commands directly:

1. **Copy environment variables**:
   ```bash
   cp .env.example .env
   ```
   *(Windows PowerShell: `Copy-Item .env.example .env`)*

2. **Install dependencies**:
   ```bash
   pnpm install
   cd apps/api && uv sync
   ```

3. *(Optional)* Run Alembic migrations explicitly (SQLite tables are also auto-created on startup at `./storage/yt_downloader.db`):
   ```bash
   pnpm --filter @yt-downloader/api db:upgrade
   ```

4. **Start both Next.js (`:3000`) and FastAPI (`:8000`) via Turborepo**:
   ```bash
   pnpm dev
   ```
   - Web UI: `http://localhost:3000`
   - FastAPI Swagger Docs: `http://localhost:8000/docs`

## LAN / Phone Access

Both Next.js (`0.0.0.0:3000`) and FastAPI (`0.0.0.0:8000`) bind to all local interfaces by default:

1. Start the app (`start.bat` / `./start.sh` automatically prints your phone URL, or check your PC's LAN IP via `ipconfig` / `ip a`).
2. *(Optional)* Set `LOCAL_IP=<your-pc-ip>` in the root `.env`.
   - Both `apps/web/next.config.ts` and `apps/api/app/config.py` read the root `.env` / `.env.local` directly.
   - Local non-internal IPv4 addresses are also auto-detected by Next.js `allowedDevOrigins`, and RFC 1918 private LAN IPs (`192.168.x.x`, `10.x.x.x`, `172.16-31.x.x`) are allowed automatically by FastAPI CORS. Setting `LOCAL_IP` is useful for explicit overrides, custom hostnames, or VPN/Tailscale IPs.
3. Open `http://<your-pc-ip>:3000` from your phone on the same Wi-Fi/LAN. The frontend automatically points API calls to `http://<your-pc-ip>:8000` while keeping `localhost` working on your PC.
   - *Tip (Windows):* Make sure your network profile is set to **Private** and Windows Firewall allows Node.js (`:3000`) and Python (`:8000`) on Private networks.

## Switching to PostgreSQL (Optional / Deployment)

The backend stays dual-compatible with SQLite and PostgreSQL (verified automatically in `apps/api/tests/test_db_portability.py`). To switch to PostgreSQL later:

1. Start a PostgreSQL instance (locally via `pnpm db:up`, or your managed cloud Postgres).
2. Update `DATABASE_URL` in `.env`:
   ```env
   DATABASE_URL=postgresql+asyncpg://ytdl:ytdl_password@localhost:5432/yt_downloader
   ```
3. Apply migrations and start the API:
   ```bash
   pnpm --filter @yt-downloader/api db:upgrade
   pnpm dev
   ```

## Configuration (`.env`)

Root `.env` (and optional `.env.local` overrides) are shared by both `apps/api` and `apps/web`:

| Variable | Default | Description |
| --- | --- | --- |
| `DATABASE_URL` | `sqlite+aiosqlite:///./storage/yt_downloader.db` | Async SQLAlchemy DB URL (SQLite or `postgresql+asyncpg://...`) |
| `LOCAL_IP` | *(auto-detected)* | Optional LAN IP/hostname added to Next.js `allowedDevOrigins` and FastAPI CORS |
| `ALLOWED_DEV_ORIGINS` | *(empty)* | Extra comma-separated hostnames/IPs (e.g. Tailscale or `*.local`) for Next.js dev HMR |
| `API_HOST` / `API_PORT` | `0.0.0.0` / `8000` | FastAPI dev server bind host and port |
| `WEB_PORT` | `3000` | Next.js dev/start port and default localhost/LAN CORS port |
| `CORS_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | Explicit comma-separated CORS origins |
| `NEXT_PUBLIC_API_URL` | `http://localhost:<API_PORT>` | Optional backend API URL override (defaults from `API_PORT` and auto-rewrites `localhost` to LAN host on other devices) |
| `STORAGE_DIR` | `./storage` | Directory for cached media, temp files, ZIPs, and default SQLite DB |
| `FILE_TTL_HOURS` | `1` | Hours before cached media files expire and are cleaned up |
| `INFO_CACHE_TTL_MINUTES` | `30` | Minutes to cache `/api/v1/info` metadata lookups |
| `CLEANUP_INTERVAL_MINUTES` | `5` | Background cleanup and cache-limit enforcement interval |
| `MAX_CACHE_SIZE_MB` | `2048` | Max cached disk usage in MB (`0` disables size cap) |
| `MAX_CACHE_FILES` | `200` | Max cached media files (`0` disables count cap) |
| `MAX_CONCURRENT_JOBS` | `3` | Max concurrent `yt-dlp` / FFmpeg conversion workers |
| `YTDLP_COOKIES_FILE` | *(unset)* | Optional path to a Netscape `cookies.txt` file for age-restricted/bot-checked videos |
| `YTDLP_COOKIES_FROM_BROWSER` | *(unset)* | Optional browser name (e.g. `chrome`, `firefox`) for `yt-dlp --cookies-from-browser` |

## API Endpoints

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/health` | Health check (`ffmpeg` + `yt-dlp` version) |
| `POST` | `/api/v1/info` | Inspect single video or playlist (`mode`: `auto` \| `video` \| `playlist`) |
| `POST` | `/api/v1/downloads` | Queue single video download (`{ link, option: { type, quality } }`) |
| `GET` | `/api/v1/jobs/{id}` | Job snapshot & download URL |
| `GET` | `/api/v1/jobs/{id}/events` | Live SSE progress stream |
| `POST` | `/api/v1/jobs/{id}/cancel` | Cancel queued/active job |
| `POST` | `/api/v1/jobs/{id}/retry` | Retry failed/cancelled/expired job |
| `GET` | `/api/v1/jobs/{id}/file` | Download converted MP3/MP4 file |
| `POST` | `/api/v1/batches` | Queue playlist batch conversion |
| `GET` | `/api/v1/batches` | List recent batches |
| `GET` | `/api/v1/batches/{id}` | Batch snapshot + child jobs |
| `GET` | `/api/v1/batches/{id}/events` | Live SSE batch progress stream |
| `GET` | `/api/v1/batches/{id}/zip` | Download all completed batch files as `.zip` |
| `GET` | `/api/v1/history` | Paginated, filterable job history |
| `DELETE` | `/api/v1/history/{id}` | Delete history entry (and unreferenced file) |

## Commands

```bash
start.bat                                   # Windows one-click setup & launch
./start.sh                                  # macOS / Linux one-click setup & launch
pnpm dev                                    # Run web + api natively with Turborepo (SQLite default)
pnpm build                                  # Build all workspaces
pnpm typecheck                              # Type-check all workspaces
pnpm lint                                   # Lint web (ESLint) + api (Ruff)
pnpm test                                   # Run backend pytest suite (includes SQLite + Postgres & FFmpeg checks)
pnpm --filter @yt-downloader/api db:upgrade # Apply Alembic migrations to DATABASE_URL
pnpm db:up                                  # Optional: start local PostgreSQL container
pnpm db:down                                # Optional: stop local PostgreSQL container
pnpm db:logs                                # Optional: tail local PostgreSQL container logs
```
