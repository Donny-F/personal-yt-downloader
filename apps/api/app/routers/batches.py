from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.config import settings
from app.database import get_db
from app.models import Batch, Job, MediaCache, utcnow
from app.schemas import (
    BatchDownloadRequest,
    BatchResponse,
    Mp4QualityOption,
    VideoInfoResponse,
)
from app.services.events import event_broker
from app.services.file_stream import TrackedFileResponse
from app.services.media_cache import ensure_utc, get_or_fetch_playlist_info
from app.services.retries import explain_failure
from app.services.worker import (
    TERMINAL_JOB_STATUSES,
    build_cache_key,
    find_cached_job,
    worker_manager,
)
from app.services.youtube import (
    InvalidYouTubeUrlError,
    YouTubeExtractionError,
    build_content_disposition,
    build_download_filename,
    match_mp3_quality,
    match_mp4_quality,
    parse_youtube_url,
)

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/v1", tags=["batches"])
DbSession = Annotated[AsyncSession, Depends(get_db)]

TERMINAL_BATCH_STATUSES = frozenset({"completed", "partial_failed", "failed", "cancelled"})


def _is_batch_terminal(snapshot: dict[str, object]) -> bool:
    jobs = snapshot.get("jobs")
    if not isinstance(jobs, list):
        return snapshot.get("status") in TERMINAL_BATCH_STATUSES
    if not jobs:
        return True
    return all(
        isinstance(item, dict) and item.get("status") in TERMINAL_JOB_STATUSES
        for item in jobs
    )


@router.post("/batches", response_model=BatchResponse)
async def create_batch(
    payload: BatchDownloadRequest,
    db: DbSession,
) -> BatchResponse:
    try:
        parsed = parse_youtube_url(payload.link)
        if not parsed.playlist_id:
            raise InvalidYouTubeUrlError("Provide a YouTube playlist URL containing a 'list' ID.")
    except InvalidYouTubeUrlError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    mp3_matched: str | None = None
    try:
        if payload.option.type == "mp3":
            mp3_matched, _ = match_mp3_quality(payload.option.quality)
        else:
            # Validate requested MP4 quality syntax upfront before fetching/queuing
            match_mp4_quality(
                payload.option.quality,
                [Mp4QualityOption(quality="1080p", height=1080)],
            )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    try:
        playlist_info = await get_or_fetch_playlist_info(db, payload.link)
    except InvalidYouTubeUrlError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except YouTubeExtractionError as exc:
        raise HTTPException(status_code=502, detail=explain_failure(str(exc)).message) from exc

    entries = playlist_info.entries
    if payload.video_ids is not None:
        wanted = set(payload.video_ids)
        seen: set[str] = set()
        selected = []
        for entry in entries:
            if entry.video_id in wanted and entry.video_id not in seen:
                seen.add(entry.video_id)
                selected.append(entry)
        entries = selected

    if not entries:
        raise HTTPException(
            status_code=400,
            detail="No downloadable videos found for this playlist selection.",
        )

    batch = Batch(
        playlist_id=playlist_info.playlist_id,
        source_url=playlist_info.url,
        title=playlist_info.title,
        channel=playlist_info.channel,
        media_type=payload.option.type,
        requested_quality=payload.option.quality,
        status="queued",
        total_items=len(entries),
        completed_items=0,
        failed_items=0,
    )
    db.add(batch)
    await db.flush()

    now = utcnow()
    to_enqueue: list[tuple[str, bool | None]] = []

    for entry in entries:
        if entry.is_live:
            db.add(
                Job(
                    batch_id=batch.id,
                    video_id=entry.video_id,
                    source_url=entry.url,
                    title=entry.title,
                    thumbnail=entry.thumbnail,
                    channel=entry.channel,
                    duration=entry.duration,
                    media_type=payload.option.type,
                    requested_quality=payload.option.quality,
                    status="failed",
                    stage="failed",
                    progress=0.0,
                    error_message="Active or upcoming livestreams are not supported.",
                )
            )
            continue

        matched_quality: str | None = mp3_matched
        needs_transcode: bool | None = False if payload.option.type == "mp3" else None

        if payload.option.type == "mp4":
            cached_meta = await db.get(MediaCache, f"video:{entry.video_id}")
            if cached_meta is not None:
                meta_expires = ensure_utc(cached_meta.expires_at)
                if meta_expires is not None and meta_expires > now:
                    try:
                        vinfo = VideoInfoResponse.model_validate(cached_meta.payload)
                        if vinfo.mp4_qualities:
                            opt = match_mp4_quality(payload.option.quality, vinfo.mp4_qualities)
                            matched_quality = opt.quality
                            needs_transcode = opt.needs_transcode
                    except Exception as exc:  # noqa: BLE001
                        logger.debug("Skipping stale cached MP4 metadata for %s: %s", entry.video_id, exc)

        cache_key = (
            build_cache_key(entry.video_id, payload.option.type, matched_quality)
            if matched_quality is not None
            else None
        )
        cached_job = await find_cached_job(db, cache_key) if cache_key else None

        if cached_job is not None and cached_job.file_path and matched_quality is not None:
            cached_path = Path(cached_job.file_path)
            db.add(
                Job(
                    batch_id=batch.id,
                    video_id=entry.video_id,
                    source_url=entry.url,
                    title=entry.title,
                    thumbnail=entry.thumbnail,
                    channel=entry.channel,
                    duration=entry.duration,
                    media_type=payload.option.type,
                    requested_quality=payload.option.quality,
                    matched_quality=matched_quality,
                    cache_key=cache_key,
                    status="completed",
                    stage="completed",
                    progress=100.0,
                    file_path=str(cached_path),
                    file_name=build_download_filename(
                        entry.title, matched_quality, payload.option.type
                    ),
                    file_size=cached_path.stat().st_size,
                    cache_hit=True,
                    completed_at=now,
                    expires_at=now + settings.file_ttl_timedelta,
                )
            )
        else:
            job = Job(
                batch_id=batch.id,
                video_id=entry.video_id,
                source_url=entry.url,
                title=entry.title,
                thumbnail=entry.thumbnail,
                channel=entry.channel,
                duration=entry.duration,
                media_type=payload.option.type,
                requested_quality=payload.option.quality,
                matched_quality=matched_quality,
                cache_key=cache_key,
                status="queued",
                stage="queued",
                progress=0.0,
            )
            db.add(job)
            await db.flush()
            to_enqueue.append((job.id, needs_transcode))

    await db.commit()
    batch_resp = await worker_manager.sync_batch(db, batch.id)
    assert batch_resp is not None

    for job_id, transcode_hint in to_enqueue:
        await worker_manager.enqueue_job(job_id, needs_transcode=transcode_hint)

    return batch_resp


