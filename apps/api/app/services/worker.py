from __future__ import annotations

import asyncio
import logging
import os
import shutil
import threading
import time
import zipfile
from collections import Counter
from datetime import datetime, timedelta
from itertools import count
from pathlib import Path
from typing import Any

from sqlalchemy import event, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlalchemy.orm import Session, SessionTransaction

from app import database
from app.config import settings
from app.models import Batch, Job, MediaCache, utcnow
from app.schemas import BatchResponse, JobResponse
from app.services import youtube
from app.services.events import event_broker
from app.services.media_cache import ensure_utc, get_or_fetch_video_info
from app.services.retries import RETRY_DELAYS, explain_failure
from app.services.youtube import (
    JobCancelledError,
    build_download_filename,
    match_mp3_quality,
    match_mp4_quality,
)

logger = logging.getLogger(__name__)

TERMINAL_JOB_STATUSES = frozenset({"completed", "failed", "cancelled"})
ACTIVE_JOB_STATUSES = frozenset({"queued", "downloading", "converting"})


def build_cache_key(video_id: str, media_type: str, matched_quality: str) -> str:
    return f"{video_id}:{media_type}:{matched_quality}"


def is_job_file_available(job: Job) -> bool:
    if job.status != "completed" or not job.file_path:
        return False
    expires_at = ensure_utc(job.expires_at)
    if expires_at is not None and expires_at <= utcnow():
        return False
    return Path(job.file_path).is_file()


async def invalidate_cached_files(session: AsyncSession, cache_keys: list[str]) -> None:
    """Retire every matching cache alias without unlinking History or in-flight files."""
    await session.execute(
        update(Job)
        .where(Job.cache_key.in_(cache_keys), Job.status == "completed")
        .values(cache_key=None)
    )


async def find_cached_job(session: AsyncSession, cache_key: str) -> Job | None:
    cutoff = utcnow() - timedelta(seconds=settings.history_undo_window_seconds)
    stmt = (
        select(Job)
        .where(
            Job.cache_key == cache_key,
            Job.status == "completed",
            Job.file_path.is_not(None),
            or_(Job.deleted_at.is_(None), Job.deleted_at > cutoff),
        )
        .order_by(Job.completed_at.desc(), Job.created_at.desc())
        .limit(10)
    )
    rows = (await session.execute(stmt)).scalars().all()
    now = utcnow()
    for candidate in rows:
        expires_at = ensure_utc(candidate.expires_at)
        if expires_at is not None and expires_at <= now:
            continue
        if candidate.file_path and Path(candidate.file_path).is_file():
            # The new job may not commit until the rest of a playlist has been built.
            worker_manager.hold_cached_file(session, candidate.file_path)
            return candidate
    return None


async def find_active_job(session: AsyncSession, cache_key: str) -> Job | None:
    """Return an existing queued/downloading/converting job matching cache_key, if any."""
    stmt = (
        select(Job)
        .where(
            Job.cache_key == cache_key,
            Job.status.in_(ACTIVE_JOB_STATUSES),
            Job.deleted_at.is_(None),
        )
        .order_by(Job.created_at.desc())
        .limit(1)
    )
    return (await session.execute(stmt)).scalar_one_or_none()


def _deduplicate_archive_name(filename: str, used_lower: set[str]) -> str:
    candidate = filename
    if candidate.lower() not in used_lower:
        used_lower.add(candidate.lower())
        return candidate

    p = Path(filename)
    stem = p.stem
    suffix = p.suffix
    counter = 2
    while True:
        candidate = f"{stem} ({counter}){suffix}"
        if candidate.lower() not in used_lower:
            used_lower.add(candidate.lower())
            return candidate
        counter += 1


def _build_zip_archive(files: list[tuple[Path, str]], dest_path: Path) -> Path:
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = dest_path.parent / f".{dest_path.name}.tmp"
    used_lower: set[str] = set()
    try:
        with zipfile.ZipFile(tmp_path, mode="w", compression=zipfile.ZIP_STORED) as zf:
            for src_path, desired_name in files:
                arcname = _deduplicate_archive_name(desired_name, used_lower)
                zf.write(src_path, arcname=arcname)
        os.replace(tmp_path, dest_path)
        return dest_path
    finally:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)


def _norm_path(path_str: str) -> str:
    return os.path.normcase(str(Path(path_str).resolve()))


class _JobQueue:
    """FIFO within each priority, with backpressure only on new submissions."""

    def __init__(self, capacity: int) -> None:
        self._items: asyncio.PriorityQueue[tuple[int, int, str, int]] = asyncio.PriorityQueue()
        self._slots = asyncio.BoundedSemaphore(capacity)
        self._sequence = count()

    async def put(self, job_id: str, run_id: int) -> None:
        await self._slots.acquire()
        self._items.put_nowait((1, next(self._sequence), job_id, run_id))

    def put_retry(self, job_id: str, run_id: int) -> None:
        # Already admitted jobs must not wait behind a full playlist to enter the queue.
        self._items.put_nowait((0, next(self._sequence), job_id, run_id))

    async def get(self) -> tuple[str, int]:
        priority, _, job_id, run_id = await self._items.get()
        if priority == 1:
            self._slots.release()
        return job_id, run_id

    def task_done(self) -> None:
        self._items.task_done()


