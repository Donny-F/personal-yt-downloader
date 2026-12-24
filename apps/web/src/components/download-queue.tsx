"use client";

import * as React from "react";
import {
  AlertCircle,
  Archive,
  ArrowDownToLine,
  Ban,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  Clock,
  Download,
  Film,
  Info,
  Layers,
  ListVideo,
  Loader2,
  Music,
  RotateCcw,
  TimerOff,
  Video,
  X,
  Zap,
} from "lucide-react";
import {
  formatBytes,
  formatSpeed,
  type BatchResponse,
  type BatchStatus,
  type JobResponse,
  type JobStatus,
} from "@yt-downloader/shared";
import { isTerminalBatchStatus, isTerminalJobStatus, resolveFileUrl } from "@/lib/api";
import {
  formatEta,
  formatExpiredReason,
  formatQualityDisplay,
  formatRemainingTtl,
  formatStageLabel,
  parseIsoTimestampMs,
  resolveYouTubePlaylistUrl,
  resolveYouTubeVideoUrl,
} from "@/lib/format";
import { useNow } from "@/lib/hooks";
import { InfoTooltip } from "@/components/info-tooltip";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

interface DownloadQueueProps {
  jobs: JobResponse[];
  batches: BatchResponse[];
  busyJobIds: Set<string>;
  busyBatchIds: Set<string>;
  downloadedJobAt: Map<string, number>;
  downloadedBatchAt: Map<string, number>;
  batchDownloadedTrackIds: Map<string, Set<string>>;
  isInitialLoading: boolean;
  autoDownload: boolean;
  onAutoDownloadChange: (enabled: boolean) => void;
  onCancelJob: (jobId: string) => void;
  onRetryJob: (jobId: string) => void;
  onCancelBatch: (batchId: string) => void;
  onRetryFailedBatch: (batchId: string) => void;
  onDownloadJob: (job: JobResponse, batchId?: string | null) => void;
  onDownloadBatchZip: (batch: BatchResponse) => void;
  onRedownload: (jobs: JobResponse[], playlistUrl?: string) => void;
  onDismissJob: (jobId: string) => void;
  onDismissBatch: (batchId: string) => void;
  onClearFinished: () => void;
}

