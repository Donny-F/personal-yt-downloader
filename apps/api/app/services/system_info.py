from __future__ import annotations

import asyncio
import logging
import os
import re
import socket
import time
from urllib.parse import urlparse

import httpx

from app.config import settings

logger = logging.getLogger(__name__)

PYPI_YTDLP_JSON_URL = "https://pypi.org/pypi/yt-dlp/json"
YTDLP_CHECK_INTERVAL_SECONDS = 12 * 60 * 60
_VERSION_PART_RE = re.compile(r"\d+")


def parse_version_tuple(version: str | None) -> tuple[int, ...]:
    """Parse numeric version segments (handles yt-dlp CalVer like 2026.03.17 vs 2026.3.17)."""
    if not version:
        return ()
    parts = _VERSION_PART_RE.findall(version.strip())
    return tuple(int(part) for part in parts)


def is_newer_version(current: str | None, latest: str | None) -> bool:
    """Return True only when latest parses to a strictly higher numeric version than current."""
    cur_tuple = parse_version_tuple(current)
    lat_tuple = parse_version_tuple(latest)
    if not cur_tuple or not lat_tuple:
        return False
    max_len = max(len(cur_tuple), len(lat_tuple))
    cur_padded = cur_tuple + (0,) * (max_len - len(cur_tuple))
    lat_padded = lat_tuple + (0,) * (max_len - len(lat_tuple))
    return lat_padded > cur_padded


def _normalize_configured_host(raw: str | None) -> str | None:
    if not raw:
        return None
    for entry in raw.split(","):
        trimmed = entry.strip()
        if not trimmed:
            continue
        has_scheme = "://" in trimmed
        parsed = urlparse(trimmed if has_scheme else f"http://{trimmed}")
        host = parsed.hostname
        if host and host not in ("localhost", "127.0.0.1", "0.0.0.0"):
            return host
    return None


def _ipv4_rank(ip: str) -> int:
    if ip.startswith("192.168."):
        return 1
    if ip.startswith("10."):
        return 2
    if re.match(r"^172\.(1[6-9]|2\d|3[0-1])\.", ip):
        return 3
    return 4


def _is_usable_lan_ipv4(ip: str | None) -> bool:
    if not ip:
        return False
    return not (ip.startswith(("127.", "169.254.")) or ip == "0.0.0.0")


def detect_local_lan_ipv4() -> str | None:
    """Resolve the host LAN IP/hostname for phone QR & Wi-Fi sharing."""
    configured = _normalize_configured_host(settings.local_ip)
    if configured:
        return configured

    # Primary outbound interface lookup via UDP connect (transmits zero packets)
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.settimeout(0.5)
            sock.connect(("192.0.2.1", 80))
            candidate = str(sock.getsockname()[0])
            if _is_usable_lan_ipv4(candidate):
                return candidate
    except OSError:
        pass

    # Fallback: rank non-loopback IPv4 addresses bound to hostname
    candidates: list[str] = []
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = str(info[4][0])
            if _is_usable_lan_ipv4(ip) and ip not in candidates:
                candidates.append(ip)
    except OSError:
        return None

    if not candidates:
        return None
    candidates.sort(key=_ipv4_rank)
    return candidates[0]


async def fetch_latest_ytdlp_version(*, timeout_seconds: float = 3.0) -> str | None:
    """Query PyPI for the latest yt-dlp version, returning None on network/timeout errors."""
    try:
        async with httpx.AsyncClient(timeout=timeout_seconds, follow_redirects=True) as client:
            resp = await client.get(
                PYPI_YTDLP_JSON_URL,
                headers={"Accept": "application/json"},
            )
            resp.raise_for_status()
            payload = resp.json()
            version = payload.get("info", {}).get("version")
            if isinstance(version, str) and version.strip():
                return version.strip()
    except Exception as exc:  # noqa: BLE001
        logger.debug("Skipping PyPI yt-dlp update check: %s", exc)
    return None


class YtdlpUpdateChecker:
    """Cached background PyPI version checker so /health stays instant and offline-safe."""

    def __init__(self, *, ttl_seconds: int = YTDLP_CHECK_INTERVAL_SECONDS) -> None:
        self._ttl_seconds = ttl_seconds
        self._latest_version: str | None = None
        self._last_checked_mono: float | None = None
        self._task: asyncio.Task[None] | None = None

    def reset(self) -> None:
        self._latest_version = None
        self._last_checked_mono = None

    def start(self) -> None:
        if os.environ.get("PYTEST_CURRENT_TEST"):
            return
        self._schedule_refresh()

    async def stop(self) -> None:
        task = self._task
        self._task = None
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    def _is_stale(self) -> bool:
        if self._last_checked_mono is None:
            return True
        return (time.monotonic() - self._last_checked_mono) >= self._ttl_seconds

    def _schedule_refresh(self) -> None:
        if self._task is not None and not self._task.done():
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._task = loop.create_task(self.check_now(), name="ytdlp-pypi-update-check")

    async def check_now(self) -> str | None:
        latest = await fetch_latest_ytdlp_version()
        self._last_checked_mono = time.monotonic()
        if latest is not None:
            self._latest_version = latest
        return self._latest_version

    def get_status(self, current_version: str | None) -> tuple[str | None, bool]:
        if not os.environ.get("PYTEST_CURRENT_TEST") and self._is_stale():
            self._schedule_refresh()
        latest = self._latest_version
        return (latest, is_newer_version(current_version, latest))


ytdlp_update_checker = YtdlpUpdateChecker()
