from __future__ import annotations

import argparse
import asyncio
import importlib.util
import io
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import webbrowser
from collections.abc import Sequence
from dataclasses import dataclass, field

from app.config import API_DIR, settings
from app.services.system_info import (
    detect_local_lan_ipv4,
    fetch_latest_ytdlp_version,
    is_newer_version,
)
from app.services.youtube import get_ffmpeg_executable, get_yt_dlp_version

DEFAULT_PROMPT_TIMEOUT_SECONDS = 8
MAX_LOG_ENTRIES = 2000
RENDER_INTERVAL_SECONDS = 0.05
SPINNER_INTERVAL_SECONDS = 0.12
HEALTH_POLL_INTERVAL_SECONDS = 0.4
TOAST_DURATION_SECONDS = 2.6
SPINNER_FRAMES = ("|", "/", "-", "\\")

_SGR_RE = re.compile(r"\x1b\[[0-9;]*m")
_OSC_RE = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
_NON_SGR_CSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[A-LN-Za-ln-z@`~]")
_ESC_OTHER_RE = re.compile(r"\x1b[@-Z\\-_]")
_CTRL_BYTES_RE = re.compile(r"[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f]")


class _Ansi:
    reset = "\x1b[0m"
    bold = "\x1b[1m"
    inverse = "\x1b[7m"
    gray = "\x1b[90m"
    white = "\x1b[37m"
    green = "\x1b[32m"
    yellow = "\x1b[33m"
    cyan = "\x1b[36m"
    bright_red = "\x1b[91m"
    bright_green = "\x1b[92m"
    bright_yellow = "\x1b[93m"
    bright_cyan = "\x1b[96m"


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


def _is_wide_codepoint(code: int) -> bool:
    return code >= 0x1100 and (
        code <= 0x115F
        or code in (0x2329, 0x232A)
        or (0x2E80 <= code <= 0xA4CF and code != 0x303F)
        or (0xAC00 <= code <= 0xD7A3)
        or (0xF900 <= code <= 0xFAFF)
        or (0xFE10 <= code <= 0xFE19)
        or (0xFE30 <= code <= 0xFE6F)
        or (0xFF00 <= code <= 0xFF60)
        or (0xFFE0 <= code <= 0xFFE6)
        or (0x1F300 <= code <= 0x1FAFF)
        or (0x20000 <= code <= 0x3FFFD)
    )


def _char_display_width(ch: str) -> int:
    code = ord(ch)
    if code < 0x20 or (0x7F <= code < 0xA0):
        return 0
    return 2 if _is_wide_codepoint(code) else 1


def visible_width(text: str) -> int:
    stripped = _SGR_RE.sub("", text)
    return sum(_char_display_width(ch) for ch in stripped)


def truncate_ansi(text: str, max_width: int) -> str:
    if max_width <= 0:
        return ""
    width = 0
    idx = 0
    out: list[str] = []
    has_escape = False
    length = len(text)

    while idx < length:
        if text[idx] == "\x1b":
            match = _SGR_RE.match(text, idx)
            if match:
                out.append(match.group(0))
                has_escape = True
                idx = match.end()
                continue
            idx += 1
            continue
        ch = text[idx]
        w = _char_display_width(ch)
        if width + w > max_width:
            break
        out.append(ch)
        width += w
        idx += 1

    if has_escape:
        out.append(_Ansi.reset)
    return "".join(out)


def pad_between(left: str, right: str, total_width: int) -> str:
    left_w = visible_width(left)
    right_w = visible_width(right)
    if left_w + right_w + 1 <= total_width:
        return f"{left}{' ' * (total_width - left_w - right_w)}{right}"
    return truncate_ansi(left, total_width)


def sanitize_log_line(raw_line: str) -> str:
    line = raw_line.rstrip("\n")
    if "\r" in line:
        segments = line.split("\r")
        line = ""
        for seg in reversed(segments):
            if seg:
                line = seg
                break
    line = _OSC_RE.sub("", line)
    line = _NON_SGR_CSI_RE.sub("", line)
    line = _ESC_OTHER_RE.sub("", line)
    line = line.replace("\t", "  ")
    line = _CTRL_BYTES_RE.sub("", line)
    return line


def wrap_ansi_text(
    text: str,
    max_width: int,
    first_prefix: str = "  ",
    cont_prefix: str = "  ",
) -> list[str]:
    width = max(10, max_width)
    first_avail = max(4, width - visible_width(first_prefix))
    cont_avail = max(4, width - visible_width(cont_prefix))

    lines: list[str] = []
    current = first_prefix
    current_width = 0
    avail = first_avail
    active_sgr = ""

    idx = 0
    length = len(text)
    while idx < length:
        if text[idx] == "\x1b":
            match = _SGR_RE.match(text, idx)
            if match:
                seq = match.group(0)
                current += seq
                if seq in ("\x1b[0m", "\x1b[m"):
                    active_sgr = ""
                else:
                    active_sgr += seq
                idx = match.end()
                continue
            idx += 1
            continue

        ch = text[idx]
        w = _char_display_width(ch)
        if current_width + w > avail and current_width > 0:
            lines.append(f"{current}{_Ansi.reset}")
            current = f"{cont_prefix}{active_sgr}"
            current_width = 0
            avail = cont_avail

        current += ch
        current_width += w
        idx += 1

    lines.append(f"{current}{_Ansi.reset}")
    return lines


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


def build_terminal_qr(url: str) -> tuple[list[str], int] | None:
    try:
        import segno

        qr = segno.make(url, error="m")
        buf = io.StringIO()
        qr.terminal(out=buf, compact=True, border=1)
        lines = [line for line in buf.getvalue().splitlines() if line.strip()]
        if not lines:
            return None
        width = max(visible_width(line) for line in lines)
        return lines, width
    except Exception:  # noqa: BLE001
        return None


def _format_url(host: str, port: int) -> str:
    return f"http://{host}" if port == 80 else f"http://{host}:{port}"


def _detect_ffmpeg_label() -> str:
    if not get_ffmpeg_executable():
        return "missing"
    return "system PATH" if shutil.which("ffmpeg") else "bundled"


@dataclass
class _LogEntry:
    text: str
    wrap_cols: int = 0
    wrapped_rows: list[str] = field(default_factory=list)


@dataclass
class TuiConfig:
    port: int
    local_url: str
    lan_url: str | None
    docs_url: str
    standalone_ui: bool
    ytdlp_version: str
    ffmpeg_label: str
    no_browser: bool = False
    logs_hidden: bool = False
    qr_art: tuple[list[str], int] | None = None


@dataclass
class TuiState:
    status: str = "starting"  # "starting" | "ready" | "error" | "stopped"
    exit_code: int | None = None
    logs: list[_LogEntry] = field(default_factory=list)
    logs_visible: bool = True
    qr_visible: bool = False
    scroll_offset: int = 0
    spinner_index: int = 0
    browser_opened: bool = False
    shutting_down: bool = False
    toast_text: str = ""
    toast_expires_at: float = 0.0
    ytdlp_update_hint: str = ""


def _format_status_badge(state: TuiState) -> str:
    if state.status == "ready":
        return f"{_Ansi.bright_green}● Server: Ready{_Ansi.reset}"
    if state.status == "starting":
        frame = SPINNER_FRAMES[state.spinner_index % len(SPINNER_FRAMES)]
        return f"{_Ansi.bright_yellow}{frame} Server: Starting{_Ansi.reset}"
    if state.status == "error":
        detail = f" ({state.exit_code})" if state.exit_code is not None else ""
        return f"{_Ansi.bright_red}× Server: Error{detail}{_Ansi.reset}"
    return f"{_Ansi.gray}○ Server: Stopped{_Ansi.reset}"


def build_header_lines(config: TuiConfig, state: TuiState, cols: int) -> list[str]:
    width = max(20, cols)
    double_bar = f"{_Ansi.green}{'=' * width}{_Ansi.reset}"
    single_bar = f"{_Ansi.gray}{'-' * width}{_Ansi.reset}"

    mode_tag = (
        f" {_Ansi.gray}(standalone){_Ansi.reset}"
        if config.standalone_ui
        else f" {_Ansi.gray}(api){_Ansi.reset}"
    )
    title = f"{_Ansi.bold}{_Ansi.bright_green}  Personal YT Downloader{_Ansi.reset}{mode_tag}"
    badge = f"{_format_status_badge(state)}  "
    title_line = (
        pad_between(title, badge, width)
        if visible_width(title) + visible_width(badge) + 1 <= width
        else truncate_ansi(f"{title}  {badge}", width)
    )

    lines = [double_bar, title_line, single_bar]
    lines.append(
        truncate_ansi(
            f"  {_Ansi.white}On this PC:{_Ansi.reset}    {_Ansi.bright_cyan}{config.local_url}{_Ansi.reset}",
            width,
        )
    )
    if config.lan_url:
        lines.append(
            truncate_ansi(
                f"  {_Ansi.white}On your phone:{_Ansi.reset} {_Ansi.bright_cyan}{config.lan_url}{_Ansi.reset}  {_Ansi.gray}(same Wi-Fi){_Ansi.reset}",
                width,
            )
        )
    lines.append(
        truncate_ansi(
            f"  {_Ansi.white}API Docs:{_Ansi.reset}      {_Ansi.white}{config.docs_url}{_Ansi.reset}",
            width,
        )
    )
    lines.append(single_bar)

    qr_part = (
        f"  •  [Q] {'Back to logs' if state.qr_visible else 'Phone QR'}"
        if config.qr_art
        else ""
    )
    if state.shutting_down:
        left_hint = f"{_Ansi.bright_yellow}  Stopping server...{_Ansi.reset}"
    elif width >= 80:
        logs_verb = "Hide" if state.logs_visible else "Show"
        left_hint = (
            f"{_Ansi.bright_yellow}  Press Ctrl+C to stop.{_Ansi.reset}"
            f"  {_Ansi.gray}•  [O] Open{qr_part}  •  [L] {logs_verb} logs  •  [C] Clear{_Ansi.reset}"
        )
    else:
        qr_short = " • [Q] QR" if config.qr_art else ""
        left_hint = (
            f"{_Ansi.bright_yellow}  Ctrl+C Stop{_Ansi.reset}"
            f" {_Ansi.gray}• [O] Open{qr_short} • [L] Logs{_Ansi.reset}"
        )

    now = time.monotonic()
    toast = state.toast_text if (state.toast_text and now < state.toast_expires_at) else ""
    if toast:
        right_notice = f"{_Ansi.bright_green}{toast}{_Ansi.reset}  "
    elif state.ytdlp_update_hint:
        right_notice = f"{_Ansi.bright_yellow}{state.ytdlp_update_hint}{_Ansi.reset}  "
    else:
        right_notice = ""

    lines.append(
        pad_between(left_hint, right_notice, width)
        if right_notice
        else truncate_ansi(left_hint, width)
    )
    lines.append(double_bar)
    return lines


def _get_wrapped_rows(entry: _LogEntry, cols: int) -> list[str]:
    if entry.wrap_cols != cols or not entry.wrapped_rows:
        entry.wrapped_rows = wrap_ansi_text(entry.text, cols, "  ", "  ")
        entry.wrap_cols = cols
    return entry.wrapped_rows


def build_tui_frame_lines(
    config: TuiConfig,
    state: TuiState,
    cols: int,
    rows: int,
) -> list[str]:
    width = max(20, cols)
    height = max(10, rows)
    frame_lines = build_header_lines(config, state, width)
    remaining = max(0, height - len(frame_lines))

    if state.qr_visible and config.qr_art is not None:
        qr_lines, qr_width = config.qr_art
        if remaining >= len(qr_lines) + 3 and width >= qr_width + 4:
            left_pad = " " * max(2, (width - qr_width) // 2)
            frame_lines.append("")
            for qr_line in qr_lines:
                frame_lines.append(f"{left_pad}{qr_line}")
            frame_lines.append("")
            caption = f"Scan with your phone camera (same Wi-Fi): {config.lan_url}"
            cap_pad = " " * max(2, (width - len(caption)) // 2)
            frame_lines.append(
                truncate_ansi(f"{cap_pad}{_Ansi.bright_cyan}{caption}{_Ansi.reset}", width)
            )
            if len(frame_lines) < height:
                hint = "Press [Q] to return to live logs"
                hint_pad = " " * max(2, (width - len(hint)) // 2)
                frame_lines.append(
                    truncate_ansi(f"{hint_pad}{_Ansi.gray}{hint}{_Ansi.reset}", width)
                )
        else:
            if remaining > 0:
                frame_lines.append("")
            if remaining > 1:
                frame_lines.append(
                    truncate_ansi(
                        f"  {_Ansi.bright_yellow}Resize this window taller ({len(qr_lines) + 12}+ rows) to view the terminal QR code.{_Ansi.reset}",
                        width,
                    )
                )
            if remaining > 2:
                frame_lines.append(
                    truncate_ansi(
                        f"  {_Ansi.gray}Or open {_Ansi.bright_cyan}{config.local_url}{_Ansi.gray} and click Phone QR. Press [Q] to return.{_Ansi.reset}",
                        width,
                    )
                )
    elif not state.logs_visible:
        if remaining > 0:
            frame_lines.append("")
        if remaining > 1:
            frame_lines.append(
                truncate_ansi(
                    f"  {_Ansi.gray}Server logs are hidden. Press {_Ansi.white}[L]{_Ansi.gray} to show live logs.{_Ansi.reset}",
                    width,
                )
            )
        if remaining > 2 and state.status == "error":
            frame_lines.append(
                truncate_ansi(
                    f"  {_Ansi.bright_red}[!] Server exited with an error — press [L] to inspect logs.{_Ansi.reset}",
                    width,
                )
            )
    elif remaining >= 2:
        viewport_height = remaining - 2
        display_rows: list[str] = []
        for entry in state.logs:
            display_rows.extend(_get_wrapped_rows(entry, width))

        max_offset = max(0, len(display_rows) - viewport_height)
        state.scroll_offset = min(state.scroll_offset, max_offset)

        meta_left = (
            f"  {_Ansi.white}Logs{_Ansi.reset}  "
            f"{_Ansi.gray}yt-dlp {config.ytdlp_version}  •  FFmpeg: {config.ffmpeg_label}{_Ansi.reset}"
        )
        if state.scroll_offset > 0:
            scroll_right = (
                f"{_Ansi.bright_yellow}Scrolled (-{state.scroll_offset}) • [End] Live{_Ansi.reset}  "
            )
        elif width >= 72:
            scroll_right = f"{_Ansi.gray}Live • [↑/↓] Scroll{_Ansi.reset}  "
        else:
            scroll_right = f"{_Ansi.gray}Live{_Ansi.reset}  "

        frame_lines.append(pad_between(meta_left, scroll_right, width))
        frame_lines.append(f"{_Ansi.gray}{'-' * width}{_Ansi.reset}")

        if viewport_height > 0:
            if not display_rows:
                frame_lines.append(
                    truncate_ansi(f"  {_Ansi.gray}Waiting for logs...{_Ansi.reset}", width)
                )
            else:
                end_idx = len(display_rows) - state.scroll_offset
                start_idx = max(0, end_idx - viewport_height)
                frame_lines.extend(display_rows[start_idx:end_idx])

    while len(frame_lines) < height:
        frame_lines.append("")
    return frame_lines[:height]


def _render_plain_banner(config: TuiConfig) -> None:
    bar = _ansi("32", "=" * 62)
    sep = _ansi("90", "-" * 62)
    mode_label = (
        "Standalone (Prebuilt UI + FastAPI on one port)"
        if config.standalone_ui
        else "API Server"
    )
    print()
    print(bar)
    print(_ansi("32;1", "  Personal YT Downloader"))
    print(_ansi("90", f"  Mode:          {mode_label}"))
    print(f"  On this PC:    {_ansi('96', config.local_url)}")
    if config.lan_url:
        print(f"  On your phone: {_ansi('96', config.lan_url)}  {_ansi('90', '(same Wi-Fi)')}")
    print(f"  API Docs:      {config.docs_url}")
    print(_ansi("90", f"  yt-dlp:        {config.ytdlp_version}  |  FFmpeg: {config.ffmpeg_label}"))
    print(sep)
    print(_ansi("33", "  Press Ctrl+C to stop."))
    print(bar)
    if config.lan_url and config.qr_art:
        print(_ansi("90", "  Scan with your phone camera:"))
        for line in config.qr_art[0]:
            print(f"  {line}")
        print()


def _probe_health(port: int) -> tuple[bool, dict[str, object] | None]:
    health_url = f"http://127.0.0.1:{port}/health"
    try:
        with urllib.request.urlopen(health_url, timeout=1.0) as resp:
            if resp.status != 200:
                return False, None
            payload = json.loads(resp.read().decode("utf-8"))
            return True, payload if isinstance(payload, dict) else None
    except (urllib.error.URLError, OSError, ValueError):
        return False, None


def _stop_child_process(proc: subprocess.Popen[str] | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    try:
        if os.name == "nt":
            proc.terminate()
            try:
                proc.wait(timeout=3.0)
                return
            except subprocess.TimeoutExpired:
                subprocess.run(
                    ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    check=False,
                )
        else:
            os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
            try:
                proc.wait(timeout=3.0)
                return
            except subprocess.TimeoutExpired:
                os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
    except OSError:
        return


def _spawn_server_process(port: int) -> subprocess.Popen[str]:
    env = os.environ.copy()
    env["PORT"] = str(port)
    env["API_PORT"] = str(port)
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["FORCE_COLOR"] = "1"
    env["CLICOLOR_FORCE"] = "1"

    kwargs: dict[str, object] = {
        "cwd": str(API_DIR),
        "env": env,
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.STDOUT,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "bufsize": 1,
    }
    if os.name == "nt":
        kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW  # type: ignore[attr-defined]
    else:
        kwargs["start_new_session"] = True

    color_flag = "--no-use-colors" if os.environ.get("NO_COLOR") else "--use-colors"
    return subprocess.Popen(
        [
            sys.executable,
            "-m",
            "uvicorn",
            "app.main:app",
            "--host",
            settings.api_host,
            "--port",
            str(port),
            color_flag,
        ],
        **kwargs,  # type: ignore[arg-type]
    )


def _read_key_events_windows() -> list[str]:
    import msvcrt

    events: list[str] = []
    while msvcrt.kbhit():
        ch = msvcrt.getwch()
        if ch in ("\x00", "\xe0"):
            if msvcrt.kbhit():
                code = msvcrt.getwch()
                mapping = {
                    "H": "UP",
                    "P": "DOWN",
                    "I": "PGUP",
                    "Q": "PGDN",
                    "G": "HOME",
                    "O": "END",
                }
                if code in mapping:
                    events.append(mapping[code])
        elif ch == "\x1b":
            seq = ch
            while msvcrt.kbhit() and len(seq) < 8:
                seq += msvcrt.getwch()
            events.extend(_parse_escape_sequence(seq))
        else:
            events.append(ch)
    return events


def _parse_escape_sequence(seq: str) -> list[str]:
    if seq.startswith("\x1b[A"):
        return ["UP"]
    if seq.startswith("\x1b[B"):
        return ["DOWN"]
    if seq.startswith("\x1b[5~"):
        return ["PGUP"]
    if seq.startswith("\x1b[6~"):
        return ["PGDN"]
    if seq.startswith(("\x1b[H", "\x1b[1~", "\x1bOH")):
        return ["HOME"]
    if seq.startswith(("\x1b[F", "\x1b[4~", "\x1bOF")):
        return ["END"]
    return []


def _read_key_events_posix(timeout: float) -> list[str]:
    import select

    ready, _, _ = select.select([sys.stdin], [], [], max(0.0, timeout))
    if not ready:
        return []
    raw = os.read(sys.stdin.fileno(), 32).decode("utf-8", errors="ignore")
    events: list[str] = []
    idx = 0
    while idx < len(raw):
        if raw[idx] == "\x1b":
            rest = raw[idx:]
            parsed = _parse_escape_sequence(rest)
            if parsed:
                events.extend(parsed)
                if rest.startswith(("\x1b[5~", "\x1b[6~", "\x1b[1~", "\x1b[4~")):
                    idx += 4
                else:
                    idx += 3
                continue
            idx += 2 if len(rest) > 1 else 1
            continue
        events.append(raw[idx])
        idx += 1
    return events


def _run_plain_server(config: TuiConfig) -> int:
    _render_plain_banner(config)
    stop_event = threading.Event()
    proc = _spawn_server_process(config.port)

    def _poll_and_open() -> None:
        deadline = time.monotonic() + 20.0
        while not stop_event.is_set() and time.monotonic() < deadline:
            ok, _ = _probe_health(config.port)
            if ok:
                if not config.no_browser:
                    webbrowser.open(config.local_url)
                return
            stop_event.wait(0.3)

    if not config.no_browser:
        threading.Thread(target=_poll_and_open, daemon=True).start()

    try:
        assert proc.stdout is not None
        for line in proc.stdout:
            sys.stdout.write(line)
            sys.stdout.flush()
        return proc.wait()
    except KeyboardInterrupt:
        _stop_child_process(proc)
        print(_ansi("32", "\n[Personal YT Downloader] Stopped cleanly."))
        return 0
    finally:
        stop_event.set()
        _stop_child_process(proc)


def _run_sticky_tui(config: TuiConfig) -> int:
    state = TuiState(logs_visible=not config.logs_hidden)
    lock = threading.Lock()
    dirty_event = threading.Event()
    stop_event = threading.Event()

    def set_toast(message: str) -> None:
        state.toast_text = message
        state.toast_expires_at = time.monotonic() + TOAST_DURATION_SECONDS
        dirty_event.set()

    def append_log(raw_line: str) -> None:
        clean = sanitize_log_line(raw_line)
        with lock:
            entry = _LogEntry(text=clean)
            state.logs.append(entry)
            if len(state.logs) > MAX_LOG_ENTRIES:
                del state.logs[: len(state.logs) - MAX_LOG_ENTRIES]
            if state.scroll_offset > 0:
                cols = max(20, shutil.get_terminal_size((100, 30)).columns)
                state.scroll_offset += len(_get_wrapped_rows(entry, cols))
        dirty_event.set()

    proc = _spawn_server_process(config.port)

    def _log_reader() -> None:
        if proc.stdout is None:
            return
        for raw_line in proc.stdout:
            append_log(raw_line)

    def _health_poller() -> None:
        while not stop_event.is_set():
            ok, payload = _probe_health(config.port)
            if ok:
                with lock:
                    state.status = "ready"
                    if (
                        payload
                        and payload.get("yt_dlp_update_available") is True
                        and isinstance(payload.get("yt_dlp_latest_version"), str)
                    ):
                        state.ytdlp_update_hint = (
                            f"yt-dlp {payload['yt_dlp_latest_version']} available"
                        )
                    should_open = not state.browser_opened and not config.no_browser
                    if should_open:
                        state.browser_opened = True
                if should_open:
                    try:
                        webbrowser.open(config.local_url)
                        with lock:
                            set_toast("Opened browser")
                    except Exception:  # noqa: BLE001
                        with lock:
                            set_toast("Could not open browser")
                dirty_event.set()
                return
            if proc.poll() is not None:
                return
            stop_event.wait(HEALTH_POLL_INTERVAL_SECONDS)

    reader_thread = threading.Thread(target=_log_reader, daemon=True)
    reader_thread.start()
    health_thread = threading.Thread(target=_health_poller, daemon=True)
    health_thread.start()

    def _render_now(cols: int, rows: int) -> None:
        with lock:
            frame = build_tui_frame_lines(config, state, cols, rows)
        body = "\r\n".join(f"{line}{_Ansi.reset}\x1b[K" for line in frame)
        sys.stdout.write(f"\x1b[?2026h\x1b[H{body}\x1b[?2026l")
        sys.stdout.flush()

    def _page_step(rows: int) -> int:
        return max(5, (rows - 12) // 2)

    def _handle_key(key: str, rows: int) -> bool:
        """Process one key event; return True to initiate shutdown."""
        if key == "\x03":
            return True
        if key in ("q", "Q"):
            if config.qr_art is not None:
                state.qr_visible = not state.qr_visible
            else:
                set_toast("LAN URL unavailable for QR")
            return False
        if key in ("l", "L"):
            state.qr_visible = False
            state.logs_visible = not state.logs_visible
            return False
        if key in ("o", "O"):
            try:
                webbrowser.open(config.local_url)
                set_toast("Opened browser")
            except Exception:  # noqa: BLE001
                set_toast("Could not open browser")
            return False
        if key in ("c", "C"):
            state.logs.clear()
            state.scroll_offset = 0
            set_toast("Logs cleared")
            return False
        if key in ("UP", "k"):
            state.scroll_offset += 1
            return False
        if key in ("DOWN", "j"):
            state.scroll_offset = max(0, state.scroll_offset - 1)
            return False
        if key in ("PGUP", "u"):
            state.scroll_offset += _page_step(rows)
            return False
        if key in ("PGDN", "d"):
            state.scroll_offset = max(0, state.scroll_offset - _page_step(rows))
            return False
        if key in ("HOME", "t"):
            state.scroll_offset = 10**9
            return False
        if key in ("END", "b"):
            state.scroll_offset = 0
            return False
        return False

    old_termios = None
    if os.name != "nt":
        import termios
        import tty

        old_termios = termios.tcgetattr(sys.stdin.fileno())
        tty.setraw(sys.stdin.fileno())
        signal.signal(signal.SIGWINCH, lambda *_args: dirty_event.set())

    def _handle_term_signal(*_args: object) -> None:
        stop_event.set()
        dirty_event.set()

    signal.signal(signal.SIGINT, _handle_term_signal)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _handle_term_signal)

    exit_code = 0
    unexpected_failure = False

    # Enter alternate screen & hide cursor
    sys.stdout.write("\x1b[?1049h\x1b[?25l")
    sys.stdout.flush()

    try:
        last_size = shutil.get_terminal_size((100, 30))
        last_render = 0.0
        last_spinner = time.monotonic()
        dirty_event.set()

        while not stop_event.is_set():
            if os.name == "nt":
                keys = _read_key_events_windows()
                time.sleep(0.03)
            else:
                keys = _read_key_events_posix(0.04)

            cur_size = shutil.get_terminal_size((100, 30))
            if cur_size != last_size:
                last_size = cur_size
                dirty_event.set()

            if keys:
                should_quit = False
                with lock:
                    for key in keys:
                        if _handle_key(key, cur_size.lines):
                            should_quit = True
                            break
                dirty_event.set()
                if should_quit:
                    break

            now = time.monotonic()
            with lock:
                if state.status == "starting" and (now - last_spinner) >= SPINNER_INTERVAL_SECONDS:
                    state.spinner_index = (state.spinner_index + 1) % len(SPINNER_FRAMES)
                    last_spinner = now
                    dirty_event.set()
                if state.toast_text and now >= state.toast_expires_at:
                    state.toast_text = ""
                    dirty_event.set()

            child_code = proc.poll()
            if child_code is not None:
                with lock:
                    state.exit_code = child_code
                    state.status = "error" if child_code != 0 else "stopped"
                unexpected_failure = child_code != 0
                exit_code = child_code
                break

            if dirty_event.is_set() and (now - last_render) >= RENDER_INTERVAL_SECONDS:
                dirty_event.clear()
                _render_now(cur_size.columns, cur_size.lines)
                last_render = now

        with lock:
            state.shutting_down = True
        _render_now(last_size.columns, last_size.lines)
    finally:
        stop_event.set()
        _stop_child_process(proc)
        reader_thread.join(timeout=1.0)
        if old_termios is not None:
            import termios

            termios.tcsetattr(sys.stdin.fileno(), termios.TCSADRAIN, old_termios)
        # Restore cursor & leave alternate screen
        sys.stdout.write("\x1b[?25h\x1b[?1049l")
        sys.stdout.flush()

    if unexpected_failure:
        sys.stderr.write(
            f"\n{_Ansi.bright_red}[Personal YT Downloader] Server stopped unexpectedly (exit code {exit_code}).{_Ansi.reset}\n"
        )
        with lock:
            tail = state.logs[-25:]
        if tail:
            sys.stderr.write(f"\n{_Ansi.yellow}--- Recent server logs ---{_Ansi.reset}\n")
            for entry in tail:
                sys.stderr.write(f"{entry.text}{_Ansi.reset}\n")
        sys.stderr.write("\n")
    else:
        print(_ansi("32", "\n[Personal YT Downloader] Stopped cleanly."))

    return exit_code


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
        "--plain",
        action="store_true",
        help="Disable the sticky pinned-header TUI and stream plain logs.",
    )
    parser.add_argument(
        "--hide-logs",
        action="store_true",
        help="Start the sticky TUI with logs hidden (press [L] to show).",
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
    local_url = _format_url("localhost", port)
    lan_ip = detect_local_lan_ipv4()
    lan_url = _format_url(lan_ip, port) if lan_ip else None
    config = TuiConfig(
        port=port,
        local_url=local_url,
        lan_url=lan_url,
        docs_url=f"{local_url}/docs",
        standalone_ui=settings.resolved_web_dist_dir is not None,
        ytdlp_version=get_yt_dlp_version(),
        ffmpeg_label=_detect_ffmpeg_label(),
        no_browser=args.no_browser,
        logs_hidden=args.hide_logs,
        qr_art=build_terminal_qr(lan_url) if lan_url else None,
    )

    interactive = (not args.plain) and sys.stdout.isatty() and sys.stdin.isatty()
    if interactive:
        return _run_sticky_tui(config)
    return _run_plain_server(config)


if __name__ == "__main__":
    raise SystemExit(main())
