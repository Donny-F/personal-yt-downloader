from __future__ import annotations

from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import Select, and_, case, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.config import settings
from app.database import get_db
from app.models import Batch, Job, utcnow
from app.schemas import (
    HistoryBatchEntry,
    HistoryBatchJobsResponse,
    HistoryBatchSummary,
    HistoryBulkRequest,
    HistoryBulkResponse,
    HistoryEntry,
    HistoryResponse,
    HistorySingleEntry,
    JobResponse,
    JobStatus,
    MediaType,
)
from app.services.media_cache import ensure_utc
from app.services.worker import ACTIVE_JOB_STATUSES, worker_manager

router = APIRouter(prefix="/api/v1", tags=["history"])
DbSession = Annotated[AsyncSession, Depends(get_db)]


def _coerce_utc_datetime(value: datetime | str | None) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, str):
        return ensure_utc(datetime.fromisoformat(value))
    return ensure_utc(value)


def _build_history_filters(
    *,
    status: JobStatus | None,
    media_type: MediaType | None,
    q: str | None,
    created_after: datetime | None,
    created_before: datetime | None,
) -> tuple[list[Any], bool]:
    after_utc = ensure_utc(created_after)
    before_utc = ensure_utc(created_before)
    if after_utc is not None and before_utc is not None and after_utc > before_utc:
        raise HTTPException(
            status_code=400,
            detail="created_after must be earlier than or equal to created_before.",
        )

    # Soft-deleted jobs are hidden from history (and all batch/group views) until purged.
    filters: list[Any] = [Job.deleted_at.is_(None)]
    needs_batch_join = False
    if status is not None:
        filters.append(Job.status == status)
    if media_type is not None:
        filters.append(Job.media_type == media_type)
    if after_utc is not None:
        filters.append(Job.created_at >= after_utc)
    if before_utc is not None:
        filters.append(Job.created_at <= before_utc)
    if q is not None and q.strip():
        needs_batch_join = True
        pattern = f"%{q.strip()}%"
        filters.append(
            or_(
                Job.title.ilike(pattern),
                Job.channel.ilike(pattern),
                Job.video_id.ilike(pattern),
                Batch.title.ilike(pattern),
                Batch.channel.ilike(pattern),
            )
        )
    return filters, needs_batch_join


def build_grouped_history_queries(
    filters: list[Any],
    *,
    needs_batch_join: bool,
    limit: int,
    offset: int,
) -> tuple[Select[Any], Select[Any]]:
    """Build portable SQLAlchemy queries for group-level history totals and pagination.

    Each playlist batch counts as a single top-level entry alongside each standalone
    download (`batch_id IS NULL`), ordered by the latest matching job timestamp.
    """
    single_job_expr = case((Job.batch_id.is_(None), Job.id), else_=None)

    grouped_base = select(
        Job.batch_id.label("batch_id"),
        single_job_expr.label("single_job_id"),
        func.max(Job.created_at).label("sort_ts"),
        func.count(Job.id).label("matched_count"),
        func.max(Job.id).label("tie_job_id"),
    ).select_from(Job)

    if needs_batch_join:
        grouped_base = grouped_base.outerjoin(Batch, Job.batch_id == Batch.id)
    if filters:
        grouped_base = grouped_base.where(*filters)

    grouped_base = grouped_base.group_by(Job.batch_id, single_job_expr)
    grouped_subq = grouped_base.subquery("history_groups")

    totals_stmt = select(
        func.count().label("total_groups"),
        func.coalesce(func.sum(grouped_subq.c.matched_count), 0).label("total_jobs"),
    ).select_from(grouped_subq)

    page_stmt = (
        select(
            grouped_subq.c.batch_id,
            grouped_subq.c.single_job_id,
            grouped_subq.c.sort_ts,
            grouped_subq.c.matched_count,
        )
        .order_by(grouped_subq.c.sort_ts.desc(), grouped_subq.c.tie_job_id.desc())
        .offset(offset)
        .limit(limit)
    )
    return totals_stmt, page_stmt


def build_history_batch_jobs_query(
    batch_ids: list[str],
    filters: list[Any],
    *,
    needs_batch_join: bool,
) -> Select[Any]:
    """Summaries need every visible track; only matching tracks enter the selection."""
    stmt = select(Job, and_(*filters).label("matched"))
    if needs_batch_join:
        stmt = stmt.outerjoin(Batch, Job.batch_id == Batch.id)
    return (
        stmt.where(Job.batch_id.in_(batch_ids), Job.deleted_at.is_(None))
        .order_by(Job.batch_id.asc(), Job.created_at.asc(), Job.id.asc())
    )


