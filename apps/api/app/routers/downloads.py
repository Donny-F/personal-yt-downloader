from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.database import get_db
from app.models import Job, utcnow
from app.schemas import DownloadRequest, JobResponse
from app.services.events import event_broker
from app.services.file_stream import TrackedFileResponse
from app.services.media_cache import ensure_utc, get_or_fetch_video_info
from app.services.retries import explain_failure
from app.services.worker import (
    ACTIVE_JOB_STATUSES,
    TERMINAL_JOB_STATUSES,
    build_cache_key,
    find_active_job,
    find_cached_job,
    invalidate_cached_files,
    worker_manager,
)
from app.services.youtube import (
    InvalidYouTubeUrlError,
    LivestreamNotSupportedError,
    YouTubeExtractionError,
    build_content_disposition,
    build_download_filename,
    match_mp3_quality,
    match_mp4_quality,
    parse_youtube_url,
)

router = APIRouter(prefix="/api/v1", tags=["downloads"])
DbSession = Annotated[AsyncSession, Depends(get_db)]


@router.post("/downloads", response_model=JobResponse)
async def create_download(
    payload: DownloadRequest,
    db: DbSession,
) -> JobResponse:
    try:
        parsed = parse_youtube_url(payload.link)
        if not parsed.video_id:
            raise InvalidYouTubeUrlError("Provide a YouTube video URL (use /batches for playlists).")
    except InvalidYouTubeUrlError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    try:
        video_info = await get_or_fetch_video_info(db, payload.link, refresh=payload.force_download)
    except InvalidYouTubeUrlError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except LivestreamNotSupportedError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except YouTubeExtractionError as exc:
        raise HTTPException(status_code=502, detail=explain_failure(str(exc)).message) from exc

    try:
        if payload.option.type == "mp3":
            matched_quality, _ = match_mp3_quality(payload.option.quality)
            needs_transcode = False
        else:
            matched_opt = match_mp4_quality(payload.option.quality, video_info.mp4_qualities)
            matched_quality = matched_opt.quality
            needs_transcode = matched_opt.needs_transcode
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    cache_key = build_cache_key(video_info.video_id, payload.option.type, matched_quality)
    if payload.force_download:
        await invalidate_cached_files(db, [cache_key])
        cached_job = None
    else:
        cached_job = await find_cached_job(db, cache_key)

    if cached_job is not None and cached_job.file_path:
        now = utcnow()
        cached_path = Path(cached_job.file_path)
        job = Job(
            video_id=video_info.video_id,
            source_url=video_info.url,
            title=video_info.title,
            thumbnail=video_info.thumbnail,
            channel=video_info.channel,
            duration=video_info.duration,
            media_type=payload.option.type,
            requested_quality=payload.option.quality,
            matched_quality=matched_quality,
            cache_key=cache_key,
            status="completed",
            stage="completed",
            progress=100.0,
            file_path=str(cached_path),
            file_name=build_download_filename(
                video_info.title, matched_quality, payload.option.type
            ),
            file_size=cached_path.stat().st_size,
            cache_hit=True,
            completed_at=now,
            expires_at=now + settings.file_ttl_timedelta,
        )
        db.add(job)
        await db.commit()
        await db.refresh(job)
        return JobResponse.from_orm_job(job)

    if not payload.force_download:
        active_job = await find_active_job(db, cache_key)
        if active_job is not None:
            return JobResponse.from_orm_job(active_job)

    job = Job(
        video_id=video_info.video_id,
        source_url=video_info.url,
        title=video_info.title,
        thumbnail=video_info.thumbnail,
        channel=video_info.channel,
        duration=video_info.duration,
        media_type=payload.option.type,
        requested_quality=payload.option.quality,
        matched_quality=matched_quality,
        cache_key=cache_key,
        force_download=payload.force_download,
        status="queued",
        stage="queued",
        progress=0.0,
    )
    db.add(job)
    await db.commit()
    await db.refresh(job)

    await worker_manager.enqueue_job(job.id, needs_transcode=needs_transcode)
    return JobResponse.from_orm_job(job)


@router.get("/jobs/{job_id}", response_model=JobResponse)
async def get_job(
    job_id: str,
    db: DbSession,
) -> JobResponse:
    job = await db.get(Job, job_id)
    if job is None or job.deleted_at is not None:
        raise HTTPException(status_code=404, detail="Job not found.")
    return JobResponse.from_orm_job(job)


