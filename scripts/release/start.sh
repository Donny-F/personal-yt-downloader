#!/usr/bin/env bash
set -euo pipefail

SETUP_ONLY=0
NO_BROWSER=0
PLAIN=0
HIDE_LOGS=0
UPDATE_YTDLP=0
SKIP_YTDLP_CHECK=0

print_usage() {
  cat <<'EOF'
Personal YT Downloader (Standalone macOS / Linux Launcher)

Usage:
  ./start.sh [--setup-only] [--no-browser] [--plain] [--hide-logs] [--update-ytdlp] [--skip-ytdlp-check] [--help]

Options:
  --setup-only        Install/verify Python runtime and dependencies, then exit.
  --no-browser        Start the server without automatically opening your browser.
  --plain             Disable the sticky pinned-header TUI and stream plain logs.
  --hide-logs         Start with server logs hidden (press [L] to toggle).
  --update-ytdlp      Upgrade yt-dlp immediately without prompting.
  --skip-ytdlp-check  Skip checking PyPI for yt-dlp updates on startup.
  -h, --help          Show this help message.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --setup-only) SETUP_ONLY=1 ;;
    --no-browser) NO_BROWSER=1 ;;
    --plain) PLAIN=1 ;;
    --hide-logs) HIDE_LOGS=1 ;;
    --update-ytdlp) UPDATE_YTDLP=1 ;;
    --skip-ytdlp-check) SKIP_YTDLP_CHECK=1 ;;
    -h|--help) print_usage; exit 0 ;;
    *)
      echo "[ERROR] Unknown option: $1" >&2
      echo "Run './start.sh --help' for usage." >&2
      exit 1
      ;;
  esac
  shift
done

APP_ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$APP_ROOT"

for extra_dir in "$HOME/.local/bin" "$HOME/.cargo/bin"; do
  if [ -d "$extra_dir" ]; then
    case ":$PATH:" in
      *":$extra_dir:"*) ;;
      *) export PATH="$extra_dir:$PATH" ;;
    esac
  fi
done

echo ""
echo "[1/4] Checking uv (Python runtime manager)..."
if ! command -v uv >/dev/null 2>&1; then
  echo "  uv not found. Installing standalone uv..."
  curl -LsSf https://astral.sh/uv/install.sh | sh
  for extra_dir in "$HOME/.local/bin" "$HOME/.cargo/bin"; do
    if [ -d "$extra_dir" ]; then
      case ":$PATH:" in
        *":$extra_dir:"*) ;;
        *) export PATH="$extra_dir:$PATH" ;;
      esac
    fi
  done
fi

if ! command -v uv >/dev/null 2>&1; then
  echo "  [ERROR] uv could not be installed. See https://docs.astral.sh/uv/getting-started/installation/" >&2
  exit 1
fi
echo "  [OK] $(uv --version)"

echo ""
echo "[2/4] Checking environment file (.env)..."
if [ ! -f "$APP_ROOT/.env" ]; then
  if [ -f "$APP_ROOT/.env.example" ]; then
    cp "$APP_ROOT/.env.example" "$APP_ROOT/.env"
    echo "  [OK] Created .env from .env.example."
  else
    echo "  [WARN] .env not found; using built-in defaults."
  fi
else
  echo "  [OK] Using existing .env."
fi

echo ""
echo "[3/4] Syncing Python runtime & dependencies..."
API_DIR="$APP_ROOT/api"
if [ ! -d "$API_DIR" ]; then
  echo "  [ERROR] Backend directory not found at: $API_DIR" >&2
  exit 1
fi

HAS_SYSTEM_FFMPEG=0
UV_SYNC_ARGS=(sync --no-dev)
if command -v ffmpeg >/dev/null 2>&1; then
  HAS_SYSTEM_FFMPEG=1
  echo "  [OK] System FFmpeg detected on PATH (skipping ~100 MB bundled FFmpeg download)."
else
  echo "  System FFmpeg not found on PATH; including bundled FFmpeg fallback."
  UV_SYNC_ARGS+=(--extra bundled-ffmpeg)
fi

(cd "$API_DIR" && uv "${UV_SYNC_ARGS[@]}")
echo "  [OK] Backend dependencies ready."

if [ "$SKIP_YTDLP_CHECK" -eq 0 ] && { [ "$UPDATE_YTDLP" -eq 1 ] || [ "$SETUP_ONLY" -eq 0 ]; }; then
  CHECK_ARGS=(run --no-sync python -m app.cli --check-ytdlp-only)
  if [ "$UPDATE_YTDLP" -eq 1 ]; then CHECK_ARGS+=(--update-ytdlp); fi
  if [ "$HAS_SYSTEM_FFMPEG" -eq 0 ]; then CHECK_ARGS+=(--bundled-ffmpeg); fi
  set +e
  (cd "$API_DIR" && uv "${CHECK_ARGS[@]}")
  CHECK_EXIT=$?
  set -e
  if [ "$CHECK_EXIT" -eq 130 ]; then
    exit 0
  fi
fi

if [ "$SETUP_ONLY" -eq 1 ]; then
  echo ""
  echo "[4/4] Setup complete!"
  echo "  [OK] Run ./start.sh to launch Personal YT Downloader."
  exit 0
fi

echo ""
echo "[4/4] Starting Personal YT Downloader..."
CLI_ARGS=(run --no-sync python -m app.cli --skip-ytdlp-check)
if [ "$NO_BROWSER" -eq 1 ]; then CLI_ARGS+=(--no-browser); fi
if [ "$PLAIN" -eq 1 ]; then CLI_ARGS+=(--plain); fi
if [ "$HIDE_LOGS" -eq 1 ]; then CLI_ARGS+=(--hide-logs); fi
if [ "$HAS_SYSTEM_FFMPEG" -eq 0 ]; then CLI_ARGS+=(--bundled-ffmpeg); fi

exec bash -c 'cd "$1" && shift && exec uv "$@"' _ "$API_DIR" "${CLI_ARGS[@]}"
