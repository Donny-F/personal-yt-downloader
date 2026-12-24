export type MediaType = "mp3" | "mp4";

export type Mp3Quality = "96kbps" | "128kbps" | "256kbps" | "320kbps";

export type InfoMode = "auto" | "video" | "playlist";

export type JobStatus =
  | "queued"
  | "downloading"
  | "converting"
  | "completed"
  | "failed"
  | "cancelled";

export type BatchStatus =
  | "queued"
  | "processing"
  | "completed"
  | "partial_failed"
  | "failed"
  | "cancelled";

export type ExpiredReason = "ttl" | "size_limit" | "file_limit" | "missing_file";

export interface Mp4QualityOption {
  quality: string;
  height: number;
  fps: number | null;
  vcodec: string | null;
  needs_transcode: boolean;
  filesize_approx: number | null;
}

export interface VideoInfoResponse {
  kind: "video";
  video_id: string;
  url: string;
  title: string;
  description: string;
  thumbnail: string | null;
  duration: number | null;
  channel: string | null;
  view_count: number | null;
  upload_date: string | null;
  available_types: MediaType[];
  mp3_qualities: Mp3Quality[];
  mp4_qualities: Mp4QualityOption[];
  has_playlist: boolean;
  playlist_id: string | null;
  cached: boolean;
}

export interface PlaylistEntryItem {
  index: number;
  video_id: string;
  url: string;
  title: string;
  thumbnail: string | null;
  duration: number | null;
  channel: string | null;
  is_live: boolean;
}

export interface PlaylistInfoResponse {
  kind: "playlist";
  playlist_id: string;
  url: string;
  title: string;
  description: string;
  thumbnail: string | null;
  channel: string | null;
  entry_count: number;
  entries: PlaylistEntryItem[];
  mp3_qualities: Mp3Quality[];
  default_mp4_targets: string[];
  cached: boolean;
}

export type InfoResponse = VideoInfoResponse | PlaylistInfoResponse;

export interface DownloadOption {
  type: MediaType;
  quality: string;
}

export interface InfoRequest {
  link: string;
  mode?: InfoMode;
  refresh?: boolean;
}

export interface DownloadRequest {
  link: string;
  option: DownloadOption;
  force_download?: boolean;
}

export interface BatchDownloadRequest {
  link: string;
  force_download?: boolean;
  video_ids?: string[];
  option: DownloadOption;
  video_options?: Record<string, DownloadOption>;
}

export interface JobResponse {
  id: string;
  batch_id: string | null;
  video_id: string;
  source_url: string;
  title: string;
  thumbnail: string | null;
  channel: string | null;
  duration: number | null;
  media_type: MediaType;
  requested_quality: string;
  matched_quality: string | null;
  status: JobStatus;
  stage: string;
  retry_at: string | null;
  retry_attempt: number | null;
  retry_limit: number;
  progress: number;
  speed_bps: number | null;
  eta_seconds: number | null;
  file_name: string | null;
  file_size: number | null;
  download_url: string | null;
  file_available: boolean;
  cache_hit: boolean;
  error_message: string | null;
  expired_reason?: ExpiredReason | null;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface BatchResponse {
  id: string;
  playlist_id: string | null;
  source_url: string;
  title: string;
  channel: string | null;
  media_type: MediaType;
  requested_quality: string;
  has_mixed_options: boolean;
  status: BatchStatus;
  total_items: number;
  completed_items: number;
  failed_items: number;
  progress: number;
  zip_ready: boolean;
  zip_download_url: string | null;
  jobs: JobResponse[];
  created_at: string;
  updated_at: string;
}

export interface HistoryBatchSummary {
  id: string;
  playlist_id: string | null;
  source_url: string;
  title: string;
  channel: string | null;
  media_type: MediaType;
  requested_quality: string;
  has_mixed_options: boolean;
  status: BatchStatus;
  total_items: number;
  completed_items: number;
  failed_items: number;
  zip_ready: boolean;
  zip_download_url: string | null;
  created_at: string;
}

export interface HistorySingleEntry {
  kind: "single";
  job: JobResponse;
  created_at: string;
}

export interface HistoryBatchEntry {
  kind: "batch";
  batch: HistoryBatchSummary;
  matched_count: number;
  matched_job_ids: string[];
  jobs: JobResponse[];
  has_more_jobs: boolean;
  created_at: string;
}

export type HistoryEntry = HistorySingleEntry | HistoryBatchEntry;

export interface HistoryResponse {
  entries: HistoryEntry[];
  items: JobResponse[];
  total: number;
  total_jobs: number;
  batches?: Record<string, HistoryBatchSummary>;
}

export interface HistoryBatchJobsResponse {
  batch: HistoryBatchSummary;
  items: JobResponse[];
  total: number;
  offset: number;
  limit: number;
  has_more: boolean;
}

export const HISTORY_PAGE_SIZE_OPTIONS = [10, 15, 25, 50, 100] as const;

export type HistoryPageSize = (typeof HISTORY_PAGE_SIZE_OPTIONS)[number];

export const MP3_QUALITIES: Mp3Quality[] = [
  "96kbps",
  "128kbps",
  "256kbps",
  "320kbps",
];

export const BATCH_MP4_TARGETS = [
  "2160p",
  "1440p",
  "1080p",
  "720p",
  "480p",
  "360p",
] as const;

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) {
    return "--:--";
  }
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) {
    return "—";
  }
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 10 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

export function formatSpeed(bps: number | null | undefined): string {
  if (bps == null || !Number.isFinite(bps) || bps <= 0) {
    return "";
  }
  return `${formatBytes(bps)}/s`;
}