@router.get("/batches", response_model=list[BatchResponse])
async def list_batches(
    db: DbSession,
) -> list[BatchResponse]:
    stmt = (
        select(Batch)
        .options(selectinload(Batch.jobs.and_(Job.deleted_at.is_(None))))
        .order_by(Batch.created_at.desc())
        .limit(20)
    )
    batches = (await db.execute(stmt)).scalars().all()
    return [BatchResponse.from_orm_batch(b, list(b.jobs)) for b in batches]


@router.get("/batches/{batch_id}", response_model=BatchResponse)
async def get_batch(
    batch_id: str,
    db: DbSession,
) -> BatchResponse:
    stmt = (
        select(Batch)
        .options(selectinload(Batch.jobs.and_(Job.deleted_at.is_(None))))
        .where(Batch.id == batch_id)
    )
    batch = (await db.execute(stmt)).scalar_one_or_none()
    if batch is None:
        raise HTTPException(status_code=404, detail="Batch not found.")
    return BatchResponse.from_orm_batch(batch, list(batch.jobs))


@router.get("/batches/{batch_id}/events")
async def stream_batch_events(
    batch_id: str,
    request: Request,
    db: DbSession,
) -> StreamingResponse:
    stmt = (
        select(Batch)
        .options(selectinload(Batch.jobs.and_(Job.deleted_at.is_(None))))
        .where(Batch.id == batch_id)
    )
    batch = (await db.execute(stmt)).scalar_one_or_none()
    if batch is None:
        raise HTTPException(status_code=404, detail="Batch not found.")

    initial_snapshot = BatchResponse.from_orm_batch(batch, list(batch.jobs)).model_dump(
        mode="json"
    )

    async def event_generator() -> AsyncIterator[str]:
        async with event_broker.subscribe(f"batch:{batch_id}") as queue:
            factory = worker_manager.get_session_factory()
            async with factory() as fresh_session:
                fresh_stmt = (
                    select(Batch)
                    .options(selectinload(Batch.jobs.and_(Job.deleted_at.is_(None))))
                    .where(Batch.id == batch_id)
                )
                fresh_batch = (await fresh_session.execute(fresh_stmt)).scalar_one_or_none()
                snapshot = (
                    BatchResponse.from_orm_batch(fresh_batch, list(fresh_batch.jobs)).model_dump(
                        mode="json"
                    )
                    if fresh_batch is not None
                    else initial_snapshot
                )

            yield f"event: batch\ndata: {json.dumps(snapshot)}\n\n"
            if _is_batch_terminal(snapshot):
                return

            while True:
                if await request.is_disconnected():
                    break
                try:
                    payload = await asyncio.wait_for(queue.get(), timeout=15.0)
                except TimeoutError:
                    yield ": keepalive\n\n"
                    continue

                yield f"event: batch\ndata: {json.dumps(payload)}\n\n"
                if _is_batch_terminal(payload):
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


@router.post("/batches/{batch_id}/cancel", response_model=BatchResponse)
async def cancel_batch(
    batch_id: str,
    db: DbSession,
) -> BatchResponse:
    batch = await db.get(Batch, batch_id)
    if batch is None:
        raise HTTPException(status_code=404, detail="Batch not found.")
    try:
        return await worker_manager.cancel_batch(db, batch)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/batches/{batch_id}/retry-failed", response_model=BatchResponse)
async def retry_failed_batch_jobs(
    batch_id: str,
    db: DbSession,
) -> BatchResponse:
    batch = await db.get(Batch, batch_id)
    if batch is None:
        raise HTTPException(status_code=404, detail="Batch not found.")
    try:
        return await worker_manager.retry_failed_batch_jobs(db, batch)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.get("/batches/{batch_id}/zip")
async def download_batch_zip(
    batch_id: str,
    db: DbSession,
) -> TrackedFileResponse:
    try:
        zip_path, zip_filename = await worker_manager.ensure_batch_zip(db, batch_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc

    return TrackedFileResponse(
        path=str(zip_path),
        media_type="application/zip",
        headers={"Content-Disposition": build_content_disposition(zip_filename)},
    )
