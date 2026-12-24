from __future__ import annotations

import asyncio
import io
import json
import threading
import zipfile
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import Mock

import httpx
import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.models import Batch, Job, MediaCache, utcnow
from app.schemas import (
    Mp4QualityOption,
    PlaylistEntryItem,
    PlaylistInfoResponse,
    VideoInfoResponse,
)
from app.services import worker, youtube
from app.services.worker import worker_manager


def _sample_video_info(video_id: str = "dQw4w9WgXcQ", title: str = "Sample Track") -> VideoInfoResponse:
    return VideoInfoResponse(
        video_id=video_id,
        url=f"https://www.youtube.com/watch?v={video_id}",
        title=title,
        description="Test description",
        thumbnail=f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
        duration=212,
        channel="Test Channel",
        view_count=123456,
        upload_date="20240101",
        mp4_qualities=[
            Mp4QualityOption(
                quality="1080p",
                height=1080,
                fps=60.0,
                vcodec="avc1.64002a",
                needs_transcode=False,
                filesize_approx=50_000_000,
            ),
            Mp4QualityOption(
                quality="720p",
                height=720,
                fps=30.0,
                vcodec="avc1.4d401f",
                needs_transcode=False,
                filesize_approx=25_000_000,
            ),
        ],
    )


def _sample_playlist_info(playlist_id: str = "PLtest123456") -> PlaylistInfoResponse:
    return PlaylistInfoResponse(
        playlist_id=playlist_id,
        url=f"https://www.youtube.com/playlist?list={playlist_id}",
        title="My Test Playlist",
        description="Playlist description",
        thumbnail="https://i.ytimg.com/vi/vid00000001/hqdefault.jpg",
        channel="Playlist Owner",
        entry_count=2,
        entries=[
            PlaylistEntryItem(
                index=1,
                video_id="vid00000001",
                url="https://www.youtube.com/watch?v=vid00000001",
                title="Same Title",
                thumbnail="https://i.ytimg.com/vi/vid00000001/hqdefault.jpg",
                duration=120,
                channel="Playlist Owner",
                is_live=False,
            ),
            PlaylistEntryItem(
                index=2,
                video_id="vid00000002",
                url="https://www.youtube.com/watch?v=vid00000002",
                title="Same Title",
                thumbnail="https://i.ytimg.com/vi/vid00000002/hqdefault.jpg",
                duration=180,
                channel="Playlist Owner",
                is_live=False,
            ),
        ],
    )


async def _wait_for_job_terminal(
    client: httpx.AsyncClient,
    job_id: str,
    timeout: float = 5.0,
) -> dict[str, Any]:
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        resp = await client.get(f"/api/v1/jobs/{job_id}")
        assert resp.status_code == 200
        data = resp.json()
        if data["status"] in ("completed", "failed", "cancelled"):
            return data
        await asyncio.sleep(0.05)
    raise AssertionError(f"Job {job_id} did not reach terminal status within {timeout}s")


async def _wait_for_batch_terminal(
    client: httpx.AsyncClient,
    batch_id: str,
    timeout: float = 5.0,
) -> dict[str, Any]:
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        resp = await client.get(f"/api/v1/batches/{batch_id}")
        assert resp.status_code == 200
        data = resp.json()
        if data["status"] in ("completed", "partial_failed", "failed", "cancelled"):
            return data
        await asyncio.sleep(0.05)
    raise AssertionError(f"Batch {batch_id} did not reach terminal status within {timeout}s")


@pytest.mark.asyncio
async def test_health_endpoint(client: httpx.AsyncClient) -> None:
    resp = await client.get("/health")
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert isinstance(body["ffmpeg"], bool)
    assert isinstance(body["yt_dlp_version"], str) and body["yt_dlp_version"]
    assert isinstance(body["cleanup_interval_seconds"], int)
    assert body["cleanup_interval_seconds"] >= 60
    next_cleanup = _assert_utc_iso_timestamp(body["next_cleanup_at"])
    assert next_cleanup > datetime.now(UTC) - timedelta(seconds=5)