class WorkerManager:
    """Manages bounded job queue, worker pool, live cancellation, batch sync, ZIPs, and TTL/size cleanup."""

    def __init__(self) -> None:
        self._session_factory: async_sessionmaker[AsyncSession] | None = None
        self._queue: _JobQueue | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._workers: list[asyncio.Task[None]] = []
        self._retry_tasks: dict[str, asyncio.Task[None]] = {}
        self._cleanup_task: asyncio.Task[None] | None = None
        self._history_purges: set[asyncio.Task[None]] = set()
        self._cleanup_lock: asyncio.Lock | None = None
        self._job_generations: dict[str, int] = {}
        self._cancel_events: dict[tuple[str, int], threading.Event] = {}
        self._transcode_hints: dict[tuple[str, int], bool] = {}
        self._job_locks: dict[str, asyncio.Lock] = {}
        self._batch_locks: dict[str, asyncio.Lock] = {}
        self._zip_locks: dict[str, asyncio.Lock] = {}
        self._active_file_refs: Counter[str] = Counter()
        self._next_cleanup_at: datetime | None = None
        self._running = False

    def acquire_active_file(self, file_path: str) -> None:
        self._active_file_refs[_norm_path(file_path)] += 1

    def release_active_file(self, file_path: str) -> None:
        norm = _norm_path(file_path)
        count = self._active_file_refs.get(norm, 0)
        if count <= 1:
            self._active_file_refs.pop(norm, None)
        else:
            self._active_file_refs[norm] = count - 1

    def hold_cached_file(self, session: AsyncSession, path: str) -> None:
        """Protect cache hits from cleanup until their new references commit or roll back."""
        if "cached_files" not in session.info:
            session.info["cached_files"] = set()

            @event.listens_for(session.sync_session, "after_transaction_end")
            def release(db: Session, transaction: SessionTransaction) -> None:
                if transaction.parent is None:
                    for held in db.info["cached_files"]:
                        self.release_active_file(held)
                    db.info["cached_files"].clear()

        held = session.info["cached_files"]
        if path not in held:
            self.acquire_active_file(path)
            held.add(path)

    def is_file_active(self, file_path: str) -> bool:
        return self._active_file_refs.get(_norm_path(file_path), 0) > 0

    def active_file_paths(self) -> set[str]:
        return {norm for norm, count in self._active_file_refs.items() if count > 0}

    def get_cleanup_interval_seconds(self) -> int:
        return max(60, settings.cleanup_interval_minutes * 60)

    @property
    def next_cleanup_at(self) -> datetime | None:
        return self._next_cleanup_at

    def _get_cleanup_lock(self) -> asyncio.Lock:
        if self._cleanup_lock is None:
            self._cleanup_lock = asyncio.Lock()
        return self._cleanup_lock

    def set_session_factory(
        self,
        factory: async_sessionmaker[AsyncSession] | None,
    ) -> None:
        self._session_factory = factory

    def get_session_factory(self) -> async_sessionmaker[AsyncSession]:
        return self._session_factory or database.async_session_factory

    def ensure_storage_dirs(self) -> None:
        settings.media_dir.mkdir(parents=True, exist_ok=True)
        settings.tmp_dir.mkdir(parents=True, exist_ok=True)
        settings.zip_dir.mkdir(parents=True, exist_ok=True)

    async def start(self) -> None:
        if self._running:
            return
        self.ensure_storage_dirs()
        self._loop = asyncio.get_running_loop()
        queue_capacity = max(settings.max_concurrent_jobs * 100, 200)
        self._queue = _JobQueue(queue_capacity)
        self._running = True

        await self.recover_interrupted_jobs()
        self.cleanup_orphaned_tmp_artifacts()
        # Capture the cutoff before cleanup so a deadline during startup cannot be missed.
        cutoff = utcnow() - timedelta(seconds=settings.history_undo_window_seconds)
        await self.run_cleanup_once()
        factory = self.get_session_factory()
        async with factory() as session:
            pending = await session.scalars(
                select(Job.deleted_at).where(Job.deleted_at > cutoff).distinct()
            )
            for deleted_at in pending:
                timestamp = ensure_utc(deleted_at)
                if timestamp is not None:
                    self.schedule_history_purge(timestamp)

        for idx in range(max(1, settings.max_concurrent_jobs)):
            task = asyncio.create_task(self._worker_loop(idx), name=f"ytdl-worker-{idx}")
            self._workers.append(task)

        self._next_cleanup_at = utcnow() + timedelta(
            seconds=self.get_cleanup_interval_seconds()
        )
        self._cleanup_task = asyncio.create_task(self._cleanup_loop(), name="ytdl-ttl-cleanup")
        logger.info("WorkerManager started with %d workers.", len(self._workers))

    async def stop(self) -> None:
        if not self._running:
            return
        self._running = False

        for event in list(self._cancel_events.values()):
            event.set()

        tasks: list[asyncio.Task[None]] = list(self._workers)
        tasks.extend(self._retry_tasks.values())
        tasks.extend(self._history_purges)
        if self._cleanup_task is not None:
            tasks.append(self._cleanup_task)

        for task in tasks:
            task.cancel()

        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

        self._workers.clear()
        self._retry_tasks.clear()
        self._cleanup_task = None
        self._cleanup_lock = None
        self._next_cleanup_at = None
        self._job_generations.clear()
        self._cancel_events.clear()
        self._transcode_hints.clear()
        self._job_locks.clear()
        self._batch_locks.clear()
        self._zip_locks.clear()
        self._active_file_refs.clear()
        self._queue = None
        logger.info("WorkerManager stopped.")

    async def recover_interrupted_jobs(self) -> int:
        """Mark leftover queued/active jobs as failed on server startup and sync affected batches."""
        factory = self.get_session_factory()
        async with factory() as session:
            stmt = select(Job).where(
                Job.status.in_(ACTIVE_JOB_STATUSES),
                Job.deleted_at.is_(None),
            )
            interrupted = (await session.execute(stmt)).scalars().all()
            if not interrupted:
                return 0

            affected_batches: set[str] = set()
            now = utcnow()
            for job in interrupted:
                job.status = "failed"
                job.stage = "failed"
                job.speed_bps = None
                job.eta_seconds = None
                job.error_message = "Job interrupted by server restart. Please retry."
                job.retry_at = None
                job.updated_at = now
                if job.batch_id:
                    affected_batches.add(job.batch_id)

            await session.commit()

            for batch_id in affected_batches:
                await self.sync_batch(session, batch_id)

            logger.info("Recovered %d interrupted jobs on startup.", len(interrupted))
            return len(interrupted)

    def cleanup_orphaned_tmp_artifacts(self) -> int:
        """Remove orphaned work dirs in storage/tmp and stray .tmp files on startup before workers begin."""
        removed = 0

        if settings.tmp_dir.is_dir():
            for entry in list(settings.tmp_dir.iterdir()):
                try:
                    if entry.is_dir() and not entry.is_symlink():
                        shutil.rmtree(entry)
                    else:
                        entry.unlink(missing_ok=True)
                    removed += 1
                except OSError as exc:
                    logger.warning("Failed to remove orphaned tmp artifact %s: %s", entry, exc)

        for directory in (settings.media_dir, settings.zip_dir):
            if not directory.is_dir():
                continue
            for entry in list(directory.glob(".*.tmp")):
                if not entry.is_file():
                    continue
                try:
                    entry.unlink(missing_ok=True)
                    removed += 1
                except OSError as exc:
                    logger.warning("Failed to remove orphaned tmp file %s: %s", entry, exc)

        if removed:
            logger.info("Cleaned up %d orphaned temp artifact(s) on startup.", removed)
        return removed

    def _is_current_run(self, job_id: str, run_id: int) -> bool:
        return self._job_generations.get(job_id) == run_id

    async def enqueue_job(self, job_id: str, *, needs_transcode: bool | None = None) -> None:
        if self._queue is None:
            await self.start()
        assert self._queue is not None
        run_id = self._job_generations.get(job_id, 0) + 1
        self._job_generations[job_id] = run_id
        self._cancel_events[(job_id, run_id)] = threading.Event()
        if needs_transcode is not None:
            self._transcode_hints[(job_id, run_id)] = needs_transcode
        await self._queue.put(job_id, run_id)

    def _cancel_retry(self, job_id: str) -> None:
        task = self._retry_tasks.pop(job_id, None)
        if task is not None:
            task.cancel()

    def stage_cancellations(self, jobs: list[Job], now: datetime) -> None:
        """Stop active runs; the caller commits, publishes and syncs affected batches."""
        active_ids = {job.id for job in jobs}
        for (jid, _rid), event in self._cancel_events.items():
            if jid in active_ids:
                event.set()

        for job in jobs:
            self._cancel_retry(job.id)
            # Prevent an unwinding run from overwriting a later retry.
            self._job_generations[job.id] = self._job_generations.get(job.id, 0) + 1
            job.retry_at = None
            job.status = "cancelled"
            job.stage = "cancelled"
            job.speed_bps = None
            job.eta_seconds = None
            job.error_message = None
            job.updated_at = now

    async def cancel_job(self, session: AsyncSession, job: Job) -> Job:
        """Signal live cancellation for a queued or running job and persist cancelled state."""
        if job.status in ACTIVE_JOB_STATUSES:
            self.stage_cancellations([job], utcnow())
            await session.commit()
            await session.refresh(job)
            self.publish_job(job)
            if job.batch_id:
                await self.sync_batch(session, job.batch_id)

        return job

    async def cancel_batch(self, session: AsyncSession, batch: Batch) -> BatchResponse:
        """Cancel all queued/active jobs in a batch atomically and sync batch status."""
        jobs_stmt = (
            select(Job)
            .where(Job.batch_id == batch.id, Job.deleted_at.is_(None))
            .order_by(Job.created_at.asc())
        )
        jobs = list((await session.execute(jobs_stmt)).scalars().all())
        active_jobs = [job for job in jobs if job.status in ACTIVE_JOB_STATUSES]
        if not active_jobs:
            raise ValueError("No active jobs to cancel in this batch.")

        self.stage_cancellations(active_jobs, utcnow())
        await session.commit()
        for job in active_jobs:
            await session.refresh(job)
            self.publish_job(job)

        batch_resp = await self.sync_batch(session, batch.id, invalidate_zip=True)
        assert batch_resp is not None
        return batch_resp

    async def retry_failed_batch_jobs(self, session: AsyncSession, batch: Batch) -> BatchResponse:
        """Re-queue all failed or cancelled jobs in a batch and sync batch status."""
        jobs_stmt = (
            select(Job)
            .where(Job.batch_id == batch.id, Job.deleted_at.is_(None))
            .order_by(Job.created_at.asc())
        )
        jobs = list((await session.execute(jobs_stmt)).scalars().all())
        retryable_jobs = [job for job in jobs if job.status in ("failed", "cancelled")]
        if not retryable_jobs:
            raise ValueError("No failed or cancelled jobs to retry in this batch.")

        now = utcnow()
        for job in retryable_jobs:
            job.retry_attempt = None
            job.retry_at = None
            job.status = "queued"
            job.stage = "queued"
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
            job.updated_at = now

        await session.commit()
        for job in retryable_jobs:
            await session.refresh(job)
            self.publish_job(job)

        batch_resp = await self.sync_batch(session, batch.id, invalidate_zip=True)
        assert batch_resp is not None

        for job in retryable_jobs:
            await self.enqueue_job(job.id)

        return batch_resp

    def publish_job(self, job: Job) -> None:
        payload = JobResponse.from_orm_job(job).model_dump(mode="json")
        event_broker.publish(f"job:{job.id}", payload)

    async def sync_batch(
        self,
        session: AsyncSession,
        batch_id: str,
        *,
        invalidate_zip: bool = False,
    ) -> BatchResponse | None:
        lock = self._batch_locks.setdefault(batch_id, asyncio.Lock())
        async with lock:
            batch = await session.get(Batch, batch_id)
            if batch is None:
                return None

            jobs_stmt = (
                select(Job)
                .where(Job.batch_id == batch_id, Job.deleted_at.is_(None))
                .order_by(Job.created_at.asc())
            )
            jobs = list((await session.execute(jobs_stmt)).scalars().all())

            total = len(jobs)
            completed = sum(1 for j in jobs if j.status == "completed")
            failed_only = sum(1 for j in jobs if j.status == "failed")
            cancelled = sum(1 for j in jobs if j.status == "cancelled")
            active = sum(1 for j in jobs if j.status in ("downloading", "converting"))
            queued = sum(1 for j in jobs if j.status == "queued")

            if total == 0:
                new_status = "completed"
            elif active > 0 or (queued > 0 and (completed + failed_only + cancelled) > 0):
                new_status = "processing"
            elif queued == total:
                new_status = "queued"
            elif completed == total:
                new_status = "completed"
            elif completed > 0:
                new_status = "partial_failed"
            elif cancelled == total:
                new_status = "cancelled"
            else:
                new_status = "failed"

            if invalidate_zip and batch.zip_path:
                try:
                    Path(batch.zip_path).unlink(missing_ok=True)
                except OSError:
                    pass
                batch.zip_path = None

            batch.total_items = total
            batch.completed_items = completed
            batch.failed_items = failed_only + cancelled
            batch.status = new_status
            batch.updated_at = utcnow()
            await session.commit()

            response = BatchResponse.from_orm_batch(batch, jobs)
            event_broker.publish(f"batch:{batch_id}", response.model_dump(mode="json"))
            return response

    async def ensure_batch_zip(self, session: AsyncSession, batch_id: str) -> tuple[Path, str]:
        """Build (or reuse) an on-demand ZIP_STORED archive containing available completed files."""
        lock = self._zip_locks.setdefault(batch_id, asyncio.Lock())
        async with lock:
            batch = await session.get(Batch, batch_id)
            if batch is None:
                raise LookupError(f"Batch '{batch_id}' not found.")

            jobs_stmt = (
                select(Job)
                .where(Job.batch_id == batch_id, Job.deleted_at.is_(None))
                .order_by(Job.created_at.asc())
            )
            jobs = list((await session.execute(jobs_stmt)).scalars().all())
            available_jobs = [j for j in jobs if is_job_file_available(j)]
            if not available_jobs:
                raise ValueError("No completed, non-expired files are available for this batch.")

            zip_filename = build_download_filename(batch.title, f"{len(available_jobs)} files", "zip")

            if batch.zip_path and Path(batch.zip_path).is_file():
                return (Path(batch.zip_path), zip_filename)

            files_to_zip: list[tuple[Path, str]] = []
            for job in available_jobs:
                assert job.file_path is not None
                name = job.file_name or build_download_filename(
                    job.title,
                    job.matched_quality or job.requested_quality,
                    job.media_type,
                )
                files_to_zip.append((Path(job.file_path), name))

            dest_path = settings.zip_dir / f"{batch_id}.zip"
            built_path = await asyncio.to_thread(_build_zip_archive, files_to_zip, dest_path)

            batch.zip_path = str(built_path)
            batch.updated_at = utcnow()
            await session.commit()
            await self.enforce_cache_limits(
                session=session,
                protect_file_paths={str(built_path)},
            )
            return (built_path, zip_filename)

    async def _worker_loop(self, worker_idx: int) -> None:
        assert self._queue is not None
        logger.debug("Worker %d ready.", worker_idx)
        while self._running:
            try:
                job_id, run_id = await self._queue.get()
            except asyncio.CancelledError:
                break

            try:
                lock = self._job_locks.setdefault(job_id, asyncio.Lock())
                async with lock:
                    await self._process_job(job_id, run_id)
            except asyncio.CancelledError:
                break
            except Exception:
                logger.exception("Unhandled error in worker %d for job %s", worker_idx, job_id)
            finally:
                self._cancel_events.pop((job_id, run_id), None)
                self._transcode_hints.pop((job_id, run_id), None)
                self._queue.task_done()

    async def _requeue_at(self, job_id: str, run_id: int, deadline: datetime) -> None:
        # The countdown never occupies a worker.
        try:
            await asyncio.sleep(max(0, (deadline - utcnow()).total_seconds()))
            if self._running and self._is_current_run(job_id, run_id):
                assert self._queue is not None
                self._queue.put_retry(job_id, run_id)
        finally:
            if self._retry_tasks.get(job_id) is asyncio.current_task():
                self._retry_tasks.pop(job_id)

    async def _handle_failure(
        self, session: AsyncSession, job: Job, run_id: int, error: Exception
    ) -> None:
        job_id = job.id
        if not self._is_current_run(job_id, run_id):
            return
        attempt = job.retry_attempt or 0
        now = utcnow()
        deadline = None
        failure = explain_failure(
            str(error), download=isinstance(error, youtube.YouTubeExtractionError)
        )
        if (
            attempt < len(RETRY_DELAYS)
            and not isinstance(error, youtube.ConversionError)
            and (failure.retryable or isinstance(error, (TimeoutError, ConnectionError)))
        ):
            deadline = now + timedelta(seconds=RETRY_DELAYS[attempt])

        # A concurrent cancel must win even if this session read the job before it.
        await session.execute(
            update(Job)
            .where(Job.id == job_id, Job.status.in_(ACTIVE_JOB_STATUSES))
            .values(
                status="queued" if deadline else "failed",
                stage="retrying" if deadline else "failed",
                retry_attempt=attempt + 1 if deadline else None,
                retry_at=deadline,
                progress=0.0 if deadline else job.progress,
                speed_bps=None,
                eta_seconds=None,
                error_message=failure.message,
                updated_at=now,
            )
        )
        await session.commit()
        await session.refresh(job)
        if not self._is_current_run(job_id, run_id):
            return
        if deadline and job.stage == "retrying":
            self._retry_tasks[job_id] = asyncio.create_task(
                self._requeue_at(job_id, run_id, deadline), name=f"retry-{job_id}"
            )
        self.publish_job(job)
        if job.batch_id:
            await self.sync_batch(session, job.batch_id)

    async def _process_job(self, job_id: str, run_id: int) -> None:
        factory = self.get_session_factory()
        cancel_event = self._cancel_events.setdefault((job_id, run_id), threading.Event())
        needs_transcode_hint = self._transcode_hints.pop((job_id, run_id), None)

        if not self._is_current_run(job_id, run_id) or cancel_event.is_set():
            return

        async with factory() as session:
            job = await session.get(Job, job_id)
            if job is None:
                return
            if job.status == "cancelled" or cancel_event.is_set() or not self._is_current_run(job_id, run_id):
                return

            try:
                matched_quality: str
                needs_transcode = bool(needs_transcode_hint)

                if job.media_type == "mp3":
                    matched_quality, _ = match_mp3_quality(
                        job.matched_quality or job.requested_quality
                    )
                    needs_transcode = False
                elif job.media_type == "mp4":
                    if job.matched_quality and needs_transcode_hint is not None:
                        matched_quality = job.matched_quality
                    else:
                        video_info = await get_or_fetch_video_info(
                            session, job.source_url, refresh=job.force_download
                        )
                        if not job.title or job.title == "Fetching video...":
                            job.title = video_info.title
                        if not job.thumbnail:
                            job.thumbnail = video_info.thumbnail
                        if not job.channel:
                            job.channel = video_info.channel
                        if job.duration is None:
                            job.duration = video_info.duration
                        matched_opt = match_mp4_quality(
                            job.requested_quality,
                            video_info.mp4_qualities,
                        )
                        matched_quality = matched_opt.quality
                        needs_transcode = matched_opt.needs_transcode
                else:
                    raise ValueError(f"Unsupported media type: {job.media_type}")

                if not self._is_current_run(job_id, run_id) or cancel_event.is_set():
                    return

                cache_key = build_cache_key(job.video_id, job.media_type, matched_quality)
                # Playlist MP4 targets are resolved here, after fetching fresh native formats.
                if job.force_download and job.cache_key != cache_key:
                    await invalidate_cached_files(session, [cache_key])
                job.matched_quality = matched_quality
                job.cache_key = cache_key

                cached = None if job.force_download else await find_cached_job(session, cache_key)
                if not self._is_current_run(job_id, run_id) or cancel_event.is_set():
                    return
                if cached is not None and cached.file_path:
                    now = utcnow()
                    file_path = Path(cached.file_path)
                    job.file_path = str(file_path)
                    job.file_name = build_download_filename(
                        job.title, matched_quality, job.media_type
                    )
                    job.file_size = file_path.stat().st_size
                    job.cache_hit = True
                    job.status = "completed"
                    job.stage = "completed"
                    job.progress = 100.0
                    job.speed_bps = None
                    job.eta_seconds = None
                    job.error_message = None
                    job.expired_reason = None
                    job.completed_at = now
                    job.expires_at = now + settings.file_ttl_timedelta
                    job.updated_at = now
                    await session.commit()
                    await session.refresh(job)
                    self.publish_job(job)
                    if job.batch_id:
                        await self.sync_batch(session, job.batch_id, invalidate_zip=True)
                    return

                # A cancellation can commit while this worker waits for the write lock.
                # Never overwrite it, even briefly, while a batch is being summarized.
                started = await session.execute(
                    update(Job)
                    .where(Job.id == job_id, Job.status == "queued", Job.deleted_at.is_(None))
                    .values(
                        retry_at=None,
                        status="downloading",
                        stage="downloading",
                        progress=0.0,
                        speed_bps=None,
                        eta_seconds=None,
                        error_message=None,
                        updated_at=utcnow(),
                    )
                    .execution_options(synchronize_session=False)
                )
                if not started.rowcount or not self._is_current_run(job_id, run_id) or cancel_event.is_set():
                    await session.rollback()
                    return
                await session.commit()
                if not self._is_current_run(job_id, run_id) or cancel_event.is_set():
                    return
                await session.refresh(job)
                self.publish_job(job)
                if job.batch_id:
                    await self.sync_batch(session, job.batch_id)

                # Snapshot parameters before releasing DB session during download/conversion
                video_url = job.source_url
                video_id = job.video_id
                media_type = job.media_type
                requested_quality = job.requested_quality
                title = job.title
                channel = job.channel
                thumbnail = job.thumbnail
                duration = job.duration
                batch_id = job.batch_id
            except Exception as exc:  # noqa: BLE001
                if not self._is_current_run(job_id, run_id) or cancel_event.is_set():
                    return
                await self._handle_failure(session, job, run_id, exc)
                return

        output_path = settings.media_dir / f"{job_id}.{media_type}"
        work_dir = settings.tmp_dir / f"{job_id}_{run_id}"

        # Coalescing progress pump stops cleanly without aborting active DB transactions.
        loop = asyncio.get_running_loop()
        progress_signal = asyncio.Event()
        pump_done = asyncio.Event()
        state_lock = threading.Lock()
        latest_state: dict[str, Any] = {}

        def _progress_cb(
            stage: str,
            progress: float,
            speed_bps: float | None,
            eta_seconds: int | None,
        ) -> None:
            with state_lock:
                latest_state["stage"] = stage
                latest_state["progress"] = progress
                latest_state["speed_bps"] = speed_bps
                latest_state["eta_seconds"] = eta_seconds
            if not loop.is_closed():
                loop.call_soon_threadsafe(progress_signal.set)

        async def _progress_pump() -> None:
            last_emit_ts = 0.0
            last_stage = ""
            last_progress = -1.0
            while True:
                await progress_signal.wait()
                progress_signal.clear()
                if pump_done.is_set() or not self._is_current_run(job_id, run_id):
                    return
                with state_lock:
                    snapshot = dict(latest_state)
                if not snapshot:
                    continue
                stage = str(snapshot["stage"])
                progress = float(snapshot["progress"])
                now_mono = time.monotonic()
                if (
                    stage == last_stage
                    and abs(progress - last_progress) < 1.0
                    and (now_mono - last_emit_ts) < 0.35
                ):
                    continue
                last_emit_ts = now_mono
                last_stage = stage
                last_progress = progress

                try:
                    async with factory() as p_session:
                        if pump_done.is_set() or not self._is_current_run(job_id, run_id):
                            return
                        p_job = await p_session.get(Job, job_id)
                        if p_job is None or p_job.status in TERMINAL_JOB_STATUSES:
                            return
                        if stage in ("downloading", "converting"):
                            p_job.status = stage
                        p_job.stage = stage
                        p_job.progress = progress
                        p_job.speed_bps = snapshot["speed_bps"]
                        p_job.eta_seconds = snapshot["eta_seconds"]
                        p_job.updated_at = utcnow()
                        await p_session.commit()
                        self.publish_job(p_job)
                        if batch_id:
                            await self.sync_batch(p_session, batch_id)
                except Exception as exc:  # noqa: BLE001
                    logger.debug("Progress update skipped for job %s: %s", job_id, exc)

        pump_task = asyncio.create_task(_progress_pump(), name=f"progress-pump-{job_id}")
        final_error: Exception | None = None
        was_cancelled = False
        produced_path: Path | None = None

        try:
            produced_path = await asyncio.to_thread(
                youtube.download_and_convert,
                video_url=video_url,
                video_id=video_id,
                media_type=media_type,
                requested_quality=requested_quality,
                matched_quality=matched_quality,
                needs_transcode=needs_transcode,
                title=title,
                channel=channel,
                thumbnail=thumbnail,
                duration=duration,
                output_path=output_path,
                work_dir=work_dir,
                cancel_event=cancel_event,
                progress_cb=_progress_cb,
            )
        except JobCancelledError:
            was_cancelled = True
        except Exception as exc:  # noqa: BLE001
            if cancel_event.is_set():
                was_cancelled = True
            else:
                final_error = exc
        finally:
            pump_done.set()
            progress_signal.set()
            await asyncio.gather(pump_task, return_exceptions=True)

        # If this run was superseded by cancel/retry, clean up artifacts and do not touch DB
        if not self._is_current_run(job_id, run_id):
            if produced_path and produced_path.is_file():
                produced_path.unlink(missing_ok=True)
            return

        async with factory() as session:
            job = await session.get(Job, job_id)
            if job is None:
                if produced_path and produced_path.is_file():
                    produced_path.unlink(missing_ok=True)
                return

            now = utcnow()
            if was_cancelled or cancel_event.is_set() or job.status == "cancelled":
                if produced_path and produced_path.is_file():
                    produced_path.unlink(missing_ok=True)
                job.status = "cancelled"
                job.stage = "cancelled"
                job.speed_bps = None
                job.eta_seconds = None
                job.error_message = None
                job.updated_at = now
                await session.commit()
                await session.refresh(job)
                self.publish_job(job)
                if job.batch_id:
                    await self.sync_batch(session, job.batch_id)
                return

            if final_error is not None or produced_path is None or not produced_path.is_file():
                await self._handle_failure(
                    session, job, run_id, final_error or RuntimeError("Output file was not generated.")
                )
                return

            job.file_path = str(produced_path)
            job.file_name = build_download_filename(job.title, matched_quality, job.media_type)
            job.file_size = produced_path.stat().st_size
            job.cache_hit = False
            job.status = "completed"
            job.stage = "completed"
            job.progress = 100.0
            job.speed_bps = None
            job.eta_seconds = None
            job.error_message = None
            job.expired_reason = None
            job.completed_at = now
            job.expires_at = now + settings.file_ttl_timedelta
            job.updated_at = now
            await session.commit()
            await self.enforce_cache_limits(
                session=session,
                protect_file_paths={str(produced_path)},
                defer_batch_ids={job.batch_id} if job.batch_id else None,
            )
            await session.refresh(job)
            self.publish_job(job)
            if job.batch_id:
                await self.sync_batch(session, job.batch_id, invalidate_zip=True)

    def schedule_history_purge(self, deleted_at: datetime) -> None:
        """One deadline per removal, regardless of how many tracks were selected."""
        task = asyncio.create_task(self._purge_after_undo(deleted_at), name="history-purge")
        self._history_purges.add(task)
        task.add_done_callback(self._history_purges.discard)

    async def _purge_after_undo(self, deleted_at: datetime) -> None:
        deadline = deleted_at + timedelta(seconds=settings.history_undo_window_seconds)
        try:
            while (remaining := (deadline - utcnow()).total_seconds()) > 0:
                await asyncio.sleep(remaining)
            factory = self.get_session_factory()
            async with self._get_cleanup_lock(), factory() as session:
                await self._purge_history(session, deleted_at)
                await session.commit()
        except Exception:
            logger.exception("History purge failed; periodic cleanup will retry")

    async def _purge_history(self, session: AsyncSession, cutoff: datetime) -> int:
        # An undone or re-deleted row no longer matches its original deadline.
        rows = (await session.scalars(
            select(Job).where(Job.deleted_at <= cutoff).order_by(Job.id).with_for_update()
        )).all()
        paths = list({job.file_path for job in rows if job.file_path})
        deferred: set[str] = set()
        for start in range(0, len(paths), 900):
            chunk = paths[start : start + 900]
            # A cache hit can commit while the reference query is in flight.
            active = self.active_file_paths()
            shared = set(await session.scalars(
                select(Job.file_path).where(
                    Job.file_path.in_(chunk),
                    or_(Job.deleted_at.is_(None), Job.deleted_at > cutoff),
                )
            ))
            for path in chunk:
                if path in shared:
                    continue
                if (active and _norm_path(path) in active) or self.is_file_active(path):
                    deferred.add(path)
                    continue
                try:
                    Path(path).unlink(missing_ok=True)
                except OSError as exc:
                    logger.warning("Deferring removal of %s: %s", path, exc)
                    deferred.add(path)

        # Retain hidden rows for locked/streaming files so scheduled cleanup can retry.
        purged = 0
        for job in rows:
            if job.file_path not in deferred:
                await session.delete(job)
                purged += 1
        return purged

    async def _cleanup_loop(self) -> None:
        interval = self.get_cleanup_interval_seconds()
        while self._running:
            self._next_cleanup_at = utcnow() + timedelta(seconds=interval)
            try:
                await asyncio.sleep(interval)
                await self.run_cleanup_once()
            except asyncio.CancelledError:
                break
            except Exception:
                logger.exception("Error during periodic TTL cleanup")

    async def enforce_cache_limits(
        self,
        *,
        session: AsyncSession | None = None,
        protect_file_paths: set[str] | None = None,
        defer_batch_ids: set[str] | None = None,
    ) -> dict[str, int]:
        """Evict oldest cached ZIPs/media files when disk size or file count exceeds configured limits."""
        if settings.max_cache_size_mb <= 0 and settings.max_cache_files <= 0:
            return {"evicted_files": 0, "evicted_zips": 0}

        async with self._get_cleanup_lock():
            if session is not None:
                return await self._enforce_cache_limits_locked(
                    session,
                    protect_file_paths=protect_file_paths,
                    defer_batch_ids=defer_batch_ids,
                )
            factory = self.get_session_factory()
            async with factory() as owned_session:
                return await self._enforce_cache_limits_locked(
                    owned_session,
                    protect_file_paths=protect_file_paths,
                    defer_batch_ids=defer_batch_ids,
                )

    async def _enforce_cache_limits_locked(
        self,
        session: AsyncSession,
        *,
        protect_file_paths: set[str] | None = None,
        defer_batch_ids: set[str] | None = None,
    ) -> dict[str, int]:
        max_bytes = max(0, settings.max_cache_size_mb) * 1024 * 1024
        max_files = max(0, settings.max_cache_files)
        protected = {_norm_path(p) for p in (protect_file_paths or set())} | self.active_file_paths()
        now = utcnow()

        # Group jobs referencing existing physical files so shared cached files are counted once
        job_rows = (
            await session.execute(
                select(Job).where(
                    Job.file_path.is_not(None),
                    Job.deleted_at.is_(None),
                )
            )
        ).scalars().all()
        media_groups: dict[str, dict[str, Any]] = {}
        dirty = False

        for job in job_rows:
            assert job.file_path is not None
            path = Path(job.file_path)
            if not path.is_file():
                job.file_path = None
                if job.expired_reason is None:
                    expires_at = ensure_utc(job.expires_at)
                    job.expired_reason = (
                        "ttl"
                        if expires_at is not None and expires_at <= now
                        else "missing_file"
                    )
                job.updated_at = now
                dirty = True
                continue
            norm = _norm_path(job.file_path)
            ts = (
                ensure_utc(job.expires_at)
                or ensure_utc(job.completed_at)
                or ensure_utc(job.updated_at)
                or now
            )
            entry = media_groups.get(norm)
            if entry is None:
                try:
                    size = path.stat().st_size
                except OSError:
                    continue
                media_groups[norm] = {
                    "norm": norm,
                    "path": path,
                    "size": size,
                    "jobs": [job],
                    "last_used_at": ts,
                }
            else:
                entry["jobs"].append(job)
                entry["last_used_at"] = max(entry["last_used_at"], ts)

        batch_rows = (
            await session.execute(select(Batch).where(Batch.zip_path.is_not(None)))
        ).scalars().all()
        zip_entries: list[dict[str, Any]] = []
        for batch in batch_rows:
            assert batch.zip_path is not None
            zpath = Path(batch.zip_path)
            if not zpath.is_file():
                batch.zip_path = None
                batch.updated_at = now
                dirty = True
                continue
            try:
                zsize = zpath.stat().st_size
            except OSError:
                continue
            zip_entries.append(
                {
                    "norm": _norm_path(batch.zip_path),
                    "path": zpath,
                    "size": zsize,
                    "batch": batch,
                    "updated_at": ensure_utc(batch.updated_at) or now,
                }
            )

        total_bytes = sum(e["size"] for e in media_groups.values()) + sum(
            z["size"] for z in zip_entries
        )
        file_count = len(media_groups)

        evicted_zips = 0
        evicted_files = 0
        affected_batches: set[str] = set()

        # 1. Evict oldest batch ZIPs first when over total size cap (ZIPs can be rebuilt on demand)
        if max_bytes > 0 and total_bytes > max_bytes:
            zip_entries.sort(key=lambda z: z["updated_at"])
            for zentry in zip_entries:
                if total_bytes <= max_bytes:
                    break
                if zentry["norm"] in protected:
                    continue
                try:
                    zentry["path"].unlink(missing_ok=True)
                except OSError as exc:
                    logger.warning("Failed to evict batch ZIP %s: %s", zentry["path"], exc)
                    continue
                zentry["batch"].zip_path = None
                zentry["batch"].updated_at = now
                total_bytes -= zentry["size"]
                evicted_zips += 1
                dirty = True

        # 2. Evict oldest media files until both file count and total size are within limits
        if (max_files > 0 and file_count > max_files) or (max_bytes > 0 and total_bytes > max_bytes):
            ordered_media = sorted(media_groups.values(), key=lambda e: e["last_used_at"])
            for mentry in ordered_media:
                over_files = max_files > 0 and file_count > max_files
                over_bytes = max_bytes > 0 and total_bytes > max_bytes
                if not over_files and not over_bytes:
                    break
                if mentry["norm"] in protected:
                    continue
                evict_reason = "size_limit" if over_bytes else "file_limit"
                try:
                    mentry["path"].unlink(missing_ok=True)
                except OSError as exc:
                    logger.warning("Failed to evict cached media %s: %s", mentry["path"], exc)
                    continue
                for job in mentry["jobs"]:
                    job.file_path = None
                    if job.expired_reason is None:
                        expires_at = ensure_utc(job.expires_at)
                        job.expired_reason = (
                            "ttl"
                            if expires_at is not None and expires_at <= now
                            else evict_reason
                        )
                    job.updated_at = now
                    if job.batch_id:
                        affected_batches.add(job.batch_id)
                total_bytes -= mentry["size"]
                file_count -= 1
                evicted_files += 1
                dirty = True

        if dirty:
            await session.commit()
            for batch_id in affected_batches:
                if defer_batch_ids and batch_id in defer_batch_ids:
                    continue
                batch_obj = await session.get(Batch, batch_id)
                zip_is_protected = bool(
                    batch_obj
                    and batch_obj.zip_path
                    and _norm_path(batch_obj.zip_path) in protected
                )
                await self.sync_batch(
                    session,
                    batch_id,
                    invalidate_zip=not zip_is_protected,
                )

        if evicted_files or evicted_zips:
            logger.info(
                "Cache eviction freed %d media files and %d batch ZIPs (remaining: %d files, %.1f MB).",
                evicted_files,
                evicted_zips,
                file_count,
                total_bytes / (1024 * 1024),
            )

        return {"evicted_files": evicted_files, "evicted_zips": evicted_zips}

    async def run_cleanup_once(self) -> dict[str, int]:
        """Remove expired media files, expired batch ZIPs, expired media_cache rows, and enforce cache limits."""
        factory = self.get_session_factory()
        now = utcnow()
        deleted_cache = 0
        deleted_files = 0
        deleted_zips = 0

        async with self._get_cleanup_lock(), factory() as session:
            # 0. Permanently purge soft-deleted history items once the undo grace window has passed
            purge_cutoff = now - timedelta(seconds=settings.history_undo_window_seconds)
            purged_jobs = await self._purge_history(session, purge_cutoff)

            # 1. Expired media_cache entries
            cache_rows = (await session.execute(select(MediaCache))).scalars().all()
            for row in cache_rows:
                expires_at = ensure_utc(row.expires_at)
                if expires_at is not None and expires_at <= now:
                    await session.delete(row)
                    deleted_cache += 1

            # 2. Expired job files (keep DB history rows intact; defer deletion if actively streaming or locked)
            job_rows = (
                await session.execute(
                    select(Job).where(
                        Job.file_path.is_not(None),
                        Job.deleted_at.is_(None),
                    )
                )
            ).scalars().all()
            expired_by_norm: dict[str, list[Job]] = {}
            active_ref_norms: set[str] = set()
            for job in job_rows:
                assert job.file_path is not None
                norm = _norm_path(job.file_path)
                expires_at = ensure_utc(job.expires_at)
                if expires_at is not None and expires_at <= now:
                    expired_by_norm.setdefault(norm, []).append(job)
                else:
                    active_ref_norms.add(norm)

            for norm, expired_jobs in expired_by_norm.items():
                sample_path = expired_jobs[0].file_path
                assert sample_path is not None
                if norm in active_ref_norms:
                    for job in expired_jobs:
                        job.file_path = None
                        job.expired_reason = "ttl"
                        job.updated_at = now
                    continue

                if self.is_file_active(sample_path):
                    for job in expired_jobs:
                        if job.expired_reason is None:
                            job.expired_reason = "ttl"
                            job.updated_at = now
                    continue

                path = Path(sample_path)
                existed = path.is_file()
                try:
                    path.unlink(missing_ok=True)
                except OSError as exc:
                    logger.warning("Failed to delete expired file %s: %s", path, exc)
                    for job in expired_jobs:
                        if job.expired_reason is None:
                            job.expired_reason = "ttl"
                            job.updated_at = now
                    continue

                if existed:
                    deleted_files += 1
                for job in expired_jobs:
                    job.file_path = None
                    job.expired_reason = "ttl"
                    job.updated_at = now

            # 3. Expired batch ZIP archives (defer deletion if actively streaming or locked)
            batch_rows = (
                await session.execute(select(Batch).where(Batch.zip_path.is_not(None)))
            ).scalars().all()
            ttl_cutoff = now - settings.file_ttl_timedelta
            for batch in batch_rows:
                assert batch.zip_path is not None
                zip_file = Path(batch.zip_path)
                jobs = (
                    await session.execute(
                        select(Job).where(
                            Job.batch_id == batch.id,
                            Job.deleted_at.is_(None),
                        )
                    )
                ).scalars().all()
                has_available = any(is_job_file_available(j) for j in jobs)
                updated_at = ensure_utc(batch.updated_at) or now
                if not has_available or updated_at <= ttl_cutoff or not zip_file.is_file():
                    if self.is_file_active(batch.zip_path):
                        continue
                    try:
                        zip_file.unlink(missing_ok=True)
                    except OSError as exc:
                        logger.warning("Failed to delete expired batch ZIP %s: %s", zip_file, exc)
                        continue
                    batch.zip_path = None
                    deleted_zips += 1

            await session.commit()

            # 4. Enforce max cached file count & max cache size caps
            evicted = await self._enforce_cache_limits_locked(session)

        return {
            "deleted_cache": deleted_cache,
            "deleted_files": deleted_files,
            "deleted_zips": deleted_zips,
            "purged_jobs": purged_jobs,
            "evicted_files": evicted["evicted_files"],
            "evicted_zips": evicted["evicted_zips"],
        }


worker_manager = WorkerManager()
