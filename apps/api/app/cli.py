from __future__ import annotations

import argparse
import asyncio
import importlib.util
import io
import os
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import webbrowser
from collections.abc import Sequence

import uvicorn

from app.config import API_DIR, settings
from app.services.system_info import (
    detect_local_lan_ipv4,
    fetch_latest_ytdlp_version,
    is_newer_version,
)
from app.services.youtube import get_ffmpeg_executable, get_yt_dlp_version

DEFAULT_PROMPT_TIMEOUT_SECONDS = 8


def _supports_color() -> bool:
    if os.environ.get("NO_COLOR"):
        return False
    return sys.stdout.isatty()


def _ansi(code: str, text: str) -> str:
    if not _supports_color():
        return text
    return f"\033[{code}m{text}\033[0m"


def _enable_windows_ansi() -> None:
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            return
    if os.name != "nt":
        return
    try:
        import ctypes

        kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
        handle = kernel32.GetStdHandle(-11)  # STD_OUTPUT_HANDLE
        mode = ctypes.c_uint32()
        if kernel32.GetConsoleMode(handle, ctypes.byref(mode)):
            kernel32.SetConsoleMode(handle, mode.value | 0x0004)
    except Exception:  # noqa: BLE001
        return


def _prompt_yes_no_with_timeout(seconds: int) -> str:
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        return "skip"

    if os.name == "nt":
        import msvcrt

        deadline = time.monotonic() + seconds
        last_rem = -1
        while True:
            rem = max(0, int(deadline - time.monotonic() + 0.999))
            if rem != last_rem:
                last_rem = rem
                prompt = (
                    f"\r\033[K  {_ansi('1', 'Update yt-dlp now?')} [y/N] "
                    f"{_ansi('90', f'(continuing in {rem}s...)')} "
                )
                sys.stdout.write(prompt)
                sys.stdout.flush()

            if msvcrt.kbhit():
                raw = msvcrt.getwch()
                sys.stdout.write("\r\033[K")
                sys.stdout.flush()
                if raw == "\x03":
                    return "abort"
                if raw in ("y", "Y"):
                    return "yes"
                if raw in ("n", "N", "\r", "\n", "\x1b"):
                    return "no"

            if time.monotonic() >= deadline:
                sys.stdout.write("\r\033[K")
                sys.stdout.flush()
                return "timeout"
            time.sleep(0.05)

    # POSIX terminal (macOS / Linux)
    import select
    import termios
    import tty

    fd = sys.stdin.fileno()
    old_settings = termios.tcgetattr(fd)
    try:
        tty.setraw(fd)
        deadline = time.monotonic() + seconds
        last_rem = -1
        while True:
            rem = max(0, int(deadline - time.monotonic() + 0.999))
            if rem != last_rem:
                last_rem = rem
                prompt = (
                    f"\r\033[K  {_ansi('1', 'Update yt-dlp now?')} [y/N] "
                    f"{_ansi('90', f'(continuing in {rem}s...)')} "
                )
                sys.stdout.write(prompt)
                sys.stdout.flush()

            wait = min(0.1, max(0.0, deadline - time.monotonic()))
            ready, _, _ = select.select([sys.stdin], [], [], wait)
            if ready:
                ch = sys.stdin.read(1)
                sys.stdout.write("\r\033[K")
                sys.stdout.flush()
                if ch == "\x03":
                    return "abort"
                if ch in ("y", "Y"):
                    return "yes"
                if ch in ("n", "N", "\r", "\n", "\x1b"):
                    return "no"

            if time.monotonic() >= deadline:
                sys.stdout.write("\r\033[K")
                sys.stdout.flush()
                return "timeout"
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, old_settings)


def _needs_bundled_ffmpeg_extra() -> bool:
    if shutil.which("ffmpeg"):
        return False
    return importlib.util.find_spec("imageio_ffmpeg") is not None


def _upgrade_ytdlp(*, include_bundled_ffmpeg: bool | None = None) -> bool:
    uv_bin = shutil.which("uv")
    if not uv_bin:
        print(_ansi("33", "  [WARN] uv binary not found on PATH; skipping yt-dlp upgrade."))
        return False

    keep_bundled = (
        include_bundled_ffmpeg
        if include_bundled_ffmpeg is not None
        else _needs_bundled_ffmpeg_extra()
    )
    sync_cmd = [uv_bin, "sync", "--no-dev"]
    if keep_bundled:
        sync_cmd.extend(["--extra", "bundled-ffmpeg"])

    print(_ansi("36", "  Updating yt-dlp (uv lock --upgrade-package yt-dlp && uv sync)..."))
    lock_res = subprocess.run(
        [uv_bin, "lock", "--upgrade-package", "yt-dlp"],
        cwd=API_DIR,
        check=False,
    )
    if lock_res.returncode != 0:
        print(
            _ansi(
                "33",
                "  [WARN] Could not upgrade yt-dlp lockfile; continuing with current version.",
            )
        )
        return False

    sync_res = subprocess.run(sync_cmd, cwd=API_DIR, check=False)
    if sync_res.returncode != 0:
        print(
            _ansi(
                "33",
                "  [WARN] Could not sync upgraded yt-dlp; continuing with current version.",
            )
        )
        return False

    print(_ansi("32", "  [OK] yt-dlp updated."))
    return True


