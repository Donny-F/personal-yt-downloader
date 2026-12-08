from __future__ import annotations

import re
import shutil
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any, Self

import httpx
import imageio_ffmpeg
import pytest
import yt_dlp
from yt_dlp.postprocessor.ffmpeg import FFmpegPostProcessor

from app.config import settings
from app.schemas import Mp4QualityOption
from app.services import youtube
from app.services.youtube import (
    ConversionError,
    InvalidYouTubeUrlError,
    apply_cookie_options,
    build_content_disposition,
    build_download_filename,
    download_and_convert,
    extract_mp4_qualities,
    ffmpeg_available,
    get_ffmpeg_executable,
    match_mp3_quality,
    match_mp4_quality,
    parse_youtube_url,
)


class TestParseYouTubeUrl:
    @pytest.mark.parametrize(
        ("url", "video_id", "playlist_id", "is_playlist_url", "has_playlist"),
        [
            (
                "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                "dQw4w9WgXcQ",
                None,
                False,
                False,
            ),
            (
                "https://youtube.com/watch?v=dQw4w9WgXcQ&list=PL1234567890",
                "dQw4w9WgXcQ",
                "PL1234567890",
                False,
                True,
            ),
            (
                "https://youtu.be/dQw4w9WgXcQ",
                "dQw4w9WgXcQ",
                None,
                False,
                False,
            ),
            (
                "https://youtu.be/dQw4w9WgXcQ?list=PLabc123",
                "dQw4w9WgXcQ",
                "PLabc123",
                False,
                True,
            ),
            (
                "https://www.youtube.com/shorts/abcDEF12345",
                "abcDEF12345",
                None,
                False,
                False,
            ),
            (
                "https://music.youtube.com/watch?v=dQw4w9WgXcQ",
                "dQw4w9WgXcQ",
                None,
                False,
                False,
            ),
            (
                "https://m.youtube.com/watch?v=dQw4w9WgXcQ&t=42s",
                "dQw4w9WgXcQ",
                None,
                False,
                False,
            ),
            (
                "https://www.youtube.com/playlist?list=PL9876543210",
                None,
                "PL9876543210",
                True,
                True,
            ),
            (
                "https://music.youtube.com/playlist?list=OLAK5uy_abc123",
                None,
                "OLAK5uy_abc123",
                True,
                True,
            ),
        ],
    )
    def test_valid_urls(
        self,
        url: str,
        video_id: str | None,
        playlist_id: str | None,
        is_playlist_url: bool,
        has_playlist: bool,
    ) -> None:
        parsed = parse_youtube_url(url)
        assert parsed.video_id == video_id
        assert parsed.playlist_id == playlist_id
        assert parsed.is_playlist_url is is_playlist_url
        assert parsed.has_playlist is has_playlist
        if is_playlist_url:
            assert parsed.canonical_url == f"https://www.youtube.com/playlist?list={playlist_id}"
        else:
            assert parsed.canonical_url == f"https://www.youtube.com/watch?v={video_id}"

    @pytest.mark.parametrize(
        "bad_url",
        [
            "",
            "not-a-url",
            "https://vimeo.com/123456789",
            "https://evil-youtube.com/watch?v=dQw4w9WgXcQ",
            "https://youtube.com.evil.com/watch?v=dQw4w9WgXcQ",
            "ftp://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "https://www.youtube.com/",
            "https://www.youtube.com/watch",
            "https://www.youtube.com/playlist",
            "https://youtu.be/",
            "https://www.youtube.com/shorts/",
            "https://www.youtube.com/@somechannel",
        ],
    )
    def test_invalid_urls_rejected(self, bad_url: str) -> None:
        with pytest.raises(InvalidYouTubeUrlError):
            parse_youtube_url(bad_url)


