import type {
  BatchDownloadRequest,
  BatchResponse,
  BatchStatus,
  DownloadRequest,
  HistoryBatchJobsResponse,
  HistoryResponse,
  InfoRequest,
  InfoResponse,
  JobResponse,
  JobStatus,
} from "@yt-downloader/shared";

const RAW_PUBLIC_API_URL = process.env.NEXT_PUBLIC_API_URL;
const IS_SAME_ORIGIN_MODE =
  RAW_PUBLIC_API_URL === "same-origin" ||
  process.env.NEXT_PUBLIC_STATIC_EXPORT === "1";

export const API_BASE = IS_SAME_ORIGIN_MODE
  ? ""
  : (RAW_PUBLIC_API_URL || "http://localhost:8000").replace(/\/$/, "");

export function getApiBase(): string {
  if (IS_SAME_ORIGIN_MODE) {
    return "";
  }
  if (typeof window === "undefined") {
    return API_BASE;
  }
  try {
    const configured = new URL(API_BASE);
    const isLocalConfig =
      configured.hostname === "localhost" ||
      configured.hostname === "127.0.0.1";
    const pageHost = window.location.hostname;
    const isLocalPage = pageHost === "localhost" || pageHost === "127.0.0.1";
    if (isLocalConfig && !isLocalPage && pageHost) {
      const port = configured.port ? `:${configured.port}` : "";
      return `${configured.protocol}//${pageHost}${port}`;
    }
  } catch {
    // Fall back to configured API_BASE
  }
  return API_BASE;
}

export interface HealthResponse {
  status: string;
  ffmpeg: boolean;
  yt_dlp_version?: string;
  yt_dlp_latest_version?: string | null;
  yt_dlp_update_available?: boolean;
  lan_ip?: string | null;
  web_port?: number;
  cleanup_interval_seconds?: number;
  next_cleanup_at?: string | null;
}

export interface HistoryQueryParams {
  limit?: number;
  offset?: number;
  batch_preview_limit?: number;
  status?: string;
  media_type?: string;
  q?: string;
  created_after?: string;
  created_before?: string;
}

export interface HistoryBatchJobsQueryParams {
  limit?: number;
  offset?: number;
  status?: string;
  media_type?: string;
  q?: string;
  created_after?: string;
  created_before?: string;
}

const TERMINAL_JOB_STATUSES = new Set<JobStatus>([
  "completed",
  "failed",
  "cancelled",
]);

const TERMINAL_BATCH_STATUSES = new Set<BatchStatus>([
  "completed",
  "partial_failed",
  "failed",
  "cancelled",
]);

export function isTerminalJobStatus(status: JobStatus): boolean {
  return TERMINAL_JOB_STATUSES.has(status);
}

export function isTerminalBatchStatus(status: BatchStatus): boolean {
  return TERMINAL_BATCH_STATUSES.has(status);
}

export class ApiError extends Error {
  readonly status: number;
  readonly detail: unknown;

  constructor(message: string, status: number, detail?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
  }
}

function extractFastApiErrorMessage(
  payload: unknown,
  fallbackStatusText: string,
  status: number,
): string {
  if (payload && typeof payload === "object" && "detail" in payload) {
    const detail = (payload as { detail: unknown }).detail;
    if (typeof detail === "string" && detail.trim()) {
      return detail.trim();
    }
    if (Array.isArray(detail) && detail.length > 0) {
      const messages = detail
        .map((item) => {
          if (typeof item === "string") return item;
          if (item && typeof item === "object" && "msg" in item) {
            const msg = String((item as { msg: unknown }).msg);
            const loc = Array.isArray((item as { loc?: unknown[] }).loc)
              ? (item as { loc: unknown[] }).loc
                  .filter((segment) => segment !== "body")
                  .join(".")
              : "";
            return loc ? `${loc}: ${msg}` : msg;
          }
          return null;
        })
        .filter((msg): msg is string => Boolean(msg));
      if (messages.length > 0) {
        return messages.join("; ");
      }
    }
    if (detail && typeof detail === "object" && "message" in detail) {
      const message = String((detail as { message: unknown }).message).trim();
      if (message) return message;
    }
  }
  if (fallbackStatusText) {
    return `${fallbackStatusText} (HTTP ${status})`;
  }
  return `Request failed with status ${status}`;
}

