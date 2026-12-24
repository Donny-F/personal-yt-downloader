from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, Field

from app.services.retries import RETRY_DELAYS, explain_failure


def _ensure_utc_datetime(value: datetime) -> datetime:
    """Attach UTC to naive datetimes (e.g. SQLite reads) and normalize aware ones to UTC."""
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


UtcDatetime = Annotated[datetime, AfterValidator(_ensure_utc_datetime)]

MediaType = Literal["mp3", "mp4"]
Mp3Quality = Literal["96kbps", "128kbps", "256kbps", "320kbps"]
InfoMode = Literal["auto", "video", "playlist"]
JobStatus = Literal["queued", "downloading", "converting", "completed", "failed", "cancelled"]
BatchStatus = Literal["queued", "processing", "completed", "partial_failed", "failed", "cancelled"]
ExpiredReason = Literal["ttl", "size_limit", "file_limit", "missing_file"]

SUPPORTED_MP3_BITRATES: tuple[int, ...] = (96, 128, 256, 320)
SUPPORTED_MP3_QUALITIES: list[Mp3Quality] = ["96kbps", "128kbps", "256kbps", "320kbps"]
DEFAULT_MP4_TARGETS: list[str] = ["2160p", "1440p", "1080p", "720p", "480p", "360p"]


class InfoRequest(BaseModel):
    link: str = Field(..., min_length=5, description="YouTube video or playlist URL")
    mode: InfoMode = Field(
        default="auto",
        description="'auto' uses playlist for /playlist URLs and video for /watch URLs; 'playlist' forces playlist extraction.",
    )
    refresh: bool = Field(default=False, description="Bypass metadata cache and fetch fresh info")


class Mp4QualityOption(BaseModel):
    quality: str
    height: int
    fps: float | None = None
    vcodec: str | None = None
    needs_transcode: bool = False
    filesize_approx: int | None = None


class VideoInfoResponse(BaseModel):
    kind: Literal["video"] = "video"
    video_id: str
    url: str
    title: str
    description: str = ""
    thumbnail: str | None = None
    duration: int | None = None
    channel: str | None = None
    view_count: int | None = None
    upload_date: str | None = None
    available_types: list[MediaType] = Field(default_factory=lambda: ["mp3", "mp4"])
    mp3_qualities: list[Mp3Quality] = Field(default_factory=lambda: list(SUPPORTED_MP3_QUALITIES))
    mp4_qualities: list[Mp4QualityOption] = Field(default_factory=list)
    has_playlist: bool = False
    playlist_id: str | None = None
    cached: bool = False


class PlaylistEntryItem(BaseModel):
    index: int
    video_id: str
    url: str
    title: str
    thumbnail: str | None = None
    duration: int | None = None
    channel: str | None = None
    is_live: bool = False


class PlaylistInfoResponse(BaseModel):
    kind: Literal["playlist"] = "playlist"
    playlist_id: str
    url: str
    title: str
    description: str = ""
    thumbnail: str | None = None
    channel: str | None = None
    entry_count: int
    entries: list[PlaylistEntryItem] = Field(default_factory=list)
    mp3_qualities: list[Mp3Quality] = Field(default_factory=lambda: list(SUPPORTED_MP3_QUALITIES))
    default_mp4_targets: list[str] = Field(default_factory=lambda: list(DEFAULT_MP4_TARGETS))
    cached: bool = False


InfoResponse = VideoInfoResponse | PlaylistInfoResponse


class DownloadOption(BaseModel):
    type: MediaType = Field(..., description="Output media format: mp3 or mp4")
    quality: str = Field(
        ...,
        min_length=1,
        max_length=32,
        description="Desired quality (e.g. '360kbps', '320kbps', '1080p', '720p')",
    )


class DownloadRequest(BaseModel):
    link: str = Field(..., min_length=5, description="YouTube video URL")
    option: DownloadOption
    force_download: bool = Field(default=False, description="Refresh metadata and fetch a fresh file.")


