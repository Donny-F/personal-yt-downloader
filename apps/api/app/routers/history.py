from __future__ import annotations

from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.database import get_db
from app.models import Batch, Job
from app.schemas import HistoryBatchSummary, HistoryResponse, JobResponse, JobStatus, MediaType
from app.services.media_cache import ensure_utc
from app.services.worker import ACTIVE_JOB_STATUSES, safe_delete_file, worker_manager

router = APIRouter(prefix="/api/v1", tags=["history"])
DbSession = Annotated[AsyncSession, Depends(get_db)]


@router.get("/history", response_model=HistoryResponse)
async def get_history(
    db: DbSession,
    limit: Annotated[int, Query(ge=1, le=100)] = 20,
    offset: Annotated[int, Query(ge=0)] = 0,
    status: JobStatus | None = None,
    media_type: MediaType | None = None,
    q: str | None = None,
    created_after: datetime | None = None,
    created_before: datetime | None = None,
) -> HistoryResponse:
    after_utc = ensure_utc(created_after)
    before_utc = ensure_utc(created_before)
    if after_utc is not None and before_utc is not None and after_utc > before_utc:
        raise HTTPException(
            status_code=400,
            detail="created_after must be earlier than or equal to created_before.",
        )

    filters = []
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

    count_stmt = select(func.count(Job.id))
    items_stmt = select(Job)
    if needs_batch_join:
        count_stmt = count_stmt.outerjoin(Batch, Job.batch_id == Batch.id)
        items_stmt = items_stmt.outerjoin(Batch, Job.batch_id == Batch.id)
    if filters:
        count_stmt = count_stmt.where(*filters)
        items_stmt = items_stmt.where(*filters)

    total = int((await db.execute(count_stmt)).scalar_one())
    items_stmt = items_stmt.order_by(Job.created_at.desc()).offset(offset).limit(limit)
    jobs = (await db.execute(items_stmt)).scalars().all()

    batch_ids = list({job.batch_id for job in jobs if job.batch_id})
    batches_map: dict[str, HistoryBatchSummary] = {}
    if batch_ids:
        batches_stmt = (
            select(Batch)
            .options(selectinload(Batch.jobs))
            .where(Batch.id.in_(batch_ids))
        )
        batch_rows = (await db.execute(batches_stmt)).scalars().all()
        for batch in batch_rows:
            batches_map[batch.id] = HistoryBatchSummary.from_orm_batch(batch, list(batch.jobs))

    return HistoryResponse(
        items=[JobResponse.from_orm_job(job) for job in jobs],
        total=total,
        batches=batches_map,
    )


@router.delete("/history/{job_id}")
async def delete_history_item(
    job_id: str,
    db: DbSession,
) -> dict[str, object]:
    job = await db.get(Job, job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found.")

    if job.status in ACTIVE_JOB_STATUSES:
        await worker_manager.cancel_job(db, job)

    file_path = job.file_path
    batch_id = job.batch_id

    await db.delete(job)
    await db.commit()

    await safe_delete_file(db, file_path, exclude_job_id=job_id)

    if batch_id:
        await worker_manager.sync_batch(db, batch_id, invalidate_zip=True)

    return {"deleted": True, "id": job_id}
