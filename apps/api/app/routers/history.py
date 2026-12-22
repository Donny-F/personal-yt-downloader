from __future__ import annotations

from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import Select, case, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.config import settings
from app.database import get_db
from app.models import Batch, Job, utcnow
from app.schemas import (
    HistoryBatchEntry,
    HistoryBatchJobsResponse,
    HistoryBatchSummary,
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


def build_batch_preview_jobs_query(
    batch_ids: list[str],
    filters: list[Any],
    *,
    needs_batch_join: bool,
    preview_limit: int,
) -> Select[Any]:
    """Fetch up to `preview_limit` matching jobs per batch in playlist track order."""
    rn = (
        func.row_number()
        .over(
            partition_by=Job.batch_id,
            order_by=(Job.created_at.asc(), Job.id.asc()),
        )
        .label("rn")
    )
    ranked_stmt = select(Job.id.label("job_id"), rn).select_from(Job)
    if needs_batch_join:
        ranked_stmt = ranked_stmt.outerjoin(Batch, Job.batch_id == Batch.id)
    ranked_stmt = ranked_stmt.where(Job.batch_id.in_(batch_ids), *filters)
    ranked_subq = ranked_stmt.subquery("ranked_batch_jobs")

    return (
        select(Job)
        .join(ranked_subq, Job.id == ranked_subq.c.job_id)
        .where(ranked_subq.c.rn <= preview_limit)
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
    if batch_ids:
        batches_stmt = (
            select(Batch)
            .options(selectinload(Batch.jobs.and_(Job.deleted_at.is_(None))))
            .where(Batch.id.in_(batch_ids))
        )
        batch_rows = (await db.execute(batches_stmt)).scalars().all()
        for batch in batch_rows:
            visible_jobs = [j for j in batch.jobs if j.deleted_at is None]
            batches_map[batch.id] = HistoryBatchSummary.from_orm_batch(batch, visible_jobs)

    preview_jobs_by_batch: dict[str, list[JobResponse]] = {}
    if batch_ids and batch_preview_limit > 0:
        preview_stmt = build_batch_preview_jobs_query(
            batch_ids,
            filters,
            needs_batch_join=needs_batch_join,
            preview_limit=batch_preview_limit,
        )
        preview_rows = (await db.execute(preview_stmt)).scalars().all()
        for job in preview_rows:
            if job.batch_id is None:
                continue
            preview_jobs_by_batch.setdefault(job.batch_id, []).append(JobResponse.from_orm_job(job))

    entries: list[HistoryEntry] = []
    flattened_items: list[JobResponse] = []

    for row in page_rows:
        if row.batch_id is not None:
            batch_summary = batches_map.get(row.batch_id)
            if batch_summary is None:
                continue
            batch_jobs = preview_jobs_by_batch.get(row.batch_id, [])
            matched = int(row.matched_count)
            entry_ts = _coerce_utc_datetime(row.sort_ts) or batch_summary.created_at
            entries.append(
                HistoryBatchEntry(
                    batch=batch_summary,
                    matched_count=matched,
                    jobs=batch_jobs,
                    has_more_jobs=len(batch_jobs) < matched,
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


@router.delete("/history/{job_id}")
async def delete_history_item(
    job_id: str,
    db: DbSession,
) -> dict[str, object]:
    """Hide a history item immediately and keep it restorable for the undo grace window."""
    job = await db.get(Job, job_id)
    if job is None or job.deleted_at is not None:
        raise HTTPException(status_code=404, detail="Job not found.")

    if job.status in ACTIVE_JOB_STATUSES:
        await worker_manager.cancel_job(db, job)

    now = utcnow()
    job.deleted_at = now
    job.updated_at = now

    batch_id = job.batch_id
    await db.commit()

    if batch_id:
        await worker_manager.sync_batch(db, batch_id, invalidate_zip=True)

    return {
        "deleted": True,
        "id": job_id,
        "undo_window_seconds": settings.history_undo_window_seconds,
    }


@router.post("/history/{job_id}/restore")
async def restore_history_item(
    job_id: str,
    db: DbSession,
) -> dict[str, object]:
    """Restore a soft-deleted history item while it is still within the undo grace window."""
    job = await db.get(Job, job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found or undo window has expired.")

    if job.deleted_at is not None:
        deleted_at = ensure_utc(job.deleted_at)
        if deleted_at is not None:
            elapsed = (utcnow() - deleted_at).total_seconds()
            if elapsed > settings.history_undo_window_seconds:
                raise HTTPException(
                    status_code=410,
                    detail="The undo window for this item has expired.",
                )
        job.deleted_at = None
        job.updated_at = utcnow()
        batch_id = job.batch_id
        await db.commit()
        await db.refresh(job)
        worker_manager.publish_job(job)
        if batch_id:
            await worker_manager.sync_batch(db, batch_id, invalidate_zip=True)

    return {"restored": True, "id": job_id}