async function apiRequest<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const apiBase = getApiBase();
  const url = `${apiBase}${path}`;
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers,
      cache: "no-store",
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    const displayBase =
      apiBase || (typeof window !== "undefined" ? window.location.origin : "");
    throw new ApiError(
      `Cannot reach the API server${displayBase ? ` at ${displayBase}` : ""}. Make sure the FastAPI backend is running.`,
      0,
      error,
    );
  }

  const contentType = response.headers.get("content-type") ?? "";
  let payload: unknown = null;
  if (contentType.includes("application/json")) {
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
  } else {
    const text = await response.text().catch(() => "");
    payload = text || null;
  }

  if (!response.ok) {
    const message =
      typeof payload === "string" && payload.trim()
        ? payload.trim()
        : extractFastApiErrorMessage(
            payload,
            response.statusText,
            response.status,
          );
    throw new ApiError(message, response.status, payload);
  }

  return payload as T;
}

export async function checkHealth(): Promise<HealthResponse> {
  return apiRequest<HealthResponse>("/health", { method: "GET" });
}

export async function fetchMediaInfo(
  req: InfoRequest,
  signal?: AbortSignal,
): Promise<InfoResponse> {
  return apiRequest<InfoResponse>("/api/v1/info", {
    method: "POST",
    body: JSON.stringify(req),
    signal,
  });
}

export async function createDownload(
  req: DownloadRequest,
): Promise<JobResponse> {
  return apiRequest<JobResponse>("/api/v1/downloads", {
    method: "POST",
    body: JSON.stringify(req),
  });
}

export async function getJob(jobId: string): Promise<JobResponse> {
  return apiRequest<JobResponse>(`/api/v1/jobs/${encodeURIComponent(jobId)}`, {
    method: "GET",
  });
}

export async function cancelJob(jobId: string): Promise<JobResponse> {
  return apiRequest<JobResponse>(
    `/api/v1/jobs/${encodeURIComponent(jobId)}/cancel`,
    {
      method: "POST",
    },
  );
}

export async function retryJob(jobId: string): Promise<JobResponse> {
  return apiRequest<JobResponse>(
    `/api/v1/jobs/${encodeURIComponent(jobId)}/retry`,
    {
      method: "POST",
    },
  );
}

export function subscribeJobEvents(
  jobId: string,
  onJob: (job: JobResponse) => void,
  onError?: (permanentlyClosed: boolean) => void,
): () => void {
  if (typeof window === "undefined" || typeof EventSource === "undefined") {
    return () => {};
  }

  const url = `${getApiBase()}/api/v1/jobs/${encodeURIComponent(jobId)}/events`;
  const source = new EventSource(url);
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    source.close();
  };

  const handleJobEvent = (event: MessageEvent<string>) => {
    if (closed) return;
    try {
      const job = JSON.parse(event.data) as JobResponse;
      onJob(job);
      if (isTerminalJobStatus(job.status)) {
        cleanup();
      }
    } catch {
      // Ignore malformed heartbeat/comment frames
    }
  };

  source.addEventListener("job", handleJobEvent as EventListener);
  source.onerror = () => {
    if (closed) return;
    const permanentlyClosed = source.readyState === EventSource.CLOSED;
    if (permanentlyClosed) {
      cleanup();
    }
    onError?.(permanentlyClosed);
  };

  return cleanup;
}

export async function createBatch(
  req: BatchDownloadRequest,
): Promise<BatchResponse> {
  return apiRequest<BatchResponse>("/api/v1/batches", {
    method: "POST",
    body: JSON.stringify(req),
  });
}

export async function getBatches(): Promise<BatchResponse[]> {
  return apiRequest<BatchResponse[]>("/api/v1/batches", { method: "GET" });
}

export async function getBatch(batchId: string): Promise<BatchResponse> {
  return apiRequest<BatchResponse>(
    `/api/v1/batches/${encodeURIComponent(batchId)}`,
    {
      method: "GET",
    },
  );
}

export async function cancelBatch(batchId: string): Promise<BatchResponse> {
  return apiRequest<BatchResponse>(
    `/api/v1/batches/${encodeURIComponent(batchId)}/cancel`,
    {
      method: "POST",
    },
  );
}

export async function retryFailedBatchJobs(
  batchId: string,
): Promise<BatchResponse> {
  return apiRequest<BatchResponse>(
    `/api/v1/batches/${encodeURIComponent(batchId)}/retry-failed`,
    {
      method: "POST",
    },
  );
}