class TestQualityMatching:
    @pytest.mark.parametrize(
        ("requested", "expected"),
        [
            ("360kbps", ("320kbps", 320)),
            ("320", ("320kbps", 320)),
            ("128k", ("128kbps", 128)),
            ("256kbps", ("256kbps", 256)),
            ("96kbps", ("96kbps", 96)),
            ("64kbps", ("96kbps", 96)),
            ("192kbps", ("128kbps", 128)),  # exact midpoint tie breaks downward
            ("288kbps", ("256kbps", 256)),  # exact midpoint tie breaks downward
            ("112kbps", ("96kbps", 96)),    # exact midpoint tie breaks downward
            ("best", ("320kbps", 320)),
            ("worst", ("96kbps", 96)),
        ],
    )
    def test_match_mp3_quality(self, requested: str, expected: tuple[str, int]) -> None:
        assert match_mp3_quality(requested) == expected

    def test_match_mp3_invalid_raises(self) -> None:
        with pytest.raises(ValueError):
            match_mp3_quality("ultra-hd")

    def test_match_mp4_exact_and_downward_tiebreak_and_no_upscale(self) -> None:
        available = [
            Mp4QualityOption(quality="1080p", height=1080, fps=60, vcodec="avc1.64002a"),
            Mp4QualityOption(quality="720p", height=720, fps=30, vcodec="avc1.4d401f"),
            Mp4QualityOption(quality="480p", height=480, fps=30, vcodec="avc1.4d401e"),
            Mp4QualityOption(quality="360p", height=360, fps=30, vcodec="avc1.42001e"),
        ]
        # Exact match
        assert match_mp4_quality("1080p", available).quality == "1080p"
        # Downward tie-break (midpoint of 720 and 1080 is 900 -> 720p)
        assert match_mp4_quality("900p", available).quality == "720p"
        # Never upscales: requesting 4k on 1080p-max video picks native 1080p
        assert match_mp4_quality("4k", available).quality == "1080p"
        assert match_mp4_quality("2160p", available).quality == "1080p"
        # Best / worst aliases
        assert match_mp4_quality("best", available).quality == "1080p"
        assert match_mp4_quality("worst", available).quality == "360p"

    def test_match_mp4_empty_available_raises(self) -> None:
        with pytest.raises(ValueError):
            match_mp4_quality("1080p", [])


class TestNativeMp4Extraction:
    def test_extract_mp4_qualities_groups_sorts_and_flags_transcode(self) -> None:
        formats = [
            # Audio-only streams
            {
                "format_id": "140",
                "vcodec": "none",
                "acodec": "mp4a.40.2",
                "abr": 128,
                "filesize": 3_000_000,
            },
            {
                "format_id": "251",
                "vcodec": "none",
                "acodec": "opus",
                "abr": 160,
                "filesize": 3_500_000,
            },
            # 2160p VP9 only (needs transcode)
            {
                "format_id": "313",
                "vcodec": "vp9",
                "acodec": "none",
                "height": 2160,
                "fps": 60,
                "filesize": 100_000_000,
            },
            # 1080p both avc1 (30 & 60fps) and vp9 -> native H.264 exists
            {
                "format_id": "137",
                "vcodec": "avc1.640028",
                "acodec": "none",
                "height": 1080,
                "fps": 30,
                "filesize": 30_000_000,
            },
            {
                "format_id": "299",
                "vcodec": "avc1.64002a",
                "acodec": "none",
                "height": 1080,
                "fps": 60,
                "filesize": 45_000_000,
            },
            {
                "format_id": "248",
                "vcodec": "vp9",
                "acodec": "none",
                "height": 1080,
                "fps": 60,
                "filesize": 40_000_000,
            },
            # 360p progressive (has embedded audio, should not add audio size again)
            {
                "format_id": "18",
                "vcodec": "avc1.42001E",
                "acodec": "mp4a.40.2",
                "height": 360,
                "fps": 30,
                "filesize": 10_000_000,
            },
            # Invalid entry (missing height)
            {"format_id": "sb0", "vcodec": "mhtml", "height": None},
        ]

        options = extract_mp4_qualities(formats)
        assert [o.quality for o in options] == ["2160p", "1080p", "360p"]

        opt_4k = options[0]
        assert opt_4k.needs_transcode is True
        assert opt_4k.vcodec == "vp9"
        assert opt_4k.fps == 60.0
        assert opt_4k.filesize_approx == 103_000_000  # 100MB video + 3MB AAC audio

        opt_1080 = options[1]
        assert opt_1080.needs_transcode is False
        assert opt_1080.vcodec == "avc1.64002a"
        assert opt_1080.fps == 60.0
        assert opt_1080.filesize_approx == 48_000_000  # 45MB H.264 60fps + 3MB AAC

        opt_360 = options[2]
        assert opt_360.needs_transcode is False
        assert opt_360.filesize_approx == 10_000_000  # progressive stream