@router.get("/jobs/{job_id}/events")
async def stream_job_events(
    job_id: str,
    request: Request,
    db: DbSession,
) -> StreamingResponse:
    job = await db.get(Job, job_id)
    if job is None or job.deleted_at is not None:
        raise HTTPException(status_code=404, detail="Job not found.")

    initial_snapshot = JobResponse.from_orm_job(job).model_dump(mode="json")

    async def event_generator() -> AsyncIterator[str]:
        async with event_broker.subscribe(f"job:{job_id}") as queue:
            factory = worker_manager.get_session_factory()
            async with factory() as fresh_session:
                fresh_job = await fresh_session.get(Job, job_id)
                snapshot = (
                    JobResponse.from_orm_job(fresh_job).model_dump(mode="json")
                    if fresh_job is not None and fresh_job.deleted_at is None
                    else initial_snapshot
                )

            yield f"event: job\ndata: {json.dumps(snapshot)}\n\n"
            if snapshot.get("status") in TERMINAL_JOB_STATUSES:
                return

            while True:
                if await request.is_disconnected():
                    break
                try:
                    payload = await asyncio.wait_for(queue.get(), timeout=15.0)
                except TimeoutError:
                    yield ": keepalive\n\n"
                    continue

                yield f"event: job\ndata: {json.dumps(payload)}\n\n"
                if payload.get("status") in TERMINAL_JOB_STATUSES:
                    break

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/jobs/{job_id}/cancel", response_model=JobResponse)
async def cancel_job(
    job_id: str,
    db: DbSession,
) -> JobResponse:
    job = await db.get(Job, job_id)
    if job is None or job.deleted_at is not None:
        raise HTTPException(status_code=404, detail="Job not found.")
    if job.status in ("completed", "failed"):
        raise HTTPException(
            status_code=409,
            detail=f"Cannot cancel a job with status '{job.status}'.",
        )
    updated = await worker_manager.cancel_job(db, job)
    return JobResponse.from_orm_job(updated)


@router.post("/jobs/{job_id}/retry", response_model=JobResponse)
async def retry_job(
    job_id: str,
    db: DbSession,
) -> JobResponse:
    job = await db.get(Job, job_id)
    if job is None or job.deleted_at is not None:
        raise HTTPException(status_code=404, detail="Job not found.")
    if job.status in ACTIVE_JOB_STATUSES:
        raise HTTPException(status_code=409, detail="Job is already active.")

    job.status = "queued"
    job.stage = "queued"
    job.retry_attempt = None
    job.retry_at = None
    job.progress = 0.0
    job.speed_bps = None
    job.eta_seconds = None
    job.error_message = None
    job.expired_reason = None
    job.file_path = None
    job.file_name = None
    job.file_size = None
    job.cache_hit = False
    job.completed_at = None
    job.expires_at = None
    job.updated_at = utcnow()

    await db.commit()
    await db.refresh(job)
    worker_manager.publish_job(job)
    if job.batch_id:
        await worker_manager.sync_batch(db, job.batch_id, invalidate_zip=True)

    await worker_manager.enqueue_job(job.id)
    return JobResponse.from_orm_job(job)


@router.get("/jobs/{job_id}/file")
async def download_job_file(
    job_id: str,
    db: DbSession,
) -> TrackedFileResponse:
    job = await db.get(Job, job_id)
    if job is None or job.deleted_at is not None:
        raise HTTPException(status_code=404, detail="Job not found.")
    if job.status != "completed":
        raise HTTPException(status_code=409, detail="File is not ready for download.")

    expires_at = ensure_utc(job.expires_at)
    is_ttl_expired = expires_at is not None and expires_at <= utcnow()

    if is_ttl_expired or not job.file_path or not Path(job.file_path).is_file():
        if job.expired_reason == "size_limit":
            detail = "Download file was removed to stay under the cache size limit."
        elif job.expired_reason == "file_limit":
            detail = "Download file was removed to stay under the max cached files limit."
        elif job.expired_reason == "ttl" or is_ttl_expired:
            detail = "Download file has expired."
        else:
            detail = "Download file is no longer available on disk."
        raise HTTPException(status_code=410, detail=detail)

    media_type = "audio/mpeg" if job.media_type == "mp3" else "video/mp4"
    filename = job.file_name or build_download_filename(
        job.title,
        job.matched_quality or job.requested_quality,
        job.media_type,
    )
    return TrackedFileResponse(
        path=job.file_path,
        media_type=media_type,
        headers={"Content-Disposition": build_content_disposition(filename)},
    )
