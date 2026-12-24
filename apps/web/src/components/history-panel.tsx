"use client";

import * as React from "react";
import {
  AlertCircle,
  Archive,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  Film,
  History,
  ListVideo,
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
import {
  HISTORY_PAGE_SIZE_OPTIONS,
  formatBytes,
  type BatchDownloadRequest,
  type DownloadRequest,
  type HistoryBatchEntry,
  type HistoryBatchSummary,
  type HistoryEntry,
  type HistoryPageSize,
  type JobResponse,
} from "@yt-downloader/shared";
import { toast } from "sonner";
import { getBatch, resolveFileUrl } from "@/lib/api";
import { RedownloadDialog } from "@/components/redownload-dialog";
import {
  formatCustomDateRangeLabel,
  formatExactTimestamp,
  formatExpiredReason,
  formatQualityDisplay,
  formatRelativeTime,
  formatRemainingTtl,
  resolveYouTubePlaylistUrl,
  resolveYouTubeVideoUrl,
  type HistoryDatePreset,
} from "@/lib/format";
import { useNow } from "@/lib/hooks";
import { InfoTooltip } from "@/components/info-tooltip";
import { JobStatusBadge } from "@/components/download-queue";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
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
  entries: HistoryEntry[];
  total: number;
  totalJobs: number;
  limit: HistoryPageSize;
  offset: number;
  searchQuery: string;
  mediaTypeFilter: string;
  statusFilter: string;
  datePreset: HistoryDatePreset;
  customDateFrom: string;
  customDateTo: string;
  isLoading: boolean;
  isDeletingHistory: boolean;
  error: string | null;
  busyJobIds: Set<string>;
  busyBatchIds: Set<string>;
  loadingBatchIds: Set<string>;
  onSearchChange: (q: string) => void;
  onMediaTypeFilterChange: (value: string) => void;
  onStatusFilterChange: (value: string) => void;
  onDatePresetChange: (preset: HistoryDatePreset) => void;
  onCustomDateRangeChange: (from: string, to: string) => void;
  onOffsetChange: (offset: number) => void;
  onLimitChange: (limit: HistoryPageSize) => void;
  onLoadMoreBatchJobs: (batchId: string, count: number) => void;
  onRefresh: () => void;
  onDownloadJob: (job: JobResponse) => void;
  onDownloadBatchZip: (batch: HistoryBatchSummary) => void;
  onQueueVideo: (request: DownloadRequest) => Promise<void>;
  onQueuePlaylist: (request: BatchDownloadRequest) => Promise<void>;
  onRetryJob: (jobId: string) => void;
  onDeleteJobs: (jobIds: string[], title?: string) => Promise<boolean>;
}

const BATCH_LOAD_MORE_STEP = 25;

const selectionCheckboxClass =
  "size-5 cursor-pointer sm:size-4 data-[state=indeterminate]:border-primary data-[state=indeterminate]:bg-primary data-[state=indeterminate]:text-primary-foreground data-[state=indeterminate]:[&_svg]:hidden data-[state=indeterminate]:before:h-0.5 data-[state=indeterminate]:before:w-2.5 data-[state=indeterminate]:before:bg-current";

function useHistorySelection(entries: HistoryEntry[], scope: string) {
  // The preview may contain only a fraction of the matching playlist tracks.
  const pageIds = React.useMemo(() => {
    const ids = new Set<string>();
    for (const entry of entries) {
      if (entry.kind === "single") {
        ids.add(entry.job.id);
      } else {
        for (const id of entry.matched_job_ids) ids.add(id);
      }
    }
    return ids;
  }, [entries]);
  const [selection, setSelection] = React.useState(() => ({
    scope,
    ids: new Set<string>(),
  }));
  const selected = selection.ids;

  // Drop stale IDs before rendering actions; never auto-select new arrivals.
  if (selection.scope !== scope) {
    setSelection({ scope, ids: new Set() });
  } else {
    for (const id of selected) {
      if (!pageIds.has(id)) {
        setSelection({
          scope,
          ids: new Set([...selected].filter((id) => pageIds.has(id))),
        });
        break;
      }
    }
  }

  function setChecked(ids: string[], checked: boolean) {
    setSelection((prev) => {
      const next = new Set(prev.ids);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return { scope, ids: next };
    });
  }

  function groupChecked(ids: string[]): boolean | "indeterminate" {
    if (!selected.size || !ids.some((id) => selected.has(id))) return false;
    return ids.every((id) => selected.has(id)) ? true : "indeterminate";
  }

  return {
    selected,
    setChecked,
    groupChecked,
    pageChecked:
      selected.size === 0
        ? false
        : selected.size === pageIds.size
          ? true
          : ("indeterminate" as const),
    setPageChecked: (checked: boolean) =>
      setSelection({ scope, ids: checked ? pageIds : new Set() }),
  };
}

