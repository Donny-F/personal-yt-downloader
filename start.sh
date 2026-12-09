#!/usr/bin/env bash
set -euo pipefail

SETUP_ONLY=0
NO_BROWSER=0
DEV_MODE=0
REBUILD=0
UPDATE_YTDLP=0
SKIP_YTDLP_CHECK=0
USE_TUI=0

print_usage() {
  cat <<'EOF'
Personal YT Downloader Launcher (macOS / Linux)

Usage:
  ./start.sh [--setup-only] [--no-browser] [--dev] [--rebuild] [--update-ytdlp] [--skip-ytdlp-check] [--tui] [--help]

Options:
  --setup-only        Install/verify tools and dependencies, then exit without starting servers.
  --no-browser        Start servers without opening the web app in your browser automatically.
  --dev               Run in development mode (Next.js HMR + FastAPI auto-reload) instead of production build mode.
  --rebuild           Force a fresh production build of the web app before launching.
  --update-ytdlp      Upgrade yt-dlp to the latest version immediately without prompting.
  --skip-ytdlp-check  Skip checking PyPI for yt-dlp updates on startup.
  --tui               Launch in dev mode with the Turborepo split-pane TUI (pnpm dev).
  -h, --help          Show this help message.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --setup-only)
      SETUP_ONLY=1
      ;;
    --no-browser)
      NO_BROWSER=1
      ;;
    --dev)
      DEV_MODE=1
      ;;
    --rebuild)
      REBUILD=1
      ;;
    --update-ytdlp)
      UPDATE_YTDLP=1
      ;;
    --skip-ytdlp-check)
      SKIP_YTDLP_CHECK=1
      ;;
    --tui)
      USE_TUI=1
      ;;
    -h|--help)
      print_usage
      exit 0
      ;;
    *)
      echo "[ERROR] Unknown option: $1" >&2
      echo "Run './start.sh --help' for usage." >&2
      exit 1
      ;;
  esac
  shift
done

REPO_ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$REPO_ROOT"

USE_NPX_PNPM=0
WATCHER_PID=""

prepend_path_dir() {
  local dir="$1"
  if [ -d "$dir" ]; then
    case ":$PATH:" in
      *":$dir:"*) ;;
      *) export PATH="$dir:$PATH" ;;
    esac
  fi
}

refresh_path() {
  prepend_path_dir "$HOME/.cargo/bin"
  prepend_path_dir "$HOME/.local/bin"
}

is_npm_prefix_writable() {
  local prefix="$1"
  [ -n "$prefix" ] || return 1

  if [ -d "$prefix/lib/node_modules" ]; then
    [ -w "$prefix/lib/node_modules" ] || return 1
  elif [ -d "$prefix" ]; then
    [ -w "$prefix" ] || return 1
  else
    return 1
  fi

  if [ -d "$prefix/bin" ]; then
    [ -w "$prefix/bin" ] || return 1
  else
    [ -w "$prefix" ] || return 1
  fi

  return 0
}

run_pnpm() {
  if [ "$USE_NPX_PNPM" -eq 1 ]; then
    npx --yes pnpm@12.26.0 "$@"
  else
    pnpm "$@"
  fi
}

detect_lan_ip() {
  local ip=""

  # macOS: check primary Wi-Fi / Ethernet interfaces
  if command -v ipconfig >/dev/null 2>&1; then
    local iface
    for iface in en0 en1; do
      ip="$(ipconfig getifaddr "$iface" 2>/dev/null || true)"
      if [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] && [[ "$ip" != 127.* ]] && [[ "$ip" != 169.254.* ]]; then
        printf '%s\n' "$ip"
        return 0
      fi
    done
  fi

  # Linux: default route source IP
  if command -v ip >/dev/null 2>&1; then
    ip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src") {print $(i+1); exit}}' || true)"
    if [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] && [[ "$ip" != 127.* ]] && [[ "$ip" != 169.254.* ]]; then
      printf '%s\n' "$ip"
      return 0
    fi
  fi

  # Linux fallback: hostname -I
  if command -v hostname >/dev/null 2>&1; then
    local candidates candidate fallback=""
    candidates="$(hostname -I 2>/dev/null || true)"
    for candidate in $candidates; do
      if [[ "$candidate" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] && [[ "$candidate" != 127.* ]] && [[ "$candidate" != 169.254.* ]]; then
        case "$candidate" in
          192.168.*|10.*)
            printf '%s\n' "$candidate"
            return 0
            ;;
          172.1[6-9].*|172.2[0-9].*|172.3[0-1].*)
            if [ -z "$fallback" ]; then
              fallback="$candidate"
            fi
            ;;
          *)
            if [ -z "$fallback" ]; then
              fallback="$candidate"
            fi
            ;;
        esac
      fi
    done
    if [ -n "$fallback" ]; then
      printf '%s\n' "$fallback"
      return 0
    fi
  fi

  return 0
}