def check_ytdlp_updates(
    *,
    force_update: bool = False,
    non_interactive: bool = False,
    timeout_seconds: int = DEFAULT_PROMPT_TIMEOUT_SECONDS,
    bundled_ffmpeg: bool | None = None,
) -> int:
    installed = get_yt_dlp_version()
    latest = asyncio.run(fetch_latest_ytdlp_version(timeout_seconds=2.5))

    if force_update:
        if installed and latest and not is_newer_version(installed, latest):
            print(_ansi("32", f"  [OK] yt-dlp {installed} is already up to date."))
            return 0
        _upgrade_ytdlp(include_bundled_ffmpeg=bundled_ffmpeg)
        return 0

    if not installed or not latest:
        return 0

    if not is_newer_version(installed, latest):
        print(_ansi("32", f"  [OK] yt-dlp {installed} is up to date."))
        return 0

    print(_ansi("33", f"  [UPDATE] Newer yt-dlp available: {installed} -> {latest}"))
    if non_interactive or not sys.stdin.isatty() or not sys.stdout.isatty():
        print(
            _ansi(
                "90",
                "  Tip: Run start.bat -UpdateYtDlp (or ./start.sh --update-ytdlp) to upgrade.",
            )
        )
        return 0

    answer = _prompt_yes_no_with_timeout(timeout_seconds)
    if answer == "abort":
        print(_ansi("33", "  Startup cancelled."))
        return 130
    if answer == "yes":
        _upgrade_ytdlp(include_bundled_ffmpeg=bundled_ffmpeg)
    else:
        print(_ansi("90", "  Skipping yt-dlp update for now."))
    return 0


def _render_terminal_qr(url: str) -> list[str]:
    try:
        import segno

        qr = segno.make(url, error="m")
        buf = io.StringIO()
        qr.terminal(out=buf, compact=True, border=1)
        return [line for line in buf.getvalue().splitlines() if line.strip()]
    except Exception:  # noqa: BLE001
        return []


def _format_url(host: str, port: int) -> str:
    return f"http://{host}" if port == 80 else f"http://{host}:{port}"


def _print_startup_banner(port: int, *, standalone_ui: bool) -> tuple[str, str | None]:
    local_url = _format_url("localhost", port)
    lan_ip = detect_local_lan_ipv4()
    lan_url = _format_url(lan_ip, port) if lan_ip else None
    ffmpeg_path = get_ffmpeg_executable()
    if ffmpeg_path:
        ffmpeg_label = (
            "system PATH" if shutil.which("ffmpeg") else "bundled (imageio-ffmpeg)"
        )
    else:
        ffmpeg_label = "missing"

    mode_label = (
        "Standalone (Prebuilt UI + FastAPI on one port)"
        if standalone_ui
        else "API Server"
    )
    border = "=" * 62

    print()
    print(_ansi("36;1", border))
    print(_ansi("1", "  Personal YT Downloader"))
    print(_ansi("90", f"  Mode:    {mode_label}"))
    print(f"  {_ansi('32;1', 'Local:')}   {local_url}")
    if lan_url:
        print(f"  {_ansi('36;1', 'Phone:')}   {lan_url}  {_ansi('90', '(same Wi-Fi)')}")
    print(_ansi("90", f"  yt-dlp:  {get_yt_dlp_version()}  |  FFmpeg: {ffmpeg_label}"))
    print(_ansi("90", "  Press Ctrl+C to stop."))
    print(_ansi("36;1", border))

    if lan_url:
        qr_lines = _render_terminal_qr(lan_url)
        if qr_lines:
            print(_ansi("90", "  Scan with your phone camera:"))
            for line in qr_lines:
                print(f"  {line}")
            print()

    return local_url, lan_url


def _open_browser_when_ready(local_url: str, port: int, stop_event: threading.Event) -> None:
    health_url = f"http://127.0.0.1:{port}/health"
    deadline = time.monotonic() + 20.0
    while not stop_event.is_set() and time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(health_url, timeout=1.0) as resp:
                if resp.status == 200:
                    webbrowser.open(local_url)
                    return
        except (urllib.error.URLError, OSError):
            pass
        stop_event.wait(0.25)


def main(argv: Sequence[str] | None = None) -> int:
    _enable_windows_ansi()
    parser = argparse.ArgumentParser(
        description="Run the Personal YT Downloader standalone server (UI + API).",
    )
    parser.add_argument(
        "--no-browser",
        action="store_true",
        help="Do not automatically open the web UI in the default browser.",
    )
    parser.add_argument(
        "--update-ytdlp",
        action="store_true",
        help="Upgrade yt-dlp immediately without prompting.",
    )
    parser.add_argument(
        "--skip-ytdlp-check",
        action="store_true",
        help="Skip checking PyPI for yt-dlp updates on startup.",
    )
    parser.add_argument(
        "--check-ytdlp-only",
        action="store_true",
        help="Only check/update yt-dlp and exit without starting the server.",
    )
    parser.add_argument(
        "--bundled-ffmpeg",
        action="store_true",
        help="Preserve the bundled-ffmpeg extra when upgrading yt-dlp.",
    )
    args = parser.parse_args(list(argv) if argv is not None else sys.argv[1:])

    if not args.skip_ytdlp_check:
        rc = check_ytdlp_updates(
            force_update=args.update_ytdlp,
            bundled_ffmpeg=True if args.bundled_ffmpeg else None,
        )
        if rc != 0:
            return rc

    if args.check_ytdlp_only:
        return 0

    port = settings.effective_api_port
    standalone_ui = settings.resolved_web_dist_dir is not None
    local_url, _ = _print_startup_banner(port, standalone_ui=standalone_ui)

    stop_event = threading.Event()
    if not args.no_browser:
        threading.Thread(
            target=_open_browser_when_ready,
            args=(local_url, port, stop_event),
            daemon=True,
        ).start()

    try:
        uvicorn.run(
            "app.main:app",
            host=settings.api_host,
            port=port,
            reload=False,
        )
    except KeyboardInterrupt:
        pass
    finally:
        stop_event.set()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