class BatchDownloadRequest(BaseModel):
    link: str = Field(..., min_length=5, description="YouTube playlist URL")
    force_download: bool = Field(
        default=False, description="Refresh playlist info and fetch fresh files for selected videos."
    )
    video_ids: list[str] | None = Field(
        default=None,
        description="Optional subset of playlist video IDs to queue. Omit to queue all entries.",
    )
    option: DownloadOption = Field(description="Default format and quality for selected videos.")
    video_options: dict[str, DownloadOption] = Field(
        default_factory=dict,
        description="Format and quality overrides keyed by selected playlist video ID.",
    )


class JobResponse(BaseModel):
    id: str
    batch_id: str | None = None
    video_id: str
    source_url: str
    title: str
    thumbnail: str | None = None
    channel: str | None = None
    duration: int | None = None
    media_type: MediaType
    requested_quality: str
    matched_quality: str | None = None
    status: JobStatus
    stage: str
    progress: float
    speed_bps: float | None = None
    eta_seconds: int | None = None
    retry_attempt: int | None = None
    retry_at: UtcDatetime | None = None
    retry_limit: int = len(RETRY_DELAYS)
    file_name: str | None = None
    file_size: int | None = None
    download_url: str | None = None
    file_available: bool = False
    cache_hit: bool = False
    error_message: str | None = None
    expired_reason: ExpiredReason | None = None
    expires_at: UtcDatetime | None = None
    created_at: UtcDatetime
    updated_at: UtcDatetime
    completed_at: UtcDatetime | None = None

    @classmethod
    def from_orm_job(cls, job: object) -> JobResponse:
        from app.models import Job

        assert isinstance(job, Job)
        now = datetime.now(UTC)
        expires = _ensure_utc_datetime(job.expires_at) if job.expires_at is not None else None
        file_exists = bool(job.file_path and Path(job.file_path).is_file())
        not_expired = expires is None or expires > now
        file_available = job.status == "completed" and file_exists and not_expired
        download_url = f"/api/v1/jobs/{job.id}/file" if file_available else None
        # Older history entries contain yt-dlp diagnostics rather than display text.
        error_message = job.error_message
        if error_message and error_message.startswith(
            ("Download failed:", "Failed to fetch video info:", "ERROR:")
        ):
            error_message = explain_failure(error_message).message

        expired_reason: ExpiredReason | None = None
        if job.status == "completed" and not file_available:
            stored = job.expired_reason
            if stored in ("ttl", "size_limit", "file_limit", "missing_file"):
                expired_reason = stored  # type: ignore[assignment]
            elif not not_expired:
                expired_reason = "ttl"
            else:
                expired_reason = "missing_file"

        return cls(
            id=job.id,
            batch_id=job.batch_id,
            video_id=job.video_id,
            source_url=job.source_url,
            title=job.title,
            thumbnail=job.thumbnail,
            channel=job.channel,
            duration=job.duration,
            media_type=job.media_type,  # type: ignore[arg-type]
            requested_quality=job.requested_quality,
            matched_quality=job.matched_quality,
            status=job.status,  # type: ignore[arg-type]
            stage=job.stage,
            retry_attempt=job.retry_attempt if job.stage == "retrying" else None,
            retry_at=job.retry_at if job.stage == "retrying" else None,
            progress=round(float(job.progress or 0.0), 1),
            speed_bps=job.speed_bps,
            eta_seconds=job.eta_seconds,
            file_name=job.file_name,
            file_size=job.file_size,
            download_url=download_url,
            file_available=file_available,
            cache_hit=job.cache_hit,
            error_message=error_message,
            expired_reason=expired_reason,
            expires_at=expires,
            created_at=job.created_at,
            updated_at=job.updated_at,
            completed_at=job.completed_at,
        )