class TestFilenameAndCookies:
    def test_build_download_filename_sanitizes_windows_chars(self) -> None:
        name = build_download_filename('Track: A/B*C? "Live" <2026>\x00|', "320kbps", "mp3")
        assert name == "Track A B C Live 2026 [320kbps].mp3"
        for bad in '<>:"/\\|?*':
            assert bad not in name

    def test_build_download_filename_reserved_and_empty(self) -> None:
        assert build_download_filename("CON", "720p", "mp4") == "youtube-media [720p].mp4"
        assert build_download_filename("   ...", "128kbps", "mp3") == "youtube-media [128kbps].mp3"

    def test_build_content_disposition_unicode(self) -> None:
        header = build_content_disposition("東京テスト [320kbps].mp3")
        assert header.startswith('attachment; filename="[320kbps].mp3"; filename*=UTF-8\'\'')
        assert "%E6%9D%B1%E4%BA%AC" in header

    def test_apply_cookie_options(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(settings, "ytdlp_cookies_file", "/tmp/cookies.txt")
        monkeypatch.setattr(settings, "ytdlp_cookies_from_browser", None)
        assert apply_cookie_options({}) == {"cookiefile": "/tmp/cookies.txt"}

        monkeypatch.setattr(settings, "ytdlp_cookies_file", None)
        monkeypatch.setattr(settings, "ytdlp_cookies_from_browser", "chrome:Default")
        assert apply_cookie_options({}) == {"cookiesfrombrowser": ("chrome", "Default")}


class TestFfmpegFallback:
    def test_get_ffmpeg_executable_prefers_system_path(
        self,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setattr(
            shutil,
            "which",
            lambda name: "/usr/local/bin/ffmpeg" if name == "ffmpeg" else None,
        )

        def _unexpected_fallback() -> str:
            raise AssertionError("imageio_ffmpeg.get_ffmpeg_exe should not be called when PATH has ffmpeg")

        monkeypatch.setattr(imageio_ffmpeg, "get_ffmpeg_exe", _unexpected_fallback)

        assert get_ffmpeg_executable() == "/usr/local/bin/ffmpeg"
        assert ffmpeg_available() is True

    def test_get_ffmpeg_executable_falls_back_to_imageio_ffmpeg(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        fake_bundled = tmp_path / "ffmpeg-bundled.exe"
        fake_bundled.write_bytes(b"")

        monkeypatch.setattr(shutil, "which", lambda _name: None)
        monkeypatch.setattr(imageio_ffmpeg, "get_ffmpeg_exe", lambda: str(fake_bundled))

        assert get_ffmpeg_executable() == str(fake_bundled)
        assert ffmpeg_available() is True

    def test_get_ffmpeg_executable_returns_none_when_both_fail(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setattr(shutil, "which", lambda _name: None)

        # RuntimeError from imageio_ffmpeg
        def _raise_runtime() -> str:
            raise RuntimeError("No ffmpeg exe could be found")

        monkeypatch.setattr(imageio_ffmpeg, "get_ffmpeg_exe", _raise_runtime)
        assert get_ffmpeg_executable() is None
        assert ffmpeg_available() is False

        # Non-existent path returned by imageio_ffmpeg
        monkeypatch.setattr(
            imageio_ffmpeg,
            "get_ffmpeg_exe",
            lambda: str(tmp_path / "does-not-exist-ffmpeg"),
        )
        assert get_ffmpeg_executable() is None
        assert ffmpeg_available() is False

        # ImportError when imageio_ffmpeg is unavailable
        monkeypatch.setitem(sys.modules, "imageio_ffmpeg", None)
        assert get_ffmpeg_executable() is None
        assert ffmpeg_available() is False

    def test_bundled_imageio_ffmpeg_binary_codecs_and_yt_dlp_detection(
        self,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.delenv("IMAGEIO_FFMPEG_EXE", raising=False)
        monkeypatch.setenv("PATH", "")
        monkeypatch.setattr(shutil, "which", lambda _name: None)

        ffmpeg_exe = get_ffmpeg_executable()
        assert ffmpeg_exe is not None
        assert Path(ffmpeg_exe).is_file()
        assert ffmpeg_available() is True

        version_proc = subprocess.run(
            [ffmpeg_exe, "-version"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
            check=False,
        )
        assert version_proc.returncode == 0
        assert "ffmpeg version" in version_proc.stdout.lower()

        encoders_proc = subprocess.run(
            [ffmpeg_exe, "-hide_banner", "-encoders"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
            check=False,
        )
        assert encoders_proc.returncode == 0
        for codec in ("libmp3lame", "libx264", "aac"):
            assert re.search(rf"\b{codec}\b", encoders_proc.stdout), f"Missing encoder: {codec}"

        with yt_dlp.YoutubeDL({"quiet": True, "ffmpeg_location": ffmpeg_exe}) as ydl:
            pp = FFmpegPostProcessor(ydl)
            assert pp.available is True
            assert pp.basename == "ffmpeg"
            assert pp._paths["ffmpeg"] == ffmpeg_exe
            assert pp.executable == ffmpeg_exe

    def test_download_and_convert_requires_ffmpeg_and_passes_ffmpeg_location(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setattr(youtube, "get_ffmpeg_executable", lambda: None)

        with pytest.raises(ConversionError):
            download_and_convert(
                video_url="https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                video_id="dQw4w9WgXcQ",
                media_type="mp3",
                requested_quality="128kbps",
                matched_quality="128kbps",
                needs_transcode=False,
                title="Test Track",
                channel="Test Channel",
                thumbnail=None,
                duration=10,
                output_path=tmp_path / "out.mp3",
                work_dir=tmp_path / "work_missing",
                cancel_event=threading.Event(),
                progress_cb=lambda *_args: None,
            )

        fake_exe = str(tmp_path / "ffmpeg-bundled.exe")
        Path(fake_exe).write_bytes(b"")
        monkeypatch.setattr(youtube, "get_ffmpeg_executable", lambda: fake_exe)

        captured_opts: list[dict[str, Any]] = []

        class _CaptureYDL:
            def __init__(self, opts: dict[str, Any]) -> None:
                captured_opts.append(opts)

            def __enter__(self) -> Self:
                return self

            def __exit__(self, *_args: object) -> None:
                return None

            def extract_info(self, _url: str, *, download: bool = True) -> dict[str, Any]:
                _ = download
                raise yt_dlp.utils.DownloadError("stop after capturing ydl_opts")

        monkeypatch.setattr(yt_dlp, "YoutubeDL", _CaptureYDL)

        for media_type, quality in (("mp3", "128kbps"), ("mp4", "720p")):
            with pytest.raises(youtube.YouTubeExtractionError):
                download_and_convert(
                    video_url="https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                    video_id="dQw4w9WgXcQ",
                    media_type=media_type,
                    requested_quality=quality,
                    matched_quality=quality,
                    needs_transcode=False,
                    title="Test Track",
                    channel="Test Channel",
                    thumbnail=None,
                    duration=10,
                    output_path=tmp_path / f"out.{media_type}",
                    work_dir=tmp_path / f"work_{media_type}",
                    cancel_event=threading.Event(),
                    progress_cb=lambda *_args: None,
                )

        assert len(captured_opts) == 2
        assert captured_opts[0]["ffmpeg_location"] == fake_exe
        assert captured_opts[1]["ffmpeg_location"] == fake_exe

    def test_fetch_cover_jpeg_uses_bundled_ffmpeg_for_non_jpeg(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.delenv("IMAGEIO_FFMPEG_EXE", raising=False)
        monkeypatch.setenv("PATH", "")
        monkeypatch.setattr(shutil, "which", lambda _name: None)

        ffmpeg_exe = get_ffmpeg_executable()
        assert ffmpeg_exe is not None

        png_path = tmp_path / "sample.png"
        gen = subprocess.run(
            [
                ffmpeg_exe,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=red:s=4x4",
                "-frames:v",
                "1",
                str(png_path),
            ],
            capture_output=True,
            timeout=15,
            check=False,
        )
        assert gen.returncode == 0
        png_bytes = png_path.read_bytes()
        assert png_bytes.startswith(b"\x89PNG")

        class _FakeResponse:
            content = png_bytes

            def raise_for_status(self) -> None:
                return None

        class _FakeClient:
            def __init__(self, **_kwargs: object) -> None:
                return None

            def __enter__(self) -> Self:
                return self

            def __exit__(self, *_args: object) -> None:
                return None

            def get(self, _url: str) -> _FakeResponse:
                return _FakeResponse()

        monkeypatch.setattr(httpx, "Client", _FakeClient)

        jpeg_bytes = youtube._fetch_cover_jpeg("https://i.ytimg.com/vi/test/thumb.png", tmp_path)
        assert jpeg_bytes is not None
        assert jpeg_bytes.startswith(b"\xff\xd8\xff")
