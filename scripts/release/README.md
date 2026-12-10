# Personal YT Downloader (Standalone Release)

Lightweight, prebuilt bundle — **no Node.js, no `pnpm`, no `node_modules`, and no frontend build step required**.

## Quick Start

### Windows
Double-click **`start.bat`** (or run `start.bat` in PowerShell / Command Prompt).

### macOS / Linux
```bash
chmod +x start.sh
./start.sh
```

On first run, the launcher automatically installs [`uv`](https://docs.astral.sh/uv/) (if needed), creates a lightweight Python environment in `api/.venv`, and opens the app at **`http://localhost:8000`**.

- If **`ffmpeg`** is already on your `PATH`, the launcher reuses it and skips the ~100 MB bundled FFmpeg wheel.
- Otherwise, it automatically includes the bundled `imageio-ffmpeg` binary so MP3/MP4 conversion works out of the box.

## Configuration (`.env`)

Edit `.env` and restart — **no rebuild is ever needed**:
- `PORT=8000` — Change the port for both the Web UI and API.
- `LOCAL_IP=` — Optional LAN IP override for the Phone QR code (auto-detected by default).
- `FILE_TTL_MINUTES=60` / `MAX_CACHE_SIZE_MB=2048` — Media cache retention limits.
- `YTDLP_COOKIES_FILE` / `YTDLP_COOKIES_FROM_BROWSER` — Optional cookies for age-restricted videos.

## Useful Launcher Flags & Hotkeys

- **Hotkeys (sticky terminal UI):** `[O]` Open browser • `[Q]` Toggle Phone QR • `[L]` Hide/Show logs • `[C]` Clear logs • `↑`/`↓`/`PgUp`/`PgDn`/`End` Scroll logs • `Ctrl+C` Stop
- **Windows:** `start.bat -UpdateYtDlp`, `start.bat -NoBrowser`, `start.bat -HideLogs`, `start.bat -Plain`, `start.bat -SetupOnly`
- **macOS / Linux:** `./start.sh --update-ytdlp`, `./start.sh --no-browser`, `./start.sh --hide-logs`, `./start.sh --plain`, `./start.sh --setup-only`