class BatchResponse(BaseModel):
    id: str
    playlist_id: str | None = None
    source_url: str
    title: str
    channel: str | None = None
    media_type: MediaType
    requested_quality: str
    has_mixed_options: bool = False
    status: BatchStatus
    total_items: int
    completed_items: int
    failed_items: int
    progress: float
    zip_ready: bool
    zip_download_url: str | None = None
    jobs: list[JobResponse] = Field(default_factory=list)
    created_at: UtcDatetime
    updated_at: UtcDatetime

    @classmethod
    def from_orm_batch(cls, batch: object, jobs: list[object]) -> BatchResponse:
        from app.models import Batch

        assert isinstance(batch, Batch)
        job_responses = [JobResponse.from_orm_job(j) for j in jobs]
        representative = job_responses[0] if job_responses else batch
        total = max(batch.total_items, len(job_responses))
        completed = sum(1 for j in job_responses if j.status == "completed")
        failed = sum(1 for j in job_responses if j.status in ("failed", "cancelled"))
        avg_progress = (
            round(sum(j.progress for j in job_responses) / total, 1) if total > 0 else 0.0
        )
        available_completed = sum(1 for j in job_responses if j.file_available)
        all_terminal = total > 0 and all(
            j.status in ("completed", "failed", "cancelled") for j in job_responses
        )
        zip_ready = all_terminal and available_completed > 0
        zip_url = f"/api/v1/batches/{batch.id}/zip" if zip_ready else None

        return cls(
            id=batch.id,
            playlist_id=batch.playlist_id,
            source_url=batch.source_url,
            title=batch.title,
            channel=batch.channel,
            media_type=representative.media_type,
            requested_quality=representative.requested_quality,
            has_mixed_options=any(
                job.media_type != representative.media_type
                or job.requested_quality != representative.requested_quality
                for job in job_responses
            ),
            status=batch.status,  # type: ignore[arg-type]
            total_items=total,
            completed_items=completed,
            failed_items=failed,
            progress=avg_progress,
            zip_ready=zip_ready,
            zip_download_url=zip_url,
            jobs=job_responses,
            created_at=batch.created_at,
            updated_at=batch.updated_at,
        )


class HistoryBatchSummary(BaseModel):
    id: str
    playlist_id: str | None = None
    source_url: str
    title: str
    channel: str | None = None
    media_type: MediaType
    requested_quality: str
    has_mixed_options: bool = False
    status: BatchStatus
    total_items: int
    completed_items: int
    failed_items: int
    zip_ready: bool
    zip_download_url: str | None = None
    created_at: UtcDatetime

    @classmethod
    def from_orm_batch(cls, batch: object, jobs: list[object]) -> HistoryBatchSummary:
        full = BatchResponse.from_orm_batch(batch, jobs)
        return cls(
            id=full.id,
            playlist_id=full.playlist_id,
            source_url=full.source_url,
            title=full.title,
            channel=full.channel,
            media_type=full.media_type,
            requested_quality=full.requested_quality,
            has_mixed_options=full.has_mixed_options,
            status=full.status,
            total_items=full.total_items,
            completed_items=full.completed_items,
            failed_items=full.failed_items,
            zip_ready=full.zip_ready,
            zip_download_url=full.zip_download_url,
            created_at=full.created_at,
        )


class HistorySingleEntry(BaseModel):
    kind: Literal["single"] = "single"
    job: JobResponse
    created_at: UtcDatetime


class HistoryBatchEntry(BaseModel):
    kind: Literal["batch"] = "batch"
    batch: HistoryBatchSummary
    matched_count: int
    matched_job_ids: list[str]
    jobs: list[JobResponse] = Field(default_factory=list)
    has_more_jobs: bool = False
    created_at: UtcDatetime


HistoryEntry = HistorySingleEntry | HistoryBatchEntry


class HistoryResponse(BaseModel):
    entries: list[HistoryEntry] = Field(default_factory=list)
    items: list[JobResponse] = Field(default_factory=list)
    total: int
    total_jobs: int
    batches: dict[str, HistoryBatchSummary] = Field(default_factory=dict)


class HistoryBulkRequest(BaseModel):
    job_ids: list[Annotated[str, Field(min_length=1, max_length=32)]] = Field(min_length=1)


class HistoryBulkResponse(BaseModel):
    job_ids: list[str]
    undo_window_seconds: int


class HistoryBatchJobsResponse(BaseModel):
    batch: HistoryBatchSummary
    items: list[JobResponse] = Field(default_factory=list)
    total: int
    offset: int
    limit: int
    has_more: bool = False
