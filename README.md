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

Self-hosted full-stack YouTube MP3 & MP4 downloader with playlist batching, live SSE progress, and one-click local setup.

[Features](#features) • [Getting Started](#getting-started) • [LAN & Phone Access](#lan--phone-access) • [Architecture](#architecture) • [Configuration](#configuration) • [API Reference](#api-reference) • [Troubleshooting](#troubleshooting)

</div>

**Personal YouTube Downloader** is a local-first web workspace and REST API powered by **FastAPI**, **yt-dlp**, **FFmpeg**, **Next.js (App Router)**, and **shadcn/ui** in a **Turborepo** monorepo. Paste a YouTube video or playlist URL to inspect native formats, convert audio or video with embedded metadata, monitor progress in real time, and download individual files or zipped playlists from your PC or phone.

> [!NOTE]
> **Zero-friction defaults:** The backend runs on local SQLite (`./storage/yt_downloader.db`) out of the box—no Docker required—and bundles an automatic FFmpeg fallback (`imageio-ffmpeg`) if system `ffmpeg` is not installed. Swapping to PostgreSQL later requires only changing `DATABASE_URL`.

## Features

- **Video & Playlist Inspection** — Supports `youtube.com/watch`, `youtu.be`, Shorts, `music.youtube.com`, and playlists. Single videos expose 4 MP3 tiers (`96 / 128 / 256 / 320 kbps`) and only the exact native MP4 resolutions available (flagged as remux vs. transcode). Playlists load rapidly via `extract_flat` for selective batch conversion, while active/upcoming livestreams are rejected cleanly.
- **Smart FFmpeg Pipeline** — Uses system `ffmpeg` when available and falls back automatically to bundled `imageio-ffmpeg`. MP3 encodes via `libmp3lame` (mapping out-of-tier bitrates to the closest valid tier). MP4 remuxes native H.264 + AAC streams (`-c:v copy -movflags +faststart`) and transcodes (`libx264` + `aac`) only for VP9/AV1/Opus sources, without ever upscaling. Embeds title, artist/channel, and cover art via `mutagen`.
- **Async Worker Pool & Live SSE Progress** — Processes conversions through a bounded async worker pool (`MAX_CONCURRENT_JOBS=3`) streaming real-time progress over Server-Sent Events (`/events`) with REST status snapshots, cancellation, and retries. Playlist batches support per-track downloads and on-demand `.zip` archives.
- **Bounded Disk Cache & Cleanup** — Serves instant cache hits for identical `(video_id, type, matched_quality)` requests within TTL (default `1h`), enforced by configurable disk size/file caps and a periodic cleanup worker.
- **Personal Queue & Shared History** — Each browser/device keeps its own live queue in `localStorage` (synced across tabs) with automatic dismissal after download, paired with a server-backed, paginated, searchable download history where expired files can be re-queued in one click.
- **Modern UI & LAN Ready** — Built exclusively with `shadcn/ui` components, Light/Dark/System theme switching, live API + FFmpeg health indicators, and automatic LAN API routing for phones on the same Wi-Fi.

## Getting Started

### One-Click Launch (Recommended)

No pre-installed `pnpm`, `uv`, Python, Docker, or FFmpeg required.

#### Windows

1. Clone this repository (or download and extract the ZIP).
2. Double-click **`start.bat`**.

On first run, `start.bat` (via [`scripts/start.ps1`](scripts/start.ps1)) verifies or installs Node.js LTS (via `winget`), sets up `pnpm` (falling back to `npx pnpm`), installs standalone `uv` (which provisions Python 3.11+ and syncs backend dependencies including `yt-dlp` and bundled FFmpeg), creates `.env` from `.env.example`, builds the optimized web bundle automatically (rebuilding only when source files or `API_PORT` / `NEXT_PUBLIC_API_URL` change), launches both servers in production mode via [`scripts/launcher.mjs`](scripts/launcher.mjs) with a pinned status & URL banner above live logs, and opens the web app automatically.

```bat
start.bat -SetupOnly   :: Install tools & dependencies without starting servers
start.bat -NoBrowser   :: Start servers without auto-opening a browser tab
start.bat -NoPause     :: Exit immediately on error without waiting for a keypress
start.bat -Dev         :: Run in dev mode (Next.js HMR + FastAPI auto-reload)
start.bat -Rebuild     :: Force a fresh production build of the web app
start.bat -Tui         :: Launch in dev mode with the Turborepo split-pane TUI (pnpm dev)
```

Inside the launcher window, use `[1]` All / `[2]` Web / `[3]` API to filter logs, `[L]` to hide or show logs, `[O]` to reopen the browser, `↑`/`↓` or `PgUp`/`PgDn` to scroll, and `Ctrl+C` to stop.

#### macOS / Linux

1. Ensure **Node.js 20+** is installed (`brew install node` on macOS, or download from [nodejs.org](https://nodejs.org/)).
2. Run the launcher:

```bash
./start.sh
```

Optional flags: `--setup-only`, `--no-browser`, `--dev`, `--rebuild`, `--tui`, `--help`.

### Manual Setup (Developers)

If you already have **Node.js 20+**, **pnpm**, and **uv** installed:

1. **Create your environment file:**

   ```bash
   cp .env.example .env
   ```

   *(Windows PowerShell: `Copy-Item .env.example .env`)*

2. **Install workspace and Python dependencies:**

   ```bash
   pnpm install
   cd apps/api && uv sync
   ```

3. *(Optional)* **Apply Alembic migrations explicitly** (SQLite tables are also created automatically on startup):

   ```bash
   pnpm --filter @yt-downloader/api db:upgrade
   ```

4. **Start both Next.js (`:3000`) and FastAPI (`:8000`):**

   ```bash
   pnpm dev
   ```

   - **Web Workspace:** `http://localhost:3000`
   - **Swagger / OpenAPI Docs:** `http://localhost:8000/docs`

### Common Commands

| Command | Description |
| --- | --- |
| `pnpm dev` | Run web (`:3000`) and API (`:8000`) concurrently via Turborepo |
| `pnpm build` | Build all workspace packages and apps |
| `pnpm typecheck` | Type-check TypeScript workspaces and compile-check Python modules |
| `pnpm lint` | Lint web (`eslint`) and API (`ruff`) |
| `pnpm test` | Run backend `pytest` suite (including SQLite + PostgreSQL portability tests) |
| `pnpm --filter @yt-downloader/api db:upgrade` | Apply Alembic migrations to `DATABASE_URL` |
| `pnpm db:up` / `pnpm db:down` / `pnpm db:logs` | Manage the optional local PostgreSQL 17 Docker container |

## LAN & Phone Access

Both Next.js (`0.0.0.0:3000`) and FastAPI (`0.0.0.0:8000`) bind to all network interfaces by default:

1. Start the app (`start.bat` or `./start.sh` prints your LAN URL automatically).
2. Open `http://<your-pc-ip>:3000` on your phone or another device on the same Wi-Fi/LAN.
3. The web app automatically routes API requests to `http://<your-pc-ip>:8000` while keeping `localhost` working on the host PC.

> [!TIP]
> Local non-internal IPv4 addresses are auto-detected by Next.js `allowedDevOrigins`, and private RFC 1918 LAN IPs (`192.168.x.x`, `10.x.x.x`, `172.16–31.x.x`) are allowed automatically by FastAPI CORS. Set `LOCAL_IP` or `ALLOWED_DEV_ORIGINS` in `.env` if you use Tailscale, custom hostnames, or `.local` addresses. On Windows, ensure your Wi-Fi/Ethernet profile is set to **Private** and Windows Firewall permits Node.js (`:3000`) and Python (`:8000`).

## Architecture

```text
personal-yt-downloader/
├── apps/
│   ├── api/                 # FastAPI, uv, SQLAlchemy (async), Alembic, yt-dlp, FFmpeg
│   └── web/                 # Next.js App Router, Tailwind CSS v4, shadcn/ui
├── packages/
│   └── shared/              # Shared TypeScript API contracts & formatting helpers
├── scripts/
│   ├── ensure-web-build.mjs # Smart fingerprint check & auto-builder for Next.js prod bundle
│   ├── launcher.mjs         # Cross-platform launcher with pinned status/URL banner & live logs
│   └── start.ps1            # Windows PowerShell 5.1 bootstrap & launcher
├── docs/assets/             # Brand SVG assets (light & dark variants)
├── storage/                 # Runtime data (gitignored): SQLite DB, cached media & ZIPs
├── start.bat / start.sh     # One-click platform launchers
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
| `API_HOST` / `API_PORT` | `0.0.0.0` / `8000` | FastAPI bind host and port |
| `WEB_PORT` | `3000` | Next.js server port and default localhost/LAN CORS port |
| `LOCAL_IP` | *(auto-detected)* | Optional LAN IP or hostname added to Next.js `allowedDevOrigins` and FastAPI CORS |
| `ALLOWED_DEV_ORIGINS` | *(empty)* | Extra comma-separated hostnames/IPs (e.g. Tailscale or `*.local`) for Next.js HMR |
| `CORS_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | Explicit comma-separated allowed CORS origins |
| `NEXT_PUBLIC_API_URL` | `http://localhost:<API_PORT>` | Optional API base URL override (auto-rewrites `localhost` to LAN host on remote devices) |
| `STORAGE_DIR` | `./storage` | Directory for cached media, temp workspace, ZIP archives, and default SQLite DB |
| `FILE_TTL_MINUTES` | `60` | Minutes before cached media files expire and become eligible for cleanup (supports decimals; legacy `FILE_TTL_HOURS` still accepted as fallback) |
| `INFO_CACHE_TTL_MINUTES` | `30` | Minutes to cache `/api/v1/info` metadata lookups |
| `CLEANUP_INTERVAL_MINUTES` | `5` | Interval for background expiration and cache-cap enforcement |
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
| `GET` | `/api/v1/batches/{id}/zip` | Download all completed files in a batch as a `.zip` archive |
| `GET` | `/api/v1/history` | Paginated, filterable job history (`limit`, `offset`, `status`, `media_type`, `q`) |
| `DELETE` | `/api/v1/history/{id}` | Delete a history entry (and remove its disk file if unreferenced) |

### Example Request

```bash
curl -X POST http://localhost:8000/api/v1/downloads \
  -H "Content-Type: application/json" \
  -d '{
    "link": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "option": { "type": "mp3", "quality": "320kbps" }
  }'
```

## Troubleshooting

<details>
<summary><strong>YouTube returns sign-in, age-restriction, or bot-check errors</strong></summary>

Set `YTDLP_COOKIES_FILE=./cookies.txt` (Netscape format) or `YTDLP_COOKIES_FROM_BROWSER=chrome` in `.env`, then restart the backend. Keeping `yt-dlp` updated (`cd apps/api && uv lock --upgrade-package yt-dlp && uv sync`) also resolves most extraction breakages.

</details>

<details>
<summary><strong>Phone or another device on Wi-Fi cannot reach the app</strong></summary>

1. Verify both devices are on the same local network.
2. On Windows, switch your network profile to **Private** and allow inbound connections for Node.js (`:3000`) and Python (`:8000`) in Windows Defender Firewall.
3. If accessing over Tailscale or a custom hostname, add the address to `LOCAL_IP` or `ALLOWED_DEV_ORIGINS` in `.env`.

</details>

<details>
<summary><strong>Header shows "FFmpeg missing"</strong></summary>

The API automatically uses `imageio-ffmpeg` when system `ffmpeg` is absent. If the health badge still reports FFmpeg missing, re-sync Python dependencies (`cd apps/api && uv sync`) or install system FFmpeg (`winget install Gyan.FFmpeg` / `brew install ffmpeg`).

</details>

<details>
<summary><strong>Download returns 410 Gone (file expired)</strong></summary>

Cached files expire after `FILE_TTL_MINUTES` (default `60` minutes) or when cache caps (`MAX_CACHE_SIZE_MB` / `MAX_CACHE_FILES`) are reached. Re-queue the item directly from the **History** panel or via `POST /api/v1/jobs/{id}/retry`.

</details>