@router.get("/history", response_model=HistoryResponse)
async def get_history(
    db: DbSession,
    limit: Annotated[int, Query(ge=1, le=100)] = 20,
    offset: Annotated[int, Query(ge=0)] = 0,
    batch_preview_limit: Annotated[int, Query(ge=0, le=100)] = 15,
    status: JobStatus | None = None,
    media_type: MediaType | None = None,
    q: str | None = None,
    created_after: datetime | None = None,
    created_before: datetime | None = None,
) -> HistoryResponse:
    filters, needs_batch_join = _build_history_filters(
        status=status,
        media_type=media_type,
        q=q,
        created_after=created_after,
        created_before=created_before,
    )

    totals_stmt, page_stmt = build_grouped_history_queries(
        filters,
        needs_batch_join=needs_batch_join,
        limit=limit,
        offset=offset,
    )

    total_groups_raw, total_jobs_raw = (await db.execute(totals_stmt)).one()
    total_groups = int(total_groups_raw or 0)
    total_jobs = int(total_jobs_raw or 0)

    if total_groups == 0:
        return HistoryResponse(entries=[], items=[], total=0, total_jobs=0, batches={})

    page_rows = (await db.execute(page_stmt)).all()

    single_ids = [row.single_job_id for row in page_rows if row.single_job_id is not None]
    batch_ids = [row.batch_id for row in page_rows if row.batch_id is not None]

    single_jobs_by_id: dict[str, Job] = {}
    if single_ids:
        single_rows = (await db.execute(select(Job).where(Job.id.in_(single_ids)))).scalars().all()
        single_jobs_by_id = {job.id: job for job in single_rows}

    batches_map: dict[str, HistoryBatchSummary] = {}
    matched_ids: dict[str, list[str]] = {bid: [] for bid in batch_ids}
    previews: dict[str, list[JobResponse]] = {bid: [] for bid in batch_ids}
    if batch_ids:
        batches = await db.scalars(select(Batch).where(Batch.id.in_(batch_ids)))
        visible_jobs: dict[str, list[Job]] = {bid: [] for bid in batch_ids}
        jobs_stmt = build_history_batch_jobs_query(
            batch_ids, filters, needs_batch_join=needs_batch_join
        )
        for job, matched in await db.execute(jobs_stmt):
            visible_jobs[job.batch_id].append(job)
            if matched:
                matched_ids[job.batch_id].append(job.id)
                preview = previews[job.batch_id]
                if len(preview) < batch_preview_limit:
                    preview.append(JobResponse.from_orm_job(job))
        for batch in batches:
            batches_map[batch.id] = HistoryBatchSummary.from_orm_batch(batch, visible_jobs[batch.id])

    entries: list[HistoryEntry] = []
    flattened_items: list[JobResponse] = []

    for row in page_rows:
        if row.batch_id is not None:
            batch_summary = batches_map.get(row.batch_id)
            if batch_summary is None:
                continue
            batch_jobs = previews[row.batch_id]
            job_ids = matched_ids[row.batch_id]
            entry_ts = _coerce_utc_datetime(row.sort_ts) or batch_summary.created_at
            entries.append(
                HistoryBatchEntry(
                    batch=batch_summary,
                    matched_count=len(job_ids),
                    matched_job_ids=job_ids,
                    jobs=batch_jobs,
                    has_more_jobs=len(batch_jobs) < len(job_ids),
                    created_at=entry_ts,
                )
            )
            flattened_items.extend(batch_jobs)
        elif row.single_job_id is not None:
            single_job = single_jobs_by_id.get(row.single_job_id)
            if single_job is None:
                continue
            job_resp = JobResponse.from_orm_job(single_job)
            entries.append(
                HistorySingleEntry(
                    job=job_resp,
                    created_at=job_resp.created_at,
                )
            )
            flattened_items.append(job_resp)

    return HistoryResponse(
        entries=entries,
        items=flattened_items,
        total=total_groups,
        total_jobs=total_jobs,
        batches=batches_map,
    )


@router.get("/history/batches/{batch_id}/jobs", response_model=HistoryBatchJobsResponse)
async def get_history_batch_jobs(
    batch_id: str,
    db: DbSession,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    offset: Annotated[int, Query(ge=0)] = 0,
    status: JobStatus | None = None,
    media_type: MediaType | None = None,
    q: str | None = None,
    created_after: datetime | None = None,
    created_before: datetime | None = None,
) -> HistoryBatchJobsResponse:
    filters, needs_batch_join = _build_history_filters(
        status=status,
        media_type=media_type,
        q=q,
        created_after=created_after,
        created_before=created_before,
    )

    batch_stmt = (
        select(Batch)
        .options(selectinload(Batch.jobs.and_(Job.deleted_at.is_(None))))
        .where(Batch.id == batch_id)
    )
    batch = (await db.execute(batch_stmt)).scalar_one_or_none()
    if batch is None:
        raise HTTPException(status_code=404, detail="Batch not found.")

    visible_batch_jobs = [j for j in batch.jobs if j.deleted_at is None]
    batch_summary = HistoryBatchSummary.from_orm_batch(batch, visible_batch_jobs)

    count_stmt = select(func.count(Job.id)).select_from(Job)
    items_stmt = select(Job)
    if needs_batch_join:
        count_stmt = count_stmt.outerjoin(Batch, Job.batch_id == Batch.id)
        items_stmt = items_stmt.outerjoin(Batch, Job.batch_id == Batch.id)

    where_clauses = [Job.batch_id == batch_id, *filters]
    count_stmt = count_stmt.where(*where_clauses)
    items_stmt = (
        items_stmt.where(*where_clauses)
        .order_by(Job.created_at.asc(), Job.id.asc())
        .offset(offset)
        .limit(limit)
    )

    total = int((await db.execute(count_stmt)).scalar_one())
    jobs = (await db.execute(items_stmt)).scalars().all()
    items = [JobResponse.from_orm_job(job) for job in jobs]

    return HistoryBatchJobsResponse(
        batch=batch_summary,
        items=items,
        total=total,
        offset=offset,
        limit=limit,
        has_more=(offset + len(items)) < total,
    )


