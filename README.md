# YouTube Downloader (Monorepo)

Full-stack YouTube Downloader API and web workspace built with **FastAPI**, **yt-dlp**, **FFmpeg**, **SQLAlchemy (SQLite by default, PostgreSQL-ready)**, **Next.js (App Router)**, **shadcn/ui**, and **Turborepo**.

## Architecture

```text
yt-downloader/
├── apps/
│   ├── api/                 # FastAPI + uv + SQLAlchemy (async) + Alembic + yt-dlp + FFmpeg
│   └── web/                 # Next.js App Router + Tailwind CSS v4 + shadcn/ui
├── packages/
│   └── shared/              # Shared TypeScript API contracts & formatting helpers
├── docker-compose.yml       # Optional PostgreSQL 17 (if opting out of local SQLite)
├── turbo.json
└── AGENTS.md                # UI component, DB portability & stack conventions
```

## Features

- **Video & Playlist Inspection (`POST /api/v1/info`)**:
  - Single videos return metadata (`title`, `description`, `thumbnail`, `duration`, `channel`, `view_count`), the 4 MP3 bitrates (`96kbps`, `128kbps`, `256kbps`, `320kbps`), and **only the exact native MP4 resolutions** available on that video (with remux vs. H.264 transcode indicators).
  - Playlists use fast `extract_flat` listing so entries appear immediately; individual tracks can be inspected or selected for batch conversion.
  - Active/upcoming livestreams are rejected cleanly.
- **Smart FFmpeg Pipeline**:
  - **MP3**: Encodes with `libmp3lame` at `96 / 128 / 256 / 320 kbps`. Requests outside the standard tiers (e.g. `360kbps`) automatically map to the closest valid MP3 tier (`320kbps`) and return `matched_quality`.
  - **MP4**: Remux-first for native H.264 + AAC streams (`-c:v copy -movflags +faststart`), falling back to `libx264` + `aac` only when the chosen resolution is VP9/AV1/Opus. **Never upscales or resizes video.**
  - Embeds title, channel/artist, and cover thumbnail art (`mutagen` ID3v2 / MP4 atoms) and serves downloads with sanitized human-readable filenames.
- **Async Jobs, Live SSE Progress & Caching**:
  - Bounded in-process async worker pool backed by SQLAlchemy (`jobs`, `batches`, `media_cache`) — defaults to zero-setup local SQLite (`./storage/yt_downloader.db` with WAL mode), with zero-code-change PostgreSQL support via `DATABASE_URL`.
  - Live Server-Sent Events (`/api/v1/jobs/{id}/events`, `/api/v1/batches/{id}/events`) plus REST status snapshots.
  - Instant cache reuse for identical `(video_id, type, matched_quality)` while files are within TTL (default `1h`), with bounded disk cache caps (`MAX_CACHE_SIZE_MB=2048`, `MAX_CACHE_FILES=200`) and automatic periodic cleanup.
  - Playlist batches produce individual download links plus an on-demand **Download All as ZIP** endpoint (`/api/v1/batches/{id}/zip`).
- **Next.js + shadcn/ui Workspace**:
  - Built exclusively with official `shadcn/ui` primitives (`apps/web/src/components/ui/*`).
  - Add more components anytime with: `pnpm --filter web dlx shadcn@latest add <component>`

## Prerequisites

- **Node.js** 20+ & **pnpm**
- **uv** (Python 3.11+)
- **FFmpeg** on your `PATH`
- *(Optional)* **Docker** — only needed if you want to run PostgreSQL locally via `pnpm db:up`

## Quick Start

1. **Copy environment variables** (already pre-populated in `.env`):
   ```bash
   cp .env.example .env
   ```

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

1. Find your PC's LAN IP (e.g. `ipconfig` on Windows, `ip a` / `ifconfig` on macOS/Linux).
2. *(Optional)* Set `LOCAL_IP=<your-pc-ip>` in the root `.env` (local IPv4 addresses are also auto-detected in `apps/web/next.config.ts`, and private LAN IPs are allowed automatically by FastAPI CORS; setting `LOCAL_IP` is handy for custom hostnames, VPN/Tailscale IPs, or explicit overrides).
3. Open `http://<your-pc-ip>:3000` from your phone on the same Wi-Fi/LAN. The frontend automatically points API calls to `http://<your-pc-ip>:8000` while keeping `localhost` working on your PC.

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
pnpm dev        # Run web + api natively with Turborepo (SQLite default, no Docker needed)
pnpm build      # Build all workspaces
pnpm typecheck  # Type-check all workspaces
pnpm lint       # Lint web (ESLint) + api (Ruff)
pnpm test       # Run backend pytest suite (includes SQLite + Postgres portability checks)
pnpm db:up      # Optional: start local PostgreSQL container
pnpm db:down    # Optional: stop local PostgreSQL container
```
