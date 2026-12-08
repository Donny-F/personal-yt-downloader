from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.database import get_db
from app.models import Job
from app.schemas import HistoryResponse, JobResponse, JobStatus, MediaType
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
) -> HistoryResponse:
    filters = []
    if status is not None:
        filters.append(Job.status == status)
    if media_type is not None:
        filters.append(Job.media_type == media_type)
    if q is not None and q.strip():
        pattern = f"%{q.strip()}%"
        filters.append(
            or_(
                Job.title.ilike(pattern),
                Job.channel.ilike(pattern),
                Job.video_id.ilike(pattern),
            )
        )

    count_stmt = select(func.count(Job.id))
    items_stmt = select(Job)
    if filters:
        count_stmt = count_stmt.where(*filters)
        items_stmt = items_stmt.where(*filters)

    total = int((await db.execute(count_stmt)).scalar_one())
    items_stmt = items_stmt.order_by(Job.created_at.desc()).offset(offset).limit(limit)
    jobs = (await db.execute(items_stmt)).scalars().all()

    return HistoryResponse(
        items=[JobResponse.from_orm_job(job) for job in jobs],
        total=total,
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
