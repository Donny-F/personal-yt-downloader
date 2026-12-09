"use client";

import * as React from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  Film,
  History,
  Loader2,
  Music,
  RefreshCw,
  RotateCcw,
  Search,
  TimerOff,
  Trash2,
  Video,
  X,
  Zap,
} from "lucide-react";
import { formatBytes, type JobResponse } from "@yt-downloader/shared";
import { resolveFileUrl } from "@/lib/api";
import {
  formatExactTimestamp,
  formatExpiredReason,
  formatQualityDisplay,
  formatRelativeTime,
  formatRemainingTtl,
  resolveYouTubeVideoUrl,
} from "@/lib/format";
import { useNow } from "@/lib/hooks";
import { InfoTooltip } from "@/components/info-tooltip";
import { JobStatusBadge } from "@/components/download-queue";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

interface HistoryPanelProps {
  items: JobResponse[];
  total: number;
  limit: number;
  offset: number;
  searchQuery: string;
  mediaTypeFilter: string;
  statusFilter: string;
  isLoading: boolean;
  error: string | null;
  busyJobIds: Set<string>;
  onSearchChange: (q: string) => void;
  onMediaTypeFilterChange: (value: string) => void;
  onStatusFilterChange: (value: string) => void;
  onOffsetChange: (offset: number) => void;
  onRefresh: () => void;
  onDownloadJob: (job: JobResponse) => void;
  onRetryJob: (jobId: string) => void;
  onDeleteJob: (jobId: string) => void;
}