async def _load_selection(db: DbSession, job_ids: list[str], *, restore: bool) -> list[Job]:
    if len(set(job_ids)) != len(job_ids):
        raise HTTPException(status_code=422, detail="Select each job only once.")

    # Lock in consistent order and stay below database bind parameter limits.
    ordered_ids = sorted(job_ids)
    jobs: list[Job] = []
    for start in range(0, len(ordered_ids), 900):
        stmt = (
            select(Job)
            .where(Job.id.in_(ordered_ids[start : start + 900]))
            .order_by(Job.id)
            .with_for_update()
        )
        jobs.extend(await db.scalars(stmt))
    if len(jobs) != len(job_ids):
        detail = "Job not found or undo window has expired." if restore else "Job not found."
        raise HTTPException(status_code=404, detail=detail)
    return jobs


async def _sync_history_batches(db: DbSession, jobs: list[Job]) -> None:
    for batch_id in {job.batch_id for job in jobs if job.batch_id}:
        await worker_manager.sync_batch(db, batch_id, invalidate_zip=True)


async def _delete_history(db: DbSession, job_ids: list[str]) -> None:
    jobs = await _load_selection(db, job_ids, restore=False)
    if any(job.deleted_at is not None for job in jobs):
        raise HTTPException(status_code=404, detail="Job not found.")

    now = utcnow()
    active = [job for job in jobs if job.status in ACTIVE_JOB_STATUSES]
    if active:
        worker_manager.stage_cancellations(active, now)
    for job in jobs:
        job.deleted_at = now
        job.updated_at = now
    await db.commit()
    worker_manager.schedule_history_purge(now)
    for job in active:
        worker_manager.publish_job(job)
    await _sync_history_batches(db, jobs)


async def _restore_history(db: DbSession, job_ids: list[str], *, bulk: bool) -> None:
    jobs = await _load_selection(db, job_ids, restore=True)
    now = utcnow()
    for job in jobs:
        deleted_at = ensure_utc(job.deleted_at)
        if deleted_at is None:
            if not bulk:
                return  # Single-item restore is idempotent.
            raise HTTPException(status_code=409, detail="A selected job is already visible.")
        if (now - deleted_at).total_seconds() > settings.history_undo_window_seconds:
            raise HTTPException(status_code=410, detail="The undo window for this item has expired.")

    for job in jobs:
        job.deleted_at = None
        job.updated_at = now
    await db.commit()
    for job in jobs:
        worker_manager.publish_job(job)
    await _sync_history_batches(db, jobs)


@router.post("/history/bulk-delete")
async def bulk_delete_history(body: HistoryBulkRequest, db: DbSession) -> HistoryBulkResponse:
    await _delete_history(db, body.job_ids)
    return HistoryBulkResponse(
        job_ids=body.job_ids, undo_window_seconds=settings.history_undo_window_seconds
    )


@router.post("/history/bulk-restore")
async def bulk_restore_history(body: HistoryBulkRequest, db: DbSession) -> HistoryBulkResponse:
    await _restore_history(db, body.job_ids, bulk=True)
    return HistoryBulkResponse(
        job_ids=body.job_ids, undo_window_seconds=settings.history_undo_window_seconds
    )


@router.delete("/history/{job_id}")
async def delete_history_item(job_id: str, db: DbSession) -> dict[str, object]:
    """Hide a history item immediately and keep it restorable for the undo grace window."""
    await _delete_history(db, [job_id])
    return {
        "deleted": True,
        "id": job_id,
        "undo_window_seconds": settings.history_undo_window_seconds,
    }


@router.post("/history/{job_id}/restore")
async def restore_history_item(job_id: str, db: DbSession) -> dict[str, object]:
    """Restore a soft-deleted history item while it is still within the undo grace window."""
    await _restore_history(db, [job_id], bulk=False)
    return {"restored": True, "id": job_id}