export function HistoryPanel({
  entries,
  total,
  totalJobs,
  limit,
  offset,
  searchQuery,
  mediaTypeFilter,
  statusFilter,
  datePreset,
  customDateFrom,
  customDateTo,
  isLoading,
  isDeletingHistory,
  error,
  busyJobIds,
  busyBatchIds,
  loadingBatchIds,
  onSearchChange,
  onMediaTypeFilterChange,
  onStatusFilterChange,
  onDatePresetChange,
  onCustomDateRangeChange,
  onOffsetChange,
  onLimitChange,
  onLoadMoreBatchJobs,
  onRefresh,
  onDownloadJob,
  onDownloadBatchZip,
  onQueueVideo,
  onQueuePlaylist,
  onRetryJob,
  onDeleteJobs,
}: HistoryPanelProps) {
  const searchInputId = React.useId();
  const formatSelectId = React.useId();
  const statusSelectId = React.useId();
  const dateSelectId = React.useId();
  const customFromId = React.useId();
  const customToId = React.useId();
  const pageSizeSelectId = React.useId();
  const nowMs = useNow();

  // Playlist accordions default to collapsed unless a targeted filter narrows them;
  // manual toggles persist across background refreshes and reset when filters or page change.
  const filterResetKey = `${searchQuery}|${mediaTypeFilter}|${statusFilter}|${datePreset}|${customDateFrom}|${customDateTo}|${offset}|${limit}`;
  const [overrideState, setOverrideState] = React.useState<{
    key: string;
    map: Record<string, boolean>;
  }>({ key: filterResetKey, map: {} });
  const expandedOverrides =
    overrideState.key === filterResetKey ? overrideState.map : {};

  const [customPopoverOpen, setCustomPopoverOpen] = React.useState(false);
  const [draftFrom, setDraftFrom] = React.useState(customDateFrom);
  const [draftTo, setDraftTo] = React.useState(customDateTo);
  const selection = useHistorySelection(entries, filterResetKey);
  const [review, setReview] = React.useState<{
    jobs: JobResponse[];
    playlistUrl?: string;
  } | null>(null);
  const [loadingReview, setLoadingReview] = React.useState(false);
  const selectionDisabled = isLoading || isDeletingHistory || loadingReview || Boolean(error);

  const openReview = async (batch?: HistoryBatchSummary) => {
    setLoadingReview(true);
    try {
      if (batch) {
        const playlistUrl = resolveYouTubePlaylistUrl(batch.source_url, batch.playlist_id);
        if (!playlistUrl) throw new Error("This playlist has no source URL.");
        const { jobs } = await getBatch(batch.id);
        if (!jobs.length) throw new Error("This playlist no longer has any tracks.");
        setReview({ jobs, playlistUrl });
        return;
      }

      const ids = selection.selected;
      const jobs: JobResponse[] = [];
      for (const entry of entries) {
        if (entry.kind === "single") {
          if (ids.has(entry.job.id)) jobs.push(entry.job);
          continue;
        }
        const wanted = entry.matched_job_ids.filter((id) => ids.has(id));
        if (!wanted.length) continue;
        const visible = entry.jobs.filter((job) => ids.has(job.id));
        if (visible.length === wanted.length) {
          jobs.push(...visible);
        } else {
          const full = await getBatch(entry.batch.id);
          for (const job of full.jobs) {
            if (ids.has(job.id)) jobs.push(job);
          }
        }
      }
      if (!jobs.length || jobs.length !== ids.size) {
        throw new Error("History changed. Refresh and select the videos again.");
      }
      setReview({ jobs });
    } catch (error) {
      toast.error("Cannot load downloads", {
        description: error instanceof Error ? error.message : "Refresh History and try again.",
      });
    } finally {
      setLoadingReview(false);
    }
  };
  const [pendingDelete, setPendingDelete] = React.useState<
    JobResponse | "selection" | null
  >(null);
  const deletingSelection = pendingDelete === "selection";
  const deleteCount = deletingSelection ? selection.selected.size : 1;
  if (deleteCount === 0) setPendingDelete(null);

  const confirmDelete = async () => {
    if (!pendingDelete || isDeletingHistory) return;
    const removed =
      pendingDelete === "selection"
        ? await onDeleteJobs([...selection.selected])
        : await onDeleteJobs([pendingDelete.id], pendingDelete.title);
    if (removed) selection.setPageChecked(false);
  };

  const shouldAutoExpandBatch = (entry: HistoryBatchEntry): boolean => {
    if (searchQuery.trim() && entry.matched_count <= 5) return true;
    if (
      statusFilter !== "all" &&
      entry.matched_count < entry.batch.total_items
    ) {
      return true;
    }
    return false;
  };

  const toggleBatchAccordion = (batchId: string, currentlyOpen: boolean) => {
    setOverrideState((prev) => {
      const base = prev.key === filterResetKey ? prev.map : {};
      return {
        key: filterResetKey,
        map: {
          ...base,
          [batchId]: !currentlyOpen,
        },
      };
    });
  };

  const handleDatePresetSelect = (value: string) => {
    const nextPreset = value as HistoryDatePreset;
    onDatePresetChange(nextPreset);
    if (nextPreset === "custom") {
      setDraftFrom(customDateFrom);
      setDraftTo(customDateTo);
      setCustomPopoverOpen(true);
    } else {
      setCustomPopoverOpen(false);
    }
  };

  const handleCustomPopoverOpenChange = (open: boolean) => {
    if (open) {
      setDraftFrom(customDateFrom);
      setDraftTo(customDateTo);
    }
    setCustomPopoverOpen(open);
  };

  const isCustomRangeInvalid = Boolean(
    draftFrom && draftTo && draftFrom > draftTo,
  );

  const handleApplyCustomRange = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isCustomRangeInvalid) return;
    onCustomDateRangeChange(draftFrom, draftTo);
    setCustomPopoverOpen(false);
  };

  const handleClearCustomRange = () => {
    setDraftFrom("");
    setDraftTo("");
    onCustomDateRangeChange("", "");
    onDatePresetChange("all");
    setCustomPopoverOpen(false);
  };

  const hasActiveFilters =
    Boolean(searchQuery.trim()) ||
    mediaTypeFilter !== "all" ||
    statusFilter !== "all" ||
    datePreset !== "all";

  const handleResetFilters = () => {
    onSearchChange("");
    onMediaTypeFilterChange("all");
    onStatusFilterChange("all");
    onCustomDateRangeChange("", "");
    onDatePresetChange("all");
    onOffsetChange(0);
    setCustomPopoverOpen(false);
  };

  const rangeStart = total === 0 ? 0 : offset + 1;
  const rangeEnd = Math.min(offset + entries.length, total);
  const totalPages = total === 0 ? 1 : Math.ceil(total / limit);
  const currentPage = Math.min(totalPages, Math.floor(offset / limit) + 1);
  const canPrev = offset > 0;
  const canNext = offset + limit < total;

  const renderJobRow = (item: JobResponse, nested = false) => {
    const quality = formatQualityDisplay(
      item.requested_quality,
      item.matched_quality,
    );
    const downloadHref = resolveFileUrl(item.download_url);
    const youtubeHref = resolveYouTubeVideoUrl(item.source_url, item.video_id);
    const ttl =
      nowMs != null ? formatRemainingTtl(item.expires_at, nowMs) : null;
    const isExpiredCompleted =
      item.status === "completed" &&
      (!item.file_available || Boolean(ttl?.expired));
    const canRequeue =
      isExpiredCompleted ||
      item.status === "failed" ||
      item.status === "cancelled";
    const isBusy = busyJobIds.has(item.id);
    const isSelected = selection.selected.has(item.id);

    return (
      <TableRow
        key={item.id}
        data-state={isSelected ? "selected" : undefined}
        className={nested ? "bg-muted/10 hover:bg-muted/30" : undefined}
      >
        <TableCell className="pl-4">
          <Checkbox
            className={selectionCheckboxClass}
            aria-label={`Select ${item.title}`}
            checked={isSelected}
            disabled={selectionDisabled}
            onCheckedChange={(checked) =>
              selection.setChecked([item.id], checked === true)
            }
          />
        </TableCell>
        <TableCell
          className={`max-w-[320px] ${
            nested
              ? "border-l-2 border-l-primary/35 pl-7 sm:pl-9"
              : "pl-4"
          }`}
        >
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
            {item.file_available && downloadHref && !isExpiredCompleted ? (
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
                  disabled={isBusy || isDeletingHistory}
                  onClick={() => setPendingDelete(item)}
                  aria-label={`Delete ${item.title} from history`}
                  className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                >
                  <Trash2 aria-hidden="true" className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">Remove from history</TooltipContent>
            </Tooltip>
          </div>
        </TableCell>
      </TableRow>
    );
  };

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
          {totalJobs > total ? (
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              ({totalJobs} total items)
            </span>
          ) : null}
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
            className="flex flex-col gap-2.5 lg:flex-row lg:items-center"
          >
            <div className="relative flex-1">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Label htmlFor={searchInputId} className="sr-only">
                Search history by title, playlist, or channel
              </Label>
              <Input
                id={searchInputId}
                type="search"
                value={searchQuery}
                onChange={(e) => onSearchChange(e.target.value)}
                placeholder="Search title, playlist, or channel..."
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
                  <SelectTrigger
                    id={formatSelectId}
                    className="h-8 w-28 text-xs"
                  >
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
                  <SelectTrigger
                    id={statusSelectId}
                    className="h-8 w-32 text-xs"
                  >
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

              <div className="flex items-center gap-1.5">
                <Label
                  htmlFor={dateSelectId}
                  className="text-xs text-muted-foreground"
                >
                  Date
                </Label>
                <Select
                  value={datePreset}
                  onValueChange={handleDatePresetSelect}
                >
                  <SelectTrigger
                    id={dateSelectId}
                    className="h-8 w-36 text-xs"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent position="popper">
                    <SelectItem value="all">All time</SelectItem>
                    <SelectItem value="today">Today</SelectItem>
                    <SelectItem value="yesterday">Yesterday</SelectItem>
                    <SelectItem value="last_7_days">Last 7 days</SelectItem>
                    <SelectItem value="last_30_days">Last 30 days</SelectItem>
                    <SelectItem value="older_than_30_days">
                      Older than 30 days
                    </SelectItem>
                    <SelectItem value="custom">Custom range...</SelectItem>
                  </SelectContent>
                </Select>

                {datePreset === "custom" ? (
                  <Popover
                    open={customPopoverOpen}
                    onOpenChange={handleCustomPopoverOpenChange}
                  >
                    <PopoverTrigger asChild>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-8 gap-1.5 px-2.5 text-xs font-normal"
                      >
                        <Calendar
                          aria-hidden="true"
                          className="size-3.5 text-muted-foreground"
                        />
                        {formatCustomDateRangeLabel(
                          customDateFrom,
                          customDateTo,
                        )}
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent align="end" className="w-72 p-3.5">
                      <form
                        onSubmit={handleApplyCustomRange}
                        className="space-y-3"
                      >
                        <div className="space-y-0.5">
                          <p className="text-xs font-medium text-foreground">
                            Custom date range
                          </p>
                          <p className="text-[11px] text-muted-foreground">
                            Uses your device&apos;s local timezone.
                          </p>
                        </div>

                        <div className="grid gap-2.5">
                          <div className="space-y-1">
                            <Label htmlFor={customFromId} className="text-xs">
                              From
                            </Label>
                            <Input
                              id={customFromId}
                              type="date"
                              value={draftFrom}
                              max={draftTo || undefined}
                              onChange={(e) => setDraftFrom(e.target.value)}
                              className="h-8 text-xs"
                            />
                          </div>
                          <div className="space-y-1">
                            <Label htmlFor={customToId} className="text-xs">
                              To
                            </Label>
                            <Input
                              id={customToId}
                              type="date"
                              value={draftTo}
                              min={draftFrom || undefined}
                              onChange={(e) => setDraftTo(e.target.value)}
                              className="h-8 text-xs"
                            />
                          </div>
                        </div>

                        {isCustomRangeInvalid ? (
                          <p
                            role="alert"
                            className="text-xs text-destructive"
                          >
                            Start date must be on or before end date.
                          </p>
                        ) : null}

                        <div className="flex items-center justify-between gap-2 pt-1">
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            onClick={handleClearCustomRange}
                          >
                            Clear
                          </Button>
                          <Button
                            type="submit"
                            size="xs"
                            disabled={isCustomRangeInvalid}
                          >
                            Apply
                          </Button>
                        </div>
                      </form>
                    </PopoverContent>
                  </Popover>
                ) : null}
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

      {selection.selected.size > 0 ? (
        <div
          role="group"
          aria-label="History selection"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/25 bg-primary/5 px-3 py-2"
        >
          <span role="status" className="text-sm font-medium tabular-nums">
            {selection.selected.size} selected
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={isDeletingHistory || loadingReview}
              onClick={() => selection.setPageChecked(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={selectionDisabled}
              onClick={() => void openReview()}
            >
              {loadingReview ? (
                <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
              ) : (
                <RotateCcw aria-hidden="true" className="size-3.5" />
              )}
              Re-download
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={selectionDisabled}
              onClick={() => setPendingDelete("selection")}
            >
              <Trash2 aria-hidden="true" className="size-3.5" />
              Delete selected
            </Button>
          </div>
        </div>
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
              <TableHead scope="col" className="w-9 pl-4">
                <Checkbox
                  className={selectionCheckboxClass}
                  aria-label="Select all matching jobs on this page"
                  checked={selection.pageChecked}
                  disabled={selectionDisabled || entries.length === 0}
                  onCheckedChange={(checked) =>
                    selection.setPageChecked(checked === true)
                  }
                />
              </TableHead>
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
            {isLoading && entries.length === 0 ? (
              Array.from({ length: 4 }).map((_, idx) => (
                <TableRow key={idx}>
                  <TableCell className="pl-4">
                    <Skeleton className="size-4" />
                  </TableCell>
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
            ) : entries.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={7} className="py-10 text-center">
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
                        ? "Try adjusting your search query, format, status, or date filter."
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
              entries.map((entry) => {
                if (entry.kind === "single") {
                  return renderJobRow(entry.job, false);
                }

                const { batch, jobs: batchJobs } = entry;
                const isOpen =
                  expandedOverrides[batch.id] ?? shouldAutoExpandBatch(entry);
                const playlistHref = resolveYouTubePlaylistUrl(
                  batch.source_url,
                  batch.playlist_id,
                );
                const zipHref = resolveFileUrl(batch.zip_download_url);
                const isBatchBusy = busyBatchIds.has(batch.id);
                const isLoadingMore = loadingBatchIds.has(batch.id);
                const showingFilteredSubset =
                  entry.matched_count < batch.total_items;
                const remaining = Math.max(
                  0,
                  entry.matched_count - batchJobs.length,
                );
                const nextLoadCount = Math.min(BATCH_LOAD_MORE_STEP, remaining);
                const checked = selection.groupChecked(entry.matched_job_ids);

                return (
                  <React.Fragment key={`batch-group-${batch.id}`}>
                    <TableRow
                      data-state={checked === true ? "selected" : undefined}
                      className="bg-muted/35 hover:bg-muted/50"
                    >
                      <TableCell className="pl-4">
                        <Checkbox
                          className={selectionCheckboxClass}
                          aria-label={`Select all ${entry.matched_count} matching tracks in ${batch.title}`}
                          checked={checked}
                          disabled={selectionDisabled}
                          onCheckedChange={(value) =>
                            selection.setChecked(
                              entry.matched_job_ids,
                              value === true,
                            )
                          }
                        />
                      </TableCell>
                      <TableCell colSpan={6} className="px-4 py-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-1 items-center gap-2">
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              onClick={() =>
                                toggleBatchAccordion(batch.id, isOpen)
                              }
                              aria-expanded={isOpen}
                              aria-label={`${isOpen ? "Collapse" : "Expand"} playlist ${batch.title}`}
                              className="shrink-0 text-muted-foreground hover:text-foreground"
                            >
                              <ChevronDown
                                aria-hidden="true"
                                className={`size-4 transition-transform duration-150 ${
                                  isOpen ? "" : "-rotate-90"
                                }`}
                              />
                            </Button>

                            <ListVideo
                              aria-hidden="true"
                              className="size-4 shrink-0 text-primary"
                            />

                            <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                              {playlistHref ? (
                                <a
                                  href={playlistHref}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  title={batch.title}
                                  className="truncate rounded-xs text-sm font-semibold text-foreground underline-offset-2 transition-colors hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                >
                                  {batch.title}
                                </a>
                              ) : (
                                <span
                                  className="truncate text-sm font-semibold text-foreground"
                                  title={batch.title}
                                >
                                  {batch.title}
                                </span>
                              )}

                              {batch.channel ? (
                                <span className="truncate text-xs text-muted-foreground">
                                  by {batch.channel}
                                </span>
                              ) : null}
                            </div>

                            <Badge
                              variant="secondary"
                              className="h-5 shrink-0 font-mono text-[10px] tabular-nums"
                            >
                              {showingFilteredSubset
                                ? `${entry.matched_count} of ${batch.total_items} tracks`
                                : `${batch.total_items} ${
                                    batch.total_items === 1 ? "track" : "tracks"
                                  }`}
                            </Badge>

                            <Badge
                              variant="outline"
                              className="hidden h-5 shrink-0 font-mono text-[10px] uppercase sm:inline-flex"
                            >
                              {batch.has_mixed_options
                                ? "Mixed settings"
                                : `${batch.media_type} ${batch.requested_quality}`}
                            </Badge>

                            {batch.failed_items > 0 ? (
                              <Badge
                                variant="destructive"
                                className="hidden h-5 shrink-0 font-mono text-[10px] tabular-nums md:inline-flex"
                              >
                                {batch.failed_items} failed
                              </Badge>
                            ) : null}
                          </div>

                          <div className="flex shrink-0 items-center gap-2">
                            <span className="hidden text-xs text-muted-foreground tabular-nums sm:inline">
                              <InfoTooltip
                                side="top"
                                content={formatExactTimestamp(entry.created_at)}
                              >
                                <button
                                  type="button"
                                  className="cursor-pointer rounded-sm text-left underline decoration-muted-foreground/40 decoration-dotted underline-offset-2 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                >
                                  {nowMs != null
                                    ? formatRelativeTime(
                                        entry.created_at,
                                        nowMs,
                                      )
                                    : "—"}
                                </button>
                              </InfoTooltip>
                            </span>

                            {batch.zip_ready && zipHref ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                disabled={isBatchBusy}
                                onClick={() => onDownloadBatchZip(batch)}
                                aria-label={`Download ZIP for ${batch.title}`}
                                className="gap-1"
                              >
                                {isBatchBusy ? (
                                  <Loader2
                                    aria-hidden="true"
                                    className="size-3 animate-spin"
                                  />
                                ) : (
                                  <Archive
                                    aria-hidden="true"
                                    className="size-3"
                                  />
                                )}
                                ZIP
                              </Button>
                            ) : null}

                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              disabled={isBatchBusy || selectionDisabled}
                              onClick={() => void openReview(batch)}
                              aria-label={`Re-download all tracks in ${batch.title}`}
                              className="gap-1"
                            >
                              {isBatchBusy ? (
                                <Loader2
                                  aria-hidden="true"
                                  className="size-3 animate-spin"
                                />
                              ) : (
                                <RotateCcw
                                  aria-hidden="true"
                                  className="size-3"
                                />
                              )}
                              Re-download
                            </Button>

                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              aria-expanded={isOpen}
                              aria-label={`${isOpen ? "Hide" : "Show"} tracks in ${batch.title}`}
                              onClick={() =>
                                toggleBatchAccordion(batch.id, isOpen)
                              }
                              className="text-xs text-muted-foreground hover:text-foreground"
                            >
                              {isOpen ? "Hide" : "Show"}
                            </Button>
                          </div>
                        </div>
                      </TableCell>
                    </TableRow>

                    {isOpen ? (
                      <>
                        {batchJobs.map((job) => renderJobRow(job, true))}
                        {entry.has_more_jobs && remaining > 0 ? (
                          <TableRow className="bg-muted/15 hover:bg-muted/25">
                            <TableCell
                              colSpan={7}
                              className="border-l-2 border-l-primary/35 py-2 pr-4 pl-7 sm:pl-9"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                                <span className="font-mono tabular-nums">
                                  Showing {batchJobs.length} of{" "}
                                  {entry.matched_count}{" "}
                                  {entry.matched_count === 1
                                    ? "track"
                                    : "tracks"}
                                </span>
                                <div className="flex items-center gap-1.5">
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="xs"
                                    disabled={isLoadingMore}
                                    aria-label={`Load ${nextLoadCount} more tracks in ${batch.title}`}
                                    onClick={() =>
                                      onLoadMoreBatchJobs(
                                        batch.id,
                                        nextLoadCount,
                                      )
                                    }
                                    className="gap-1.5"
                                  >
                                    {isLoadingMore ? (
                                      <Loader2
                                        aria-hidden="true"
                                        className="size-3 animate-spin"
                                      />
                                    ) : null}
                                    Load {nextLoadCount} more
                                  </Button>
                                  {remaining > BATCH_LOAD_MORE_STEP &&
                                  remaining <= 100 ? (
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="xs"
                                      disabled={isLoadingMore}
                                      aria-label={`Show all ${remaining} remaining tracks in ${batch.title}`}
                                      onClick={() =>
                                        onLoadMoreBatchJobs(batch.id, remaining)
                                      }
                                    >
                                      Show all ({remaining})
                                    </Button>
                                  ) : null}
                                </div>
                              </div>
                            </TableCell>
                          </TableRow>
                        ) : null}
                      </>
                    ) : null}
                  </React.Fragment>
                );
              })
            )}
          </TableBody>
        </Table>

        {total > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-muted/30 px-4 py-2.5 text-xs text-muted-foreground">
            <span className="font-mono tabular-nums">
              Showing {rangeStart}&ndash;{rangeEnd} of {total}
            </span>
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-1.5">
                <Label
                  htmlFor={pageSizeSelectId}
                  className="text-xs font-normal text-muted-foreground"
                >
                  Per page
                </Label>
                <Select
                  value={String(limit)}
                  disabled={isLoading}
                  onValueChange={(value) => {
                    const parsed = Number.parseInt(value, 10);
                    if (
                      (HISTORY_PAGE_SIZE_OPTIONS as readonly number[]).includes(
                        parsed,
                      )
                    ) {
                      onLimitChange(parsed as HistoryPageSize);
                    }
                  }}
                >
                  <SelectTrigger
                    id={pageSizeSelectId}
                    size="sm"
                    className="h-7 w-[72px] bg-background font-mono text-xs tabular-nums"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent position="popper" align="end">
                    {HISTORY_PAGE_SIZE_OPTIONS.map((option) => (
                      <SelectItem
                        key={option}
                        value={String(option)}
                        className="font-mono text-xs tabular-nums"
                      >
                        {option}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {totalPages > 1 ? (
                <nav
                  aria-label="History pagination"
                  className="flex items-center gap-1.5"
                >
                  <span className="hidden pr-1 font-mono tabular-nums sm:inline">
                    Page {currentPage} / {totalPages}
                  </span>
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
                </nav>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {review ? (
        <RedownloadDialog
          jobs={review.jobs}
          playlistUrl={review.playlistUrl}
          onQueueVideo={onQueueVideo}
          onQueuePlaylist={onQueuePlaylist}
          onAccepted={(partialIds) => {
            if (partialIds) selection.setChecked(partialIds, false);
            else selection.setPageChecked(false);
            onRefresh();
          }}
          onClose={() => setReview(null)}
        />
      ) : null}

      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              Remove {deleteCount} {deleteCount === 1 ? "item" : "items"} from
              download history?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDelete && pendingDelete !== "selection"
                ? `"${pendingDelete.title}" will be removed from your history.`
                : deleteCount === 1
                  ? "The selected item will be removed from your history."
                  : "The selected items will be removed from your history."}{" "}
              Removing a queued or active download also cancels it.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="sm">Cancel</AlertDialogCancel>
            <AlertDialogAction
              size="sm"
              variant="destructive"
              disabled={deletingSelection ? selectionDisabled : isDeletingHistory}
              onClick={() => void confirmDelete()}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