function clampProgress(value: number | null | undefined): number {
  if (value == null || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

export function JobStatusBadge({ status }: { status: JobStatus }) {
  switch (status) {
    case "queued":
      return (
        <Badge variant="secondary" className="gap-1">
          <Clock aria-hidden="true" className="size-3" />
          Queued
        </Badge>
      );
    case "downloading":
      return (
        <Badge
          variant="outline"
          className="gap-1 border-status-info/40 bg-status-info/10 text-status-info"
        >
          <ArrowDownToLine aria-hidden="true" className="size-3" />
          Downloading
        </Badge>
      );
    case "converting":
      return (
        <Badge
          variant="outline"
          className="gap-1 border-status-warning/40 bg-status-warning/10 text-status-warning"
        >
          <Loader2 aria-hidden="true" className="size-3 animate-spin" />
          Converting
        </Badge>
      );
    case "completed":
      return (
        <Badge
          variant="outline"
          className="gap-1 border-status-success/40 bg-status-success/10 text-status-success"
        >
          <CheckCircle2 aria-hidden="true" className="size-3" />
          Completed
        </Badge>
      );
    case "failed":
      return (
        <Badge variant="destructive" className="gap-1">
          <AlertCircle aria-hidden="true" className="size-3" />
          Failed
        </Badge>
      );
    case "cancelled":
      return (
        <Badge variant="secondary" className="gap-1 text-muted-foreground">
          <Ban aria-hidden="true" className="size-3" />
          Cancelled
        </Badge>
      );
  }
}

function BatchStatusBadge({ status }: { status: BatchStatus }) {
  switch (status) {
    case "queued":
      return (
        <Badge variant="secondary" className="gap-1">
          <Clock aria-hidden="true" className="size-3" />
          Queued
        </Badge>
      );
    case "processing":
      return (
        <Badge
          variant="outline"
          className="gap-1 border-status-info/40 bg-status-info/10 text-status-info"
        >
          <Loader2 aria-hidden="true" className="size-3 animate-spin" />
          Processing
        </Badge>
      );
    case "completed":
      return (
        <Badge
          variant="outline"
          className="gap-1 border-status-success/40 bg-status-success/10 text-status-success"
        >
          <CheckCircle2 aria-hidden="true" className="size-3" />
          Completed
        </Badge>
      );
    case "partial_failed":
      return (
        <Badge
          variant="outline"
          className="gap-1 border-status-warning/40 bg-status-warning/10 text-status-warning"
        >
          <AlertCircle aria-hidden="true" className="size-3" />
          Partial
        </Badge>
      );
    case "failed":
      return (
        <Badge variant="destructive" className="gap-1">
          <AlertCircle aria-hidden="true" className="size-3" />
          Failed
        </Badge>
      );
    case "cancelled":
      return (
        <Badge variant="secondary" className="gap-1 text-muted-foreground">
          <Ban aria-hidden="true" className="size-3" />
          Cancelled
        </Badge>
      );
  }
}

function RetryCountdown({
  deadline,
  attempt,
  limit,
}: {
  deadline: number;
  attempt: number;
  limit: number;
}) {
  const [now, setNow] = React.useState(Date.now);
  const seconds = Math.ceil((deadline - now) / 1000);

  React.useEffect(() => {
    const remaining = deadline - now;
    if (remaining <= 0) return;
    const nextTick = now + (remaining % 1000 || 1000);
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.max(1, nextTick - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [deadline, now]);

  return (
    <span role="timer" className="tabular-nums">
      {seconds > 0 ? `Retrying in ${seconds}s` : "Waiting for a download slot"}{" "}
      ({attempt}/{limit})
    </span>
  );
}

function JobRow({
  job,
  nowMs,
  isBusy,
  isDownloaded = false,
  compact = false,
  onCancel,
  onRetry,
  onDownload,
  onRedownload,
  onDismiss,
}: {
  job: JobResponse;
  nowMs: number | null;
  isBusy: boolean;
  isDownloaded?: boolean;
  compact?: boolean;
  onCancel: (jobId: string) => void;
  onRetry: (jobId: string) => void;
  onDownload: () => void;
  onRedownload: DownloadQueueProps["onRedownload"];
  onDismiss?: () => void;
}) {
  const progress = clampProgress(job.progress);
  const quality = formatQualityDisplay(
    job.requested_quality,
    job.matched_quality,
  );
  const downloadHref = resolveFileUrl(job.download_url);
  const youtubeHref = resolveYouTubeVideoUrl(job.source_url, job.video_id);
  const ttl =
    nowMs != null ? formatRemainingTtl(job.expires_at, nowMs) : null;
  const isExpiredCompleted =
    job.status === "completed" &&
    (!job.file_available || Boolean(ttl?.expired));
  const canDownload =
    job.file_available && Boolean(downloadHref) && !isExpiredCompleted;
  const canRequeue =
    isExpiredCompleted ||
    job.status === "failed" ||
    job.status === "cancelled";
  const isActive = !isTerminalJobStatus(job.status);
  const speedText = formatSpeed(job.speed_bps);
  const etaText = formatEta(job.eta_seconds);
  const expiredReasonText = isExpiredCompleted
    ? formatExpiredReason(job.expired_reason, Boolean(ttl?.expired))
    : null;
  const retryDeadline =
    job.status === "queued" && job.stage === "retrying"
      ? parseIsoTimestampMs(job.retry_at)
      : null;
  const stageText =
    retryDeadline != null && job.retry_attempt != null ? (
      <RetryCountdown
        key={retryDeadline}
        deadline={retryDeadline}
        attempt={job.retry_attempt}
        limit={job.retry_limit}
      />
    ) : (
      expiredReasonText ?? formatStageLabel(job.stage, job.status)
    );

  return (
    <div
      className={`flex flex-col gap-3 ${
        compact ? "px-3 py-2.5" : "p-4"
      }`}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          {youtubeHref ? (
            <a
              href={youtubeHref}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`Open ${job.title} on YouTube`}
              title="Open on YouTube"
              className={`group/thumb relative block shrink-0 overflow-hidden rounded bg-muted ring-1 ring-border transition hover:ring-primary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                compact ? "h-9 w-16" : "h-12 w-20"
              }`}
            >
              {job.thumbnail ? (
                <img
                  src={job.thumbnail}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  className="size-full object-cover transition-transform duration-150 group-hover/thumb:scale-105"
                />
              ) : (
                <div className="flex size-full items-center justify-center text-muted-foreground transition-colors group-hover/thumb:text-foreground">
                  {job.media_type === "mp3" ? (
                    <Music aria-hidden="true" className="size-4" />
                  ) : (
                    <Film aria-hidden="true" className="size-4" />
                  )}
                </div>
              )}
            </a>
          ) : (
            <div
              className={`relative shrink-0 overflow-hidden rounded bg-muted ring-1 ring-border ${
                compact ? "h-9 w-16" : "h-12 w-20"
              }`}
            >
              {job.thumbnail ? (
                <img
                  src={job.thumbnail}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  className="size-full object-cover"
                />
              ) : (
                <div className="flex size-full items-center justify-center text-muted-foreground">
                  {job.media_type === "mp3" ? (
                    <Music aria-hidden="true" className="size-4" />
                  ) : (
                    <Film aria-hidden="true" className="size-4" />
                  )}
                </div>
              )}
            </div>
          )}

          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex min-w-0 items-center gap-1.5">
              {youtubeHref ? (
                <a
                  href={youtubeHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={job.title}
                  className={`truncate rounded-xs font-medium text-foreground underline-offset-2 transition-colors hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    compact ? "text-xs sm:text-sm" : "text-sm"
                  }`}
                >
                  {job.title}
                </a>
              ) : (
                <p
                  className={`truncate font-medium text-foreground ${
                    compact ? "text-xs sm:text-sm" : "text-sm"
                  }`}
                  title={job.title}
                >
                  {job.title}
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <Badge
                variant="outline"
                className="h-5 gap-1 font-mono text-[10px] uppercase"
              >
                {job.media_type === "mp3" ? (
                  <Music aria-hidden="true" className="size-2.5" />
                ) : (
                  <Video aria-hidden="true" className="size-2.5" />
                )}
                {job.media_type}
              </Badge>

              {quality.remapped ? (
                <InfoTooltip
                  side="top"
                  content={`Requested ${job.requested_quality}, matched closest native ${job.matched_quality} without upscaling.`}
                >
                  <button
                    type="button"
                    aria-label="Matched video quality details"
                    className="inline-flex cursor-pointer rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Badge
                      variant="secondary"
                      className="h-5 font-mono text-[10px] tabular-nums transition-colors hover:bg-secondary/80"
                    >
                      {quality.label}
                    </Badge>
                  </button>
                </InfoTooltip>
              ) : (
                <Badge
                  variant="secondary"
                  className="h-5 font-mono text-[10px] tabular-nums"
                >
                  {quality.label}
                </Badge>
              )}

              {job.cache_hit ? (
                <Badge
                  variant="outline"
                  className="h-5 gap-1 border-status-success/40 bg-status-success/10 text-[10px] text-status-success"
                >
                  <Zap aria-hidden="true" className="size-2.5" />
                  Cache hit
                </Badge>
              ) : null}

              {isExpiredCompleted ? (
                <InfoTooltip side="top" content={expiredReasonText}>
                  <button
                    type="button"
                    aria-label="Expired status details"
                    className="inline-flex cursor-pointer rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Badge
                      variant="secondary"
                      className="gap-1 text-muted-foreground transition-colors hover:bg-secondary/80"
                    >
                      <TimerOff aria-hidden="true" className="size-3" />
                      Expired
                    </Badge>
                  </button>
                </InfoTooltip>
              ) : (
                <JobStatusBadge status={job.status} />
              )}

              {isDownloaded ? (
                <InfoTooltip
                  side="top"
                  content={
                    compact
                      ? "Downloaded on this device."
                      : "Downloaded. Clears automatically on refresh or after 2 minutes."
                  }
                >
                  <button
                    type="button"
                    aria-label="Download status details"
                    className="inline-flex cursor-pointer rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Badge
                      variant="secondary"
                      className="h-5 gap-1 text-[10px] text-muted-foreground transition-colors hover:bg-secondary/80"
                    >
                      <Check aria-hidden="true" className="size-2.5" />
                      Downloaded
                    </Badge>
                  </button>
                </InfoTooltip>
              ) : null}

              {job.channel && !compact ? (
                <span className="truncate text-xs text-muted-foreground">
                  {job.channel}
                </span>
              ) : null}
            </div>
          </div>
        </div>

        {/* Row action controls */}
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5 self-end sm:self-center">
          {job.status === "completed" ? (
            <Button
              type="button"
              variant="outline"
              size={compact ? "xs" : "sm"}
              disabled={isBusy}
              onClick={() => onRedownload([job])}
              aria-label={`Re-download ${job.title}`}
              className="gap-1.5"
            >
              <RotateCcw aria-hidden="true" className="size-3.5" />
              Re-download
            </Button>
          ) : null}
          {canDownload ? (
            <Button
              type="button"
              variant={isDownloaded ? "outline" : "default"}
              size={compact ? "xs" : "sm"}
              disabled={isBusy}
              onClick={onDownload}
              aria-label={`${isDownloaded ? "Download again" : "Download"} ${job.title}`}
              className="gap-1.5"
            >
              {isBusy ? (
                <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
              ) : isDownloaded ? (
                <Check aria-hidden="true" className="size-3.5" />
              ) : (
                <Download aria-hidden="true" className="size-3.5" />
              )}
              {isDownloaded ? "Downloaded" : "Download"}
            </Button>
          ) : null}

          {isActive ? (
            <Button
              type="button"
              variant="outline"
              size={compact ? "xs" : "sm"}
              disabled={isBusy}
              onClick={() => onCancel(job.id)}
              aria-label={`Cancel ${job.title}`}
              className="gap-1"
            >
              {isBusy ? (
                <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
              ) : (
                <X aria-hidden="true" className="size-3.5" />
              )}
              Cancel
            </Button>
          ) : null}

          {canRequeue ? (
            <Button
              type="button"
              variant="outline"
              size={compact ? "xs" : "sm"}
              disabled={isBusy}
              onClick={() => onRetry(job.id)}
              aria-label={`${isExpiredCompleted ? "Re-queue" : "Retry"} ${job.title}`}
              className="gap-1"
            >
              {isBusy ? (
                <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
              ) : (
                <RotateCcw aria-hidden="true" className="size-3.5" />
              )}
              {isExpiredCompleted ? "Re-queue" : "Retry"}
            </Button>
          ) : null}

          {!isActive && !compact && onDismiss ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={onDismiss}
                  aria-label={`Dismiss ${job.title} from queue`}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <X aria-hidden="true" className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">
                Dismiss from queue (stays in history)
              </TooltipContent>
            </Tooltip>
          ) : null}
        </div>
      </div>

      {/* Live progress & telemetry */}
      <div className="space-y-1.5">
        <Progress
          value={job.status === "completed" ? 100 : progress}
          aria-label={`${job.title} progress: ${Math.round(
            job.status === "completed" ? 100 : progress,
          )}%`}
          className="h-1.5"
        />

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="truncate">{stageText}</span>
          <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] tabular-nums">
            {isActive && speedText ? <span>{speedText}</span> : null}
            {isActive && etaText ? <span>ETA {etaText}</span> : null}
            {job.file_size ? <span>{formatBytes(job.file_size)}</span> : null}
            <span className="font-medium text-foreground">
              {Math.round(job.status === "completed" ? 100 : progress)}%
            </span>
          </div>
        </div>

        {(job.status === "failed" || retryDeadline != null) && job.error_message ? (
          <p
            role={job.status === "failed" ? "alert" : "status"}
            className={`flex items-start gap-1.5 text-xs ${
              job.status === "failed" ? "text-destructive" : "text-muted-foreground"
            }`}
          >
            <AlertCircle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <span>{job.error_message}</span>
          </p>
        ) : null}
      </div>
    </div>
  );
}

function BatchCard({
  batch,
  nowMs,
  busyJobIds,
  isBatchBusy,
  isDownloaded,
  downloadedTrackIds,
  onCancelJob,
  onRetryJob,
  onCancelBatch,
  onRetryFailedBatch,
  onDownloadJob,
  onDownloadBatchZip,
  onRedownload,
  onDismissBatch,
}: {
  batch: BatchResponse;
  nowMs: number | null;
  busyJobIds: Set<string>;
  isBatchBusy: boolean;
  isDownloaded: boolean;
  downloadedTrackIds: Set<string>;
  onCancelJob: (jobId: string) => void;
  onRetryJob: (jobId: string) => void;
  onCancelBatch: () => void;
  onRetryFailedBatch: () => void;
  onDownloadJob: (job: JobResponse) => void;
  onDownloadBatchZip: () => void;
  onRedownload: DownloadQueueProps["onRedownload"];
  onDismissBatch: () => void;
}) {
  const [open, setOpen] = React.useState(
    () => !isTerminalBatchStatus(batch.status),
  );
  const progress = clampProgress(batch.progress);
  const zipHref = resolveFileUrl(batch.zip_download_url);
  const playlistHref = resolveYouTubePlaylistUrl(
    batch.source_url,
    batch.playlist_id,
  );
  const activeTrackCount = batch.jobs.filter(
    (job) => !isTerminalJobStatus(job.status),
  ).length;
  const retryableTrackCount = batch.jobs.filter(
    (job) => job.status === "failed" || job.status === "cancelled",
  ).length;
  const isBatchFinished =
    isTerminalBatchStatus(batch.status) && activeTrackCount === 0;
  const availableTrackCount = batch.jobs.filter((job) => {
    if (job.status !== "completed" || !job.file_available) return false;
    const ttl =
      nowMs != null ? formatRemainingTtl(job.expires_at, nowMs) : null;
    return !ttl?.expired;
  }).length;
  const expiredTrackCount = Math.max(
    0,
    batch.completed_items - availableTrackCount,
  );
  const effectiveZipReady =
    batch.zip_ready && Boolean(zipHref) && availableTrackCount > 0;

  return (
    <Card>
      <CardHeader className="gap-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline" className="gap-1">
                <ListVideo aria-hidden="true" className="size-3" />
                Batch
              </Badge>
              {batch.has_mixed_options ? (
                <Badge variant="outline">Mixed settings</Badge>
              ) : (
                <>
                  <Badge variant="outline" className="font-mono text-[10px] uppercase">
                    {batch.media_type}
                  </Badge>
                  <Badge variant="secondary" className="font-mono text-[10px] tabular-nums">
                    {batch.requested_quality}
                  </Badge>
                </>
              )}
              <BatchStatusBadge status={batch.status} />
              {isDownloaded ? (
                <InfoTooltip
                  side="top"
                  content="Downloaded. Clears automatically on refresh or after 2 minutes."
                >
                  <button
                    type="button"
                    aria-label="Batch download status details"
                    className="inline-flex cursor-pointer rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Badge
                      variant="secondary"
                      className="gap-1 text-[10px] text-muted-foreground transition-colors hover:bg-secondary/80"
                    >
                      <Check aria-hidden="true" className="size-2.5" />
                      Downloaded
                    </Badge>
                  </button>
                </InfoTooltip>
              ) : null}
            </div>

            <CardTitle className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-sm font-semibold sm:text-base">
              {playlistHref ? (
                <a
                  href={playlistHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={batch.title}
                  className="truncate rounded-xs underline-offset-2 transition-colors hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {batch.title}
                </a>
              ) : (
                <span className="truncate" title={batch.title}>
                  {batch.title}
                </span>
              )}
              {batch.channel ? (
                <span className="truncate text-xs font-normal text-muted-foreground">
                  by {batch.channel}
                </span>
              ) : null}
            </CardTitle>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs text-muted-foreground tabular-nums">
              <span>
                {batch.completed_items} / {batch.total_items} completed
              </span>
              {isBatchFinished && expiredTrackCount > 0 ? (
                <span>{expiredTrackCount} expired</span>
              ) : null}
              {batch.failed_items > 0 ? (
                <span className="text-destructive">
                  {batch.failed_items} failed
                </span>
              ) : null}
              <span className="font-medium text-foreground">
                {Math.round(progress)}%
              </span>
            </div>
          </div>

          <div className="flex flex-wrap shrink-0 items-center justify-end gap-1.5">
            {activeTrackCount > 0 ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isBatchBusy}
                onClick={onCancelBatch}
                aria-label={`Cancel all active tracks in ${batch.title}`}
                className="gap-1.5"
              >
                {isBatchBusy ? (
                  <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
                ) : (
                  <Ban aria-hidden="true" className="size-3.5" />
                )}
                Cancel all
              </Button>
            ) : null}

            {retryableTrackCount > 0 ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isBatchBusy}
                onClick={onRetryFailedBatch}
                aria-label={`Retry ${retryableTrackCount} failed or cancelled ${
                  retryableTrackCount === 1 ? "track" : "tracks"
                } in ${batch.title}`}
                className="gap-1.5"
              >
                {isBatchBusy ? (
                  <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
                ) : (
                  <RotateCcw aria-hidden="true" className="size-3.5" />
                )}
                {retryableTrackCount > 1
                  ? `Retry failed (${retryableTrackCount})`
                  : "Retry failed"}
              </Button>
            ) : null}

            {batch.status === "completed" && batch.jobs.length > 0 && playlistHref ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isBatchBusy}
                onClick={() => onRedownload(batch.jobs, playlistHref)}
                aria-label={`Re-download playlist ${batch.title}`}
                className="gap-1.5"
              >
                <RotateCcw aria-hidden="true" className="size-3.5" />
                Re-download
              </Button>
            ) : null}

            {effectiveZipReady ? (
              <Button
                type="button"
                variant={isDownloaded ? "outline" : "default"}
                size="sm"
                disabled={isBatchBusy}
                onClick={onDownloadBatchZip}
                aria-label={`${isDownloaded ? "Download ZIP again for" : "Download all tracks in"} ${batch.title}`}
                className="gap-1.5"
              >
                {isBatchBusy ? (
                  <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
                ) : isDownloaded ? (
                  <Check aria-hidden="true" className="size-3.5" />
                ) : (
                  <Archive aria-hidden="true" className="size-3.5" />
                )}
                <span className="sm:hidden">{isDownloaded ? "Saved" : "ZIP"}</span>
                <span className="hidden sm:inline">
                  {isDownloaded ? "ZIP Downloaded" : "Download All as ZIP"}
                </span>
              </Button>
            ) : (
              <InfoTooltip
                side="top"
                content={
                  batch.status === "failed" || batch.status === "cancelled"
                    ? "ZIP archive is unavailable because no tracks completed."
                    : isBatchFinished && batch.completed_items > 0
                      ? "Cached files have expired. Re-queue tracks below to download again."
                      : "ZIP bundle will unlock automatically once all tracks finish."
                }
              >
                <span
                  role="button"
                  tabIndex={0}
                  aria-label="Why ZIP download is unavailable"
                  className="inline-flex cursor-pointer rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled
                    className="pointer-events-none gap-1.5"
                  >
                    <Archive aria-hidden="true" className="size-3.5" />
                    Download All as ZIP
                  </Button>
                </span>
              </InfoTooltip>
            )}

            {isBatchFinished ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    onClick={onDismissBatch}
                    aria-label={`Dismiss ${batch.title} batch from queue`}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X aria-hidden="true" className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">
                  Dismiss from queue (tracks stay in history)
                </TooltipContent>
              </Tooltip>
            ) : null}
          </div>
        </div>

        <Progress
          value={progress}
          aria-label={`${batch.title} overall batch progress: ${Math.round(progress)}%`}
          className="h-2"
        />
      </CardHeader>

      <CardContent className="pt-0">
        <Collapsible open={open} onOpenChange={setOpen}>
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="-ml-2 gap-1.5 text-muted-foreground hover:text-foreground"
            >
              <ChevronDown
                aria-hidden="true"
                className={`size-3.5 transition-transform duration-150 ${
                  open ? "rotate-180" : ""
                }`}
              />
              {open ? "Hide" : "Show"} {batch.jobs.length}{" "}
              {batch.jobs.length === 1 ? "track" : "tracks"}
            </Button>
          </CollapsibleTrigger>

          <CollapsibleContent className="mt-2.5">
            <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-muted/20">
              {batch.jobs.map((job) => (
                <JobRow
                  key={job.id}
                  job={job}
                  nowMs={nowMs}
                  compact
                  isBusy={busyJobIds.has(job.id)}
                  isDownloaded={isDownloaded || downloadedTrackIds.has(job.id)}
                  onCancel={onCancelJob}
                  onRetry={onRetryJob}
                  onDownload={() => onDownloadJob(job)}
                  onRedownload={onRedownload}
                />
              ))}
            </div>
          </CollapsibleContent>
        </Collapsible>
      </CardContent>
    </Card>
  );
}