export function subscribeBatchEvents(
  batchId: string,
  onBatch: (batch: BatchResponse) => void,
  onError?: (permanentlyClosed: boolean) => void,
): () => void {
  if (typeof window === "undefined" || typeof EventSource === "undefined") {
    return () => {};
  }

  const url = `${getApiBase()}/api/v1/batches/${encodeURIComponent(batchId)}/events`;
  const source = new EventSource(url);
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    source.close();
  };

  const handleBatchEvent = (event: MessageEvent<string>) => {
    if (closed) return;
    try {
      const batch = JSON.parse(event.data) as BatchResponse;
      onBatch(batch);
      const allItemsTerminal =
        batch.jobs.length > 0 &&
        batch.jobs.every((item) => isTerminalJobStatus(item.status));
      if (isTerminalBatchStatus(batch.status) && allItemsTerminal) {
        cleanup();
      }
    } catch {
      // Ignore malformed heartbeat/comment frames
    }
  };

  source.addEventListener("batch", handleBatchEvent as EventListener);
  source.onerror = () => {
    if (closed) return;
    const permanentlyClosed = source.readyState === EventSource.CLOSED;
    if (permanentlyClosed) {
      cleanup();
    }
    onError?.(permanentlyClosed);
  };

  return cleanup;
}

function buildHistorySearchParams(
  params?: HistoryQueryParams,
): URLSearchParams {
  const search = new URLSearchParams();
  if (params?.limit != null) search.set("limit", String(params.limit));
  if (params?.offset != null) search.set("offset", String(params.offset));
  if (params?.batch_preview_limit != null) {
    search.set("batch_preview_limit", String(params.batch_preview_limit));
  }
  if (params?.status && params.status !== "all") {
    search.set("status", params.status);
  }
  if (params?.media_type && params.media_type !== "all") {
    search.set("media_type", params.media_type);
  }
  if (params?.q && params.q.trim()) {
    search.set("q", params.q.trim());
  }
  if (params?.created_after) {
    search.set("created_after", params.created_after);
  }
  if (params?.created_before) {
    search.set("created_before", params.created_before);
  }
  return search;
}

export async function getHistory(
  params?: HistoryQueryParams,
): Promise<HistoryResponse> {
  const qs = buildHistorySearchParams(params).toString();
  return apiRequest<HistoryResponse>(`/api/v1/history${qs ? `?${qs}` : ""}`, {
    method: "GET",
  });
}

export async function getHistoryBatchJobs(
  batchId: string,
  params?: HistoryBatchJobsQueryParams,
): Promise<HistoryBatchJobsResponse> {
  const qs = buildHistorySearchParams(params).toString();
  return apiRequest<HistoryBatchJobsResponse>(
    `/api/v1/history/batches/${encodeURIComponent(batchId)}/jobs${qs ? `?${qs}` : ""}`,
    {
      method: "GET",
    },
  );
}

export const HISTORY_UNDO_WINDOW_MS = 15_000;

export interface DeleteHistoryItemResponse {
  deleted: boolean;
  id: string;
  undo_window_seconds?: number;
}

export async function deleteHistoryItem(
  jobId: string,
): Promise<DeleteHistoryItemResponse> {
  return apiRequest<DeleteHistoryItemResponse>(
    `/api/v1/history/${encodeURIComponent(jobId)}`,
    {
      method: "DELETE",
    },
  );
}

export async function restoreHistoryItem(
  jobId: string,
): Promise<{ restored: boolean; id: string }> {
  return apiRequest<{ restored: boolean; id: string }>(
    `/api/v1/history/${encodeURIComponent(jobId)}/restore`,
    {
      method: "POST",
    },
  );
}

export function resolveFileUrl(path: string | null): string | null {
  if (!path) return null;
  if (/^https?:\/\//i.test(path)) {
    return path;
  }
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return `${getApiBase()}${normalized}`;
}

export function triggerBrowserDownload(
  href: string,
  _filename?: string | null,
): void {
  if (typeof document === "undefined") return;
  void _filename;
  // Trigger cross-origin attachment downloads inside an isolated hidden iframe
  // instead of a top-level <a> navigation so browsers do not abort active SSE streams.
  const iframe = document.createElement("iframe");
  iframe.style.display = "none";
  iframe.tabIndex = -1;
  iframe.setAttribute("aria-hidden", "true");
  iframe.src = href;
  document.body.appendChild(iframe);
  window.setTimeout(() => {
    iframe.remove();
  }, 60_000);
}
