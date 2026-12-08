from __future__ import annotations

import json
import logging
import os
import re
import shutil
import subprocess
import threading
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, quote, urlparse

import httpx
import yt_dlp
from mutagen.id3 import APIC, ID3, TIT2, TPE1, ID3NoHeaderError
from mutagen.mp4 import MP4, MP4Cover

from app.config import settings
from app.schemas import (
    DEFAULT_MP4_TARGETS,
    SUPPORTED_MP3_BITRATES,
    SUPPORTED_MP3_QUALITIES,
    Mp4QualityOption,
    PlaylistEntryItem,
    PlaylistInfoResponse,
    VideoInfoResponse,
)

logger = logging.getLogger(__name__)

YOUTUBE_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtube-nocookie.com",
    "www.youtube-nocookie.com",
}
YOUTU_BE_HOSTS = {"youtu.be", "www.youtu.be"}

_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,32}$")
_PLAYLIST_ID_RE = re.compile(r"^[A-Za-z0-9_-]{2,128}$")
_ILLEGAL_FILENAME_CHARS_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f\x7f]')
_WHITESPACE_RE = re.compile(r"\s+")
_WINDOWS_RESERVED_NAMES = {
    "CON",
    "PRN",
    "AUX",
    "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}

ProgressCallback = Callable[[str, float, float | None, int | None], None]


class InvalidYouTubeUrlError(ValueError):
    """Raised when a URL is not a valid supported YouTube video or playlist URL."""


class LivestreamNotSupportedError(ValueError):
    """Raised when the target video is an active or upcoming livestream."""


class JobCancelledError(RuntimeError):
    """Raised when a running download or conversion job is cancelled."""


class YouTubeExtractionError(RuntimeError):
    """Raised when yt-dlp fails to extract metadata or download media."""


class ConversionError(RuntimeError):
    """Raised when FFmpeg fails to convert or mux media."""


@dataclass(frozen=True)
class ParsedYouTubeUrl:
    original_url: str
    canonical_url: str
    video_id: str | None
    playlist_id: str | None
    is_playlist_url: bool
    has_playlist: bool

    @property
    def playlist_url(self) -> str | None:
        if not self.playlist_id:
            return None
        return f"https://www.youtube.com/playlist?list={self.playlist_id}"


def get_ffmpeg_executable() -> str | None:
    """Resolve FFmpeg executable, preferring system PATH and falling back to imageio-ffmpeg."""
    system_ffmpeg = shutil.which("ffmpeg")
    if system_ffmpeg:
        return system_ffmpeg

    try:
        import imageio_ffmpeg

        bundled = imageio_ffmpeg.get_ffmpeg_exe()
        if bundled and Path(bundled).is_file():
            return str(bundled)
    except (ImportError, RuntimeError, OSError):
        return None

    return None


def ffmpeg_available() -> bool:
    return get_ffmpeg_executable() is not None


def get_yt_dlp_version() -> str:
    return str(getattr(yt_dlp.version, "__version__", "unknown"))


def _validate_video_id(candidate: str | None) -> str | None:
    if not candidate:
        return None
    cleaned = candidate.strip()
    if _VIDEO_ID_RE.match(cleaned):
        return cleaned
    return None


def _validate_playlist_id(candidate: str | None) -> str | None:
    if not candidate:
        return None
    cleaned = candidate.strip()
    if _PLAYLIST_ID_RE.match(cleaned):
        return cleaned
    return None


def parse_youtube_url(url: str) -> ParsedYouTubeUrl:
    """Parse and validate supported YouTube video and playlist URLs."""
    raw = (url or "").strip()
    if not raw or any(ch.isspace() for ch in raw):
        raise InvalidYouTubeUrlError("Please provide a valid YouTube URL.")

    candidate = raw
    if "://" not in candidate:
        lower = candidate.lower()
        all_hosts = YOUTUBE_HOSTS | YOUTU_BE_HOSTS
        if any(lower.startswith(f"{h}/") for h in all_hosts):
            candidate = f"https://{candidate}"
        else:
            raise InvalidYouTubeUrlError("URL must include http:// or https:// and point to YouTube.")

    parsed = urlparse(candidate)
    if parsed.scheme.lower() not in ("http", "https"):
        raise InvalidYouTubeUrlError("Only http:// and https:// YouTube URLs are supported.")

    host = (parsed.hostname or "").lower()
    query = parse_qs(parsed.query)
    raw_list = query.get("list", [None])[0]
    playlist_id = _validate_playlist_id(raw_list)
    if raw_list is not None and playlist_id is None:
        raise InvalidYouTubeUrlError("Invalid YouTube playlist ID in URL.")

    segments = [seg for seg in parsed.path.split("/") if seg]

    if host in YOUTU_BE_HOSTS:
        if not segments:
            raise InvalidYouTubeUrlError("Missing video ID in youtu.be URL.")
        video_id = _validate_video_id(segments[0])
        if not video_id:
            raise InvalidYouTubeUrlError("Invalid video ID in youtu.be URL.")
        return ParsedYouTubeUrl(
            original_url=raw,
            canonical_url=f"https://www.youtube.com/watch?v={video_id}",
            video_id=video_id,
            playlist_id=playlist_id,
            is_playlist_url=False,
            has_playlist=playlist_id is not None,
        )

    if host not in YOUTUBE_HOSTS:
        raise InvalidYouTubeUrlError(f"Unsupported host '{host}'. Only YouTube URLs are allowed.")

    if not segments:
        raise InvalidYouTubeUrlError("URL must point to a YouTube video or playlist.")

    first = segments[0].lower()

    if first == "watch":
        raw_v = query.get("v", [None])[0]
        video_id = _validate_video_id(raw_v)
        if raw_v is not None and video_id is None:
            raise InvalidYouTubeUrlError("Invalid YouTube video ID in URL.")
        if video_id:
            return ParsedYouTubeUrl(
                original_url=raw,
                canonical_url=f"https://www.youtube.com/watch?v={video_id}",
                video_id=video_id,
                playlist_id=playlist_id,
                is_playlist_url=False,
                has_playlist=playlist_id is not None,
            )
        if playlist_id:
            return ParsedYouTubeUrl(
                original_url=raw,
                canonical_url=f"https://www.youtube.com/playlist?list={playlist_id}",
                video_id=None,
                playlist_id=playlist_id,
                is_playlist_url=True,
                has_playlist=True,
            )
        raise InvalidYouTubeUrlError("Missing 'v' video ID parameter in YouTube watch URL.")

    if first == "playlist":
        if not playlist_id:
            raise InvalidYouTubeUrlError("Missing 'list' parameter in YouTube playlist URL.")
        return ParsedYouTubeUrl(
            original_url=raw,
            canonical_url=f"https://www.youtube.com/playlist?list={playlist_id}",
            video_id=None,
            playlist_id=playlist_id,
            is_playlist_url=True,
            has_playlist=True,
        )

    if first in ("shorts", "embed", "live", "v"):
        if len(segments) < 2:
            raise InvalidYouTubeUrlError(f"Missing video ID in YouTube /{first}/ URL.")
        video_id = _validate_video_id(segments[1])
        if not video_id:
            raise InvalidYouTubeUrlError(f"Invalid video ID in YouTube /{first}/ URL.")
        return ParsedYouTubeUrl(
            original_url=raw,
            canonical_url=f"https://www.youtube.com/watch?v={video_id}",
            video_id=video_id,
            playlist_id=playlist_id,
            is_playlist_url=False,
            has_playlist=playlist_id is not None,
        )

    raise InvalidYouTubeUrlError("Unsupported YouTube URL path. Provide a video or playlist link.")


def apply_cookie_options(opts: dict[str, Any]) -> dict[str, Any]:
    """Attach optional yt-dlp cookie configuration from settings."""
    updated = dict(opts)
    if settings.ytdlp_cookies_file:
        updated["cookiefile"] = settings.ytdlp_cookies_file
    elif settings.ytdlp_cookies_from_browser:
        parts = tuple(
            part.strip() or None for part in settings.ytdlp_cookies_from_browser.split(":", 3)
        )
        if parts and parts[0]:
            updated["cookiesfrombrowser"] = parts
    return updated


def _is_livestream(info: dict[str, Any]) -> bool:
    if bool(info.get("is_live")):
        return True
    live_status = info.get("live_status")
    return live_status in ("is_live", "is_upcoming")


def _pick_best_thumbnail(info: dict[str, Any]) -> str | None:
    thumb = info.get("thumbnail")
    if isinstance(thumb, str) and thumb.strip():
        return thumb.strip()
    thumbnails = info.get("thumbnails")
    if isinstance(thumbnails, list) and thumbnails:
        scored: list[tuple[int, str]] = []
        for idx, item in enumerate(thumbnails):
            if not isinstance(item, dict):
                continue
            url = item.get("url")
            if not isinstance(url, str) or not url.strip():
                continue
            width = int(item.get("width") or 0)
            height = int(item.get("height") or 0)
            pref = int(item.get("preference") or 0)
            score = width * height + pref * 1000 + idx
            scored.append((score, url.strip()))
        if scored:
            scored.sort(key=lambda pair: pair[0])
            return scored[-1][1]
    return None


def _is_h264_codec(vcodec: str | None) -> bool:
    if not vcodec:
        return False
    lower = vcodec.lower()
    return lower.startswith(("avc1", "avc", "h264", "h.264"))


def _stream_size(fmt: dict[str, Any]) -> int | None:
    size = fmt.get("filesize")
    if size is None:
        size = fmt.get("filesize_approx")
    if isinstance(size, (int, float)) and not isinstance(size, bool) and size > 0:
        return int(size)
    return None


def _best_audio_stream_size(formats: list[dict[str, Any]]) -> int | None:
    audio_streams = [
        f
        for f in formats
        if isinstance(f, dict)
        and (f.get("vcodec") in (None, "", "none"))
        and (f.get("acodec") not in (None, "", "none"))
    ]
    if not audio_streams:
        return None
    aac_streams = [
        f for f in audio_streams if str(f.get("acodec") or "").lower().startswith(("mp4a", "aac"))
    ]
    pool = aac_streams if aac_streams else audio_streams
    best = max(
        pool,
        key=lambda f: (
            float(f.get("abr") or f.get("tbr") or 0.0),
            _stream_size(f) or 0,
        ),
    )
    return _stream_size(best)


def extract_mp4_qualities(formats: list[dict[str, Any]]) -> list[Mp4QualityOption]:
    """Extract exact native video resolutions grouped by height (descending)."""
    best_audio_size = _best_audio_stream_size(formats)

    grouped: dict[int, list[dict[str, Any]]] = {}
    for fmt in formats:
        if not isinstance(fmt, dict):
            continue
        vcodec = fmt.get("vcodec")
        if not vcodec or vcodec == "none":
            continue
        raw_height = fmt.get("height")
        if isinstance(raw_height, bool) or not isinstance(raw_height, (int, float)):
            continue
        height = int(raw_height)
        if height <= 0:
            continue
        grouped.setdefault(height, []).append(fmt)

    results: list[Mp4QualityOption] = []
    for height in sorted(grouped.keys(), reverse=True):
        streams = grouped[height]
        h264_streams = [f for f in streams if _is_h264_codec(f.get("vcodec"))]
        has_h264 = len(h264_streams) > 0
        needs_transcode = not has_h264
        pool = h264_streams if has_h264 else streams

        rep = max(
            pool,
            key=lambda f: (
                float(f.get("fps") or 0.0),
                float(f.get("tbr") or 0.0),
                _stream_size(f) or 0,
                1 if f.get("ext") == "mp4" else 0,
            ),
        )

        fps_values = [
            float(f["fps"])
            for f in pool
            if f.get("fps") is not None and not isinstance(f.get("fps"), bool)
        ]
        max_fps = max(fps_values) if fps_values else None

        video_size = _stream_size(rep)
        has_embedded_audio = rep.get("acodec") not in (None, "", "none")
        if video_size is not None:
            est_size = video_size if has_embedded_audio else video_size + (best_audio_size or 0)
        else:
            est_size = None

        results.append(
            Mp4QualityOption(
                quality=f"{height}p",
                height=height,
                fps=max_fps,
                vcodec=str(rep.get("vcodec")) if rep.get("vcodec") else None,
                needs_transcode=needs_transcode,
                filesize_approx=est_size,
            )
        )

    return results


def fetch_video_info(url: str) -> VideoInfoResponse:
    """Fetch video metadata and native MP4 quality options via yt-dlp."""
    parsed = parse_youtube_url(url)
    if not parsed.video_id:
        raise InvalidYouTubeUrlError("URL points to a playlist, not a single video.")

    ydl_opts = apply_cookie_options(
        {
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "skip_download": True,
        }
    )

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(parsed.canonical_url, download=False)
    except yt_dlp.utils.DownloadError as exc:
        raise YouTubeExtractionError(f"Failed to fetch video info: {exc}") from exc
    except Exception as exc:
        raise YouTubeExtractionError(f"Unexpected error fetching video info: {exc}") from exc

    if not isinstance(info, dict):
        raise YouTubeExtractionError("yt-dlp returned empty video metadata.")

    if _is_livestream(info):
        raise LivestreamNotSupportedError("Active or upcoming livestreams are not supported.")

    video_id = str(info.get("id") or parsed.video_id)
    raw_duration = info.get("duration")
    duration = (
        int(raw_duration)
        if isinstance(raw_duration, (int, float)) and not isinstance(raw_duration, bool)
        else None
    )
    raw_views = info.get("view_count")
    view_count = (
        int(raw_views)
        if isinstance(raw_views, (int, float)) and not isinstance(raw_views, bool)
        else None
    )

    formats = info.get("formats")
    mp4_qualities = extract_mp4_qualities(formats if isinstance(formats, list) else [])

    return VideoInfoResponse(
        video_id=video_id,
        url=f"https://www.youtube.com/watch?v={video_id}",
        title=str(info.get("title") or f"YouTube Video ({video_id})"),
        description=str(info.get("description") or ""),
        thumbnail=_pick_best_thumbnail(info),
        duration=duration,
        channel=info.get("channel") or info.get("uploader"),
        view_count=view_count,
        upload_date=str(info["upload_date"]) if info.get("upload_date") else None,
        available_types=["mp3", "mp4"],
        mp3_qualities=list(SUPPORTED_MP3_QUALITIES),
        mp4_qualities=mp4_qualities,
        has_playlist=parsed.has_playlist,
        playlist_id=parsed.playlist_id,
        cached=False,
    )


def fetch_playlist_info(url: str) -> PlaylistInfoResponse:
    """Fast flat playlist extraction via yt-dlp."""
    parsed = parse_youtube_url(url)
    if not parsed.playlist_id:
        raise InvalidYouTubeUrlError("URL does not contain a YouTube playlist ID.")

    playlist_url = f"https://www.youtube.com/playlist?list={parsed.playlist_id}"
    ydl_opts = apply_cookie_options(
        {
            "quiet": True,
            "no_warnings": True,
            "extract_flat": "in_playlist",
            "skip_download": True,
            "ignoreerrors": True,
        }
    )

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(playlist_url, download=False)
    except yt_dlp.utils.DownloadError as exc:
        raise YouTubeExtractionError(f"Failed to fetch playlist info: {exc}") from exc
    except Exception as exc:
        raise YouTubeExtractionError(f"Unexpected error fetching playlist info: {exc}") from exc

    if not isinstance(info, dict):
        raise YouTubeExtractionError("yt-dlp returned empty playlist metadata.")

    raw_entries = info.get("entries") or []
    entries: list[PlaylistEntryItem] = []

    for entry in raw_entries:
        if not isinstance(entry, dict):
            continue
        raw_id = entry.get("id")
        if not isinstance(raw_id, str) or not _validate_video_id(raw_id):
            continue
        title = str(entry.get("title") or "").strip()
        if title in ("[Deleted video]", "[Private video]"):
            continue
        video_id = raw_id.strip()
        raw_duration = entry.get("duration")
        duration = (
            int(raw_duration)
            if isinstance(raw_duration, (int, float)) and not isinstance(raw_duration, bool)
            else None
        )
        thumb = _pick_best_thumbnail(entry) or f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"
        entries.append(
            PlaylistEntryItem(
                index=len(entries) + 1,
                video_id=video_id,
                url=f"https://www.youtube.com/watch?v={video_id}",
                title=title or f"Video {video_id}",
                thumbnail=thumb,
                duration=duration,
                channel=entry.get("channel") or entry.get("uploader"),
                is_live=_is_livestream(entry),
            )
        )

    playlist_id = str(info.get("id") or parsed.playlist_id)
    playlist_thumb = _pick_best_thumbnail(info)
    if not playlist_thumb and entries:
        playlist_thumb = entries[0].thumbnail

    return PlaylistInfoResponse(
        playlist_id=playlist_id,
        url=playlist_url,
        title=str(info.get("title") or f"YouTube Playlist ({playlist_id})"),
        description=str(info.get("description") or ""),
        thumbnail=playlist_thumb,
        channel=info.get("channel") or info.get("uploader"),
        entry_count=len(entries),
        entries=entries,
        mp3_qualities=list(SUPPORTED_MP3_QUALITIES),
        default_mp4_targets=list(DEFAULT_MP4_TARGETS),
        cached=False,
    )


def match_mp3_quality(requested: str) -> tuple[str, int]:
    """Match requested MP3 quality to closest supported bitrate, breaking ties downward."""
    raw = (requested or "").strip().lower()
    if not raw:
        raise ValueError("MP3 quality cannot be empty.")

    if raw in ("best", "max", "highest"):
        return ("320kbps", 320)
    if raw in ("worst", "min", "lowest"):
        return ("96kbps", 96)

    match = re.search(r"(\d+)", raw)
    if not match:
        raise ValueError(f"Unsupported MP3 quality value: '{requested}'")

    target = int(match.group(1))
    best = min(SUPPORTED_MP3_BITRATES, key=lambda bitrate: (abs(bitrate - target), bitrate))
    return (f"{best}kbps", best)


def match_mp4_quality(
    requested: str,
    available: list[Mp4QualityOption],
) -> Mp4QualityOption:
    """Match requested MP4 quality to closest native resolution, never upscaling."""
    if not available:
        raise ValueError("No MP4 video formats available for this video.")

    raw = (requested or "").strip().lower()
    if not raw:
        raise ValueError("MP4 quality cannot be empty.")

    if raw in ("best", "max", "highest"):
        return max(available, key=lambda opt: opt.height)
    if raw in ("worst", "min", "lowest"):
        return min(available, key=lambda opt: opt.height)

    aliases = {
        "4k": 2160,
        "uhd": 2160,
        "2k": 1440,
        "qhd": 1440,
        "fhd": 1080,
        "fullhd": 1080,
        "hd": 720,
        "sd": 480,
    }
    if raw in aliases:
        target = aliases[raw]
    else:
        match = re.search(r"(\d+)", raw)
        if not match:
            raise ValueError(f"Unsupported MP4 quality value: '{requested}'")
        target = int(match.group(1))

    for option in available:
        if option.height == target:
            return option

    return min(available, key=lambda opt: (abs(opt.height - target), opt.height))


def build_download_filename(title: str, matched_quality: str, media_type: str) -> str:
    """Build a Windows-safe download filename: '{safe_title} [{matched_quality}].{ext}'."""
    cleaned = _ILLEGAL_FILENAME_CHARS_RE.sub(" ", title or "")
    cleaned = _WHITESPACE_RE.sub(" ", cleaned).strip(" .")
    if len(cleaned) > 140:
        cleaned = cleaned[:140].rstrip(" .")
    if not cleaned or cleaned.upper() in _WINDOWS_RESERVED_NAMES:
        cleaned = "youtube-media"

    safe_quality = _ILLEGAL_FILENAME_CHARS_RE.sub("", matched_quality or "").strip() or "default"
    ext = media_type.lower().lstrip(".")
    return f"{cleaned} [{safe_quality}].{ext}"


def build_content_disposition(filename: str) -> str:
    """Build Content-Disposition with safe ASCII fallback and RFC 5987 UTF-8 filename*."""
    suffix = Path(filename).suffix
    stem = filename[: -len(suffix)] if suffix else filename
    ascii_stem = stem.encode("ascii", "ignore").decode("ascii")
    ascii_stem = ascii_stem.replace('"', "").replace("\\", "").replace("\r", "").replace("\n", "")
    ascii_stem = _WHITESPACE_RE.sub(" ", ascii_stem).strip(" .")
    if not ascii_stem:
        ascii_stem = "download"
    ascii_fallback = f"{ascii_stem}{suffix}"
    utf8_encoded = quote(filename, safe="")
    return f'attachment; filename="{ascii_fallback}"; filename*=UTF-8\'\'{utf8_encoded}'


def _probe_codecs(file_path: Path) -> tuple[str | None, str | None]:
    """Inspect video and audio codec names via ffprobe if installed."""
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return (None, None)
    try:
        proc = subprocess.run(
            [
                ffprobe,
                "-v",
                "error",
                "-show_entries",
                "stream=codec_type,codec_name",
                "-of",
                "json",
                str(file_path),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
            check=False,
        )
        if proc.returncode != 0:
            return (None, None)
        data = json.loads(proc.stdout or "{}")
        vcodec: str | None = None
        acodec: str | None = None
        for stream in data.get("streams", []):
            codec_type = stream.get("codec_type")
            codec_name = stream.get("codec_name")
            if codec_type == "video" and not vcodec and codec_name:
                vcodec = str(codec_name).lower()
            elif codec_type == "audio" and not acodec and codec_name:
                acodec = str(codec_name).lower()
        return (vcodec, acodec)
    except Exception:  # noqa: BLE001
        return (None, None)


def _run_ffmpeg_with_progress(
    cmd: list[str],
    *,
    duration: int | None,
    cancel_event: threading.Event,
    progress_cb: ProgressCallback,
    start_pct: float = 70.0,
    end_pct: float = 95.0,
) -> None:
    """Execute FFmpeg while streaming progress and honoring cancellation immediately."""
    if not cmd:
        raise ConversionError("FFmpeg command cannot be empty.")

    exe = cmd[0]
    if not Path(exe).is_file() and shutil.which(exe) is None:
        resolved = get_ffmpeg_executable() if exe == "ffmpeg" else None
        if not resolved:
            raise ConversionError(
                "FFmpeg is not available in system PATH or via bundled imageio-ffmpeg."
            )
        cmd = [resolved, *cmd[1:]]

    try:
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
    except FileNotFoundError as exc:
        raise ConversionError(
            "FFmpeg executable could not be started (not found in PATH or bundled fallback)."
        ) from exc

    stderr_chunks: list[str] = []

    def _read_stderr() -> None:
        assert proc.stderr is not None
        stderr_chunks.extend(proc.stderr)

    def _read_progress() -> None:
        assert proc.stdout is not None
        total_us = (duration * 1_000_000) if duration and duration > 0 else None
        for raw_line in proc.stdout:
            line = raw_line.strip()
            if not line or "=" not in line:
                continue
            key, val = line.split("=", 1)
            if key in ("out_time_us", "out_time_ms") and total_us:
                try:
                    out_us = int(val)
                except ValueError:
                    continue
                if out_us >= 0:
                    ratio = min(max(out_us / total_us, 0.0), 1.0)
                    pct = start_pct + ratio * (end_pct - start_pct)
                    progress_cb("converting", round(pct, 1), None, None)
            elif key == "progress" and val == "end":
                progress_cb("converting", end_pct, None, None)

    stdout_thread = threading.Thread(target=_read_progress, daemon=True)
    stderr_thread = threading.Thread(target=_read_stderr, daemon=True)
    stdout_thread.start()
    stderr_thread.start()

    try:
        while proc.poll() is None:
            if cancel_event.wait(timeout=0.2):
                proc.terminate()
                try:
                    proc.wait(timeout=3.0)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=3.0)
                raise JobCancelledError("Job cancelled during conversion.")
    finally:
        stdout_thread.join(timeout=2.0)
        stderr_thread.join(timeout=2.0)

    if cancel_event.is_set():
        raise JobCancelledError("Job cancelled during conversion.")

    if proc.returncode != 0:
        err_text = "".join(stderr_chunks).strip()[-600:]
        raise ConversionError(f"FFmpeg exited with code {proc.returncode}: {err_text}")


def _fetch_cover_jpeg(thumbnail_url: str, work_dir: Path) -> bytes | None:
    """Download cover thumbnail and ensure JPEG bytes (converting WebP/PNG via FFmpeg if needed)."""
    with httpx.Client(timeout=15.0, follow_redirects=True) as client:
        resp = client.get(thumbnail_url)
        resp.raise_for_status()
        data = resp.content
    if not data:
        return None
    if data.startswith(b"\xff\xd8\xff"):
        return data

    # Convert non-JPEG (e.g. WebP/PNG) to JPEG using FFmpeg
    ffmpeg_exe = get_ffmpeg_executable()
    if not ffmpeg_exe:
        return None
    raw_path = work_dir / "thumb_raw"
    jpg_path = work_dir / "thumb.jpg"
    raw_path.write_bytes(data)
    proc = subprocess.run(
        [
            ffmpeg_exe,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            str(raw_path),
            "-frames:v",
            "1",
            "-q:v",
            "2",
            str(jpg_path),
        ],
        capture_output=True,
        timeout=15,
        check=False,
    )
    if proc.returncode == 0 and jpg_path.is_file():
        return jpg_path.read_bytes()
    return None


def _embed_metadata(
    file_path: Path,
    *,
    media_type: str,
    title: str,
    channel: str | None,
    thumbnail: str | None,
    work_dir: Path,
) -> None:
    """Embed title, artist/channel, and cover art via mutagen. Logs warning on failure."""
    try:
        jpeg_bytes: bytes | None = None
        if thumbnail:
            try:
                jpeg_bytes = _fetch_cover_jpeg(thumbnail, work_dir)
            except Exception as exc:  # noqa: BLE001
                logger.warning("Failed to fetch/convert thumbnail '%s': %s", thumbnail, exc)

        if media_type == "mp3":
            try:
                tags = ID3(str(file_path))
            except ID3NoHeaderError:
                tags = ID3()
            tags["TIT2"] = TIT2(encoding=3, text=title)
            if channel:
                tags["TPE1"] = TPE1(encoding=3, text=channel)
            if jpeg_bytes:
                tags.delall("APIC")
                tags.add(
                    APIC(
                        encoding=3,
                        mime="image/jpeg",
                        type=3,
                        desc="Cover",
                        data=jpeg_bytes,
                    )
                )
            tags.save(str(file_path), v2_version=3)
        elif media_type == "mp4":
            mp4 = MP4(str(file_path))
            mp4["\xa9nam"] = [title]
            if channel:
                mp4["\xa9ART"] = [channel]
            if jpeg_bytes:
                mp4["covr"] = [MP4Cover(jpeg_bytes, imageformat=MP4Cover.FORMAT_JPEG)]
            mp4.save()
    except Exception as exc:  # noqa: BLE001
        logger.warning("Metadata tagging skipped for %s: %s", file_path.name, exc)


def _locate_downloaded_file(work_dir: Path, info: dict[str, Any], ydl: yt_dlp.YoutubeDL) -> Path:
    """Find the single downloaded media file produced by yt-dlp inside work_dir."""
    requested = info.get("requested_downloads")
    if isinstance(requested, list) and requested:
        for item in requested:
            filepath = item.get("filepath") if isinstance(item, dict) else None
            if filepath and Path(filepath).is_file():
                return Path(filepath)

    try:
        prepared = Path(ydl.prepare_filename(info))
        if prepared.is_file():
            return prepared
        for ext in (".mkv", ".mp4", ".webm", ".m4a", ".opus", ".mp3"):
            alt = prepared.with_suffix(ext)
            if alt.is_file():
                return alt
    except Exception as exc:  # noqa: BLE001
        logger.debug("prepare_filename fallback failed: %s", exc)

    candidates = [
        p
        for p in work_dir.iterdir()
        if p.is_file() and not p.name.endswith((".part", ".ytdl", ".jpg", ".webp"))
    ]
    if candidates:
        candidates.sort(key=lambda p: p.stat().st_size, reverse=True)
        return candidates[0]

    raise YouTubeExtractionError("yt-dlp completed but no output media file was found.")


def download_and_convert(
    *,
    video_url: str,
    video_id: str,
    media_type: str,
    requested_quality: str,
    matched_quality: str,
    needs_transcode: bool,
    title: str,
    channel: str | None,
    thumbnail: str | None,
    duration: int | None,
    output_path: Path,
    work_dir: Path,
    cancel_event: threading.Event,
    progress_cb: ProgressCallback,
) -> Path:
    """Download from YouTube via yt-dlp, convert/remux via FFmpeg, embed tags, and move atomically."""
    _ = (video_id, requested_quality)  # kept in signature for caller parity and diagnostics
    work_dir.mkdir(parents=True, exist_ok=True)
    output_path.parent.mkdir(parents=True, exist_ok=True)

    try:
        if cancel_event.is_set():
            raise JobCancelledError("Job cancelled before download started.")

        ffmpeg_exe = get_ffmpeg_executable()
        if not ffmpeg_exe:
            raise ConversionError(
                "FFmpeg is not available in system PATH or via bundled imageio-ffmpeg."
            )

        stream_idx = 0
        expected_streams = 2 if media_type == "mp4" else 1

        def _progress_hook(d: dict[str, Any]) -> None:
            nonlocal stream_idx
            if cancel_event.is_set():
                raise JobCancelledError("Job cancelled during download.")

            status = d.get("status")
            if status == "downloading":
                downloaded = d.get("downloaded_bytes") or 0
                total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                if total > 0:
                    ratio = min(max(downloaded / total, 0.0), 1.0)
                else:
                    frag_idx = d.get("fragment_index") or 0
                    frag_cnt = d.get("fragment_count") or 0
                    ratio = min(max(frag_idx / frag_cnt, 0.0), 1.0) if frag_cnt > 0 else 0.0

                if expected_streams == 2:
                    if stream_idx == 0:
                        pct = ratio * 60.0
                    else:
                        pct = 60.0 + ratio * 10.0
                else:
                    pct = ratio * 70.0

                speed = d.get("speed")
                speed_bps = float(speed) if isinstance(speed, (int, float)) else None
                eta = d.get("eta")
                eta_seconds = int(eta) if isinstance(eta, (int, float)) else None
                progress_cb("downloading", round(pct, 1), speed_bps, eta_seconds)
            elif status == "finished":
                stream_idx += 1
                pct = 60.0 if (expected_streams == 2 and stream_idx == 1) else 70.0
                progress_cb("downloading", pct, None, None)

        def _postprocessor_hook(_d: dict[str, Any]) -> None:
            if cancel_event.is_set():
                raise JobCancelledError("Job cancelled during post-processing.")

        progress_cb("downloading", 0.0, None, None)

        if media_type == "mp3":
            _, bitrate = match_mp3_quality(matched_quality)
            ydl_opts = apply_cookie_options(
                {
                    "quiet": True,
                    "no_warnings": True,
                    "noplaylist": True,
                    "format": "bestaudio/best",
                    "outtmpl": str(work_dir / "source.%(ext)s"),
                    "ffmpeg_location": ffmpeg_exe,
                    "progress_hooks": [_progress_hook],
                    "postprocessor_hooks": [_postprocessor_hook],
                    "noprogress": True,
                }
            )
        elif media_type == "mp4":
            height_match = re.search(r"(\d+)", matched_quality)
            if not height_match:
                raise ConversionError(f"Invalid matched MP4 quality '{matched_quality}'.")
            height = int(height_match.group(1))

            if not needs_transcode:
                fmt_selector = (
                    f"bestvideo[height={height}][vcodec^=avc1]+bestaudio[acodec^=mp4a]/"
                    f"bestvideo[height={height}][vcodec^=avc1]+bestaudio/"
                    f"best[height={height}][vcodec^=avc1]/"
                    f"bestvideo[height={height}]+bestaudio/"
                    f"best[height={height}]"
                )
            else:
                fmt_selector = f"bestvideo[height={height}]+bestaudio/best[height={height}]"

            ydl_opts = apply_cookie_options(
                {
                    "quiet": True,
                    "no_warnings": True,
                    "noplaylist": True,
                    "format": fmt_selector,
                    "merge_output_format": "mkv",
                    "outtmpl": str(work_dir / "source.%(ext)s"),
                    "ffmpeg_location": ffmpeg_exe,
                    "progress_hooks": [_progress_hook],
                    "postprocessor_hooks": [_postprocessor_hook],
                    "noprogress": True,
                }
            )
        else:
            raise ConversionError(f"Unsupported media type '{media_type}'.")

        try:
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(video_url, download=True)
                if not isinstance(info, dict):
                    raise YouTubeExtractionError("yt-dlp did not return download info.")
                src_file = _locate_downloaded_file(work_dir, info, ydl)
        except JobCancelledError:
            raise
        except yt_dlp.utils.DownloadError as exc:
            if cancel_event.is_set():
                raise JobCancelledError("Job cancelled during download.") from exc
            raise YouTubeExtractionError(f"Download failed: {exc}") from exc

        if cancel_event.is_set():
            raise JobCancelledError("Job cancelled after download.")

        effective_duration = duration
        if effective_duration is None and isinstance(info.get("duration"), (int, float)):
            effective_duration = int(info["duration"])

        progress_cb("converting", 70.0, None, None)
        converted_path = work_dir / f"output.{media_type}"

        if media_type == "mp3":
            _, bitrate = match_mp3_quality(matched_quality)
            cmd = [
                ffmpeg_exe,
                "-y",
                "-hide_banner",
                "-nostats",
                "-loglevel",
                "error",
                "-progress",
                "pipe:1",
                "-i",
                str(src_file),
                "-vn",
                "-c:a",
                "libmp3lame",
                "-b:a",
                f"{bitrate}k",
                "-ar",
                "44100",
                "-id3v2_version",
                "3",
                str(converted_path),
            ]
        else:
            probed_vcodec, probed_acodec = _probe_codecs(src_file)
            info_vcodec = str(info.get("vcodec") or "").lower()
            info_acodec = str(info.get("acodec") or "").lower()

            if probed_vcodec is not None:
                is_h264 = probed_vcodec == "h264"
            elif info_vcodec and info_vcodec != "none":
                is_h264 = _is_h264_codec(info_vcodec)
            else:
                is_h264 = not needs_transcode

            if probed_acodec is not None:
                has_audio = True
                is_aac = probed_acodec == "aac"
            elif info_acodec and info_acodec != "none":
                has_audio = True
                is_aac = info_acodec.startswith(("mp4a", "aac"))
            else:
                has_audio = True
                is_aac = False

            cmd = [
                ffmpeg_exe,
                "-y",
                "-hide_banner",
                "-nostats",
                "-loglevel",
                "error",
                "-progress",
                "pipe:1",
                "-i",
                str(src_file),
            ]
            if is_h264 and (is_aac or not has_audio):
                cmd.extend(["-c:v", "copy"])
                cmd.extend(["-c:a", "copy"] if has_audio else ["-an"])
                cmd.extend(["-movflags", "+faststart", str(converted_path)])
            elif is_h264:
                cmd.extend(["-c:v", "copy", "-c:a", "aac", "-b:a", "192k"])
                cmd.extend(["-movflags", "+faststart", str(converted_path)])
            else:
                cmd.extend(
                    [
                        "-c:v",
                        "libx264",
                        "-preset",
                        "fast",
                        "-crf",
                        "21",
                        "-pix_fmt",
                        "yuv420p",
                    ]
                )
                cmd.extend(["-c:a", "aac", "-b:a", "192k"] if has_audio else ["-an"])
                cmd.extend(["-movflags", "+faststart", str(converted_path)])

        _run_ffmpeg_with_progress(
            cmd,
            duration=effective_duration,
            cancel_event=cancel_event,
            progress_cb=progress_cb,
        )

        if not converted_path.is_file():
            raise ConversionError("FFmpeg finished without producing output file.")

        if cancel_event.is_set():
            raise JobCancelledError("Job cancelled before metadata tagging.")

        progress_cb("converting", 96.0, None, None)
        _embed_metadata(
            converted_path,
            media_type=media_type,
            title=title,
            channel=channel,
            thumbnail=thumbnail,
            work_dir=work_dir,
        )

        tmp_dest = output_path.parent / f".{output_path.name}.tmp"
        shutil.move(str(converted_path), str(tmp_dest))
        os.replace(tmp_dest, output_path)
        progress_cb("converting", 99.0, None, None)
        return output_path
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)