read_env_file_value() {
  local file="$1"
  local target_key="$2"
  [ -f "$file" ] || return 0

  local found=""
  local raw_line trimmed key val
  while IFS= read -r raw_line || [ -n "$raw_line" ]; do
    raw_line="${raw_line%$'\r'}"
    trimmed="${raw_line#"${raw_line%%[![:space:]]*}"}"
    [ -n "$trimmed" ] || continue
    case "$trimmed" in
      \#*) continue ;;
    esac
    case "$trimmed" in
      export\ *) trimmed="${trimmed#export }" ;;
    esac
    case "$trimmed" in
      *=*) ;;
      *) continue ;;
    esac
    key="${trimmed%%=*}"
    key="${key#"${key%%[![:space:]]*}"}"
    key="${key%"${key##*[![:space:]]}"}"
    [ "$key" = "$target_key" ] || continue

    val="${trimmed#*=}"
    val="${val#"${val%%[![:space:]]*}"}"
    val="${val%"${val##*[![:space:]]}"}"
    if [[ "$val" == \"*\" && ${#val} -ge 2 ]]; then
      val="${val:1:${#val}-2}"
    elif [[ "$val" == \'*\' && ${#val} -ge 2 ]]; then
      val="${val:1:${#val}-2}"
    else
      val="${val%%[[:space:]]#*}"
      val="${val%"${val##*[![:space:]]}"}"
    fi
    found="$val"
  done < "$file"

  if [ -n "$found" ]; then
    printf '%s\n' "$found"
  fi
}

get_configured_port() {
  local key="$1"
  local default_port="$2"
  local raw=""

  if [ -n "${!key:-}" ]; then
    raw="${!key}"
  else
    raw="$(read_env_file_value "$REPO_ROOT/.env.local" "$key")"
    if [ -z "$raw" ]; then
      raw="$(read_env_file_value "$REPO_ROOT/.env" "$key")"
    fi
  fi

  if [[ "$raw" =~ ^[0-9]+$ ]] && [ "$raw" -ge 1 ] && [ "$raw" -le 65535 ]; then
    printf '%s\n' "$raw"
  else
    printf '%s\n' "$default_port"
  fi
}

cleanup_watcher() {
  if [ -n "$WATCHER_PID" ] && kill -0 "$WATCHER_PID" 2>/dev/null; then
    kill "$WATCHER_PID" 2>/dev/null || true
    wait "$WATCHER_PID" 2>/dev/null || true
  fi
}

start_browser_watcher() {
  local url="$1"
  local port="$2"
  (
    trap - EXIT
    set +e
    local elapsed=0
    local ready=0
    while [ "$elapsed" -lt 60 ]; do
      if command -v curl >/dev/null 2>&1; then
        if curl -sS --max-time 2 -o /dev/null "$url" 2>/dev/null; then
          ready=1
          break
        fi
      elif command -v wget >/dev/null 2>&1; then
        if wget -q --spider --timeout=2 "$url" 2>/dev/null; then
          ready=1
          break
        fi
      else
        if (exec 3<>/dev/tcp/127.0.0.1/"$port") 2>/dev/null; then
          ready=1
          break
        fi
      fi
      sleep 1
      elapsed=$((elapsed + 1))
    done

    if [ "$ready" -eq 1 ]; then
      if command -v open >/dev/null 2>&1; then
        open "$url" >/dev/null 2>&1 || true
      elif command -v xdg-open >/dev/null 2>&1; then
        xdg-open "$url" >/dev/null 2>&1 || true
      fi
    fi
  ) </dev/null >/dev/null 2>&1 &
  WATCHER_PID=$!
}

echo ""
echo "=================================================="
echo "  Personal YT Downloader - One-Click Setup & Launcher"
echo "=================================================="

refresh_path

# ------------------------------------------------------------------
# [1/5] Node.js & pnpm
# ------------------------------------------------------------------
echo ""
echo "[1/5] Checking Node.js & pnpm..."

if ! command -v node >/dev/null 2>&1; then
  echo "  [ERROR] Node.js is required to run Personal YT Downloader." >&2
  echo "  Install Node.js (LTS) using one of these options:" >&2
  echo "    - macOS (Homebrew): brew install node" >&2
  echo "    - macOS / Linux:    https://nodejs.org/" >&2
  echo "  Then re-run ./start.sh." >&2
  exit 1
fi

echo "  [OK] Node.js $(node --version)"

if ! command -v pnpm >/dev/null 2>&1; then
  if command -v npm >/dev/null 2>&1; then
    NPM_PREFIX="$(npm prefix -g 2>/dev/null || true)"
    if is_npm_prefix_writable "$NPM_PREFIX"; then
      echo "  pnpm not found. Installing pnpm@12.26.0 via npm..."
      npm install -g pnpm@12.26.0 || true
      prepend_path_dir "$NPM_PREFIX/bin"
    else
      echo "  Global npm prefix is not writable; skipping global pnpm install."
    fi
  fi
fi

if command -v pnpm >/dev/null 2>&1 && pnpm --version >/dev/null 2>&1; then
  echo "  [OK] pnpm $(pnpm --version)"
else
  if command -v npx >/dev/null 2>&1; then
    USE_NPX_PNPM=1
    echo "  [WARN] pnpm binary not available on PATH; using 'npx --yes pnpm@12.26.0' fallback."
  else
    echo "  [ERROR] Neither pnpm nor npx is available. Please reinstall Node.js from https://nodejs.org/" >&2
    exit 1
  fi
fi

# ------------------------------------------------------------------
# [2/5] uv (auto-manages Python 3.11+)
# ------------------------------------------------------------------
echo ""
echo "[2/5] Checking uv (Python runtime manager)..."

if ! command -v uv >/dev/null 2>&1; then
  echo "  uv not found. Installing standalone uv..."
  if ! command -v curl >/dev/null 2>&1; then
    echo "  [ERROR] curl is required to auto-install uv." >&2
    echo "  Please install curl or install uv manually from: https://docs.astral.sh/uv/getting-started/installation/" >&2
    exit 1
  fi
  curl -LsSf https://astral.sh/uv/install.sh | sh
  refresh_path
fi

if ! command -v uv >/dev/null 2>&1 || ! uv --version >/dev/null 2>&1; then
  echo "  [ERROR] uv could not be installed or verified." >&2
  echo "  Please install uv manually from: https://docs.astral.sh/uv/getting-started/installation/" >&2
  exit 1
fi

echo "  [OK] $(uv --version)"

# ------------------------------------------------------------------
# [3/5] Environment file (.env)
# ------------------------------------------------------------------
echo ""
echo "[3/5] Checking environment file (.env)..."

if [ ! -f "$REPO_ROOT/.env" ]; then
  if [ -f "$REPO_ROOT/.env.example" ]; then
    cp "$REPO_ROOT/.env.example" "$REPO_ROOT/.env"
    echo "  [OK] Created .env from .env.example."
  else
    echo "  [WARN] .env and .env.example were not found; continuing with default settings."
  fi
else
  echo "  [OK] Using existing .env."
fi

# ------------------------------------------------------------------
# [4/5] Install dependencies
# ------------------------------------------------------------------
echo ""
echo "[4/5] Installing dependencies..."

echo "  Installing Node.js workspace dependencies (pnpm install)..."
run_pnpm install
echo "  [OK] Frontend & workspace dependencies ready."

echo "  Installing backend dependencies & Python runtime (uv sync in apps/api)..."
(cd "$REPO_ROOT/apps/api" && uv sync)
echo "  [OK] Backend dependencies ready."

YTDLP_CHECK_HELPER="$REPO_ROOT/scripts/check-ytdlp-update.mjs"
if [ "$SKIP_YTDLP_CHECK" -eq 0 ] && [ -f "$YTDLP_CHECK_HELPER" ]; then
  if [ "$UPDATE_YTDLP" -eq 1 ] || [ "$SETUP_ONLY" -eq 0 ]; then
    YTDLP_ARGS=("$YTDLP_CHECK_HELPER")
    if [ "$UPDATE_YTDLP" -eq 1 ]; then
      YTDLP_ARGS+=("--update")
    fi
    set +e
    node "${YTDLP_ARGS[@]}"
    YTDLP_EXIT=$?
    set -e
    if [ "$YTDLP_EXIT" -eq 130 ]; then
      exit 0
    fi
  fi
fi

if [ "$SETUP_ONLY" -eq 1 ]; then
  if [ "$REBUILD" -eq 1 ]; then
    BUILD_HELPER="$REPO_ROOT/scripts/ensure-web-build.mjs"
    if [ ! -f "$BUILD_HELPER" ]; then
      echo "  [ERROR] Build helper script not found at: $BUILD_HELPER" >&2
      exit 1
    fi
    echo ""
    echo "Building web production bundle..."
    node "$BUILD_HELPER" --force
  fi
  echo ""
  echo "=================================================="
  echo "  Setup complete! All tools and dependencies are ready."
  echo "  Run ./start.sh anytime to launch Personal YT Downloader."
  echo "=================================================="
  echo ""
  exit 0
fi

# ------------------------------------------------------------------
# [5/5] Launch Personal YT Downloader
# ------------------------------------------------------------------
echo ""
echo "[5/5] Launching Personal YT Downloader..."

LAN_IP="$(detect_lan_ip)"
RESOLVED_WEB_PORT="$(get_configured_port WEB_PORT 3000)"
RESOLVED_API_PORT="$(get_configured_port API_PORT 8000)"

if [ "$USE_TUI" -eq 1 ]; then
  echo ""
  echo "=================================================="
  echo "  Personal YT Downloader is starting..."
  echo "--------------------------------------------------"
  echo "  On this PC:    http://localhost:${RESOLVED_WEB_PORT}"
  if [ -n "$LAN_IP" ]; then
    echo "  On your phone: http://${LAN_IP}:${RESOLVED_WEB_PORT}  (same Wi-Fi)"
  fi
  echo "  API Docs:      http://localhost:${RESOLVED_API_PORT}/docs"
  echo "--------------------------------------------------"
  echo "  Press Ctrl+C to stop."
  echo "=================================================="
  echo ""

  trap cleanup_watcher EXIT

  if [ "$NO_BROWSER" -eq 0 ]; then
    start_browser_watcher "http://localhost:${RESOLVED_WEB_PORT}" "$RESOLVED_WEB_PORT"
  fi

  run_pnpm dev
  exit $?
fi

LAUNCHER_MODE="prod"
if [ "$DEV_MODE" -eq 1 ]; then
  LAUNCHER_MODE="dev"
fi

if [ "$LAUNCHER_MODE" = "prod" ]; then
  BUILD_HELPER="$REPO_ROOT/scripts/ensure-web-build.mjs"
  if [ ! -f "$BUILD_HELPER" ]; then
    echo "  [ERROR] Build helper script not found at: $BUILD_HELPER" >&2
    exit 1
  fi
  BUILD_ARGS=("$BUILD_HELPER")
  if [ "$REBUILD" -eq 1 ]; then
    BUILD_ARGS+=("--force")
  fi
  node "${BUILD_ARGS[@]}"
fi

LAUNCHER_PATH="$REPO_ROOT/scripts/launcher.mjs"
if [ ! -f "$LAUNCHER_PATH" ]; then
  echo "  [ERROR] Launcher script not found at: $LAUNCHER_PATH" >&2
  exit 1
fi

LAUNCHER_ARGS=(
  "$LAUNCHER_PATH"
  "--mode" "$LAUNCHER_MODE"
  "--web-port" "$RESOLVED_WEB_PORT"
  "--api-port" "$RESOLVED_API_PORT"
)
if [ -n "$LAN_IP" ]; then
  LAUNCHER_ARGS+=("--detected-lan-ip" "$LAN_IP")
fi
if [ "$NO_BROWSER" -eq 1 ]; then
  LAUNCHER_ARGS+=("--no-browser")
fi

exec node "${LAUNCHER_ARGS[@]}"