export function HistoryPanel({
  items,
  total,
  limit,
  offset,
  searchQuery,
  mediaTypeFilter,
  statusFilter,
  isLoading,
  error,
  busyJobIds,
  onSearchChange,
  onMediaTypeFilterChange,
  onStatusFilterChange,
  onOffsetChange,
  onRefresh,
  onDownloadJob,
  onRetryJob,
  onDeleteJob,
}: HistoryPanelProps) {
  const searchInputId = React.useId();
  const formatSelectId = React.useId();
  const statusSelectId = React.useId();
  const nowMs = useNow();

  const hasActiveFilters =
    Boolean(searchQuery.trim()) ||
    mediaTypeFilter !== "all" ||
    statusFilter !== "all";

  const handleResetFilters = () => {
    onSearchChange("");
    onMediaTypeFilterChange("all");
    onStatusFilterChange("all");
    onOffsetChange(0);
  };

  const rangeStart = total === 0 ? 0 : offset + 1;
  const rangeEnd = Math.min(offset + items.length, total);
  const canPrev = offset > 0;
  const canNext = offset + limit < total;

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2
            id="history-heading"
            className="text-base font-semibold tracking-tight text-foreground"
          >
            Download history
          </h2>
          <Badge variant="secondary" className="font-mono text-xs tabular-nums">
            {total}
          </Badge>
        </div>

        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onRefresh}
          disabled={isLoading}
          className="h-8 gap-1.5"
        >
          <RefreshCw
            aria-hidden="true"
            className={`size-3.5 ${isLoading ? "animate-spin" : ""}`}
          />
          Refresh
        </Button>
      </div>

      {/* Filter toolbar */}
      <Card className="py-3">
        <CardContent>
          <search
            aria-label="Filter download history"
            className="flex flex-col gap-2.5 md:flex-row md:items-center"
          >
            <div className="relative flex-1">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Label htmlFor={searchInputId} className="sr-only">
                Search history by title or channel
              </Label>
              <Input
                id={searchInputId}
                type="search"
                value={searchQuery}
                onChange={(e) => onSearchChange(e.target.value)}
                placeholder="Search title or channel..."
                className="h-8 pr-8 pl-8 text-sm"
              />
              {searchQuery ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  onClick={() => onSearchChange("")}
                  aria-label="Clear history search"
                  className="absolute top-1/2 right-1 -translate-y-1/2 text-muted-foreground"
                >
                  <X aria-hidden="true" className="size-3" />
                </Button>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1.5">
                <Label
                  htmlFor={formatSelectId}
                  className="text-xs text-muted-foreground"
                >
                  Format
                </Label>
                <Select
                  value={mediaTypeFilter}
                  onValueChange={onMediaTypeFilterChange}
                >
                  <SelectTrigger id={formatSelectId} className="h-8 w-28 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent position="popper">
                    <SelectItem value="all">All</SelectItem>
                    <SelectItem value="mp3">MP3 Audio</SelectItem>
                    <SelectItem value="mp4">MP4 Video</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="flex items-center gap-1.5">
                <Label
                  htmlFor={statusSelectId}
                  className="text-xs text-muted-foreground"
                >
                  Status
                </Label>
                <Select
                  value={statusFilter}
                  onValueChange={onStatusFilterChange}
                >
                  <SelectTrigger id={statusSelectId} className="h-8 w-32 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent position="popper">
                    <SelectItem value="all">All</SelectItem>
                    <SelectItem value="completed">Completed</SelectItem>
                    <SelectItem value="queued">Queued</SelectItem>
                    <SelectItem value="downloading">Downloading</SelectItem>
                    <SelectItem value="converting">Converting</SelectItem>
                    <SelectItem value="failed">Failed</SelectItem>
                    <SelectItem value="cancelled">Cancelled</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {hasActiveFilters ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={handleResetFilters}
                  className="h-8 px-2 text-xs text-muted-foreground"
                >
                  Reset
                </Button>
              ) : null}
            </div>
          </search>
        </CardContent>
      </Card>

      {error ? (
        <Alert variant="destructive">
          <AlertCircle aria-hidden="true" className="size-4" />
          <AlertTitle>Could not load history</AlertTitle>
          <AlertDescription className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <span>{error}</span>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={onRefresh}
              className="w-fit border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive"
            >
              Try again
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      <div
        tabIndex={0}
        role="region"
        aria-labelledby="history-heading"
        className="max-h-[560px] overflow-auto rounded-xl border border-border bg-card shadow-2xs focus-visible:outline-2 focus-visible:outline-ring"
      >
        <Table>
          <TableCaption className="sr-only">
            Persistent YouTube download and conversion history
          </TableCaption>
          <TableHeader className="sticky top-0 z-10 bg-muted/85 backdrop-blur-xs">
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col" className="min-w-[240px] pl-4">
                Video
              </TableHead>
              <TableHead scope="col" className="min-w-[145px]">
                Format
              </TableHead>
              <TableHead scope="col" className="w-[92px]">
                Size
              </TableHead>
              <TableHead scope="col" className="min-w-[155px]">
                Status &amp; Expiry
              </TableHead>
              <TableHead scope="col" className="w-[110px]">
                Created
              </TableHead>
              <TableHead scope="col" className="w-[155px] pr-4 text-right">
                Actions
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading && items.length === 0 ? (
              Array.from({ length: 4 }).map((_, idx) => (
                <TableRow key={idx}>
                  <TableCell className="pl-4">
                    <div className="flex items-center gap-3">
                      <Skeleton className="h-9 w-16 rounded" />
                      <div className="space-y-1.5">
                        <Skeleton className="h-4 w-48" />
                        <Skeleton className="h-3 w-28" />
                      </div>
                    </div>
                  </TableCell>
                  <TableCell>
                    <Skeleton className="h-5 w-24 rounded-full" />
                  </TableCell>
                  <TableCell>
                    <Skeleton className="h-4 w-14" />
                  </TableCell>
                  <TableCell>
                    <Skeleton className="h-5 w-24 rounded-full" />
                  </TableCell>
                  <TableCell>
                    <Skeleton className="h-4 w-16" />
                  </TableCell>
                  <TableCell className="pr-4">
                    <div className="flex justify-end gap-1.5">
                      <Skeleton className="h-7 w-20 rounded-md" />
                      <Skeleton className="size-7 rounded-md" />
                    </div>
                  </TableCell>
                </TableRow>
              ))
            ) : items.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={6} className="py-10 text-center">
                  <div className="flex flex-col items-center justify-center gap-2">
                    <History
                      aria-hidden="true"
                      className="size-6 text-muted-foreground"
                    />
                    <p className="text-sm font-medium text-foreground">
                      {hasActiveFilters
                        ? "No matching downloads found"
                        : "No downloads recorded yet"}
                    </p>
                    <p className="max-w-sm text-xs whitespace-normal text-muted-foreground">
                      {hasActiveFilters
                        ? "Try adjusting your search query, format, or status filter."
                        : "Completed, failed, and cached conversions persist here with file expiration tracking."}
                    </p>
                    {hasActiveFilters ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={handleResetFilters}
                        className="mt-1"
                      >
                        Clear filters
                      </Button>
                    ) : null}
                  </div>
                </TableCell>
              </TableRow>
            ) : (
              items.map((item) => {
                const quality = formatQualityDisplay(
                  item.requested_quality,
                  item.matched_quality,
                );
                const downloadHref = resolveFileUrl(item.download_url);
                const youtubeHref = resolveYouTubeVideoUrl(
                  item.source_url,
                  item.video_id,
                );
                const ttl =
                  nowMs != null
                    ? formatRemainingTtl(item.expires_at, nowMs)
                    : null;
                const isExpiredCompleted =
                  item.status === "completed" &&
                  (!item.file_available || Boolean(ttl?.expired));
                const canRequeue =
                  isExpiredCompleted ||
                  item.status === "failed" ||
                  item.status === "cancelled";
                const isBusy = busyJobIds.has(item.id);

                return (
                  <TableRow key={item.id}>
                    <TableCell className="max-w-[320px] pl-4">
                      <div className="flex items-center gap-3">
                        {youtubeHref ? (
                          <a
                            href={youtubeHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={`Open ${item.title} on YouTube`}
                            title="Open on YouTube"
                            className="group/thumb relative block h-9 w-16 shrink-0 overflow-hidden rounded bg-muted ring-1 ring-border transition hover:ring-primary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {item.thumbnail ? (
                              <img
                                src={item.thumbnail}
                                alt=""
                                loading="lazy"
                                decoding="async"
                                className="size-full object-cover transition-transform duration-150 group-hover/thumb:scale-105"
                              />
                            ) : (
                              <div className="flex size-full items-center justify-center text-muted-foreground transition-colors group-hover/thumb:text-foreground">
                                {item.media_type === "mp3" ? (
                                  <Music aria-hidden="true" className="size-3.5" />
                                ) : (
                                  <Film aria-hidden="true" className="size-3.5" />
                                )}
                              </div>
                            )}
                          </a>
                        ) : (
                          <div className="relative h-9 w-16 shrink-0 overflow-hidden rounded bg-muted ring-1 ring-border">
                            {item.thumbnail ? (
                              <img
                                src={item.thumbnail}
                                alt=""
                                loading="lazy"
                                decoding="async"
                                className="size-full object-cover"
                              />
                            ) : (
                              <div className="flex size-full items-center justify-center text-muted-foreground">
                                {item.media_type === "mp3" ? (
                                  <Music aria-hidden="true" className="size-3.5" />
                                ) : (
                                  <Film aria-hidden="true" className="size-3.5" />
                                )}
                              </div>
                            )}
                          </div>
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="flex min-w-0">
                            {youtubeHref ? (
                              <a
                                href={youtubeHref}
                                target="_blank"
                                rel="noopener noreferrer"
                                title={item.title}
                                className="truncate rounded-xs text-sm font-medium text-foreground underline-offset-2 transition-colors hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                {item.title}
                              </a>
                            ) : (
                              <p
                                className="truncate text-sm font-medium text-foreground"
                                title={item.title}
                              >
                                {item.title}
                              </p>
                            )}
                          </div>
                          <p className="truncate text-xs text-muted-foreground">
                            {item.channel || item.video_id}
                          </p>
                        </div>
                      </div>
                    </TableCell>

                    <TableCell>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge
                          variant="outline"
                          className="h-5 gap-1 font-mono text-[10px] uppercase"
                        >
                          {item.media_type === "mp3" ? (
                            <Music aria-hidden="true" className="size-2.5" />
                          ) : (
                            <Video aria-hidden="true" className="size-2.5" />
                          )}
                          {item.media_type}
                        </Badge>
                        <Badge
                          variant="secondary"
                          className="h-5 font-mono text-[10px] tabular-nums"
                        >
                          {quality.label}
                        </Badge>
                        {item.cache_hit ? (
                          <InfoTooltip
                            side="top"
                            content="Served instantly from cached output"
                          >
                            <button
                              type="button"
                              aria-label="Cache hit details"
                              className="inline-flex cursor-pointer items-center rounded-sm text-status-success focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              <Zap aria-hidden="true" className="size-3.5" />
                            </button>
                          </InfoTooltip>
                        ) : null}
                      </div>
                    </TableCell>

                    <TableCell className="font-mono text-xs text-muted-foreground tabular-nums">
                      {formatBytes(item.file_size)}
                    </TableCell>

                    <TableCell>
                      {item.status === "completed" ? (
                        isExpiredCompleted ? (
                          <InfoTooltip
                            side="top"
                            content={formatExpiredReason(
                              item.expired_reason,
                              Boolean(ttl?.expired),
                            )}
                          >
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
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge
                              variant="outline"
                              className="gap-1 border-status-success/40 bg-status-success/10 text-status-success"
                            >
                              <CheckCircle2 aria-hidden="true" className="size-3" />
                              Ready
                            </Badge>
                            {ttl ? (
                              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                                {ttl.label}
                              </span>
                            ) : null}
                          </div>
                        )
                      ) : item.status === "failed" && item.error_message ? (
                        <InfoTooltip side="top" content={item.error_message}>
                          <button
                            type="button"
                            aria-label="Failure details"
                            className="inline-flex cursor-pointer rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <JobStatusBadge status={item.status} />
                          </button>
                        </InfoTooltip>
                      ) : (
                        <JobStatusBadge status={item.status} />
                      )}
                    </TableCell>

                    <TableCell className="text-xs text-muted-foreground tabular-nums">
                      <InfoTooltip
                        side="top"
                        content={formatExactTimestamp(item.created_at)}
                      >
                        <button
                          type="button"
                          className="cursor-pointer rounded-sm text-left underline decoration-muted-foreground/40 decoration-dotted underline-offset-2 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {nowMs != null
                            ? formatRelativeTime(item.created_at, nowMs)
                            : "—"}
                        </button>
                      </InfoTooltip>
                    </TableCell>

                    <TableCell className="pr-4 text-right">
                      <div className="flex items-center justify-end gap-1.5">
                        {item.file_available &&
                        downloadHref &&
                        !isExpiredCompleted ? (
                          <Button
                            type="button"
                            size="xs"
                            disabled={isBusy}
                            onClick={() => onDownloadJob(item)}
                            aria-label={`Download ${item.title}`}
                            className="gap-1"
                          >
                            {isBusy ? (
                              <Loader2
                                aria-hidden="true"
                                className="size-3 animate-spin"
                              />
                            ) : (
                              <Download aria-hidden="true" className="size-3" />
                            )}
                            Download
                          </Button>
                        ) : null}

                        {canRequeue ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            disabled={isBusy}
                            onClick={() => onRetryJob(item.id)}
                            aria-label={`${
                              isExpiredCompleted ? "Re-queue" : "Retry"
                            } ${item.title}`}
                            className="gap-1"
                          >
                            {isBusy ? (
                              <Loader2
                                aria-hidden="true"
                                className="size-3 animate-spin"
                              />
                            ) : (
                              <RotateCcw aria-hidden="true" className="size-3" />
                            )}
                            {isExpiredCompleted ? "Re-queue" : "Retry"}
                          </Button>
                        ) : null}

                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              disabled={isBusy}
                              onClick={() => onDeleteJob(item.id)}
                              aria-label={`Delete ${item.title} from history`}
                              className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                            >
                              <Trash2 aria-hidden="true" className="size-3.5" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent side="top">
                            Remove from history
                          </TooltipContent>
                        </Tooltip>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>

        {total > limit ? (
          <div className="flex items-center justify-between border-t border-border bg-muted/30 px-4 py-2.5 text-xs text-muted-foreground">
            <span className="font-mono tabular-nums">
              Showing {rangeStart}&ndash;{rangeEnd} of {total}
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={!canPrev || isLoading}
                onClick={() => onOffsetChange(Math.max(0, offset - limit))}
                className="gap-1"
              >
                <ChevronLeft aria-hidden="true" className="size-3.5" />
                Previous
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={!canNext || isLoading}
                onClick={() => onOffsetChange(offset + limit)}
                className="gap-1"
              >
                Next
                <ChevronRight aria-hidden="true" className="size-3.5" />
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
