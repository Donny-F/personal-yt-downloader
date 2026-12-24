<!-- prettier-ignore -->
<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-stacked-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-stacked-light.svg" />
  <img alt="Personal YT Downloader" src="docs/assets/logo-stacked-light.svg" width="240" />
</picture>

# Personal YouTube Downloader

[![Next.js](https://img.shields.io/badge/Next.js-16-000000?style=flat-square&logo=next.js&logoColor=white)](https://nextjs.org/)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.115+-009688?style=flat-square&logo=fastapi&logoColor=white)](https://fastapi.tiangolo.com/)
[![Python](https://img.shields.io/badge/Python-%3E%3D3.11-3776ab?style=flat-square&logo=python&logoColor=white)](https://www.python.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-3c873a?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Database](https://img.shields.io/badge/DB-SQLite%20%7C%20PostgreSQL-336791?style=flat-square&logo=postgresql&logoColor=white)](https://www.sqlalchemy.org/)

Download YouTube videos and playlists as MP3 or MP4 on your PC or phone — self-hosted locally with one-click setup.

[Quick Start](#quick-start) • [Features](#features) • [Use on Your Phone](#use-on-your-phone) • [For Developers](#for-developers) • [Configuration](#configuration) • [API Reference](#api-reference) • [Troubleshooting](#troubleshooting)

</div>

**Personal YouTube Downloader** is a local-first web app for converting YouTube videos, Shorts, and playlists into MP3 or MP4 files with embedded metadata and cover art. Run it on your computer with one click and access it from your PC browser or any phone on the same Wi-Fi.

> [!NOTE]
> **Zero-friction setup:** No Docker, Python, or FFmpeg pre-installation required. The app uses local SQLite (`./storage/yt_downloader.db`) and a bundled FFmpeg fallback (`imageio-ffmpeg`) out of the box, while keeping PostgreSQL as a drop-in swap via `DATABASE_URL`.

## Quick Start

### Windows

1. Download this repository (**Code → Download ZIP** and extract it, or `git clone`).
2. Double-click **`start.bat`**.
3. Wait for the first-time setup and build to finish — your browser opens automatically once ready.

### macOS / Linux

1. Ensure **Node.js 20+** is installed (`brew install node` on macOS, or download from [nodejs.org](https://nodejs.org/)).
2. Run the launcher from the project folder:

```bash
./start.sh
```

### Inside the Launcher Window

Once running, the launcher pins a status card at the top of the terminal window with live logs underneath:

- **Status indicators** show when both **Web** and **API** are ready.
- **On this PC** & **On your phone** display the exact links to open the app.
- Press **`Ctrl+C`** (or close the window) to stop both servers cleanly.
- Shortcuts: **`[O]`** reopen browser • **`[Q]`** phone QR code • **`[L]`** hide/show logs • **`[1]`** All / **`[2]`** Web / **`[3]`** API • **`↑`/`↓`** or **`PgUp`/`PgDn`** scroll logs.

<details>
<summary><strong>Launcher flags &amp; what happens on first run</strong></summary>

On first run, `start.bat` ([`scripts/start.ps1`](scripts/start.ps1)) and [`start.sh`](start.sh) check or install Node.js (via `winget` on Windows), `pnpm`, and standalone `uv` (which provisions Python 3.11+, `yt-dlp`, and bundled FFmpeg), create `.env` from `.env.example`, check PyPI for newer `yt-dlp` releases (prompting with an 8s auto-skip countdown if an update is available), build the optimized web app via [`scripts/ensure-web-build.mjs`](scripts/ensure-web-build.mjs), and start both servers in production mode via [`scripts/launcher.mjs`](scripts/launcher.mjs).

Subsequent launches skip the build automatically (starting in under a second) and only rebuild when frontend files or `API_PORT` / `NEXT_PUBLIC_API_URL` change.

**Windows (`start.bat`):**

```bat
start.bat -SetupOnly       :: Install tools & dependencies without starting servers
start.bat -NoBrowser       :: Start servers without auto-opening a browser tab
start.bat -NoPause         :: Exit immediately on error without waiting for a keypress
start.bat -Dev             :: Run in dev mode (Next.js HMR + FastAPI auto-reload)
start.bat -Rebuild         :: Force a fresh production build of the web app
start.bat -UpdateYtDlp     :: Upgrade yt-dlp immediately without prompting
start.bat -SkipYtDlpCheck  :: Skip checking PyPI for yt-dlp updates on startup
start.bat -Tui             :: Launch in dev mode with the Turborepo split-pane TUI (pnpm dev)
```

**macOS / Linux (`./start.sh`):**

```bash
./start.sh [--setup-only] [--no-browser] [--dev] [--rebuild] [--update-ytdlp] [--skip-ytdlp-check] [--tui] [--help]
```

</details>

## Features

- **Videos, Shorts & Playlists** — Supports `youtube.com/watch`, `youtu.be`, Shorts, `music.youtube.com`, and playlists. Choose from 4 MP3 tiers (`96 / 128 / 256 / 320 kbps`) or exact native MP4 resolutions (flagged as remux vs. transcode, never upscaled). Playlists load rapidly via `extract_flat` for selective batch downloads and on-demand `.zip` archives; active/upcoming livestreams are rejected cleanly.
- **Smart FFmpeg Pipeline** — Uses system `ffmpeg` when available and falls back automatically to bundled `imageio-ffmpeg`. Encodes MP3 via `libmp3lame`, remuxes native H.264 + AAC streams (`-c:v copy -movflags +faststart`), transcodes (`libx264` + `aac`) only for VP9/AV1/Opus sources, and embeds title, artist/channel, and cover art via `mutagen`.
- **Live Progress & Async Worker Pool** — Runs conversions concurrently (`MAX_CONCURRENT_JOBS=3`) with real-time Server-Sent Events (`/events`) progress updates, cancellation, and one-click retries.
- **Automatic retries** — Most download errors, including YouTube’s bot check, retry after 5, 7, 10, 20, and 30 seconds. The queue explains what happened next to the countdown. Other downloads continue while you wait. When the countdown ends, the retry gets the next free slot without interrupting active downloads. If several retries are ready, the first to finish its countdown goes first. You can cancel at any time. Retries run while the server is on, even with the browser closed. After five unsuccessful retries, use **Retry** to start again. Private, removed, and age-restricted videos skip automatic retries.
- **Personal Queue & Shared History** — Each browser/device keeps its own live queue in `localStorage` (synced across tabs and auto-dismissed after download), paired with a searchable, paginated history where expired files can be re-queued in one click.
- **Playlist settings** — Choose a default format and quality, then change individual tracks to mix MP3 and MP4 in one ZIP. Customized tracks keep their settings when the default changes. Use the reset arrow to restore one track or **Apply to all** to reset every track, including filtered-out tracks.
- **Re-download from the queue** — On a completed video, track, or playlist, choose **Re-download** to change the format or quality or fetch a fresh copy. **Download** still saves the existing file.
- **Re-download from History** — Select items and choose **Re-download** to review formats and qualities, change individual videos, or **Apply to all**. Removing a video from the dialog leaves History intact. **Download** queues the selection as separate files. Use a playlist's **Re-download** button to keep its tracks together in a ZIP. **Force download** skips cached copies.
- **Bulk history removal** — Select individual downloads, a playlist, or the current page. Playlist selection includes all tracks matching your filters, even those not yet expanded. Changing pages or filters clears the selection. Removing items affects shared history and cancels active downloads. **Undo** restores the selected records together, but does not restart cancelled downloads.
- **Bounded Disk Cache & Cleanup** — Serves instant cache hits for repeated `(video_id, type, matched_quality)` requests within TTL (default `60` minutes), enforced by configurable disk size/file caps and a background cleanup worker.
- **Modern UI & LAN Access** — Built with Next.js App Router and `shadcn/ui`, featuring Light/Dark/System themes, live API + FFmpeg health indicators, and automatic LAN routing for phones on the same Wi-Fi.

## Use on Your Phone

Both the web server (`0.0.0.0:3000`) and API (`0.0.0.0:8000`) listen on your local network by default:

1. Start the app with **`start.bat`** or **`./start.sh`**.
2. Scan the **Phone QR** code (click **Phone QR** in the web header, or press **`[Q]`** in the launcher terminal), or type the **`On your phone:`** link pinned at the top of the launcher window (e.g. `http://192.168.1.6:3000`).
3. Open it on your phone or tablet connected to the **same Wi-Fi** — the web app automatically routes API requests to your PC's LAN address while keeping `localhost` working on the host PC.

> [!TIP]
> Private RFC 1918 LAN IPs (`192.168.x.x`, `10.x.x.x`, `172.16–31.x.x`) are allowed automatically by FastAPI CORS. Set `LOCAL_IP` in `.env` if you connect over Tailscale or a custom hostname (this also updates the phone URL in the launcher banner). On Windows, ensure your Wi-Fi/Ethernet network profile is set to **Private** and Windows Firewall allows Node.js (`:3000`) and Python (`:8000`).

## For Developers

Built as a **Turborepo + `pnpm`** monorepo with **Next.js (App Router)** + **Tailwind CSS v4** + **shadcn/ui** (`apps/web`), **FastAPI** + **`uv`** + **SQLAlchemy async** + **Alembic** (`apps/api`), and shared TypeScript API contracts (`packages/shared`).

### Manual Dev Setup

If you already have **Node.js 20+**, **pnpm**, and **uv** installed:

1. **Create your environment file:**

   ```bash
   cp .env.example .env
   ```

   *(Windows PowerShell: `Copy-Item .env.example .env`)*

2. **Install dependencies:**

   ```bash
   pnpm install
   cd apps/api && uv sync
   ```

3. *(Optional)* **Apply Alembic migrations explicitly** (SQLite tables are also created automatically on startup):

   ```bash
   pnpm --filter @yt-downloader/api db:upgrade
   ```

4. **Start both servers with hot reload:**

   ```bash
   pnpm dev
   ```

   - **Web Workspace:** `http://localhost:3000`
   - **Swagger / OpenAPI Docs:** `http://localhost:8000/docs`
   - *(Prefer the pinned-header launcher with HMR & auto-reload? Run `start.bat -Dev` or `./start.sh --dev`.)*

### Common Commands

| Command | Description |
| --- | --- |
| `pnpm dev` | Run web (`:3000`) and API (`:8000`) in dev mode via Turborepo TUI |
| `pnpm build` | Build all workspace packages and apps |
| `pnpm typecheck` | Type-check TypeScript workspaces and compile-check Python modules |
| `pnpm lint` | Lint web (`eslint`) and API (`ruff`) |
| `pnpm test` | Run backend `pytest` suite (including SQLite + PostgreSQL portability tests) |
| `pnpm --filter @yt-downloader/api db:upgrade` | Apply Alembic migrations to `DATABASE_URL` |
| `pnpm db:up` / `pnpm db:down` / `pnpm db:logs` | Manage the optional local PostgreSQL 17 Docker container |

### Project Structure

```text
personal-yt-downloader/
├── apps/
│   ├── api/                 # FastAPI, uv, SQLAlchemy (async), Alembic, yt-dlp, FFmpeg
│   └── web/                 # Next.js App Router, Tailwind CSS v4, shadcn/ui
├── packages/
│   └── shared/              # Shared TypeScript API contracts & formatting helpers
├── scripts/
│   ├── check-ytdlp-update.mjs # Interactive startup check & updater for yt-dlp
│   ├── ensure-web-build.mjs # Smart fingerprint check & auto-builder for Next.js prod bundle
│   ├── launcher.mjs         # Cross-platform launcher with pinned status/URL banner, QR & live logs
│   └── start.ps1            # Windows PowerShell 5.1 bootstrap & launcher
├── docs/assets/             # Brand SVG assets (light & dark variants)
├── storage/                 # Runtime data (gitignored): SQLite DB, cached media & ZIPs
├── start.bat / start.sh     # One-click platform launchers (production mode by default)
├── docker-compose.yml       # Optional PostgreSQL 17 service
└── .env.example             # Root environment template shared by web & api
```

### Switching to PostgreSQL

The backend uses portable SQLAlchemy ORM models and Alembic batch migrations verified against both SQLite and PostgreSQL (`apps/api/tests/test_db_portability.py`). To switch to PostgreSQL:

1. Start PostgreSQL locally via `pnpm db:up` (or provision a managed PostgreSQL instance).
2. Update `DATABASE_URL` in `.env`:

   ```env
   DATABASE_URL=postgresql+asyncpg://ytdl:ytdl_password@localhost:5432/yt_downloader
   ```

3. Run migrations and restart:

   ```bash
   pnpm --filter @yt-downloader/api db:upgrade
   pnpm dev
   ```

## Configuration

The root `.env` (and optional `.env.local` overrides) is loaded directly by both `apps/api` and `apps/web`.

| Variable | Default | Description |
| --- | --- | --- |
| `DATABASE_URL` | `sqlite+aiosqlite:///./storage/yt_downloader.db` | Async SQLAlchemy connection string (SQLite or `postgresql+asyncpg://...`) |
| `API_HOST` / `API_PORT` | `0.0.0.0` / `8000` | FastAPI bind host and port (changing `API_PORT` triggers an automatic web rebuild on next `start.bat` / `./start.sh` run) |
| `WEB_PORT` | `3000` | Next.js server port and default localhost/LAN CORS port |
| `LOCAL_IP` | *(auto-detected)* | Optional LAN IP or hostname added to FastAPI CORS, Next.js dev origins, and the launcher's phone URL |
| `ALLOWED_DEV_ORIGINS` | *(empty)* | Extra comma-separated hostnames/IPs (e.g. Tailscale or `*.local`) for Next.js HMR in dev mode (`-Dev` / `pnpm dev`) |
| `CORS_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | Explicit comma-separated allowed CORS origins |
| `NEXT_PUBLIC_API_URL` | `http://localhost:<API_PORT>` | Optional API base URL override (auto-rewrites `localhost` to LAN host on remote devices; triggers an automatic web rebuild when changed) |
| `STORAGE_DIR` | `./storage` | Directory for cached media, temp workspace, ZIP archives, and default SQLite DB |
| `FILE_TTL_MINUTES` | `60` | Minutes before cached media files expire and become eligible for cleanup (supports decimals; legacy `FILE_TTL_HOURS` still accepted as fallback) |
| `INFO_CACHE_TTL_MINUTES` | `30` | Minutes to cache `/api/v1/info` metadata lookups |
| `CLEANUP_INTERVAL_MINUTES` | `5` | Interval for background expiration and cache-cap enforcement |
| `HISTORY_UNDO_WINDOW_SECONDS` | `15` | Time to undo history removal. During this window, repeat downloads can reuse the cached file. Afterwards, unshared files are deleted without waiting for scheduled cleanup. Files still streaming or locked are retried during cleanup. |
| `MAX_CACHE_SIZE_MB` | `2048` | Maximum disk cache size in MB (`0` disables size limit) |
| `MAX_CACHE_FILES` | `200` | Maximum cached media files (`0` disables count limit) |
| `MAX_CONCURRENT_JOBS` | `3` | Maximum concurrent `yt-dlp` / FFmpeg worker tasks |
| `YTDLP_COOKIES_FILE` | *(unset)* | Optional path to a Netscape `cookies.txt` file for age-restricted or bot-checked videos |
| `YTDLP_COOKIES_FROM_BROWSER` | *(unset)* | Optional browser name (e.g. `chrome`, `firefox`) passed to `yt-dlp --cookies-from-browser` |

> [!IMPORTANT]
> If you frequently hit YouTube bot checks or download age-restricted videos, configure either `YTDLP_COOKIES_FILE` or `YTDLP_COOKIES_FROM_BROWSER` in `.env` and restart the API.

## API Reference

Interactive Swagger documentation is available at `http://localhost:8000/docs` whenever the API is running.

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/health` | Service health (`ffmpeg` availability and `yt-dlp` version) |
| `POST` | `/api/v1/info` | Inspect a video or playlist (`mode`: `auto` \| `video` \| `playlist`, optional `refresh`) |
| `POST` | `/api/v1/downloads` | Queue a single video conversion (`{ link, option: { type, quality } }`) |
| `GET` | `/api/v1/jobs/{id}` | Retrieve job status snapshot and download URL |
| `GET` | `/api/v1/jobs/{id}/events` | Stream live job progress via Server-Sent Events (SSE) |
| `POST` | `/api/v1/jobs/{id}/cancel` | Cancel a queued or active job |
| `POST` | `/api/v1/jobs/{id}/retry` | Re-queue a failed, cancelled, or expired job |
| `GET` | `/api/v1/jobs/{id}/file` | Download the converted MP3/MP4 file |
| `POST` | `/api/v1/batches` | Queue a playlist batch conversion (optionally filtered by `video_ids`) |
| `GET` | `/api/v1/batches` | List recent playlist batches (latest 20) |
| `GET` | `/api/v1/batches/{id}` | Retrieve batch status and child jobs |
| `GET` | `/api/v1/batches/{id}/events` | Stream live batch progress via Server-Sent Events (SSE) |
| `POST` | `/api/v1/batches/{id}/cancel` | Cancel all queued or active jobs in a batch |
| `POST` | `/api/v1/batches/{id}/retry-failed` | Re-queue all failed or cancelled jobs in a batch |
| `GET` | `/api/v1/batches/{id}/zip` | Download all completed files in a batch as a `.zip` archive |
| `GET` | `/api/v1/history` | Group-level paginated, filterable download history (`limit`, `offset`, `batch_preview_limit`, `status`, `media_type`, `q`, `created_after`, `created_before`) where each playlist counts as one entry |
| `GET` | `/api/v1/history/batches/{id}/jobs` | Paginated, filterable track list inside a playlist history entry (`limit`, `offset`, and matching history filters) |
| `DELETE` | `/api/v1/history/{id}` | Soft-delete a history entry (restorable for 15 seconds; file purged after the undo window if unreferenced) |
| `POST` | `/api/v1/history/{id}/restore` | Undo a history deletion while the 15-second undo window is still open |
| `POST` | `/api/v1/history/bulk-delete` | Remove selected history items (`{"job_ids": [...]}`) together |
| `POST` | `/api/v1/history/bulk-restore` | Restore selected history items (`{"job_ids": [...]}`) within the undo window |

### Example Request

```bash
curl -X POST http://localhost:8000/api/v1/downloads \
  -H "Content-Type: application/json" \
  -d '{
    "link": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "option": { "type": "mp3", "quality": "320kbps" }
  }'
```

### Force download

Set `"force_download": true` on `POST /api/v1/downloads` or `POST /api/v1/batches`
to refresh metadata and download fresh copies instead of reusing cached or active
downloads. Only selected videos and their matching output formats and qualities are
invalidated. Previous files remain available through History until normal cleanup;
ongoing transfers are not interrupted. Omit the flag for normal cache reuse.

### Mixed playlist downloads

`POST /api/v1/batches` uses `option` as the default. Set `video_options` to override
individual selected videos. For example, queue two tracks in one playlist-ordered ZIP:

```json
{
  "link": "https://www.youtube.com/playlist?list=PLtest123456",
  "video_ids": ["vid00000001", "vid00000002"],
  "option": { "type": "mp3", "quality": "320kbps" },
  "video_options": {
    "vid00000002": { "type": "mp4", "quality": "1080p" }
  }
}
```

Omit `video_ids` to include the whole playlist. Overrides outside the selection are
rejected. When `has_mixed_options` is true in a batch or History summary, the summary
shows the first track's settings. Read each job for its requested and matched quality.

## Troubleshooting

<details>
<summary><strong>YouTube returns sign-in, age-restriction, or bot-check errors</strong></summary>

Set `YTDLP_COOKIES_FILE=./cookies.txt` (Netscape format) or `YTDLP_COOKIES_FROM_BROWSER=chrome` in `.env`, then restart the app. Keeping `yt-dlp` updated (`cd apps/api && uv lock --upgrade-package yt-dlp && uv sync`) also resolves most extraction breakages.

</details>

<details>
<summary><strong>Phone or another device on Wi-Fi cannot reach the app</strong></summary>

1. Verify both devices are on the same local network.
2. On Windows, switch your network profile to **Private** and allow inbound connections for Node.js (`:3000`) and Python (`:8000`) in Windows Defender Firewall.
3. If accessing over Tailscale or a custom hostname, add the address to `LOCAL_IP` (and `ALLOWED_DEV_ORIGINS` if running in dev mode) in `.env`.

</details>

<details>
<summary><strong>Web UI looks outdated after updating, or first-time build fails</strong></summary>

The first production build requires an internet connection (to install dependencies and fetch web fonts); subsequent launches work offline. To force a clean rebuild of the frontend at any time, run `start.bat -Rebuild` (Windows) or `./start.sh --rebuild` (macOS/Linux).

</details>

<details>
<summary><strong>Header shows "FFmpeg missing"</strong></summary>

The API automatically uses `imageio-ffmpeg` when system `ffmpeg` is absent. If the health badge still reports FFmpeg missing, re-sync Python dependencies (`cd apps/api && uv sync`) or install system FFmpeg (`winget install Gyan.FFmpeg` / `brew install ffmpeg`).

</details>

<details>
<summary><strong>Download returns 410 Gone (file expired)</strong></summary>

Cached files expire after `FILE_TTL_MINUTES` (default `60` minutes) or when cache caps (`MAX_CACHE_SIZE_MB` / `MAX_CACHE_FILES`) are reached. Re-queue the item directly from the **History** panel or via `POST /api/v1/jobs/{id}/retry`.

</details>