export function DownloadQueue({
  jobs,
  batches,
  busyJobIds,
  busyBatchIds,
  downloadedJobAt,
  downloadedBatchAt,
  batchDownloadedTrackIds,
  isInitialLoading,
  autoDownload,
  onAutoDownloadChange,
  onCancelJob,
  onRetryJob,
  onCancelBatch,
  onRetryFailedBatch,
  onDownloadJob,
  onDownloadBatchZip,
  onRedownload,
  onDismissJob,
  onDismissBatch,
  onClearFinished,
}: DownloadQueueProps) {
  const nowMs = useNow();
  const autoDownloadSwitchId = React.useId();
  const activeSingleCount = jobs.filter(
    (j) => !isTerminalJobStatus(j.status),
  ).length;
  const activeBatchCount = batches.filter(
    (b) =>
      !isTerminalBatchStatus(b.status) ||
      b.jobs.some((j) => !isTerminalJobStatus(j.status)),
  ).length;
  const finishedCount =
    jobs.length - activeSingleCount + (batches.length - activeBatchCount);
  const totalActive = activeSingleCount + activeBatchCount;
  const hasItems = jobs.length > 0 || batches.length > 0;

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2
            id="queue-heading"
            className="text-base font-semibold tracking-tight text-foreground"
          >
            Live download queue
          </h2>
          {totalActive > 0 ? (
            <Badge
              variant="outline"
              className="gap-1.5 border-primary/40 bg-primary/10 font-mono text-xs text-primary tabular-nums"
            >
              <span
                aria-hidden="true"
                className="size-1.5 animate-pulse rounded-full bg-primary"
              />
              {totalActive} active
            </Badge>
          ) : hasItems ? (
            <Badge variant="secondary" className="font-mono text-xs tabular-nums">
              {jobs.length + batches.length} on this device
            </Badge>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1.5">
            <Switch
              id={autoDownloadSwitchId}
              size="sm"
              checked={autoDownload}
              onCheckedChange={onAutoDownloadChange}
            />
            <Label
              htmlFor={autoDownloadSwitchId}
              className="cursor-pointer text-xs font-normal text-muted-foreground"
            >
              Auto-download
            </Label>
            <InfoTooltip
              side="top"
              align="end"
              content="Automatically start downloading completed files (or playlist ZIPs) as soon as conversion finishes."
            >
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="About auto-download"
                className="size-5 text-muted-foreground hover:text-foreground"
              >
                <Info aria-hidden="true" className="size-3" />
              </Button>
            </InfoTooltip>
          </div>

          {finishedCount > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={onClearFinished}
              className="gap-1.5 text-muted-foreground hover:text-foreground"
            >
              <CheckCheck aria-hidden="true" className="size-3.5" />
              Clear finished
            </Button>
          ) : null}
        </div>
      </div>

      {isInitialLoading && !hasItems ? (
        <Card>
          <CardContent className="space-y-3">
            <div className="flex items-center gap-3">
              <Skeleton className="h-12 w-20 rounded" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-2 w-full rounded-full" />
              </div>
            </div>
          </CardContent>
        </Card>
      ) : !hasItems ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center gap-1.5 py-8 text-center">
            <Layers
              aria-hidden="true"
              className="size-6 text-muted-foreground"
            />
            <p className="text-sm font-medium text-foreground">
              Your queue is empty
            </p>
            <p className="max-w-md text-xs text-muted-foreground">
              Conversions you start on this device stream live progress here and
              auto-clear after you download them.
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {batches.map((batch) => (
            <BatchCard
              key={batch.id}
              batch={batch}
              nowMs={nowMs}
              busyJobIds={busyJobIds}
              isBatchBusy={busyBatchIds.has(batch.id)}
              isDownloaded={downloadedBatchAt.has(batch.id)}
              downloadedTrackIds={
                batchDownloadedTrackIds.get(batch.id) ?? new Set<string>()
              }
              onCancelJob={onCancelJob}
              onRetryJob={onRetryJob}
              onCancelBatch={() => onCancelBatch(batch.id)}
              onRetryFailedBatch={() => onRetryFailedBatch(batch.id)}
              onDownloadJob={(job) => onDownloadJob(job, batch.id)}
              onDownloadBatchZip={() => onDownloadBatchZip(batch)}
              onRedownload={onRedownload}
              onDismissBatch={() => onDismissBatch(batch.id)}
            />
          ))}

          {jobs.length > 0 ? (
            <Card className="py-0">
              <div className="divide-y divide-border">
                {jobs.map((job) => (
                  <JobRow
                    key={job.id}
                    job={job}
                    nowMs={nowMs}
                    isBusy={busyJobIds.has(job.id)}
                    isDownloaded={downloadedJobAt.has(job.id)}
                    onCancel={onCancelJob}
                    onRetry={onRetryJob}
                    onDownload={() => onDownloadJob(job, null)}
                    onRedownload={onRedownload}
                    onDismiss={() => onDismissJob(job.id)}
                  />
                ))}
              </div>
            </Card>
          ) : null}
        </div>
      )}
    </section>
  );
}