@pytest.mark.asyncio
async def test_info_video_caching_refresh_and_errors(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls = 0

    def fake_fetch_video(url: str) -> VideoInfoResponse:
        nonlocal calls
        calls += 1
        return _sample_video_info()

    monkeypatch.setattr(youtube, "fetch_video_info", fake_fetch_video)

    # First call hits yt-dlp
    r1 = await client.post(
        "/api/v1/info",
        json={"link": "https://www.youtube.com/watch?v=dQw4w9WgXcQ"},
    )
    assert r1.status_code == 200
    body1 = r1.json()
    assert body1["kind"] == "video"
    assert body1["cached"] is False
    assert body1["video_id"] == "dQw4w9WgXcQ"
    assert calls == 1

    # Second call uses cache
    r2 = await client.post(
        "/api/v1/info",
        json={"link": "https://youtu.be/dQw4w9WgXcQ?list=PLxyz"},
    )
    assert r2.status_code == 200
    body2 = r2.json()
    assert body2["cached"] is True
    assert body2["has_playlist"] is True
    assert body2["playlist_id"] == "PLxyz"
    assert calls == 1

    # refresh=True bypasses cache
    r3 = await client.post(
        "/api/v1/info",
        json={"link": "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "refresh": True},
    )
    assert r3.status_code == 200
    assert r3.json()["cached"] is False
    assert calls == 2

    # Invalid URL -> 400
    r_bad = await client.post("/api/v1/info", json={"link": "https://example.com/video"})
    assert r_bad.status_code == 400

    # Livestream rejected -> 422
    def fake_live(_url: str) -> VideoInfoResponse:
        raise youtube.LivestreamNotSupportedError("Active or upcoming livestreams are not supported.")

    monkeypatch.setattr(youtube, "fetch_video_info", fake_live)
    r_live = await client.post(
        "/api/v1/info",
        json={"link": "https://www.youtube.com/watch?v=liveVideo001"},
    )
    assert r_live.status_code == 422


@pytest.mark.parametrize(
    ("endpoint", "link"),
    [
        ("info", "https://youtu.be/vid00000001"),
        ("downloads", "https://youtu.be/vid00000001"),
        ("batches", "https://www.youtube.com/playlist?list=PLtest123456"),
    ],
)
async def test_metadata_errors_explain_bot_check_without_technical_details(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch, endpoint: str, link: str
) -> None:
    blocked = Mock(side_effect=youtube.YouTubeExtractionError(
        "ERROR: Sign in to confirm you're not a bot. Use --cookies-from-browser"
    ))
    monkeypatch.setattr(youtube, "fetch_video_info", blocked)
    monkeypatch.setattr(youtube, "fetch_playlist_info", blocked)
    response = await client.post(
        f"/api/v1/{endpoint}",
        json={"link": link, "option": {"type": "mp3", "quality": "128kbps"}},
    )
    assert response.status_code == 502
    assert response.json()["detail"] == "YouTube wants to check that you’re not a bot."


@pytest.mark.asyncio
async def test_info_playlist_mode(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls = 0

    def fake_playlist(_url: str) -> PlaylistInfoResponse:
        nonlocal calls
        calls += 1
        return _sample_playlist_info()

    monkeypatch.setattr(youtube, "fetch_playlist_info", fake_playlist)

    r1 = await client.post(
        "/api/v1/info",
        json={"link": "https://www.youtube.com/playlist?list=PLtest123456"},
    )
    assert r1.status_code == 200
    assert r1.json()["kind"] == "playlist"
    assert r1.json()["entry_count"] == 2
    assert r1.json()["cached"] is False
    assert calls == 1

    # mode="playlist" on watch+list URL hits cached playlist
    r2 = await client.post(
        "/api/v1/info",
        json={
            "link": "https://www.youtube.com/watch?v=vid00000001&list=PLtest123456",
            "mode": "playlist",
        },
    )
    assert r2.status_code == 200
    assert r2.json()["kind"] == "playlist"
    assert r2.json()["cached"] is True
    assert calls == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("client,db_session_factory", [(1, "file")], indirect=True)
async def test_force_download_retires_aliases_and_does_not_join_active_job(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    db_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    fetch = Mock(side_effect=lambda _: _sample_video_info())
    monkeypatch.setattr(youtube, "fetch_video_info", fetch)
    started = threading.Event()
    release = threading.Event()
    versions = iter([b"old", b"fresh", b"newest"])

    def convert(**kwargs: Any) -> Path:
        data = next(versions)
        if data == b"fresh":
            started.set()
            assert release.wait(5)
        out: Path = kwargs["output_path"]
        out.write_bytes(data)
        return out

    monkeypatch.setattr(youtube, "download_and_convert", convert)
    payload = {"link": _sample_video_info().url, "option": {"type": "mp3", "quality": "320kbps"}}
    endpoint = "/api/v1/downloads"
    original = (await client.post(endpoint, json=payload)).json()
    old = await _wait_for_job_terminal(client, original["id"])
    alias = (await client.post(endpoint, json=payload)).json()
    assert alias["cache_hit"]
    assert fetch.call_count == 1

    forced = {**payload, "force_download": True}
    try:
        fresh = (await client.post(endpoint, json=forced)).json()
        assert await asyncio.to_thread(started.wait, 3)
        async with db_session_factory() as session:
            key = worker.build_cache_key(original["video_id"], "mp3", "320kbps")
            assert await worker.find_cached_job(session, key) is None
        for previous in (old, alias):
            assert (await client.get(previous["download_url"])).content == b"old"
        newest = (await client.post(endpoint, json=forced)).json()
        assert newest["id"] != fresh["id"]
        assert newest["status"] == "queued"
    finally:
        release.set()

    for job, expected in [(fresh, b"fresh"), (newest, b"newest")]:
        done = await _wait_for_job_terminal(client, job["id"])
        assert not done["cache_hit"]
        assert (await client.get(done["download_url"])).content == expected
    reused = (await client.post(endpoint, json=payload)).json()
    assert reused["cache_hit"]
    assert (await client.get(reused["download_url"])).content == b"newest"
    assert fetch.call_count == 3
    assert (await client.get("/api/v1/history")).json()["total_jobs"] == 5


@pytest.mark.asyncio
@pytest.mark.parametrize("client,db_session_factory", [(1, "file")], indirect=True)
async def test_force_mixed_batch_refreshes_only_selected_tracks(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    playlist = _sample_playlist_info()
    first, second = playlist.entries
    third = first.model_copy(update={
        "index": 3, "video_id": "vid00000003", "url": "https://youtu.be/vid00000003",
    })
    playlist.entries.append(third)
    playlist.entry_count = 3
    fetch_playlist = Mock(return_value=playlist)
    fetch_video = Mock(return_value=_sample_video_info(second.video_id))
    monkeypatch.setattr(youtube, "fetch_playlist_info", fetch_playlist)
    monkeypatch.setattr(youtube, "fetch_video_info", fetch_video)
    converted: list[str] = []

    def convert(**kwargs: Any) -> Path:
        converted.append(kwargs["video_id"])
        out: Path = kwargs["output_path"]
        out.write_bytes(str(len(converted)).encode())
        return out

    monkeypatch.setattr(youtube, "download_and_convert", convert)
    payload = {
        "link": playlist.url,
        "option": {"type": "mp3", "quality": "128kbps"},
        "video_options": {second.video_id: {"type": "mp4", "quality": "1080p"}},
    }
    endpoint = "/api/v1/batches"
    original = (await client.post(endpoint, json=payload)).json()
    before = await _wait_for_batch_terminal(client, original["id"])
    assert before["completed_items"] == 3
    forced = await client.post(endpoint, json={
        **payload, "force_download": True, "video_ids": [first.video_id, second.video_id],
    })
    after = await _wait_for_batch_terminal(client, forced.json()["id"])
    assert after["completed_items"] == 2
    assert [job["cache_hit"] for job in after["jobs"]] == [False, False]
    assert converted == [
        first.video_id, second.video_id, third.video_id, first.video_id, second.video_id,
    ]
    reused = (await client.post(endpoint, json=payload)).json()
    assert [job["cache_hit"] for job in reused["jobs"]] == [True, True, True]
    assert [(await client.get(job["download_url"])).content for job in reused["jobs"]] == [
        b"4", b"5", b"3",
    ]
    assert fetch_playlist.call_count == fetch_video.call_count == 2


@pytest.mark.asyncio
async def test_download_lifecycle_cache_hit_file_sse_and_safe_delete(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setattr(youtube, "fetch_video_info", lambda _url: _sample_video_info())

    convert_calls = 0

    def fake_download_and_convert(**kwargs: Any) -> Path:
        nonlocal convert_calls
        convert_calls += 1
        out: Path = kwargs["output_path"]
        out.parent.mkdir(parents=True, exist_ok=True)
        kwargs["progress_cb"]("downloading", 45.0, 125_000.0, 3)
        kwargs["progress_cb"]("converting", 85.0, None, None)
        out.write_bytes(b"FAKE-MP3-PAYLOAD")
        return out

    monkeypatch.setattr(youtube, "download_and_convert", fake_download_and_convert)

    # Request 360kbps -> closest match is 320kbps
    resp = await client.post(
        "/api/v1/downloads",
        json={
            "link": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "option": {"type": "mp3", "quality": "360kbps"},
        },
    )
    assert resp.status_code == 200
    job1 = resp.json()
    assert job1["matched_quality"] == "320kbps"
    assert job1["cache_hit"] is False

    done1 = await _wait_for_job_terminal(client, job1["id"])
    assert done1["status"] == "completed"
    assert done1["file_available"] is True
    assert done1["download_url"] == f"/api/v1/jobs/{job1['id']}/file"
    assert convert_calls == 1

    # Download physical file with RFC 5987 Content-Disposition
    file_resp = await client.get(done1["download_url"])
    assert file_resp.status_code == 200
    assert file_resp.content == b"FAKE-MP3-PAYLOAD"
    assert file_resp.headers["content-type"].startswith("audio/mpeg")
    assert "filename*=UTF-8''" in file_resp.headers["content-disposition"]

    # SSE endpoint emits initial terminal snapshot and closes
    sse_resp = await client.get(f"/api/v1/jobs/{job1['id']}/events")
    assert sse_resp.status_code == 200
    assert "event: job" in sse_resp.text
    assert '"status": "completed"' in sse_resp.text

    # Second identical download hits cache immediately without running worker
    resp2 = await client.post(
        "/api/v1/downloads",
        json={
            "link": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "option": {"type": "mp3", "quality": "320kbps"},
        },
    )
    assert resp2.status_code == 200
    job2 = resp2.json()
    assert job2["cache_hit"] is True
    assert job2["status"] == "completed"
    assert job2["file_available"] is True
    assert convert_calls == 1

    # Safe deletion: deleting job1 hides it but keeps physical file alive for job2
    del1 = await client.delete(f"/api/v1/history/{job1['id']}")
    assert del1.status_code == 200
    del1_body = del1.json()
    assert del1_body["deleted"] is True
    assert del1_body["id"] == job1["id"]
    assert del1_body["undo_window_seconds"] == 15

    file_resp2 = await client.get(f"/api/v1/jobs/{job2['id']}/file")
    assert file_resp2.status_code == 200
    assert file_resp2.content == b"FAKE-MP3-PAYLOAD"

    # Deleting job2 soft-deletes the last reference; file is removed after the undo window purges it
    del2 = await client.delete(f"/api/v1/history/{job2['id']}")
    assert del2.status_code == 200
    assert (await client.get(f"/api/v1/jobs/{job2['id']}")).status_code == 404

    # Both jobs are still restorable inside the undo grace window
    restored = await client.post(f"/api/v1/history/{job1['id']}/restore")
    assert restored.status_code == 200
    assert restored.json() == {"restored": True, "id": job1["id"]}
    assert (await client.get(f"/api/v1/jobs/{job1['id']}")).status_code == 200

    # Once the undo window elapses, restore is rejected and cleanup purges the soft-deleted row
    from app.config import settings as app_settings

    monkeypatch.setattr(app_settings, "history_undo_window_seconds", 0)
    await asyncio.sleep(0.02)
    late_restore = await client.post(f"/api/v1/history/{job2['id']}/restore")
    assert late_restore.status_code == 410

    purge_summary = await worker_manager.run_cleanup_once()
    assert purge_summary["purged_jobs"] >= 1
    assert (await client.get(f"/api/v1/jobs/{job2['id']}")).status_code == 404
    assert not (tmp_path / "storage" / "media" / f"{job2['id']}.mp3").exists()
    # Restored job1 survives cleanup and keeps its file
    assert (await client.get(f"/api/v1/jobs/{job1['id']}")).status_code == 200
    assert (tmp_path / "storage" / "media" / f"{job1['id']}.mp3").is_file()


@pytest.mark.asyncio
async def test_cancel_and_retry_job(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        youtube,
        "fetch_video_info",
        lambda _url: _sample_video_info("cancelVid001", "Slow Video"),
    )

    started = threading.Event()

    def slow_download(**kwargs: Any) -> Path:
        cancel_event: threading.Event = kwargs["cancel_event"]
        started.set()
        if cancel_event.wait(timeout=5.0):
            raise youtube.JobCancelledError("Cancelled by test")
        raise AssertionError("Expected cancellation")

    monkeypatch.setattr(youtube, "download_and_convert", slow_download)

    resp = await client.post(
        "/api/v1/downloads",
        json={
            "link": "https://www.youtube.com/watch?v=cancelVid001",
            "option": {"type": "mp4", "quality": "1080p"},
        },
    )
    assert resp.status_code == 200
    job_id = resp.json()["id"]

    # Wait until worker thread actually starts download
    for _ in range(100):
        if started.is_set():
            break
        await asyncio.sleep(0.02)
    assert started.is_set()

    cancel_resp = await client.post(f"/api/v1/jobs/{job_id}/cancel")
    assert cancel_resp.status_code == 200
    assert cancel_resp.json()["status"] == "cancelled"

    # Retry with succeeding implementation
    def fast_download(**kwargs: Any) -> Path:
        out: Path = kwargs["output_path"]
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(b"FAKE-MP4-DATA")
        return out

    monkeypatch.setattr(youtube, "download_and_convert", fast_download)

    retry_resp = await client.post(f"/api/v1/jobs/{job_id}/retry")
    assert retry_resp.status_code == 200
    assert retry_resp.json()["status"] == "queued"

    done = await _wait_for_job_terminal(client, job_id)
    assert done["status"] == "completed"
    assert done["file_available"] is True


@pytest.fixture
def retry_download(monkeypatch: pytest.MonkeyPatch) -> Mock:
    monkeypatch.setattr(youtube, "fetch_video_info", lambda _url: _sample_video_info())
    download = Mock()
    monkeypatch.setattr(youtube, "download_and_convert", download)
    return download


@pytest.fixture
def retry_waits(monkeypatch: pytest.MonkeyPatch) -> asyncio.Queue[tuple[float, asyncio.Future[None]]]:
    """Pause each retry until the test releases it, without changing asyncio for the app."""
    waits: asyncio.Queue[tuple[float, asyncio.Future[None]]] = asyncio.Queue()

    async def sleep(delay: float) -> None:
        # Scheduling subtracts DB commit time from the delay. Leave cleanup sleeps alone.
        if delay > max(worker.RETRY_DELAYS):
            await asyncio.sleep(delay)
            return
        resume = asyncio.get_running_loop().create_future()
        waits.put_nowait((delay, resume))
        await resume

    worker_asyncio = SimpleNamespace(**vars(asyncio))
    worker_asyncio.sleep = sleep
    monkeypatch.setattr(worker, "asyncio", worker_asyncio)
    return waits


async def _start_retry_download(client: httpx.AsyncClient) -> str:
    response = await client.post(
        "/api/v1/downloads",
        json={
            "link": _sample_video_info().url,
            "option": {"type": "mp3", "quality": "128kbps"},
        },
    )
    assert response.status_code == 200
    return response.json()["id"]


def _successful_download(**kwargs: Any) -> Path:
    output: Path = kwargs["output_path"]
    output.write_bytes(b"downloaded")
    return output


def _assert_not_retrying(job: dict[str, Any]) -> None:
    assert job["stage"] != "retrying"
    assert job["retry_attempt"] is None
    assert job["retry_at"] is None


@pytest.mark.asyncio
async def test_download_403_exhausts_backoff_then_manual_retry_starts_fresh(
    client: httpx.AsyncClient,
    retry_download: Mock,
    retry_waits: asyncio.Queue[tuple[float, asyncio.Future[None]]],
) -> None:
    error = "ERROR: unable to download video data: HTTP Error 403: Forbidden"
    retry_download.side_effect = youtube.YouTubeExtractionError(error)
    before = utcnow()
    job_id = await _start_retry_download(client)
    path = f"/api/v1/jobs/{job_id}"

    for attempt, seconds in enumerate((5, 7, 10, 20, 30), start=1):
        delay, resume = await asyncio.wait_for(retry_waits.get(), timeout=3)
        assert 0 < delay <= seconds
        assert retry_download.call_count == attempt
        waiting = (await client.get(path)).json()
        assert waiting["status"] == "queued"
        assert waiting["stage"] == "retrying"
        assert waiting["retry_attempt"] == attempt
        assert waiting["retry_limit"] == 5
        retry_at = _assert_utc_iso_timestamp(waiting["retry_at"])
        scheduled = _assert_utc_iso_timestamp(waiting["updated_at"])
        assert before <= scheduled <= utcnow()
        assert retry_at - scheduled == timedelta(seconds=seconds)
        before = utcnow()
        resume.set_result(None)

    failed = await _wait_for_job_terminal(client, job_id)
    assert failed["status"] == "failed"
    assert failed["error_message"] == "YouTube didn’t let us download this video."
    _assert_not_retrying(failed)
    assert retry_download.call_count == 6

    manual = await client.post(f"{path}/retry")
    assert manual.status_code == 200
    _assert_not_retrying(manual.json())
    delay, resume = await asyncio.wait_for(retry_waits.get(), timeout=3)
    assert 0 < delay <= 5
    assert (await client.get(path)).json()["retry_attempt"] == 1
    retry_download.side_effect = _successful_download
    resume.set_result(None)
    done = await _wait_for_job_terminal(client, job_id)
    assert done["status"] == "completed"
    assert done["error_message"] is None
    _assert_not_retrying(done)
    assert retry_download.call_count == 8


@pytest.mark.asyncio
async def test_download_recovers_from_timeout_and_server_error(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch, retry_download: Mock
) -> None:
    monkeypatch.setattr(worker, "RETRY_DELAYS", (0, 0, 0, 0, 0))
    errors = [
        youtube.YouTubeExtractionError("The read operation timed out"),
        youtube.YouTubeExtractionError("HTTP Error 503: Service Unavailable"),
    ]

    def download(**kwargs: Any) -> Path:
        if errors:
            raise errors.pop(0)
        return _successful_download(**kwargs)

    retry_download.side_effect = download
    done = await _wait_for_job_terminal(client, await _start_retry_download(client))
    assert done["status"] == "completed"
    assert done["file_available"] is True
    assert done["error_message"] is None
    _assert_not_retrying(done)
    assert retry_download.call_count == 3


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("reason", "expected"),
    [
        ("Private video. Sign in if you've been granted access to this video.", "private"),
        ("Sign in to confirm your age", "age"),
        ("This video has been deleted", "no longer available"),
        ("This video is not available in your country", "region"),
        ("Sign in to watch this video", "sign in"),
    ],
)
async def test_download_permanent_restriction_overrides_403(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    retry_download: Mock,
    reason: str,
    expected: str,
) -> None:
    monkeypatch.setattr(worker, "RETRY_DELAYS", (0, 0, 0, 0, 0))
    retry_download.side_effect = youtube.YouTubeExtractionError(f"HTTP Error 403: {reason}")
    failed = await _wait_for_job_terminal(client, await _start_retry_download(client))
    assert failed["status"] == "failed"
    assert expected in failed["error_message"]
    assert "HTTP" not in failed["error_message"]
    _assert_not_retrying(failed)
    assert retry_download.call_count == 1


@pytest.mark.parametrize(
    ("detail", "message"),
    [
        (
            (
                "Download failed: ERROR: [youtube] Y2sPI0Glyck: Sign in to confirm you’re not a bot. "
                "This helps protect our community. Use --cookies-from-browser or --cookies "
                "for the authentication. See https://github.com/yt-dlp/yt-dlp/wiki/FAQ"
            ),
            "YouTube wants to check that you’re not a bot.",
        ),
        (
            "ERROR: [youtube] Something went wrong while fetching player data",
            "We couldn’t get the video from YouTube this time.",
        ),
    ],
)
async def test_download_explains_retries_and_final_failure(
    client: httpx.AsyncClient,
    retry_download: Mock,
    retry_waits: asyncio.Queue[tuple[float, asyncio.Future[None]]],
    detail: str,
    message: str,
) -> None:
    retry_download.side_effect = youtube.YouTubeExtractionError(detail)
    job_id = await _start_retry_download(client)
    for attempt in range(1, 6):
        _, resume = await asyncio.wait_for(retry_waits.get(), timeout=3)
        job = (await client.get(f"/api/v1/jobs/{job_id}")).json()
        assert job["stage"] == "retrying"
        assert job["retry_attempt"] == attempt
        assert job["error_message"] == message
        resume.set_result(None)

    failed = await _wait_for_job_terminal(client, job_id)
    assert failed["status"] == "failed"
    assert failed["error_message"] == message
    assert retry_download.call_count == 6


@pytest.mark.asyncio
async def test_cancel_job_waiting_for_retry(
    client: httpx.AsyncClient,
    retry_download: Mock,
    retry_waits: asyncio.Queue[tuple[float, asyncio.Future[None]]],
) -> None:
    retry_download.side_effect = youtube.YouTubeExtractionError("HTTP Error 403: Forbidden")
    job_id = await _start_retry_download(client)
    _, resume = await asyncio.wait_for(retry_waits.get(), timeout=3)
    path = f"/api/v1/jobs/{job_id}"
    cancelled = await client.post(f"{path}/cancel")
    assert cancelled.status_code == 200
    assert cancelled.json()["status"] == "cancelled"
    _assert_not_retrying(cancelled.json())
    if not resume.done():
        resume.set_result(None)
    retry_download.side_effect = _successful_download
    assert (await client.post(f"{path}/retry")).status_code == 200
    done = await _wait_for_job_terminal(client, job_id)
    assert done["status"] == "completed"
    assert retry_download.call_count == 2


@pytest.mark.asyncio
async def test_batch_retry_waits_free_worker_slots_and_can_be_cancelled(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    retry_download: Mock,
    retry_waits: asyncio.Queue[tuple[float, asyncio.Future[None]]],
) -> None:
    playlist = _sample_playlist_info()
    monkeypatch.setattr(youtube, "fetch_playlist_info", lambda _url: playlist)
    retry_download.side_effect = youtube.YouTubeExtractionError("HTTP Error 403: Forbidden")
    batch = await client.post(
        "/api/v1/batches",
        json={"link": playlist.url, "option": {"type": "mp3", "quality": "128kbps"}},
    )
    assert batch.status_code == 200
    path = f"/api/v1/batches/{batch.json()['id']}"
    waits = [await asyncio.wait_for(retry_waits.get(), timeout=3) for _ in playlist.entries]
    snapshot = (await client.get(path)).json()
    assert snapshot["failed_items"] == 0
    assert [job["stage"] for job in snapshot["jobs"]] == ["retrying", "retrying"]

    # Both workers have seen a failure; an unrelated download must still make progress.
    retry_download.side_effect = _successful_download
    other = await _wait_for_job_terminal(client, await _start_retry_download(client))
    assert other["status"] == "completed"

    cancelled = await client.post(f"{path}/cancel")
    assert cancelled.status_code == 200
    assert cancelled.json()["status"] == "cancelled"
    for job in cancelled.json()["jobs"]:
        assert job["status"] == "cancelled"
        _assert_not_retrying(job)
    for _, resume in waits:
        if not resume.done():
            resume.set_result(None)
    assert (await client.get(path)).json()["status"] == "cancelled"
    assert retry_download.call_count == 3


async def test_ready_retry_precedes_even_a_full_regular_queue() -> None:
    queue = worker._JobQueue(capacity=2)
    await queue.put("first", 1)
    await queue.put("second", 1)
    queue.put_retry("retry", 1)
    assert await queue.get() == ("retry", 1)
    assert await queue.get() == ("first", 1)
    assert await queue.get() == ("second", 1)


@pytest.mark.parametrize("client", [3], indirect=True)
async def test_ready_retries_take_next_free_slots_in_readiness_order(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    retry_download: Mock,
    retry_waits: asyncio.Queue[tuple[float, asyncio.Future[None]]],
) -> None:
    playlist = _sample_playlist_info()
    ids = [f"vid{i:08d}" for i in range(1, 8)]
    playlist.entries = [
        PlaylistEntryItem(
            index=i, video_id=vid, url=f"https://youtu.be/{vid}", title=f"Track {i}"
        )
        for i, vid in enumerate(ids, 1)
    ]
    playlist.entry_count = len(ids)
    monkeypatch.setattr(youtube, "fetch_playlist_info", lambda _url: playlist)
    loop = asyncio.get_running_loop()
    starts: asyncio.Queue[str] = asyncio.Queue()
    gates = {vid: threading.Event() for vid in ids}
    fail_once = set(ids[:2])

    def download(**kwargs: Any) -> Path:
        vid = kwargs["video_id"]
        gate = gates[vid]
        loop.call_soon_threadsafe(starts.put_nowait, vid)
        if not gate.wait(timeout=10):
            raise AssertionError(f"Track {vid} was never released")
        if vid in fail_once:
            fail_once.remove(vid)
            gates[vid] = threading.Event()
            raise youtube.YouTubeExtractionError("HTTP Error 403: Forbidden")
        return _successful_download(**kwargs)

    async def next_start() -> str:
        return await asyncio.wait_for(starts.get(), timeout=3)

    retry_download.side_effect = download
    try:
        response = await client.post(
            "/api/v1/batches",
            json={"link": playlist.url, "option": {"type": "mp3", "quality": "128kbps"}},
        )
        assert response.status_code == 200
        assert {await next_start() for _ in range(3)} == set(ids[:3])

        # During backoff tracks 4 and 5 use the slots vacated by tracks 1 and 2.
        resumes = []
        for i in range(2):
            gates[ids[i]].set()
            _, resume = await asyncio.wait_for(retry_waits.get(), timeout=3)
            resumes.append(resume)
            assert await next_start() == ids[i + 3]

        # Track 2 becomes ready first. Neither retry may preempt tracks 3–5.
        for resume in reversed(resumes):
            resume.set_result(None)
        await asyncio.sleep(0)
        assert starts.empty()
        for finished, expected in ((2, 1), (3, 0), (4, 5), (1, 6)):
            gates[ids[finished]].set()
            assert await next_start() == ids[expected]

        # Finish one at a time so concurrent sessions don't share a write transaction
        # on the in-memory SQLite connection. Check the same events the UI receives.
        async with worker.event_broker.subscribe(f"batch:{response.json()['id']}") as updates:
            for completed, index in enumerate((0, 5, 6), start=5):
                gates[ids[index]].set()
                snapshot = await asyncio.wait_for(updates.get(), timeout=3)
                assert snapshot["completed_items"] == completed
            assert snapshot["status"] == "completed"
    finally:
        for gate in gates.values():
            gate.set()

    assert retry_download.call_count == 9


@pytest.mark.asyncio
async def test_batch_download_zip_and_history_filters(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(youtube, "fetch_playlist_info", lambda _url: _sample_playlist_info())

    def fake_download_and_convert(**kwargs: Any) -> Path:
        out: Path = kwargs["output_path"]
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(f"AUDIO-{kwargs['video_id']}".encode())
        return out

    monkeypatch.setattr(youtube, "download_and_convert", fake_download_and_convert)

    resp = await client.post(
        "/api/v1/batches",
        json={
            "link": "https://www.youtube.com/playlist?list=PLtest123456",
            "option": {"type": "mp3", "quality": "128kbps"},
        },
    )
    assert resp.status_code == 200
    batch_id = resp.json()["id"]

    done_batch = await _wait_for_batch_terminal(client, batch_id)
    assert done_batch["status"] == "completed"
    assert done_batch["has_mixed_options"] is False
    assert done_batch["completed_items"] == 2
    assert done_batch["zip_ready"] is True
    assert done_batch["zip_download_url"] == f"/api/v1/batches/{batch_id}/zip"

    # List batches includes our batch
    list_resp = await client.get("/api/v1/batches")
    assert list_resp.status_code == 200
    assert any(b["id"] == batch_id for b in list_resp.json())

    # Batch SSE stream returns terminal event and closes
    sse_resp = await client.get(f"/api/v1/batches/{batch_id}/events")
    assert sse_resp.status_code == 200
    assert "event: batch" in sse_resp.text

    # Download ZIP archive and verify duplicate filenames are deduplicated
    zip_resp = await client.get(done_batch["zip_download_url"])
    assert zip_resp.status_code == 200
    assert zip_resp.headers["content-type"].startswith("application/zip")

    with zipfile.ZipFile(io.BytesIO(zip_resp.content)) as zf:
        names = sorted(zf.namelist())
        assert len(names) == 2
        assert names[0] == "Same Title [128kbps] (2).mp3"
        assert names[1] == "Same Title [128kbps].mp3"
        payloads = {zf.read(n) for n in names}
        assert payloads == {b"AUDIO-vid00000001", b"AUDIO-vid00000002"}

    # History filters (group-level pagination: the 2-track batch counts as 1 group / 2 jobs)
    h_all = await client.get("/api/v1/history", params={"media_type": "mp3", "q": "Same Title"})
    assert h_all.status_code == 200
    h_all_body = h_all.json()
    assert h_all_body["total"] == 1
    assert h_all_body["total_jobs"] == 2
    assert len(h_all_body["entries"]) == 1
    assert h_all_body["entries"][0]["kind"] == "batch"
    assert h_all_body["entries"][0]["matched_count"] == 2
    assert len(h_all_body["entries"][0]["jobs"]) == 2
    assert h_all_body["entries"][0]["has_more_jobs"] is False

    h_mp4 = await client.get("/api/v1/history", params={"media_type": "mp4"})
    assert h_mp4.status_code == 200
    assert h_mp4.json()["total"] == 0
    assert h_mp4.json()["total_jobs"] == 0

    h_batch_paged = await client.get(
        f"/api/v1/history/batches/{batch_id}/jobs",
        params={"limit": 1, "offset": 1},
    )
    assert h_batch_paged.status_code == 200
    assert h_batch_paged.json()["total"] == 2
    assert len(h_batch_paged.json()["items"]) == 1
    assert h_batch_paged.json()["has_more"] is False


@pytest.mark.asyncio
async def test_mixed_playlist_preserves_order_quality_history_and_cache(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    playlist = _sample_playlist_info()
    first, second = playlist.entries
    monkeypatch.setattr(youtube, "fetch_playlist_info", lambda _: playlist)
    monkeypatch.setattr(youtube, "fetch_video_info", lambda _: _sample_video_info(second.video_id))

    def convert(**kwargs: Any) -> Path:
        out: Path = kwargs["output_path"]
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(f"{kwargs['video_id']}:{kwargs['media_type']}:{kwargs['matched_quality']}")
        return out

    monkeypatch.setattr(youtube, "download_and_convert", convert)
    payload = {
        "link": playlist.url,
        "video_ids": [second.video_id, first.video_id, second.video_id],
        "option": {"type": "mp3", "quality": "320kbps"},
        "video_options": {second.video_id: {"type": "mp4", "quality": "2160p"}},
    }
    created = await client.post("/api/v1/batches", json=payload)
    assert created.status_code == 200
    batch = await _wait_for_batch_terminal(client, created.json()["id"])
    assert batch["has_mixed_options"] is True
    assert batch["progress"] == 100
    assert [job["progress"] for job in batch["jobs"]] == [100, 100]
    assert [job["video_id"] for job in batch["jobs"]] == [first.video_id, second.video_id]
    archive = await client.get(batch["zip_download_url"])
    with zipfile.ZipFile(io.BytesIO(archive.content)) as zf:
        assert zf.namelist() == ["Same Title [320kbps].mp3", "Same Title [1080p].mp4"]
        assert [zf.read(name) for name in zf.namelist()] == [
            b"vid00000001:mp3:320kbps",
            b"vid00000002:mp4:1080p",
        ]

    history = await client.get("/api/v1/history", params={"media_type": "mp4"})
    entry = history.json()["entries"][0]
    assert entry["batch"]["has_mixed_options"] is True
    assert entry["matched_count"] == 1
    video = entry["jobs"][0]
    assert video["video_id"] == second.video_id
    assert video["requested_quality"] == "2160p"
    assert video["matched_quality"] == "1080p"

    reused = await client.post("/api/v1/batches", json=payload)
    assert reused.json()["zip_ready"] is True
    assert [job["cache_hit"] for job in reused.json()["jobs"]] == [True, True]

    payload["video_options"] = {second.video_id: {"type": "mp3", "quality": "128kbps"}}
    changed = await client.post("/api/v1/batches", json=payload)
    assert changed.json()["progress"] == 50
    done = await _wait_for_batch_terminal(client, changed.json()["id"])
    assert done["has_mixed_options"] is True
    assert [job["cache_hit"] for job in done["jobs"]] == [True, False]
    assert [job["matched_quality"] for job in done["jobs"]] == ["320kbps", "128kbps"]


@pytest.mark.asyncio
async def test_batch_rejects_invalid_overrides_without_partial_jobs(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    playlist = _sample_playlist_info()
    monkeypatch.setattr(youtube, "fetch_playlist_info", lambda _: playlist)
    for video_id, quality in [("vid00000001", "invalid"), ("vid00000002", "720p")]:
        response = await client.post(
            "/api/v1/batches",
            json={
                "link": playlist.url,
                "video_ids": ["vid00000001"],
                "option": {"type": "mp3", "quality": "320kbps"},
                "video_options": {video_id: {"type": "mp4", "quality": quality}},
            },
        )
        assert response.status_code == 400
    assert (await client.get("/api/v1/batches")).json() == []


@pytest.mark.asyncio
async def test_recover_interrupted_jobs_and_ttl_cleanup(
    client: httpx.AsyncClient,
    tmp_path: Path,
    db_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    _ = client  # ensures worker_manager is wired with db_session_factory & tmp storage
    expired_file = tmp_path / "storage" / "media" / "old.mp3"
    expired_file.parent.mkdir(parents=True, exist_ok=True)
    expired_file.write_bytes(b"expired-data")

    expired_zip = tmp_path / "storage" / "zips" / "old_batch.zip"
    expired_zip.parent.mkdir(parents=True, exist_ok=True)
    expired_zip.write_bytes(b"PK-fake-zip")

    past = utcnow() - timedelta(hours=2)

    async with db_session_factory() as session:
        batch = Batch(
            id="batchrecover01",
            playlist_id="PLrec",
            source_url="https://www.youtube.com/playlist?list=PLrec",
            title="Interrupted Batch",
            media_type="mp3",
            requested_quality="128kbps",
            status="processing",
            total_items=1,
            zip_path=str(expired_zip),
            updated_at=past,
        )
        stuck_job = Job(
            id="jobstuck0001",
            batch_id=batch.id,
            video_id="stuckVid001",
            source_url="https://www.youtube.com/watch?v=stuckVid001",
            title="Stuck",
            media_type="mp3",
            requested_quality="128kbps",
            status="downloading",
            stage="downloading",
            progress=42.0,
        )
        old_job = Job(
            id="jobexpired01",
            video_id="expVid00001",
            source_url="https://www.youtube.com/watch?v=expVid00001",
            title="Expired",
            media_type="mp3",
            requested_quality="128kbps",
            matched_quality="128kbps",
            status="completed",
            stage="completed",
            progress=100.0,
            file_path=str(expired_file),
            expires_at=past,
        )
        old_cache = MediaCache(
            cache_key="video:expired1234",
            kind="video",
            source_id="expired1234",
            payload={"kind": "video"},
            expires_at=past,
        )
        session.add_all([batch, stuck_job, old_job, old_cache])
        await session.commit()

    recovered = await worker_manager.recover_interrupted_jobs()
    assert recovered == 1

    async with db_session_factory() as session:
        j = await session.get(Job, "jobstuck0001")
        b = await session.get(Batch, "batchrecover01")
        assert j is not None and j.status == "failed"
        assert b is not None and b.status == "failed"

    summary = await worker_manager.run_cleanup_once()
    assert summary["deleted_cache"] == 1
    assert summary["deleted_files"] == 1
    assert summary["deleted_zips"] == 1
    assert not expired_file.exists()
    assert not expired_zip.exists()

    expired_resp = await client.get("/api/v1/jobs/jobexpired01")
    assert expired_resp.status_code == 200
    assert expired_resp.json()["file_available"] is False
    assert expired_resp.json()["expired_reason"] == "ttl"


async def test_cache_eviction_by_file_count_and_size(
    client: httpx.AsyncClient,
    tmp_path: Path,
    db_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.config import Settings, settings

    _ = client
    defaults = Settings(_env_file=None)
    assert defaults.effective_file_ttl_minutes == 60.0
    assert defaults.max_cache_files == 200
    assert defaults.max_cache_size_mb == 2048

    media_dir = tmp_path / "storage" / "media"
    zip_dir = tmp_path / "storage" / "zips"
    media_dir.mkdir(parents=True, exist_ok=True)
    zip_dir.mkdir(parents=True, exist_ok=True)

    f1 = media_dir / "oldest.mp3"
    f2 = media_dir / "middle.mp3"
    f3 = media_dir / "newest.mp3"
    z1 = zip_dir / "old_batch.zip"

    # 600 KB each (~1.8 MB total media) + 600 KB zip (~2.4 MB total)
    chunk = b"x" * (600 * 1024)
    f1.write_bytes(chunk)
    f2.write_bytes(chunk)
    f3.write_bytes(chunk)
    z1.write_bytes(chunk)

    now = utcnow()
    async with db_session_factory() as session:
        batch = Batch(
            id="batchevict01",
            playlist_id="PLevict",
            source_url="https://www.youtube.com/playlist?list=PLevict",
            title="Evict Batch",
            media_type="mp3",
            requested_quality="320kbps",
            status="completed",
            total_items=1,
            completed_items=1,
            zip_path=str(z1),
            updated_at=now - timedelta(minutes=30),
        )
        j1 = Job(
            id="jobevict0001",
            video_id="evictVid001",
            source_url="https://www.youtube.com/watch?v=evictVid001",
            title="Oldest Track",
            media_type="mp3",
            requested_quality="320kbps",
            matched_quality="320kbps",
            status="completed",
            stage="completed",
            progress=100.0,
            file_path=str(f1),
            file_size=len(chunk),
            completed_at=now - timedelta(minutes=40),
            expires_at=now + timedelta(minutes=20),
        )
        j2 = Job(
            id="jobevict0002",
            video_id="evictVid002",
            source_url="https://www.youtube.com/watch?v=evictVid002",
            title="Middle Track",
            media_type="mp3",
            requested_quality="320kbps",
            matched_quality="320kbps",
            status="completed",
            stage="completed",
            progress=100.0,
            file_path=str(f2),
            file_size=len(chunk),
            completed_at=now - timedelta(minutes=20),
            expires_at=now + timedelta(minutes=40),
        )
        j3 = Job(
            id="jobevict0003",
            video_id="evictVid003",
            source_url="https://www.youtube.com/watch?v=evictVid003",
            title="Newest Track",
            media_type="mp3",
            requested_quality="320kbps",
            matched_quality="320kbps",
            status="completed",
            stage="completed",
            progress=100.0,
            file_path=str(f3),
            file_size=len(chunk),
            completed_at=now,
            expires_at=now + timedelta(hours=1),
        )
        session.add_all([batch, j1, j2, j3])
        await session.commit()

    # 1. File count limit = 2 -> evicts oldest (f1) while keeping f2 & f3
    monkeypatch.setattr(settings, "max_cache_files", 2)
    monkeypatch.setattr(settings, "max_cache_size_mb", 0)
    res_count = await worker_manager.enforce_cache_limits(protect_file_paths={str(f3)})
    assert res_count["evicted_files"] == 1
    assert not f1.exists()
    assert f2.exists() and f3.exists()

    # History row for j1 remains intact, just marked unavailable with file_limit reason
    hist_resp = await client.get("/api/v1/jobs/jobevict0001")
    assert hist_resp.status_code == 200
    assert hist_resp.json()["file_available"] is False
    assert hist_resp.json()["expired_reason"] == "file_limit"
    j1_file = await client.get("/api/v1/jobs/jobevict0001/file")
    assert j1_file.status_code == 410
    assert "max cached files limit" in j1_file.json()["detail"]

    # 2. Size limit = 1 MB -> evicts ZIP first, then f2, while protecting f3
    monkeypatch.setattr(settings, "max_cache_files", 0)
    monkeypatch.setattr(settings, "max_cache_size_mb", 1)
    res_size = await worker_manager.enforce_cache_limits(protect_file_paths={str(f3)})
    assert res_size["evicted_zips"] == 1
    assert res_size["evicted_files"] == 1
    assert not z1.exists()
    assert not f2.exists()
    assert f3.exists()

    j2_resp = await client.get("/api/v1/jobs/jobevict0002")
    assert j2_resp.status_code == 200
    assert j2_resp.json()["file_available"] is False
    assert j2_resp.json()["expired_reason"] == "size_limit"
    j2_file = await client.get("/api/v1/jobs/jobevict0002/file")
    assert j2_file.status_code == 410
    assert "cache size limit" in j2_file.json()["detail"]

    j3_resp = await client.get("/api/v1/jobs/jobevict0003")
    assert j3_resp.status_code == 200
    assert j3_resp.json()["file_available"] is True
    assert j3_resp.json()["expired_reason"] is None

    # 3. Manual deletion from disk reports missing_file
    f3.unlink()
    j3_missing = await client.get("/api/v1/jobs/jobevict0003")
    assert j3_missing.status_code == 200
    assert j3_missing.json()["file_available"] is False
    assert j3_missing.json()["expired_reason"] == "missing_file"


def test_file_ttl_minutes_and_legacy_hours_fallback() -> None:
    from app.config import Settings

    default_cfg = Settings(_env_file=None)
    assert default_cfg.effective_file_ttl_minutes == 60.0
    assert default_cfg.file_ttl_timedelta == timedelta(minutes=60)

    minutes_cfg = Settings(_env_file=None, file_ttl_minutes=15)
    assert minutes_cfg.effective_file_ttl_minutes == 15.0
    assert minutes_cfg.file_ttl_timedelta == timedelta(minutes=15)

    fractional_cfg = Settings(_env_file=None, file_ttl_minutes=0.5)
    assert fractional_cfg.file_ttl_timedelta == timedelta(seconds=30)

    legacy_cfg = Settings(_env_file=None, file_ttl_hours=2.0)
    assert legacy_cfg.effective_file_ttl_minutes == 120.0
    assert legacy_cfg.file_ttl_timedelta == timedelta(hours=2)

    both_cfg = Settings(_env_file=None, file_ttl_minutes=20, file_ttl_hours=2.0)
    assert both_cfg.effective_file_ttl_minutes == 20.0
    assert both_cfg.file_ttl_timedelta == timedelta(minutes=20)

    empty_cfg = Settings(_env_file=None, file_ttl_minutes="", file_ttl_hours="")  # type: ignore[arg-type]
    assert empty_cfg.effective_file_ttl_minutes == 60.0


def test_local_ip_extends_cors_origins() -> None:
    from app.config import Settings

    cfg = Settings(
        _env_file=None,
        local_ip="192.168.1.50, http://my-pc.local:3000, https://yt.tailnet.ts.net",
        web_port=3000,
    )
    assert "http://localhost:3000" in cfg.cors_origin_list
    assert "http://192.168.1.50:3000" in cfg.cors_origin_list
    assert "http://my-pc.local:3000" in cfg.cors_origin_list
    assert "https://yt.tailnet.ts.net" in cfg.cors_origin_list
    assert "https://yt.tailnet.ts.net:3000" not in cfg.cors_origin_list


def test_custom_web_port_and_api_dev_runner(monkeypatch: pytest.MonkeyPatch) -> None:
    from app import dev as api_dev
    from app.config import Settings

    cfg = Settings(_env_file=None, web_port=3001, api_host="127.0.0.1", api_port=8001)
    assert "http://localhost:3001" in cfg.cors_origin_list
    assert "http://127.0.0.1:3001" in cfg.cors_origin_list

    captured: dict[str, Any] = {}

    def fake_run(app_str: str, **kwargs: Any) -> None:
        captured["app"] = app_str
        captured.update(kwargs)

    monkeypatch.setattr(api_dev, "settings", cfg)
    monkeypatch.setattr(api_dev.uvicorn, "run", fake_run)
    api_dev.main()

    assert captured == {
        "app": "app.main:app",
        "host": "127.0.0.1",
        "port": 8001,
        "reload": True,
    }

    captured.clear()
    api_dev.main(["--no-reload"])
    assert captured == {
        "app": "app.main:app",
        "host": "127.0.0.1",
        "port": 8001,
        "reload": False,
    }


def _assert_utc_iso_timestamp(raw: Any) -> datetime:
    assert isinstance(raw, str), f"Expected ISO timestamp string, got {raw!r}"
    assert raw.endswith(("Z", "+00:00")), (
        f"Timestamp must include an explicit UTC timezone suffix: {raw!r}"
    )
    parsed = datetime.fromisoformat(raw)
    assert parsed.tzinfo is not None
    assert parsed.utcoffset() == timedelta(0)
    return parsed


def test_schema_normalizes_naive_and_offset_datetimes_to_utc() -> None:
    from app.schemas import BatchResponse, JobResponse

    naive_created = datetime(2026, 12, 8, 11, 20, 38)
    wib_completed = datetime(2026, 12, 8, 18, 20, 45, tzinfo=timezone(timedelta(hours=7)))
    naive_expires = datetime(2026, 12, 8, 12, 20, 45)

    job_resp = JobResponse(
        id="jobutc01",
        video_id="nvcVUq1g1z8",
        source_url="https://www.youtube.com/watch?v=nvcVUq1g1z8",
        title="UTC Test",
        media_type="mp3",
        requested_quality="320kbps",
        status="completed",
        stage="completed",
        progress=100.0,
        created_at=naive_created,
        updated_at=wib_completed,
        completed_at=wib_completed,
        expires_at=naive_expires,
    )
    dumped = job_resp.model_dump(mode="json")
    assert _assert_utc_iso_timestamp(dumped["created_at"]) == datetime(
        2026, 12, 8, 11, 20, 38, tzinfo=UTC
    )
    assert _assert_utc_iso_timestamp(dumped["updated_at"]) == datetime(
        2026, 12, 8, 11, 20, 45, tzinfo=UTC
    )
    assert _assert_utc_iso_timestamp(dumped["completed_at"]) == datetime(
        2026, 12, 8, 11, 20, 45, tzinfo=UTC
    )
    assert _assert_utc_iso_timestamp(dumped["expires_at"]) == datetime(
        2026, 12, 8, 12, 20, 45, tzinfo=UTC
    )

    batch_resp = BatchResponse(
        id="batchutc01",
        source_url="https://www.youtube.com/playlist?list=PLutc",
        title="UTC Batch",
        media_type="mp3",
        requested_quality="320kbps",
        status="completed",
        total_items=1,
        completed_items=1,
        failed_items=0,
        progress=100.0,
        zip_ready=False,
        jobs=[job_resp],
        created_at=naive_created,
        updated_at=wib_completed,
    )
    dumped_batch = batch_resp.model_dump(mode="json")
    assert _assert_utc_iso_timestamp(dumped_batch["created_at"]) == datetime(
        2026, 12, 8, 11, 20, 38, tzinfo=UTC
    )
    assert _assert_utc_iso_timestamp(dumped_batch["updated_at"]) == datetime(
        2026, 12, 8, 11, 20, 45, tzinfo=UTC
    )


@pytest.mark.asyncio
async def test_sqlite_endpoints_serialize_utc_timestamps_for_jobs_history_sse_and_batches(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(youtube, "fetch_video_info", lambda _url: _sample_video_info())
    monkeypatch.setattr(youtube, "fetch_playlist_info", lambda _url: _sample_playlist_info())

    def fake_download_and_convert(**kwargs: Any) -> Path:
        out: Path = kwargs["output_path"]
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(b"FAKE-UTC-AUDIO")
        return out

    monkeypatch.setattr(youtube, "download_and_convert", fake_download_and_convert)

    before = datetime.now(UTC) - timedelta(seconds=5)
    create_resp = await client.post(
        "/api/v1/downloads",
        json={
            "link": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "option": {"type": "mp3", "quality": "320kbps"},
        },
    )
    assert create_resp.status_code == 200
    created_job = create_resp.json()
    _assert_utc_iso_timestamp(created_job["created_at"])
    _assert_utc_iso_timestamp(created_job["updated_at"])

    done_job = await _wait_for_job_terminal(client, created_job["id"])
    created_dt = _assert_utc_iso_timestamp(done_job["created_at"])
    _assert_utc_iso_timestamp(done_job["updated_at"])
    completed_dt = _assert_utc_iso_timestamp(done_job["completed_at"])
    expires_dt = _assert_utc_iso_timestamp(done_job["expires_at"])
    assert created_dt >= before
    assert expires_dt > completed_dt

    # History endpoint returns UTC timestamps
    hist_resp = await client.get("/api/v1/history")
    assert hist_resp.status_code == 200
    hist_item = next(item for item in hist_resp.json()["items"] if item["id"] == created_job["id"])
    for field in ("created_at", "updated_at", "completed_at", "expires_at"):
        _assert_utc_iso_timestamp(hist_item[field])

    # Job SSE endpoint emits UTC timestamps
    sse_resp = await client.get(f"/api/v1/jobs/{created_job['id']}/events")
    assert sse_resp.status_code == 200
    data_line = next(line for line in sse_resp.text.splitlines() if line.startswith("data: "))
    sse_job = json.loads(data_line.removeprefix("data: "))
    for field in ("created_at", "updated_at", "completed_at", "expires_at"):
        _assert_utc_iso_timestamp(sse_job[field])

    # Batch REST + SSE endpoints emit UTC timestamps
    batch_resp = await client.post(
        "/api/v1/batches",
        json={
            "link": "https://www.youtube.com/playlist?list=PLtest123456",
            "option": {"type": "mp3", "quality": "128kbps"},
        },
    )
    assert batch_resp.status_code == 200
    done_batch = await _wait_for_batch_terminal(client, batch_resp.json()["id"])
    _assert_utc_iso_timestamp(done_batch["created_at"])
    _assert_utc_iso_timestamp(done_batch["updated_at"])
    for child in done_batch["jobs"]:
        for field in ("created_at", "updated_at", "completed_at", "expires_at"):
            _assert_utc_iso_timestamp(child[field])

    batch_sse = await client.get(f"/api/v1/batches/{done_batch['id']}/events")
    assert batch_sse.status_code == 200
    batch_data_line = next(
        line for line in batch_sse.text.splitlines() if line.startswith("data: ")
    )
    sse_batch = json.loads(batch_data_line.removeprefix("data: "))
    _assert_utc_iso_timestamp(sse_batch["created_at"])
    _assert_utc_iso_timestamp(sse_batch["updated_at"])


@pytest.mark.asyncio
async def test_cache_eviction_completes_before_job_completion_event(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.config import settings
    from app.services.events import event_broker

    monkeypatch.setattr(settings, "max_cache_size_mb", 1)
    monkeypatch.setattr(settings, "max_cache_files", 0)

    def fake_fetch_video(url: str) -> VideoInfoResponse:
        vid = "evictRace001" if "evictRace001" in url else "evictRace002"
        return _sample_video_info(vid, f"Track {vid}")

    def fake_download_and_convert(**kwargs: Any) -> Path:
        out: Path = kwargs["output_path"]
        out.parent.mkdir(parents=True, exist_ok=True)
        # 700 KB each -> two files (~1.4 MB) exceed 1 MB cache limit
        out.write_bytes(b"a" * (700 * 1024))
        return out

    monkeypatch.setattr(youtube, "fetch_video_info", fake_fetch_video)
    monkeypatch.setattr(youtube, "download_and_convert", fake_download_and_convert)

    r1 = await client.post(
        "/api/v1/downloads",
        json={
            "link": "https://www.youtube.com/watch?v=evictRace001",
            "option": {"type": "mp3", "quality": "320kbps"},
        },
    )
    assert r1.status_code == 200
    job1_id = r1.json()["id"]
    done1 = await _wait_for_job_terminal(client, job1_id)
    assert done1["status"] == "completed"
    assert done1["file_available"] is True

    # Pause job2 briefly so we can subscribe to its event channel before it finishes
    allow_job2 = threading.Event()

    def gated_download_and_convert(**kwargs: Any) -> Path:
        allow_job2.wait(timeout=5.0)
        return fake_download_and_convert(**kwargs)

    monkeypatch.setattr(youtube, "download_and_convert", gated_download_and_convert)

    r2 = await client.post(
        "/api/v1/downloads",
        json={
            "link": "https://www.youtube.com/watch?v=evictRace002",
            "option": {"type": "mp3", "quality": "320kbps"},
        },
    )
    assert r2.status_code == 200
    job2_id = r2.json()["id"]

    async with event_broker.subscribe(f"job:{job2_id}") as queue:
        allow_job2.set()
        while True:
            payload = await asyncio.wait_for(queue.get(), timeout=5.0)
            if payload.get("status") == "completed":
                break

    # Immediately upon receiving job2's completion event, job1 must already be evicted
    j1_after = await client.get(f"/api/v1/jobs/{job1_id}")
    assert j1_after.status_code == 200
    assert j1_after.json()["file_available"] is False
    assert j1_after.json()["download_url"] is None
    assert j1_after.json()["expired_reason"] == "size_limit"

    j1_file = await client.get(f"/api/v1/jobs/{job1_id}/file")
    assert j1_file.status_code == 410
    assert "cache size limit" in j1_file.json()["detail"]

    j2_after = await client.get(f"/api/v1/jobs/{job2_id}")
    assert j2_after.status_code == 200
    assert j2_after.json()["file_available"] is True
    assert j2_after.json()["expired_reason"] is None

    # Retrying evicted job1 clears expired_reason
    monkeypatch.setattr(youtube, "download_and_convert", fake_download_and_convert)
    retry_resp = await client.post(f"/api/v1/jobs/{job1_id}/retry")
    assert retry_resp.status_code == 200
    assert retry_resp.json()["expired_reason"] is None
    retried_done = await _wait_for_job_terminal(client, job1_id)
    assert retried_done["status"] == "completed"
    assert retried_done["file_available"] is True
    assert retried_done["expired_reason"] is None


@pytest.mark.asyncio
async def test_batch_zip_survives_cache_eviction_under_small_limit(
    client: httpx.AsyncClient,
    tmp_path: Path,
    db_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.config import settings

    monkeypatch.setattr(settings, "max_cache_size_mb", 1)
    monkeypatch.setattr(settings, "max_cache_files", 0)

    media_file = tmp_path / "storage" / "media" / "batch_track_1.mp3"
    media_file.parent.mkdir(parents=True, exist_ok=True)
    payload = b"z" * (700 * 1024)
    media_file.write_bytes(payload)

    now = utcnow()
    async with db_session_factory() as session:
        batch = Batch(
            id="batchzipprot01",
            playlist_id="PLzipprot",
            source_url="https://www.youtube.com/playlist?list=PLzipprot",
            title="Protected Zip Batch",
            media_type="mp3",
            requested_quality="320kbps",
            status="completed",
            total_items=1,
            completed_items=1,
            updated_at=now,
        )
        job = Job(
            id="jobzipprot0001",
            batch_id=batch.id,
            video_id="zipProt0001",
            source_url="https://www.youtube.com/watch?v=zipProt0001",
            title="Zip Protected Track",
            media_type="mp3",
            requested_quality="320kbps",
            matched_quality="320kbps",
            status="completed",
            stage="completed",
            progress=100.0,
            file_path=str(media_file),
            file_name="Zip Protected Track [320kbps].mp3",
            file_size=len(payload),
            completed_at=now,
            expires_at=now + timedelta(hours=1),
        )
        session.add_all([batch, job])
        await session.commit()

    # Building the 700 KB ZIP pushes total cache to ~1.4 MB (> 1 MB), evicting media_file
    # while keeping the protected ZIP intact for the response.
    zip_resp = await client.get("/api/v1/batches/batchzipprot01/zip")
    assert zip_resp.status_code == 200
    with zipfile.ZipFile(io.BytesIO(zip_resp.content)) as zf:
        assert zf.namelist() == ["Zip Protected Track [320kbps].mp3"]
        assert zf.read("Zip Protected Track [320kbps].mp3") == payload


async def _start_pausable_asgi_get(
    path: str,
) -> tuple[asyncio.Task[None], asyncio.Event, dict[str, Any], bytearray]:
    """Start a real FastAPI ASGI GET and pause right after the first 64 KB body chunk."""
    from app.main import app

    first_chunk_sent = asyncio.Event()
    allow_continue = asyncio.Event()
    meta: dict[str, Any] = {}
    body = bytearray()

    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.4"},
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": b"",
        "headers": [],
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
    }

    async def receive() -> dict[str, Any]:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message: dict[str, Any]) -> None:
        if message["type"] == "http.response.start":
            meta["status"] = message["status"]
        elif message["type"] == "http.response.body":
            chunk = message.get("body", b"")
            if chunk:
                body.extend(chunk)
            if not first_chunk_sent.is_set() and message.get("more_body", False):
                first_chunk_sent.set()
                await allow_continue.wait()

    task = asyncio.create_task(app(scope, receive, send))
    await asyncio.wait_for(first_chunk_sent.wait(), timeout=5.0)
    return task, allow_continue, meta, body


@pytest.mark.asyncio
async def test_cleanup_and_eviction_do_not_interrupt_in_progress_youtube_download(
    client: httpx.AsyncClient,
    tmp_path: Path,
    db_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Cleanup interval + TTL + size/file limits never touch an actively converting YouTube job."""
    from app.config import settings

    monkeypatch.setattr(settings, "max_cache_size_mb", 1)
    monkeypatch.setattr(settings, "max_cache_files", 1)

    # Seed an already-expired completed job to prove cleanup actually runs while job2 is converting
    old_file = tmp_path / "storage" / "media" / "old_expired.mp3"
    old_file.parent.mkdir(parents=True, exist_ok=True)
    old_file.write_bytes(b"o" * (700 * 1024))
    past = utcnow() - timedelta(hours=2)

    async with db_session_factory() as session:
        session.add(
            Job(
                id="joboldclean01",
                video_id="oldClean001",
                source_url="https://www.youtube.com/watch?v=oldClean001",
                title="Old Expired",
                media_type="mp3",
                requested_quality="320kbps",
                matched_quality="320kbps",
                status="completed",
                stage="completed",
                progress=100.0,
                file_path=str(old_file),
                file_size=old_file.stat().st_size,
                completed_at=past,
                expires_at=past,
            )
        )
        await session.commit()

    monkeypatch.setattr(
        youtube,
        "fetch_video_info",
        lambda _url: _sample_video_info("activeYt001", "Active YouTube Download"),
    )

    started = threading.Event()
    allow_finish = threading.Event()
    expected_bytes = b"ACTIVE-YT-PAYLOAD-" * 1000

    def fake_download_and_convert(**kwargs: Any) -> Path:
        work_dir: Path = kwargs["work_dir"]
        work_dir.mkdir(parents=True, exist_ok=True)
        temp_part = work_dir / "source.webm.part"
        temp_part.write_bytes(b"partial-download")
        kwargs["progress_cb"]("downloading", 40.0, 200_000.0, 5)
        started.set()
        assert allow_finish.wait(timeout=5.0)
        # Temp artifact must still be intact after cleanup ran mid-download
        assert temp_part.is_file()
        out: Path = kwargs["output_path"]
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(expected_bytes)
        return out

    monkeypatch.setattr(youtube, "download_and_convert", fake_download_and_convert)

    resp = await client.post(
        "/api/v1/downloads",
        json={
            "link": "https://www.youtube.com/watch?v=activeYt001",
            "option": {"type": "mp3", "quality": "320kbps"},
        },
    )
    assert resp.status_code == 200
    job_id = resp.json()["id"]

    for _ in range(100):
        if started.is_set():
            break
        await asyncio.sleep(0.02)
    assert started.is_set()

    # Run full cleanup + cache eviction while YouTube download is mid-flight
    summary = await worker_manager.run_cleanup_once()
    assert summary["deleted_files"] == 1
    assert not old_file.exists()

    allow_finish.set()
    done = await _wait_for_job_terminal(client, job_id)
    assert done["status"] == "completed"
    assert done["file_available"] is True

    file_resp = await client.get(done["download_url"])
    assert file_resp.status_code == 200
    assert file_resp.content == expected_bytes


@pytest.mark.asyncio
async def test_mid_download_stream_survives_ttl_cleanup_and_cleans_up_after(
    client: httpx.AsyncClient,
    tmp_path: Path,
    db_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """TTL expiry + cleanup interval mid-stream lets the active download finish, then deletes cleanly."""
    media_file = tmp_path / "storage" / "media" / "mid_ttl.mp3"
    media_file.parent.mkdir(parents=True, exist_ok=True)
    payload = b"T" * (700 * 1024)
    media_file.write_bytes(payload)

    now = utcnow()
    async with db_session_factory() as session:
        session.add(
            Job(
                id="jobmidttl0001",
                video_id="midTtl00001",
                source_url="https://www.youtube.com/watch?v=midTtl00001",
                title="Mid-Stream TTL Track",
                media_type="mp3",
                requested_quality="320kbps",
                matched_quality="320kbps",
                status="completed",
                stage="completed",
                progress=100.0,
                file_path=str(media_file),
                file_name="Mid-Stream TTL Track [320kbps].mp3",
                file_size=len(payload),
                completed_at=now,
                expires_at=now + timedelta(minutes=10),
            )
        )
        await session.commit()

    # Start streaming and pause after the first 64 KB chunk
    stream_task, allow_continue, meta, received = await _start_pausable_asgi_get(
        "/api/v1/jobs/jobmidttl0001/file"
    )
    assert meta["status"] == 200
    assert 0 < len(received) < len(payload)
    assert worker_manager.is_file_active(str(media_file))

    try:
        # Expire TTL and run cleanup interval while browser is mid-download
        async with db_session_factory() as session:
            job = await session.get(Job, "jobmidttl0001")
            assert job is not None
            job.expires_at = utcnow() - timedelta(seconds=10)
            await session.commit()

        mid_summary = await worker_manager.run_cleanup_once()
        assert mid_summary["deleted_files"] == 0
        assert media_file.is_file()

        # New download attempts are rejected as expired while the active stream continues
        status_resp = await client.get("/api/v1/jobs/jobmidttl0001")
        assert status_resp.status_code == 200
        assert status_resp.json()["file_available"] is False
        assert status_resp.json()["expired_reason"] == "ttl"
        new_dl = await client.get("/api/v1/jobs/jobmidttl0001/file")
        assert new_dl.status_code == 410
    finally:
        allow_continue.set()
        await stream_task

    assert bytes(received) == payload
    assert not worker_manager.is_file_active(str(media_file))

    # Next cleanup interval deletes the file cleanly with zero orphan left on disk
    after_summary = await worker_manager.run_cleanup_once()
    assert after_summary["deleted_files"] == 1
    assert not media_file.exists()


@pytest.mark.asyncio
async def test_mid_download_stream_survives_size_limit_eviction_and_cleans_up_after(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Cache size eviction mid-stream protects the active download, then evicts on next cleanup."""
    from app.config import settings

    monkeypatch.setattr(settings, "max_cache_size_mb", 1)
    monkeypatch.setattr(settings, "max_cache_files", 0)

    payload_1 = b"A" * (700 * 1024)
    payload_2 = b"B" * (700 * 1024)

    def fake_fetch_video(url: str) -> VideoInfoResponse:
        vid = "midSize0001" if "midSize0001" in url else "midSize0002"
        return _sample_video_info(vid, f"Track {vid}")

    def fake_download_and_convert(**kwargs: Any) -> Path:
        out: Path = kwargs["output_path"]
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(payload_1 if kwargs["video_id"] == "midSize0001" else payload_2)
        return out

    monkeypatch.setattr(youtube, "fetch_video_info", fake_fetch_video)
    monkeypatch.setattr(youtube, "download_and_convert", fake_download_and_convert)

    r1 = await client.post(
        "/api/v1/downloads",
        json={
            "link": "https://www.youtube.com/watch?v=midSize0001",
            "option": {"type": "mp3", "quality": "320kbps"},
        },
    )
    job1_id = r1.json()["id"]
    done1 = await _wait_for_job_terminal(client, job1_id)
    assert done1["file_available"] is True

    # Start streaming job1 and pause mid-transfer
    stream_task, allow_continue, meta, received = await _start_pausable_asgi_get(
        f"/api/v1/jobs/{job1_id}/file"
    )
    assert meta["status"] == 200
    assert 0 < len(received) < len(payload_1)

    try:
        # Complete job2 (700 KB) -> total 1.4 MB > 1 MB cap while job1 is streaming
        r2 = await client.post(
            "/api/v1/downloads",
            json={
                "link": "https://www.youtube.com/watch?v=midSize0002",
                "option": {"type": "mp3", "quality": "320kbps"},
            },
        )
        job2_id = r2.json()["id"]
        done2 = await _wait_for_job_terminal(client, job2_id)
        assert done2["file_available"] is True

        # job1 remained protected while streaming
        j1_mid = await client.get(f"/api/v1/jobs/{job1_id}")
        assert j1_mid.json()["file_available"] is True
    finally:
        allow_continue.set()
        await stream_task

    assert bytes(received) == payload_1

    # Once streaming finishes, next cleanup enforces the 1 MB cap and evicts job1 cleanly
    after = await worker_manager.run_cleanup_once()
    assert after["evicted_files"] == 1
    j1_after = await client.get(f"/api/v1/jobs/{job1_id}")
    assert j1_after.json()["file_available"] is False
    assert j1_after.json()["expired_reason"] == "size_limit"
    j2_after = await client.get(f"/api/v1/jobs/{job2_id}")
    assert j2_after.json()["file_available"] is True


@pytest.mark.asyncio
async def test_mid_download_stream_survives_file_limit_eviction_and_cleans_up_after(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Cache file-count eviction mid-stream protects the active download, then evicts after."""
    from app.config import settings

    monkeypatch.setattr(settings, "max_cache_size_mb", 0)
    monkeypatch.setattr(settings, "max_cache_files", 1)

    payload_1 = b"F" * (200 * 1024)
    payload_2 = b"G" * (200 * 1024)

    def fake_fetch_video(url: str) -> VideoInfoResponse:
        vid = "midFile0001" if "midFile0001" in url else "midFile0002"
        return _sample_video_info(vid, f"Track {vid}")

    def fake_download_and_convert(**kwargs: Any) -> Path:
        out: Path = kwargs["output_path"]
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(payload_1 if kwargs["video_id"] == "midFile0001" else payload_2)
        return out

    monkeypatch.setattr(youtube, "fetch_video_info", fake_fetch_video)
    monkeypatch.setattr(youtube, "download_and_convert", fake_download_and_convert)

    r1 = await client.post(
        "/api/v1/downloads",
        json={
            "link": "https://www.youtube.com/watch?v=midFile0001",
            "option": {"type": "mp3", "quality": "320kbps"},
        },
    )
    job1_id = r1.json()["id"]
    assert (await _wait_for_job_terminal(client, job1_id))["file_available"] is True

    stream_task, allow_continue, meta, received = await _start_pausable_asgi_get(
        f"/api/v1/jobs/{job1_id}/file"
    )
    assert meta["status"] == 200
    assert 0 < len(received) < len(payload_1)

    try:
        # Complete job2 -> 2 files > max_cache_files=1 while job1 is streaming
        r2 = await client.post(
            "/api/v1/downloads",
            json={
                "link": "https://www.youtube.com/watch?v=midFile0002",
                "option": {"type": "mp3", "quality": "320kbps"},
            },
        )
        job2_id = r2.json()["id"]
        assert (await _wait_for_job_terminal(client, job2_id))["file_available"] is True
    finally:
        allow_continue.set()
        await stream_task

    assert bytes(received) == payload_1

    after = await worker_manager.run_cleanup_once()
    assert after["evicted_files"] == 1
    j1_after = await client.get(f"/api/v1/jobs/{job1_id}")
    assert j1_after.json()["file_available"] is False
    assert j1_after.json()["expired_reason"] == "file_limit"
    j2_after = await client.get(f"/api/v1/jobs/{job2_id}")
    assert j2_after.json()["file_available"] is True


@pytest.mark.asyncio
async def test_mid_download_batch_zip_survives_ttl_cleanup_and_cleans_up_after(
    client: httpx.AsyncClient,
    tmp_path: Path,
    db_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """Batch ZIP mid-stream survives TTL cleanup and gets deleted cleanly on the next run."""
    _ = client
    media_file = tmp_path / "storage" / "media" / "zip_mid_track.mp3"
    media_file.parent.mkdir(parents=True, exist_ok=True)
    payload = b"Z" * (200 * 1024)
    media_file.write_bytes(payload)

    now = utcnow()
    async with db_session_factory() as session:
        batch = Batch(
            id="batchmidzip01",
            playlist_id="PLmidzip",
            source_url="https://www.youtube.com/playlist?list=PLmidzip",
            title="Mid Zip Batch",
            media_type="mp3",
            requested_quality="320kbps",
            status="completed",
            total_items=1,
            completed_items=1,
            updated_at=now,
        )
        job = Job(
            id="jobmidzip0001",
            batch_id=batch.id,
            video_id="midZip00001",
            source_url="https://www.youtube.com/watch?v=midZip00001",
            title="Zip Track",
            media_type="mp3",
            requested_quality="320kbps",
            matched_quality="320kbps",
            status="completed",
            stage="completed",
            progress=100.0,
            file_path=str(media_file),
            file_name="Zip Track [320kbps].mp3",
            file_size=len(payload),
            completed_at=now,
            expires_at=now + timedelta(minutes=10),
        )
        session.add_all([batch, job])
        await session.commit()

    # Build ZIP and start streaming, pausing right after the first 64 KB chunk
    stream_task, allow_continue, meta, received = await _start_pausable_asgi_get(
        "/api/v1/batches/batchmidzip01/zip"
    )
    assert meta["status"] == 200
    assert 0 < len(received) < len(payload)

    zip_file = tmp_path / "storage" / "zips" / "batchmidzip01.zip"
    assert zip_file.is_file()

    try:
        past = utcnow() - timedelta(hours=2)
        async with db_session_factory() as session:
            b = await session.get(Batch, "batchmidzip01")
            j = await session.get(Job, "jobmidzip0001")
            assert b is not None and j is not None
            b.updated_at = past
            j.expires_at = past
            await session.commit()

        mid = await worker_manager.run_cleanup_once()
        assert mid["deleted_zips"] == 0
        assert zip_file.is_file()
    finally:
        allow_continue.set()
        await stream_task

    with zipfile.ZipFile(io.BytesIO(bytes(received))) as zf:
        assert zf.namelist() == ["Zip Track [320kbps].mp3"]
        assert zf.read("Zip Track [320kbps].mp3") == payload

    after = await worker_manager.run_cleanup_once()
    assert after["deleted_zips"] == 1
    assert not zip_file.exists()


@pytest.mark.asyncio
async def test_windows_locked_file_cleanup_retries_without_orphaning(
    client: httpx.AsyncClient,
    tmp_path: Path,
    db_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """If OS file locking (e.g. Windows WinError 32) blocks unlink, cleanup retries next cycle."""
    _ = client
    locked_media = tmp_path / "storage" / "media" / "win_locked.mp3"
    locked_zip = tmp_path / "storage" / "zips" / "win_locked.zip"
    locked_media.parent.mkdir(parents=True, exist_ok=True)
    locked_zip.parent.mkdir(parents=True, exist_ok=True)
    locked_media.write_bytes(b"locked-media")
    locked_zip.write_bytes(b"locked-zip")

    past = utcnow() - timedelta(hours=2)
    async with db_session_factory() as session:
        session.add_all(
            [
                Batch(
                    id="batchwinlock1",
                    playlist_id="PLwinlock",
                    source_url="https://www.youtube.com/playlist?list=PLwinlock",
                    title="Win Locked Batch",
                    media_type="mp3",
                    requested_quality="320kbps",
                    status="completed",
                    total_items=1,
                    completed_items=1,
                    zip_path=str(locked_zip),
                    updated_at=past,
                ),
                Job(
                    id="jobwinlock001",
                    video_id="winLock0001",
                    source_url="https://www.youtube.com/watch?v=winLock0001",
                    title="Win Locked Track",
                    media_type="mp3",
                    requested_quality="320kbps",
                    matched_quality="320kbps",
                    status="completed",
                    stage="completed",
                    progress=100.0,
                    file_path=str(locked_media),
                    completed_at=past,
                    expires_at=past,
                ),
            ]
        )
        await session.commit()

    real_unlink = Path.unlink

    def fake_locked_unlink(self: Path, missing_ok: bool = False) -> None:
        if self in (locked_media, locked_zip):
            raise PermissionError(32, "The process cannot access the file", str(self))
        real_unlink(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", fake_locked_unlink)

    first = await worker_manager.run_cleanup_once()
    assert first["deleted_files"] == 0
    assert first["deleted_zips"] == 0
    assert locked_media.is_file()
    assert locked_zip.is_file()

    # DB retains file_path / zip_path so files are not orphaned, while marking expired_reason
    async with db_session_factory() as session:
        j = await session.get(Job, "jobwinlock001")
        b = await session.get(Batch, "batchwinlock1")
        assert j is not None and j.file_path == str(locked_media)
        assert j.expired_reason == "ttl"
        assert b is not None and b.zip_path == str(locked_zip)

    # Once unlocked, next cleanup deletes both files and clears DB paths
    monkeypatch.setattr(Path, "unlink", real_unlink)
    second = await worker_manager.run_cleanup_once()
    assert second["deleted_files"] == 1
    assert second["deleted_zips"] == 1
    assert not locked_media.exists()
    assert not locked_zip.exists()

    async with db_session_factory() as session:
        j = await session.get(Job, "jobwinlock001")
        b = await session.get(Batch, "batchwinlock1")
        assert j is not None and j.file_path is None
        assert b is not None and b.zip_path is None


@pytest.mark.asyncio
async def test_startup_cleans_orphaned_tmp_artifacts(
    client: httpx.AsyncClient,
    tmp_path: Path,
) -> None:
    _ = client
    storage = tmp_path / "storage"
    orphan_dir = storage / "tmp" / "crashed_job_1"
    orphan_dir.mkdir(parents=True, exist_ok=True)
    (orphan_dir / "source.mkv.part").write_bytes(b"partial-download")
    stray_tmp_file = storage / "tmp" / "stray.tmp"
    stray_tmp_file.write_bytes(b"stray")

    media_dir = storage / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    orphan_media_tmp = media_dir / ".job123.mp4.tmp"
    orphan_media_tmp.write_bytes(b"incomplete-move")
    real_media = media_dir / "real_job.mp3"
    real_media.write_bytes(b"valid-audio")

    zip_dir = storage / "zips"
    zip_dir.mkdir(parents=True, exist_ok=True)
    orphan_zip_tmp = zip_dir / ".batch123.zip.tmp"
    orphan_zip_tmp.write_bytes(b"incomplete-zip")
    real_zip = zip_dir / "real_batch.zip"
    real_zip.write_bytes(b"valid-zip")

    removed = worker_manager.cleanup_orphaned_tmp_artifacts()
    assert removed == 4
    assert not orphan_dir.exists()
    assert not stray_tmp_file.exists()
    assert not orphan_media_tmp.exists()
    assert not orphan_zip_tmp.exists()
    assert real_media.is_file()
    assert real_zip.is_file()


@pytest.mark.asyncio
async def test_in_flight_duplicate_download_reuses_active_job(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        youtube,
        "fetch_video_info",
        lambda _url: _sample_video_info("dupVid00001", "Duplicate Guard Track"),
    )

    started = threading.Event()
    release = threading.Event()
    convert_calls = 0

    def slow_download(**kwargs: Any) -> Path:
        nonlocal convert_calls
        convert_calls += 1
        started.set()
        release.wait(timeout=5.0)
        out: Path = kwargs["output_path"]
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(b"DEDUPED-MP3")
        return out

    monkeypatch.setattr(youtube, "download_and_convert", slow_download)

    r1 = await client.post(
        "/api/v1/downloads",
        json={
            "link": "https://www.youtube.com/watch?v=dupVid00001",
            "option": {"type": "mp3", "quality": "320kbps"},
        },
    )
    assert r1.status_code == 200
    job1 = r1.json()

    for _ in range(100):
        if started.is_set():
            break
        await asyncio.sleep(0.02)
    assert started.is_set()

    # Second identical request while first is active reuses the exact same job
    r2 = await client.post(
        "/api/v1/downloads",
        json={
            "link": "https://youtu.be/dupVid00001",
            "option": {"type": "mp3", "quality": "320kbps"},
        },
    )
    assert r2.status_code == 200
    job2 = r2.json()
    assert job2["id"] == job1["id"]

    release.set()
    done = await _wait_for_job_terminal(client, job1["id"])
    assert done["status"] == "completed"
    assert convert_calls == 1


@pytest.mark.asyncio
async def test_cancel_batch_and_retry_failed_batch_jobs(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    playlist = PlaylistInfoResponse(
        playlist_id="PLbatchCtrl01",
        url="https://www.youtube.com/playlist?list=PLbatchCtrl01",
        title="Batch Control Playlist",
        description="",
        thumbnail="https://i.ytimg.com/vi/bcVid000001/hqdefault.jpg",
        channel="Playlist Owner",
        entry_count=3,
        entries=[
            PlaylistEntryItem(
                index=1,
                video_id="bcVid000001",
                url="https://www.youtube.com/watch?v=bcVid000001",
                title="Track One",
                duration=120,
            ),
            PlaylistEntryItem(
                index=2,
                video_id="bcVid000002",
                url="https://www.youtube.com/watch?v=bcVid000002",
                title="Track Two",
                duration=150,
            ),
            PlaylistEntryItem(
                index=3,
                video_id="bcVid000003",
                url="https://www.youtube.com/watch?v=bcVid000003",
                title="Track Three",
                duration=180,
            ),
        ],
    )
    monkeypatch.setattr(youtube, "fetch_playlist_info", lambda _url: playlist)

    track1_done = threading.Event()
    track2_started = threading.Event()
    calls_by_video: dict[str, int] = {}

    def first_run_download(**kwargs: Any) -> Path:
        vid = kwargs["video_id"]
        calls_by_video[vid] = calls_by_video.get(vid, 0) + 1
        if vid == "bcVid000001":
            out: Path = kwargs["output_path"]
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_bytes(b"TRACK-1")
            track1_done.set()
            return out
        if vid == "bcVid000002":
            track2_started.set()
        cancel_event: threading.Event = kwargs["cancel_event"]
        if cancel_event.wait(timeout=5.0):
            raise youtube.JobCancelledError("Cancelled by batch test")
        raise AssertionError("Expected batch cancellation")

    monkeypatch.setattr(youtube, "download_and_convert", first_run_download)

    create_resp = await client.post(
        "/api/v1/batches",
        json={
            "link": "https://www.youtube.com/playlist?list=PLbatchCtrl01",
            "option": {"type": "mp3", "quality": "128kbps"},
        },
    )
    assert create_resp.status_code == 200
    batch_id = create_resp.json()["id"]

    # Wait until track 1 finishes and track 2 is running
    ready_snap: dict[str, Any] | None = None
    for _ in range(150):
        if track1_done.is_set() and track2_started.is_set():
            snap = (await client.get(f"/api/v1/batches/{batch_id}")).json()
            if snap["completed_items"] >= 1:
                ready_snap = snap
                break
        await asyncio.sleep(0.02)
    assert ready_snap is not None, f"Track 1 did not commit completion before cancel: calls={calls_by_video}"

    cancel_resp = await client.post(f"/api/v1/batches/{batch_id}/cancel")
    assert cancel_resp.status_code == 200
    cancelled_batch = cancel_resp.json()
    assert cancelled_batch["status"] == "partial_failed"
    assert cancelled_batch["completed_items"] == 1
    assert cancelled_batch["failed_items"] == 2
    assert cancelled_batch["zip_ready"] is True
    statuses = {j["video_id"]: j["status"] for j in cancelled_batch["jobs"]}
    assert statuses == {
        "bcVid000001": "completed",
        "bcVid000002": "cancelled",
        "bcVid000003": "cancelled",
    }

    # Cancelling again when nothing is active -> 409
    cancel_again = await client.post(f"/api/v1/batches/{batch_id}/cancel")
    assert cancel_again.status_code == 409

    # Missing batch -> 404
    assert (await client.post("/api/v1/batches/nonexistent/cancel")).status_code == 404
    assert (await client.post("/api/v1/batches/nonexistent/retry-failed")).status_code == 404

    # Retry failed/cancelled tracks with succeeding implementation
    def second_run_download(**kwargs: Any) -> Path:
        vid = kwargs["video_id"]
        calls_by_video[vid] = calls_by_video.get(vid, 0) + 1
        out: Path = kwargs["output_path"]
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(f"TRACK-{vid}".encode())
        return out

    monkeypatch.setattr(youtube, "download_and_convert", second_run_download)

    retry_resp = await client.post(f"/api/v1/batches/{batch_id}/retry-failed")
    assert retry_resp.status_code == 200
    retried_batch = retry_resp.json()
    assert retried_batch["status"] == "processing"

    finished = await _wait_for_batch_terminal(client, batch_id)
    assert finished["status"] == "completed"
    assert finished["completed_items"] == 3
    assert finished["failed_items"] == 0
    assert finished["zip_ready"] is True
    # Track 1 was NOT re-converted
    assert calls_by_video["bcVid000001"] == 1

    # Retrying again when all succeeded -> 409
    retry_again = await client.post(f"/api/v1/batches/{batch_id}/retry-failed")
    assert retry_again.status_code == 409


@pytest.mark.asyncio
async def test_history_date_filters_and_batch_summaries(
    client: httpx.AsyncClient,
    db_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
) -> None:
    now = utcnow()
    five_days_ago = now - timedelta(days=5)
    forty_five_days_ago = now - timedelta(days=45)

    media_file = tmp_path / "storage" / "media" / "hist_batch_track.mp3"
    media_file.parent.mkdir(parents=True, exist_ok=True)
    media_file.write_bytes(b"MP3-DATA")

    async with db_session_factory() as session:
        batch = Batch(
            id="batchhist0001",
            playlist_id="PLyorushika01",
            source_url="https://www.youtube.com/playlist?list=PLyorushika01",
            title="Yorushika Lyric Playlist♡",
            channel="Jett Pil",
            media_type="mp3",
            requested_quality="320kbps",
            status="completed",
            total_items=1,
            completed_items=1,
            created_at=now,
            updated_at=now,
        )
        session.add(batch)
        session.add_all(
            [
                Job(
                    id="jobhisttoday1",
                    batch_id=batch.id,
                    video_id="ytToday0001",
                    source_url="https://www.youtube.com/watch?v=ytToday0001",
                    title="Escape",
                    channel="Yorushika",
                    media_type="mp3",
                    requested_quality="320kbps",
                    matched_quality="320kbps",
                    status="completed",
                    stage="completed",
                    progress=100.0,
                    file_path=str(media_file),
                    completed_at=now,
                    expires_at=now + timedelta(hours=1),
                    created_at=now,
                    updated_at=now,
                ),
                Job(
                    id="jobhist5d0001",
                    video_id="yt5Days0001",
                    source_url="https://www.youtube.com/watch?v=yt5Days0001",
                    title="Five Day Track",
                    channel="Some Channel",
                    media_type="mp4",
                    requested_quality="1080p",
                    matched_quality="1080p",
                    status="completed",
                    stage="completed",
                    progress=100.0,
                    created_at=five_days_ago,
                    updated_at=five_days_ago,
                ),
                Job(
                    id="jobhist45d001",
                    video_id="yt45Day0001",
                    source_url="https://www.youtube.com/watch?v=yt45Day0001",
                    title="Old Archive Track",
                    channel="Archive Channel",
                    media_type="mp3",
                    requested_quality="128kbps",
                    matched_quality="128kbps",
                    status="completed",
                    stage="completed",
                    progress=100.0,
                    created_at=forty_five_days_ago,
                    updated_at=forty_five_days_ago,
                ),
            ]
        )
        await session.commit()

    # Full history returns batch metadata including playlist title and creator channel
    res_all = await client.get("/api/v1/history")
    assert res_all.status_code == 200
    body_all = res_all.json()
    assert body_all["total"] == 3
    assert "batchhist0001" in body_all["batches"]
    batch_summary = body_all["batches"]["batchhist0001"]
    assert batch_summary["title"] == "Yorushika Lyric Playlist♡"
    assert batch_summary["channel"] == "Jett Pil"
    assert batch_summary["zip_ready"] is True

    # Searching by playlist creator matches child tracks via Batch outerjoin
    res_creator = await client.get("/api/v1/history", params={"q": "Jett Pil"})
    assert res_creator.status_code == 200
    assert [item["id"] for item in res_creator.json()["items"]] == ["jobhisttoday1"]

    # Date filter with non-UTC offset (+07:00) normalizes to UTC accurately on SQLite
    wib = timezone(timedelta(hours=7))
    after_7d = (now - timedelta(days=7)).astimezone(wib).isoformat()
    res_7d = await client.get("/api/v1/history", params={"created_after": after_7d})
    assert res_7d.status_code == 200
    assert [item["id"] for item in res_7d.json()["items"]] == [
        "jobhisttoday1",
        "jobhist5d0001",
    ]

    # Older than 30 days
    before_30d = (now - timedelta(days=30)).isoformat()
    res_old = await client.get("/api/v1/history", params={"created_before": before_30d})
    assert res_old.status_code == 200
    assert [item["id"] for item in res_old.json()["items"]] == ["jobhist45d001"]

    # Bounded window (2 to 10 days ago)
    res_window = await client.get(
        "/api/v1/history",
        params={
            "created_after": (now - timedelta(days=10)).isoformat(),
            "created_before": (now - timedelta(days=2)).isoformat(),
        },
    )
    assert res_window.status_code == 200
    assert [item["id"] for item in res_window.json()["items"]] == ["jobhist5d0001"]

    # Invalid range (created_after > created_before) -> 400
    res_bad = await client.get(
        "/api/v1/history",
        params={
            "created_after": now.isoformat(),
            "created_before": five_days_ago.isoformat(),
        },
    )
    assert res_bad.status_code == 400


@pytest.mark.asyncio
async def test_history_group_level_pagination_and_batch_tracks(
    client: httpx.AsyncClient,
    db_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """Large playlists occupy a single top-level entry instead of spanning multiple pages."""
    base = utcnow() - timedelta(hours=2)

    async with db_session_factory() as session:
        # 2 older standalone downloads
        older_singles = [
            Job(
                id=f"singleold00{i}",
                video_id=f"oldVid0000{i}",
                source_url=f"https://www.youtube.com/watch?v=oldVid0000{i}",
                title=f"Older Single {i}",
                channel="Old Channel",
                media_type="mp4",
                requested_quality="1080p",
                matched_quality="1080p",
                status="completed",
                stage="completed",
                progress=100.0,
                created_at=base + timedelta(minutes=i),
                updated_at=base + timedelta(minutes=i),
            )
            for i in range(1, 3)
        ]

        # 1 large 22-track playlist created after the older singles (with 2 failed tracks)
        playlist_start = base + timedelta(minutes=20)
        large_batch = Batch(
            id="batchlarge001",
            playlist_id="PLlarge000001",
            source_url="https://www.youtube.com/playlist?list=PLlarge000001",
            title="Big Anime OST Collection",
            channel="OST Curator",
            media_type="mp3",
            requested_quality="320kbps",
            status="partial_failed",
            total_items=22,
            completed_items=20,
            failed_items=2,
            created_at=playlist_start,
            updated_at=playlist_start,
        )
        batch_jobs = [
            Job(
                id=f"batchtrk{i:04d}",
                batch_id=large_batch.id,
                video_id=f"plVid{i:06d}",
                source_url=f"https://www.youtube.com/watch?v=plVid{i:06d}",
                title=f"Track {i:02d} - Melody" if i != 18 else "Special Rare Track 18",
                channel="OST Artist",
                media_type="mp3",
                requested_quality="320kbps",
                matched_quality="320kbps",
                status="failed" if i in (5, 19) else "completed",
                stage="failed" if i in (5, 19) else "completed",
                progress=0.0 if i in (5, 19) else 100.0,
                error_message="Network timeout" if i in (5, 19) else None,
                created_at=playlist_start + timedelta(seconds=i),
                updated_at=playlist_start + timedelta(seconds=i),
            )
            for i in range(1, 23)
        ]

        # 1 newest standalone download created after the playlist
        newest_single = Job(
            id="singlenew001",
            video_id="newVid00001",
            source_url="https://www.youtube.com/watch?v=newVid00001",
            title="Newest Single Video",
            channel="New Channel",
            media_type="mp4",
            requested_quality="720p",
            matched_quality="720p",
            status="completed",
            stage="completed",
            progress=100.0,
            created_at=base + timedelta(minutes=60),
            updated_at=base + timedelta(minutes=60),
        )

        session.add(large_batch)
        session.add_all(older_singles)
        session.add_all(batch_jobs)
        session.add(newest_single)
        await session.commit()

    # Page 1 with limit=2 shows newest single + the entire 22-track playlist as 1 entry
    p1 = await client.get(
        "/api/v1/history",
        params={"limit": 2, "offset": 0, "batch_preview_limit": 10},
    )
    assert p1.status_code == 200
    body1 = p1.json()
    assert body1["total"] == 4  # 3 singles + 1 playlist group
    assert body1["total_jobs"] == 25  # 3 + 22
    assert len(body1["entries"]) == 2
    assert body1["entries"][0]["kind"] == "single"
    assert body1["entries"][0]["job"]["id"] == "singlenew001"

    batch_entry = body1["entries"][1]
    assert batch_entry["kind"] == "batch"
    assert batch_entry["batch"]["id"] == "batchlarge001"
    assert batch_entry["matched_count"] == 22
    assert batch_entry["matched_job_ids"] == [f"batchtrk{i:04d}" for i in range(1, 23)]
    assert batch_entry["has_more_jobs"] is True
    assert len(batch_entry["jobs"]) == 10
    # Tracks inside a playlist preserve ascending playlist order
    assert [j["id"] for j in batch_entry["jobs"]] == [f"batchtrk{i:04d}" for i in range(1, 11)]

    # Page 2 with limit=2 immediately shows the 2 older singles — batch is NOT repeated!
    p2 = await client.get("/api/v1/history", params={"limit": 2, "offset": 2})
    assert p2.status_code == 200
    body2 = p2.json()
    assert body2["total"] == 4
    assert body2["total_jobs"] == 25
    assert [e["kind"] for e in body2["entries"]] == ["single", "single"]
    assert [e["job"]["id"] for e in body2["entries"]] == ["singleold002", "singleold001"]

    # Inner batch track pagination loads remaining tracks seamlessly in exact order
    more1 = await client.get(
        "/api/v1/history/batches/batchlarge001/jobs",
        params={"offset": 10, "limit": 10},
    )
    assert more1.status_code == 200
    more1_body = more1.json()
    assert more1_body["total"] == 22
    assert more1_body["has_more"] is True
    assert [j["id"] for j in more1_body["items"]] == [f"batchtrk{i:04d}" for i in range(11, 21)]

    more2 = await client.get(
        "/api/v1/history/batches/batchlarge001/jobs",
        params={"offset": 20, "limit": 10},
    )
    assert more2.status_code == 200
    more2_body = more2.json()
    assert more2_body["total"] == 22
    assert more2_body["has_more"] is False
    assert [j["id"] for j in more2_body["items"]] == ["batchtrk0021", "batchtrk0022"]

    # Searching for a track deep in the playlist (track 18) surfaces it directly in the group
    res_search = await client.get("/api/v1/history", params={"q": "Special Rare Track 18"})
    assert res_search.status_code == 200
    search_body = res_search.json()
    assert search_body["total"] == 1
    assert search_body["total_jobs"] == 1
    assert search_body["entries"][0]["kind"] == "batch"
    assert search_body["entries"][0]["matched_count"] == 1
    assert search_body["entries"][0]["matched_job_ids"] == ["batchtrk0018"]
    assert search_body["entries"][0]["has_more_jobs"] is False
    assert [j["id"] for j in search_body["entries"][0]["jobs"]] == ["batchtrk0018"]

    # Filtering by status=failed narrows the batch to only its 2 failed tracks
    res_failed = await client.get("/api/v1/history", params={"status": "failed"})
    assert res_failed.status_code == 200
    failed_body = res_failed.json()
    assert failed_body["total"] == 1
    assert failed_body["total_jobs"] == 2
    assert failed_body["entries"][0]["matched_count"] == 2
    assert [j["id"] for j in failed_body["entries"][0]["jobs"]] == [
        "batchtrk0005",
        "batchtrk0019",
    ]

    no_preview = await client.get(
        "/api/v1/history", params={"status": "failed", "batch_preview_limit": 0}
    )
    failed_entry = no_preview.json()["entries"][0]
    assert failed_entry["jobs"] == []
    assert failed_entry["matched_job_ids"] == ["batchtrk0005", "batchtrk0019"]

    # Batch jobs endpoint respects the same filters and 404s for unknown batch IDs
    batch_failed = await client.get(
        "/api/v1/history/batches/batchlarge001/jobs",
        params={"status": "failed", "offset": 0, "limit": 5},
    )
    assert batch_failed.status_code == 200
    assert batch_failed.json()["total"] == 2
    assert [j["id"] for j in batch_failed.json()["items"]] == ["batchtrk0005", "batchtrk0019"]

    missing_batch = await client.get("/api/v1/history/batches/doesnotexist/jobs")
    assert missing_batch.status_code == 404


def _history_job(job_id: str, **kwargs: Any) -> Job:
    return Job(
        id=job_id,
        video_id=job_id,
        source_url=f"https://www.youtube.com/watch?v={job_id}",
        media_type="mp3",
        requested_quality="320kbps",
        **kwargs,
    )


@pytest.mark.asyncio
async def test_manual_history_removal_reuses_media_and_purges_without_ttl_sweep(
    client: httpx.AsyncClient,
    db_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setattr(worker.settings, "history_undo_window_seconds", 1)
    monkeypatch.setattr(youtube, "fetch_video_info", lambda _: _sample_video_info())
    convert = Mock(side_effect=_successful_download)
    monkeypatch.setattr(youtube, "download_and_convert", convert)
    request = {
        "link": _sample_video_info().url,
        "option": {"type": "mp3", "quality": "320kbps"},
    }
    original = (await client.post("/api/v1/downloads", json=request)).json()
    done = await _wait_for_job_terminal(client, original["id"])
    assert done["status"] == "completed"
    media = tmp_path / "storage" / "media"
    shared = media / f"{done['id']}.mp3"
    paths = {name: media / f"{name}.mp3" for name in ("single", "bulk", "undo", "stream")}
    async with db_session_factory() as session:
        for name, path in paths.items():
            path.write_bytes(b"media")
            session.add(_history_job(name, status="completed", file_path=str(path)))
        await session.commit()

    next_sweep = worker_manager.next_cleanup_at
    worker_manager.acquire_active_file(str(paths["stream"]))
    try:
        assert (await client.delete("/api/v1/history/single")).status_code == 200
        selection = {"job_ids": [done["id"], "bulk", "undo", "stream"]}
        assert (await client.post("/api/v1/history/bulk-delete", json=selection)).status_code == 200
        assert all(p.exists() for p in paths.values())
        assert (await client.post("/api/v1/history/undo/restore")).status_code == 200
        repeat = (await client.post("/api/v1/downloads", json=request)).json()
        assert repeat["cache_hit"] and repeat["id"] != done["id"]
        assert convert.call_count == 1

        async with asyncio.timeout(3):
            while paths["bulk"].exists() or paths["single"].exists():
                await asyncio.sleep(0.02)
        assert worker_manager.next_cleanup_at == next_sweep
        assert paths["undo"].is_file() and paths["stream"].is_file()
        assert shared.is_file()
        assert (await client.get(repeat["download_url"])).content == b"downloaded"
    finally:
        worker_manager.release_active_file(str(paths["stream"]))

    await worker_manager.run_cleanup_once()
    assert not paths["stream"].exists()
    assert paths["undo"].exists() and shared.exists()


@pytest.mark.asyncio
async def test_history_bulk_delete_and_undo(
    client: httpx.AsyncClient,
    db_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    batch = Batch(
        id="playlist",
        source_url="https://www.youtube.com/playlist?list=playlist",
        title="Playlist",
        media_type="mp3",
        requested_quality="320kbps",
        total_items=3,
    )
    async with db_session_factory() as session:
        session.add_all([
            batch,
            _history_job("single"),
            _history_job("a", batch_id=batch.id, status="failed", stage="failed"),
            _history_job("b", batch_id=batch.id, status="failed", stage="failed"),
            _history_job("keep", batch_id=batch.id, status="completed", stage="completed"),
        ])
        await session.commit()

    history = await client.get("/api/v1/history", params={"status": "failed", "batch_preview_limit": 1})
    entry = history.json()["entries"][0]
    assert len(entry["jobs"]) == 1
    selection = {"job_ids": ["single", *entry["matched_job_ids"]]}
    expected = {"job_ids": ["single", "a", "b"], "undo_window_seconds": 15}
    deleted = await client.post("/api/v1/history/bulk-delete", json=selection)
    assert deleted.status_code == 200
    assert deleted.json() == expected
    remaining = (await client.get("/api/v1/history")).json()
    assert remaining["total_jobs"] == 1
    assert remaining["entries"][0]["matched_job_ids"] == ["keep"]
    assert remaining["batches"]["playlist"]["total_items"] == 1
    async with db_session_factory() as session:
        jobs = [await session.get(Job, job_id) for job_id in selection["job_ids"]]
        assert jobs[0].deleted_at is not None
        assert all(job.deleted_at == jobs[0].deleted_at for job in jobs)

    restored = await client.post("/api/v1/history/bulk-restore", json=selection)
    assert restored.status_code == 200
    assert restored.json() == expected
    visible = (await client.get("/api/v1/history")).json()
    assert visible["total_jobs"] == 4
    assert visible["batches"]["playlist"]["total_items"] == 3
    assert (await client.get("/api/v1/jobs/single")).json()["status"] == "cancelled"


@pytest.mark.asyncio
async def test_history_bulk_rejects_invalid_selection_before_mutation(
    client: httpx.AsyncClient,
    db_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with db_session_factory() as session:
        session.add_all([
            _history_job("active"),
            _history_job("deleted", deleted_at=utcnow(), status="cancelled"),
            _history_job("expired", deleted_at=utcnow() - timedelta(days=1), status="cancelled"),
        ])
        await session.commit()

    for ids, status in [
        ([], 422),
        (["active", "active"], 422),
        (["active", "missing"], 404),
        (["active", "deleted"], 404),
    ]:
        response = await client.post("/api/v1/history/bulk-delete", json={"job_ids": ids})
        assert response.status_code == status
    assert (await client.get("/api/v1/jobs/active")).json()["status"] == "queued"

    for stale, status in [("missing", 404), ("active", 409), ("expired", 410)]:
        response = await client.post(
            "/api/v1/history/bulk-restore", json={"job_ids": ["deleted", stale]}
        )
        assert response.status_code == status
        assert (await client.get("/api/v1/jobs/deleted")).status_code == 404


@pytest.mark.asyncio
async def test_health_exposes_lan_ip_web_port_and_ytdlp_update_status(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.config import settings
    from app.services import system_info
    from app.services.system_info import is_newer_version, ytdlp_update_checker

    assert is_newer_version("2026.03.17", "2026.04.01") is True
    assert is_newer_version("2026.03.17", "2026.3.17") is False
    assert is_newer_version("2026.04.01", "2026.03.17") is False
    assert is_newer_version("2026.03.17", None) is False

    monkeypatch.setattr(settings, "local_ip", "192.168.1.42")
    monkeypatch.setattr(settings, "web_port", 5612)

    async def fake_fetch_latest(*, timeout_seconds: float = 3.0) -> str | None:
        _ = timeout_seconds
        return "2099.12.31"

    monkeypatch.setattr(system_info, "fetch_latest_ytdlp_version", fake_fetch_latest)
    ytdlp_update_checker.reset()
    try:
        latest = await ytdlp_update_checker.check_now()
        assert latest == "2099.12.31"

        resp = await client.get("/health")
        assert resp.status_code == 200
        body = resp.json()
        assert body["lan_ip"] == "192.168.1.42"
        assert body["web_port"] == 5612
        assert body["yt_dlp_latest_version"] == "2099.12.31"
        assert body["yt_dlp_update_available"] is True
    finally:
        ytdlp_update_checker.reset()


@pytest.mark.asyncio
async def test_standalone_static_ui_serving_and_project_root_detection(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.config import Settings, detect_project_root
    from app.main import create_app

    # Project root detection works for both monorepo and standalone layouts
    mono_api = tmp_path / "monorepo" / "apps" / "api"
    standalone_api = tmp_path / "standalone" / "api"
    assert detect_project_root(mono_api) == tmp_path / "monorepo"
    assert detect_project_root(standalone_api) == tmp_path / "standalone"

    # PORT overrides API_PORT cleanly when set
    cfg_default = Settings(_env_file=None, api_port=8123)
    assert cfg_default.effective_api_port == 8123
    cfg_port = Settings(_env_file=None, api_port=8123, port=4567)
    assert cfg_port.effective_api_port == 4567

    # Create a fake static web export + secret sibling file outside web/
    (tmp_path / "secret.txt").write_text("top-secret", encoding="utf-8")
    web_dir = tmp_path / "web"
    (web_dir / "_next" / "static").mkdir(parents=True)
    (web_dir / "index.html").write_text("<html><body>YT UI OK</body></html>", encoding="utf-8")
    (web_dir / "404.html").write_text("<html><body>Custom 404</body></html>", encoding="utf-8")
    (web_dir / "icon.svg").write_text("<svg></svg>", encoding="utf-8")
    (web_dir / "_next" / "static" / "app.js").write_text("console.log('ok');", encoding="utf-8")

    monkeypatch.setattr("app.main.settings.port", 4567)
    standalone_app = create_app(web_dist_dir=web_dir)

    transport = httpx.ASGITransport(app=standalone_app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as ac:
        root_resp = await ac.get("/")
        assert root_resp.status_code == 200
        assert "YT UI OK" in root_resp.text
        assert root_resp.headers["cache-control"] == "no-cache"

        icon_resp = await ac.get("/icon.svg")
        assert icon_resp.status_code == 200
        assert "<svg>" in icon_resp.text

        asset_resp = await ac.get("/_next/static/app.js")
        assert asset_resp.status_code == 200
        assert "console.log('ok')" in asset_resp.text

        health_resp = await ac.get("/health")
        assert health_resp.status_code == 200
        health_body = health_resp.json()
        assert health_body["standalone_ui"] is True
        assert health_body["web_port"] == 4567

        # Unknown /api/* routes must stay JSON 404 (never fall back to HTML)
        api_404 = await ac.get("/api/v1/does-not-exist")
        assert api_404.status_code == 404
        assert api_404.headers["content-type"].startswith("application/json")

        # Unknown UI routes render exported 404.html with 404 status
        ui_404 = await ac.get("/some-unknown-page")
        assert ui_404.status_code == 404
        assert "Custom 404" in ui_404.text

        # Directory traversal outside web/ is blocked
        traversal = await ac.get("/%2e%2e/secret.txt")
        assert traversal.status_code == 404
        assert "top-secret" not in traversal.text


def test_standalone_sticky_tui_frame_rendering() -> None:
    from app.cli import (
        TuiConfig,
        TuiState,
        _LogEntry,
        build_terminal_qr,
        build_tui_frame_lines,
        sanitize_log_line,
        visible_width,
        wrap_ansi_text,
    )

    assert sanitize_log_line("old\rINFO:     Ready\n") == "INFO:     Ready"
    assert visible_width("\x1b[32mINFO:\x1b[0m ok") == 8
    wrapped = wrap_ansi_text("hello world from uvicorn", 14, "  ", "  ")
    assert len(wrapped) >= 2
    assert all(visible_width(line) <= 14 for line in wrapped)

    qr = build_terminal_qr("http://192.168.1.4:8000")
    assert qr is not None
    assert len(qr[0]) >= 10

    cfg = TuiConfig(
        port=8000,
        local_url="http://localhost:8000",
        lan_url="http://192.168.1.4:8000",
        docs_url="http://localhost:8000/docs",
        standalone_ui=True,
        ytdlp_version="2026.12.06",
        ffmpeg_label="system PATH",
        qr_art=qr,
    )
    state = TuiState(
        status="ready",
        logs=[_LogEntry(text=f"INFO:     line {i}") for i in range(40)],
    )

    # Normal log mode: fixed height, pinned header on top, live logs at bottom
    frame = build_tui_frame_lines(cfg, state, cols=100, rows=28)
    assert len(frame) == 28
    assert "Personal YT Downloader" in frame[1]
    assert "Server: Ready" in frame[1]
    assert "http://localhost:8000" in frame[3]
    assert "http://192.168.1.4:8000" in frame[4]
    assert "line 39" in frame[-1]

    # Scrolling keeps the pinned header intact at row 1 while shifting only log lines
    state.scroll_offset = 10
    scrolled = build_tui_frame_lines(cfg, state, cols=100, rows=28)
    assert len(scrolled) == 28
    assert "Personal YT Downloader" in scrolled[1]
    assert "Scrolled (-10)" in scrolled[9]
    assert "line 29" in scrolled[-1]

    # Toggling Phone QR replaces log pane with centered QR while header stays pinned
    state.qr_visible = True
    qr_frame = build_tui_frame_lines(cfg, state, cols=100, rows=30)
    assert len(qr_frame) == 30
    assert "Personal YT Downloader" in qr_frame[1]
    assert "[Q] Back to logs" in qr_frame[7]
    assert any("Scan with your phone camera" in line for line in qr_frame)

    # Hiding logs shows hidden notice while keeping header pinned
    state.qr_visible = False
    state.logs_visible = False
    hidden_frame = build_tui_frame_lines(cfg, state, cols=100, rows=24)
    assert len(hidden_frame) == 24
    assert "Personal YT Downloader" in hidden_frame[1]
    assert any("Server logs are hidden" in line for line in hidden_frame)
