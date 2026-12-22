"use client";

import * as React from "react";
import { ArrowUpCircle, RotateCcw, X } from "lucide-react";
import { toast } from "sonner";
import type {
  BatchResponse,
  DownloadOption,
  HistoryBatchSummary,
  HistoryEntry,
  HistoryPageSize,
  InfoMode,
  InfoResponse,
  JobResponse,
} from "@yt-downloader/shared";
import {
  ApiError,
  cancelBatch,
  cancelJob,
  checkHealth,
  createBatch,
  createDownload,
  deleteHistoryItem,
  fetchMediaInfo,
  getBatch,
  getHistory,
  getHistoryBatchJobs,
  getJob,
  isTerminalBatchStatus,
  isTerminalJobStatus,
  resolveFileUrl,
  restoreHistoryItem,
  retryFailedBatchJobs,
  retryJob,
  subscribeBatchEvents,
  subscribeJobEvents,
  triggerBrowserDownload,
  type HealthResponse,
} from "@/lib/api";
import {
  PERSONAL_QUEUE_STORAGE_KEY,
  addTrackedBatch,
  addTrackedJob,
  createEmptyPersonalQueue,
  getAutoDismissInfo,
  loadPersonalQueue,
  markBatchDownloaded,
  markBatchTrackDownloaded,
  markJobDownloaded,
  pruneDownloadedOnReload,
  removeTrackedBatch,
  removeTrackedItems,
  removeTrackedJob,
  resetBatchTrackDownload,
  resetBatchTracksDownload,
  savePersonalQueue,
  type PersonalQueueState,
} from "@/lib/personal-queue";
import {
  patchUserPreferences,
  useUserPreferences,
} from "@/lib/preferences";
import {
  formatExpiredReason,
  resolveHistoryDateRange,
  resolveYouTubePlaylistUrl,
  type HistoryDatePreset,
} from "@/lib/format";
import { DownloadQueue } from "@/components/download-queue";
import { Header, type HealthState } from "@/components/header";
import { HistoryPanel } from "@/components/history-panel";
import { PlaylistPreviewCard } from "@/components/playlist-preview-card";
import { UrlInspector } from "@/components/url-inspector";
import { VideoPreviewCard } from "@/components/video-preview-card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

const HISTORY_BATCH_PREVIEW_LIMIT = 15;
const MAX_RECENT_QUEUE_JOBS = 12;
const MAX_RECENT_BATCHES = 6;

function updateJobInHistoryEntries(
  entries: HistoryEntry[],
  updatedJob: JobResponse,
): HistoryEntry[] {
  let changed = false;
  const next = entries.map((entry) => {
    if (entry.kind === "single") {
      if (entry.job.id !== updatedJob.id) return entry;
      changed = true;
      return { ...entry, job: updatedJob };
    }
    const idx = entry.jobs.findIndex((job) => job.id === updatedJob.id);
    if (idx === -1) return entry;
    changed = true;
    const nextJobs = [...entry.jobs];
    nextJobs[idx] = updatedJob;
    return { ...entry, jobs: nextJobs };
  });
  return changed ? next : entries;
}

function removeJobFromHistoryEntries(
  entries: HistoryEntry[],
  jobId: string,
): { entries: HistoryEntry[]; removedEntry: boolean; removedJob: boolean } {
  let removedEntry = false;
  let removedJob = false;
  const next: HistoryEntry[] = [];

  for (const entry of entries) {
    if (entry.kind === "single") {
      if (entry.job.id === jobId) {
        removedEntry = true;
        removedJob = true;
        continue;
      }
      next.push(entry);
      continue;
    }

    const hadJob = entry.jobs.some((job) => job.id === jobId);
    if (!hadJob) {
      next.push(entry);
      continue;
    }

    removedJob = true;
    const filteredJobs = entry.jobs.filter((job) => job.id !== jobId);
    const nextMatchedCount = Math.max(0, entry.matched_count - 1);
    const nextTotalItems = Math.max(0, entry.batch.total_items - 1);
    if (nextMatchedCount === 0) {
      removedEntry = true;
      continue;
    }
    next.push({
      ...entry,
      jobs: filteredJobs,
      matched_count: nextMatchedCount,
      has_more_jobs: filteredJobs.length < nextMatchedCount,
      batch: {
        ...entry.batch,
        total_items: nextTotalItems,
      },
    });
  }

  return {
    entries: removedJob ? next : entries,
    removedEntry,
    removedJob,
  };
}

function applyJobSyncToHistoryEntries(
  entries: HistoryEntry[],
  updatedJobs: Map<string, JobResponse>,
  missingJobIds: Set<string>,
): HistoryEntry[] {
  let changed = false;
  const next: HistoryEntry[] = [];

  for (const entry of entries) {
    if (entry.kind === "single") {
      if (missingJobIds.has(entry.job.id)) {
        changed = true;
        continue;
      }
      const fresh = updatedJobs.get(entry.job.id);
      if (
        fresh &&
        entry.job.status === "completed" &&
        fresh.status === "completed" &&
        (entry.job.file_available !== fresh.file_available ||
          entry.job.expired_reason !== fresh.expired_reason ||
          entry.job.download_url !== fresh.download_url ||
          entry.job.updated_at !== fresh.updated_at)
      ) {
        changed = true;
        next.push({ ...entry, job: fresh });
      } else {
        next.push(entry);
      }
      continue;
    }

    let batchChanged = false;
    const nextJobs: JobResponse[] = [];
    let removedFromBatch = 0;
    for (const existing of entry.jobs) {
      if (missingJobIds.has(existing.id)) {
        batchChanged = true;
        removedFromBatch += 1;
        continue;
      }
      const fresh = updatedJobs.get(existing.id);
      if (
        fresh &&
        existing.status === "completed" &&
        fresh.status === "completed" &&
        (existing.file_available !== fresh.file_available ||
          existing.expired_reason !== fresh.expired_reason ||
          existing.download_url !== fresh.download_url ||
          existing.updated_at !== fresh.updated_at)
      ) {
        batchChanged = true;
        nextJobs.push(fresh);
      } else {
        nextJobs.push(existing);
      }
    }

    if (!batchChanged) {
      next.push(entry);
      continue;
    }

    changed = true;
    const nextMatched = Math.max(0, entry.matched_count - removedFromBatch);
    if (nextMatched === 0) {
      continue;
    }
    next.push({
      ...entry,
      jobs: nextJobs,
      matched_count: nextMatched,
      has_more_jobs: nextJobs.length < nextMatched,
    });
  }

  return changed ? next : entries;
}

function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

function upsertJobList(list: JobResponse[], next: JobResponse): JobResponse[] {
  const index = list.findIndex((item) => item.id === next.id);
  if (index === -1) {
    return [next, ...list].slice(0, MAX_RECENT_QUEUE_JOBS);
  }
  const copy = [...list];
  copy[index] = next;
  return copy;
}

function upsertBatchList(
  list: BatchResponse[],
  next: BatchResponse,
): BatchResponse[] {
  const index = list.findIndex((item) => item.id === next.id);
  if (index === -1) {
    return [next, ...list].slice(0, MAX_RECENT_BATCHES);
  }
  const copy = [...list];
  copy[index] = next;
  return copy;
}

export function DownloaderWorkspace() {
  // Backend health state
  const [health, setHealth] = React.useState<HealthResponse | null>(null);
  const [healthState, setHealthState] =
    React.useState<HealthState>("checking");
  const [isCheckingHealth, setIsCheckingHealth] = React.useState(false);
  const [dismissedYtdlpVersion, setDismissedYtdlpVersion] = React.useState<
    string | null
  >(null);

  // URL inspector & media preview state
  const [url, setUrl] = React.useState("");
  const [forceRefresh, setForceRefresh] = React.useState(false);
  const [isInspecting, setIsInspecting] = React.useState(false);
  const [inspectError, setInspectError] = React.useState<string | null>(null);
  const [mediaInfo, setMediaInfo] = React.useState<InfoResponse | null>(null);
  const [isSubmittingJob, setIsSubmittingJob] = React.useState(false);

  // User preferences persisted in localStorage (format, quality, auto-download)
  const userPreferences = useUserPreferences();
  const autoDownloadRef = React.useRef(userPreferences.autoDownload);

  React.useEffect(() => {
    autoDownloadRef.current = userPreferences.autoDownload;
  }, [userPreferences.autoDownload]);

  // Personal browser-scoped live queue state
  const [personalQueue, setPersonalQueue] = React.useState<PersonalQueueState>(
    () => createEmptyPersonalQueue(),
  );
  const [queueJobs, setQueueJobs] = React.useState<JobResponse[]>([]);
  const [batches, setBatches] = React.useState<BatchResponse[]>([]);
  const [isQueueLoading, setIsQueueLoading] = React.useState(true);
  const [busyJobIds, setBusyJobIds] = React.useState<Set<string>>(
    () => new Set(),
  );
  const [busyBatchIds, setBusyBatchIds] = React.useState<Set<string>>(
    () => new Set(),
  );

  const updatePersonalQueue = React.useCallback(
    (updater: (prev: PersonalQueueState) => PersonalQueueState) => {
      setPersonalQueue((prev) => {
        const next = updater(prev);
        if (next !== prev) {
          savePersonalQueue(next);
        }
        return next;
      });
    },
    [],
  );

  const downloadedJobAt = React.useMemo(() => {
    const map = new Map<string, number>();
    for (const entry of personalQueue.jobs) {
      if (entry.downloadedAt !== null) {
        map.set(entry.id, entry.downloadedAt);
      }
    }
    return map;
  }, [personalQueue.jobs]);

  const downloadedBatchAt = React.useMemo(() => {
    const map = new Map<string, number>();
    for (const entry of personalQueue.batches) {
      if (entry.downloadedAt !== null) {
        map.set(entry.id, entry.downloadedAt);
      }
    }
    return map;
  }, [personalQueue.batches]);

  const batchDownloadedTrackIds = React.useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const entry of personalQueue.batches) {
      map.set(entry.id, new Set(entry.downloadedJobIds));
    }
    return map;
  }, [personalQueue.batches]);

  // Persistent history state (group-level paginated)
  const historyPageSize = userPreferences.historyPageSize;
  const [historyEntries, setHistoryEntries] = React.useState<HistoryEntry[]>(
    [],
  );
  const [historyTotal, setHistoryTotal] = React.useState(0);
  const [historyTotalJobs, setHistoryTotalJobs] = React.useState(0);
  const [historyOffset, setHistoryOffset] = React.useState(0);
  const [historySearch, setHistorySearch] = React.useState("");
  const [debouncedHistorySearch, setDebouncedHistorySearch] =
    React.useState("");
  const [historyMediaType, setHistoryMediaType] = React.useState("all");
  const [historyStatus, setHistoryStatus] = React.useState("all");
  const [historyDatePreset, setHistoryDatePreset] =
    React.useState<HistoryDatePreset>("all");
  const [historyCustomFrom, setHistoryCustomFrom] = React.useState("");
  const [historyCustomTo, setHistoryCustomTo] = React.useState("");
  const [isHistoryLoading, setIsHistoryLoading] = React.useState(true);
  const [loadingHistoryBatchIds, setLoadingHistoryBatchIds] = React.useState<
    Set<string>
  >(() => new Set());
  const [historyError, setHistoryError] = React.useState<string | null>(null);
  const [historyRefreshTick, setHistoryRefreshTick] = React.useState(0);

  // Centralized polite screen reader announcer
  const [liveAnnouncement, setLiveAnnouncement] = React.useState("");

  // Mutable refs for lifecycle management
  const inspectAbortRef = React.useRef<AbortController | null>(null);
  const jobStreamsRef = React.useRef<Map<string, () => void>>(new Map());
  const batchStreamsRef = React.useRef<Map<string, () => void>>(new Map());
  const announcedTerminalRef = React.useRef<Set<string>>(new Set());
  const autoDownloadedRef = React.useRef<Set<string>>(new Set());
  const historyReqIdRef = React.useRef(0);
  const historyEntriesRef = React.useRef<HistoryEntry[]>([]);
  const historyQueryKeyRef = React.useRef("");
  const loadedBatchCountsRef = React.useRef<Map<string, number>>(new Map());
  const queueJobsRef = React.useRef<JobResponse[]>([]);
  const batchesRef = React.useRef<BatchResponse[]>([]);

  React.useEffect(() => {
    historyEntriesRef.current = historyEntries;
  }, [historyEntries]);

  React.useEffect(() => {
    queueJobsRef.current = queueJobs;
  }, [queueJobs]);

  React.useEffect(() => {
    batchesRef.current = batches;
  }, [batches]);

  const announce = React.useCallback((message: string) => {
    setLiveAnnouncement("");
    requestAnimationFrame(() => {
      setLiveAnnouncement(message);
    });
  }, []);

  const setJobBusy = React.useCallback((jobId: string, busy: boolean) => {
    setBusyJobIds((prev) => {
      const next = new Set(prev);
      if (busy) {
        next.add(jobId);
      } else {
        next.delete(jobId);
      }
      return next;
    });
  }, []);

  const setBatchBusy = React.useCallback((batchId: string, busy: boolean) => {
    setBusyBatchIds((prev) => {
      const next = new Set(prev);
      if (busy) {
        next.add(batchId);
      } else {
        next.delete(batchId);
      }
      return next;
    });
  }, []);

  // Health polling
  const refreshHealth = React.useCallback(async () => {
    setIsCheckingHealth(true);
    try {
      const res = await checkHealth();
      setHealth(res);
      setHealthState(res.ffmpeg ? "online" : "degraded");
    } catch {
      setHealth(null);
      setHealthState("offline");
    } finally {
      setIsCheckingHealth(false);
    }
  }, []);

  React.useEffect(() => {
    let active = true;
    const poll = async () => {
      try {
        const res = await checkHealth();
        if (!active) return;
        setHealth(res);
        setHealthState(res.ffmpeg ? "online" : "degraded");
      } catch {
        if (!active) return;
        setHealth(null);
        setHealthState("offline");
      }
    };

    void poll();
    const timer = setInterval(() => {
      void poll();
    }, 30_000);

    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  // Debounce history search input
  React.useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedHistorySearch(historySearch);
      setHistoryOffset(0);
    }, 250);
    return () => clearTimeout(timer);
  }, [historySearch]);

  const triggerHistoryRefresh = React.useCallback((showSpinner = false) => {
    if (showSpinner) {
      setIsHistoryLoading(true);
    }
    setHistoryRefreshTick((tick) => tick + 1);
  }, []);

  React.useEffect(() => {
    let active = true;
    const reqId = ++historyReqIdRef.current;
    const queryKey = `${historyPageSize}|${historyOffset}|${historyMediaType}|${historyStatus}|${debouncedHistorySearch}|${historyDatePreset}|${historyCustomFrom}|${historyCustomTo}`;
    const isSameQuery = historyQueryKeyRef.current === queryKey;
    historyQueryKeyRef.current = queryKey;
    if (!isSameQuery) {
      loadedBatchCountsRef.current.clear();
    }

    const loadHistory = async () => {
      try {
        const dateRange = resolveHistoryDateRange(
          historyDatePreset,
          historyCustomFrom,
          historyCustomTo,
        );
        const res = await getHistory({
          limit: historyPageSize,
          offset: historyOffset,
          batch_preview_limit: HISTORY_BATCH_PREVIEW_LIMIT,
          media_type: historyMediaType,
          status: historyStatus,
          q: debouncedHistorySearch,
          ...dateRange,
        });
        if (!active || reqId !== historyReqIdRef.current) return;

        // If deleting entries emptied the current page, snap back to the last valid page
        if (res.entries.length === 0 && historyOffset > 0 && res.total > 0) {
          const lastValidOffset =
            Math.floor((res.total - 1) / historyPageSize) * historyPageSize;
          setHistoryOffset(lastValidOffset);
          return;
        }

        let nextEntries = res.entries;

        // On background refreshes for the same page/filters, preserve expanded batches
        // that the user already loaded additional tracks for
        if (isSameQuery && loadedBatchCountsRef.current.size > 0) {
          const batchesToTopUp = nextEntries.filter(
            (entry): entry is Extract<HistoryEntry, { kind: "batch" }> => {
              if (entry.kind !== "batch" || !entry.has_more_jobs) return false;
              const prevLoaded = loadedBatchCountsRef.current.get(
                entry.batch.id,
              );
              return (
                prevLoaded != null && prevLoaded > entry.jobs.length
              );
            },
          );

          if (batchesToTopUp.length > 0) {
            const expandedResults = await Promise.allSettled(
              batchesToTopUp.map((entry) => {
                const targetCount = Math.min(
                  loadedBatchCountsRef.current.get(entry.batch.id) ??
                    entry.jobs.length,
                  100,
                );
                return getHistoryBatchJobs(entry.batch.id, {
                  limit: targetCount,
                  offset: 0,
                  media_type: historyMediaType,
                  status: historyStatus,
                  q: debouncedHistorySearch,
                  ...dateRange,
                });
              }),
            );
            if (!active || reqId !== historyReqIdRef.current) return;

            const refreshedByBatchId = new Map<
              string,
              { jobs: JobResponse[]; total: number; hasMore: boolean }
            >();
            expandedResults.forEach((result, idx) => {
              if (result.status === "fulfilled") {
                const batchId = batchesToTopUp[idx].batch.id;
                refreshedByBatchId.set(batchId, {
                  jobs: result.value.items,
                  total: result.value.total,
                  hasMore: result.value.has_more,
                });
              }
            });

            if (refreshedByBatchId.size > 0) {
              nextEntries = nextEntries.map((entry) => {
                if (entry.kind !== "batch") return entry;
                const refreshed = refreshedByBatchId.get(entry.batch.id);
                if (!refreshed) return entry;
                return {
                  ...entry,
                  jobs: refreshed.jobs,
                  matched_count: refreshed.total,
                  has_more_jobs: refreshed.hasMore,
                };
              });
            }
          }
        }

        setHistoryEntries(nextEntries);
        setHistoryTotal(res.total);
        setHistoryTotalJobs(res.total_jobs);
        setHistoryError(null);

        // Keep completed items in the Live Queue aligned with fresh history state
        const freshById = new Map<string, JobResponse>();
        for (const entry of nextEntries) {
          if (entry.kind === "single") {
            freshById.set(entry.job.id, entry.job);
          } else {
            for (const job of entry.jobs) {
              freshById.set(job.id, job);
            }
          }
        }
        setQueueJobs((prev) => {
          let changed = false;
          const next = prev.map((existing) => {
            if (existing.status !== "completed") return existing;
            const fresh = freshById.get(existing.id);
            if (!fresh || fresh.status !== "completed") return existing;
            if (
              existing.file_available === fresh.file_available &&
              existing.expired_reason === fresh.expired_reason &&
              existing.download_url === fresh.download_url &&
              existing.updated_at === fresh.updated_at
            ) {
              return existing;
            }
            changed = true;
            return fresh;
          });
          return changed ? next : prev;
        });
      } catch (error) {
        if (!active || reqId !== historyReqIdRef.current) return;
        setHistoryError(
          getErrorMessage(error, "Failed to load download history."),
        );
      } finally {
        if (active && reqId === historyReqIdRef.current) {
          setIsHistoryLoading(false);
        }
      }
    };

    void loadHistory();
    return () => {
      active = false;
    };
  }, [
    historyPageSize,
    historyOffset,
    historyMediaType,
    historyStatus,
    debouncedHistorySearch,
    historyDatePreset,
    historyCustomFrom,
    historyCustomTo,
    historyRefreshTick,
  ]);

  // SSE subscription helpers
  const closeJobStream = React.useCallback((jobId: string) => {
    const unsub = jobStreamsRef.current.get(jobId);
    if (unsub) {
      unsub();
      jobStreamsRef.current.delete(jobId);
    }
  }, []);

  const closeBatchStream = React.useCallback((batchId: string) => {
    const unsub = batchStreamsRef.current.get(batchId);
    if (unsub) {
      unsub();
      batchStreamsRef.current.delete(batchId);
    }
  }, []);

  // Re-check completed queue items so cache eviction or TTL expiry updates the UI in place
  const syncCompletedQueueItems = React.useCallback(
    async (options?: { excludeJobId?: string; excludeBatchId?: string }) => {
      const jobIdsToCheck = queueJobsRef.current
        .filter(
          (job) =>
            job.status === "completed" &&
            job.file_available &&
            job.id !== options?.excludeJobId,
        )
        .map((job) => job.id);

      const batchIdsToCheck = batchesRef.current
        .filter(
          (batch) =>
            batch.id !== options?.excludeBatchId &&
            isTerminalBatchStatus(batch.status) &&
            batch.jobs.every((job) => isTerminalJobStatus(job.status)) &&
            batch.jobs.some(
              (job) => job.status === "completed" && job.file_available,
            ),
        )
        .map((batch) => batch.id);

      if (jobIdsToCheck.length === 0 && batchIdsToCheck.length === 0) {
        return;
      }

      const [jobResults, batchResults] = await Promise.all([
        Promise.allSettled(jobIdsToCheck.map((id) => getJob(id))),
        Promise.allSettled(batchIdsToCheck.map((id) => getBatch(id))),
      ]);

      const updatedJobs = new Map<string, JobResponse>();
      const missingJobIds = new Set<string>();
      jobResults.forEach((result, index) => {
        const id = jobIdsToCheck[index];
        if (result.status === "fulfilled") {
          updatedJobs.set(id, result.value);
        } else if (
          result.reason instanceof ApiError &&
          result.reason.status === 404
        ) {
          missingJobIds.add(id);
        }
      });

      const updatedBatches = new Map<string, BatchResponse>();
      const missingBatchIds = new Set<string>();
      batchResults.forEach((result, index) => {
        const id = batchIdsToCheck[index];
        if (result.status === "fulfilled") {
          updatedBatches.set(id, result.value);
        } else if (
          result.reason instanceof ApiError &&
          result.reason.status === 404
        ) {
          missingBatchIds.add(id);
        }
      });

      if (updatedJobs.size > 0 || missingJobIds.size > 0) {
        setQueueJobs((prev) => {
          let changed = false;
          const next: JobResponse[] = [];
          for (const existing of prev) {
            if (missingJobIds.has(existing.id)) {
              changed = true;
              continue;
            }
            const fresh = updatedJobs.get(existing.id);
            if (
              fresh &&
              existing.status === "completed" &&
              fresh.status === "completed" &&
              (existing.file_available !== fresh.file_available ||
                existing.expired_reason !== fresh.expired_reason ||
                existing.download_url !== fresh.download_url ||
                existing.updated_at !== fresh.updated_at)
            ) {
              changed = true;
              next.push(fresh);
            } else {
              next.push(existing);
            }
          }
          return changed ? next : prev;
        });

        setHistoryEntries((prev) =>
          applyJobSyncToHistoryEntries(prev, updatedJobs, missingJobIds),
        );
      }

      if (updatedBatches.size > 0 || missingBatchIds.size > 0) {
        setBatches((prev) => {
          let changed = false;
          const next: BatchResponse[] = [];
          for (const existing of prev) {
            if (missingBatchIds.has(existing.id)) {
              changed = true;
              continue;
            }
            const fresh = updatedBatches.get(existing.id);
            if (
              fresh &&
              isTerminalBatchStatus(existing.status) &&
              existing.jobs.every((job) => isTerminalJobStatus(job.status)) &&
              isTerminalBatchStatus(fresh.status)
            ) {
              changed = true;
              next.push(fresh);
            } else {
              next.push(existing);
            }
          }
          return changed ? next : prev;
        });
      }

      if (missingJobIds.size > 0 || missingBatchIds.size > 0) {
        updatePersonalQueue((prev) =>
          removeTrackedItems(prev, missingJobIds, missingBatchIds),
        );
      }
    },
    [updatePersonalQueue],
  );

  const applyJobUpdate = React.useCallback(
    (updatedJob: JobResponse) => {
      setQueueJobs((prev) => upsertJobList(prev, updatedJob));
      setHistoryEntries((prev) => updateJobInHistoryEntries(prev, updatedJob));

      if (isTerminalJobStatus(updatedJob.status)) {
        closeJobStream(updatedJob.id);
        if (!announcedTerminalRef.current.has(updatedJob.id)) {
          announcedTerminalRef.current.add(updatedJob.id);
          if (updatedJob.status === "completed") {
            const autoHref = resolveFileUrl(updatedJob.download_url);
            const shouldAutoSave =
              autoDownloadRef.current &&
              updatedJob.file_available &&
              Boolean(autoHref) &&
              !autoDownloadedRef.current.has(updatedJob.id);

            if (shouldAutoSave && autoHref) {
              autoDownloadedRef.current.add(updatedJob.id);
              updatePersonalQueue((prev) =>
                markJobDownloaded(prev, updatedJob.id),
              );
              triggerBrowserDownload(autoHref, updatedJob.file_name);
            }

            toast.success(`Ready: ${updatedJob.title}`, {
              description: shouldAutoSave
                ? `${updatedJob.media_type.toUpperCase()} · ${
                    updatedJob.matched_quality || updatedJob.requested_quality
                  } · Saving automatically...`
                : `${updatedJob.media_type.toUpperCase()} · ${
                    updatedJob.matched_quality || updatedJob.requested_quality
                  }`,
            });
            announce(`Download completed for ${updatedJob.title}`);
          } else if (updatedJob.status === "failed") {
            toast.error(`Failed: ${updatedJob.title}`, {
              description: updatedJob.error_message || "Conversion failed.",
            });
            announce(`Download failed for ${updatedJob.title}`);
          } else if (updatedJob.status === "cancelled") {
            announce(`Download cancelled for ${updatedJob.title}`);
          }
          triggerHistoryRefresh(false);
          if (updatedJob.status === "completed") {
            void syncCompletedQueueItems({ excludeJobId: updatedJob.id });
          }
        }
      }
    },
    [
      announce,
      closeJobStream,
      syncCompletedQueueItems,
      triggerHistoryRefresh,
      updatePersonalQueue,
    ],
  );

  const applyBatchUpdate = React.useCallback(
    (updatedBatch: BatchResponse) => {
      setBatches((prev) => upsertBatchList(prev, updatedBatch));

      const allItemsTerminal =
        updatedBatch.jobs.length > 0 &&
        updatedBatch.jobs.every((item) => isTerminalJobStatus(item.status));

      if (isTerminalBatchStatus(updatedBatch.status) && allItemsTerminal) {
        closeBatchStream(updatedBatch.id);
        const key = `batch:${updatedBatch.id}`;
        if (!announcedTerminalRef.current.has(key)) {
          announcedTerminalRef.current.add(key);
          if (
            updatedBatch.status === "completed" ||
            updatedBatch.status === "partial_failed"
          ) {
            const zipHref = resolveFileUrl(updatedBatch.zip_download_url);
            const shouldAutoSaveZip =
              autoDownloadRef.current &&
              updatedBatch.zip_ready &&
              Boolean(zipHref) &&
              !autoDownloadedRef.current.has(key);

            if (shouldAutoSaveZip && zipHref) {
              autoDownloadedRef.current.add(key);
              updatePersonalQueue((prev) =>
                markBatchDownloaded(prev, updatedBatch.id),
              );
              triggerBrowserDownload(zipHref);
            }

            if (updatedBatch.status === "completed") {
              toast.success(`Batch ready: ${updatedBatch.title}`, {
                description: shouldAutoSaveZip
                  ? `${updatedBatch.completed_items} tracks packaged into ZIP · Saving automatically...`
                  : updatedBatch.zip_ready
                    ? `${updatedBatch.completed_items} tracks packaged into ZIP.`
                    : `${updatedBatch.completed_items} tracks completed.`,
              });
              announce(`Batch download completed for ${updatedBatch.title}`);
            } else {
              toast.warning(
                `Batch finished with issues: ${updatedBatch.title}`,
                {
                  description: shouldAutoSaveZip
                    ? `${updatedBatch.completed_items} completed, ${updatedBatch.failed_items} failed · Saving ZIP automatically...`
                    : `${updatedBatch.completed_items} completed, ${updatedBatch.failed_items} failed.`,
                },
              );
              announce(
                `Batch finished with ${updatedBatch.failed_items} failed items`,
              );
            }
          } else if (updatedBatch.status === "failed") {
            toast.error(`Batch failed: ${updatedBatch.title}`);
            announce(`Batch failed for ${updatedBatch.title}`);
          }
          triggerHistoryRefresh(false);
          void syncCompletedQueueItems({ excludeBatchId: updatedBatch.id });
        }
      }
    },
    [
      announce,
      closeBatchStream,
      syncCompletedQueueItems,
      triggerHistoryRefresh,
      updatePersonalQueue,
    ],
  );

  const ensureJobSubscription = React.useCallback(
    (jobId: string) => {
      if (jobStreamsRef.current.has(jobId)) return;

      const unsubscribe = subscribeJobEvents(
        jobId,
        applyJobUpdate,
        (permanentlyClosed) => {
          if (!permanentlyClosed) return;
          jobStreamsRef.current.delete(jobId);
          void getJob(jobId)
            .then((fresh) => {
              applyJobUpdate(fresh);
            })
            .catch(() => {
              // Periodic active-queue reconciliation will retry if still active
            });
        },
      );

      jobStreamsRef.current.set(jobId, unsubscribe);
    },
    [applyJobUpdate],
  );

  const ensureBatchSubscription = React.useCallback(
    (batchId: string) => {
      if (batchStreamsRef.current.has(batchId)) return;

      const unsubscribe = subscribeBatchEvents(
        batchId,
        applyBatchUpdate,
        (permanentlyClosed) => {
          if (!permanentlyClosed) return;
          batchStreamsRef.current.delete(batchId);
          void getBatch(batchId)
            .then((fresh) => {
              applyBatchUpdate(fresh);
            })
            .catch(() => {
              // Periodic active-queue reconciliation will retry if still active
            });
        },
      );

      batchStreamsRef.current.set(batchId, unsubscribe);
    },
    [applyBatchUpdate],
  );

  // Hydrate ONLY this browser's personal queue from localStorage on mount.
  // Any item previously clicked to Download is pruned immediately on reload.
  React.useEffect(() => {
    let active = true;

    const hydratePersonalQueue = async () => {
      const pruned = pruneDownloadedOnReload(loadPersonalQueue());
      savePersonalQueue(pruned);
      setPersonalQueue(pruned);

      if (pruned.jobs.length === 0 && pruned.batches.length === 0) {
        setQueueJobs([]);
        setBatches([]);
        setIsQueueLoading(false);
        return;
      }

      try {
        const [jobResults, batchResults] = await Promise.all([
          Promise.allSettled(pruned.jobs.map((entry) => getJob(entry.id))),
          Promise.allSettled(pruned.batches.map((entry) => getBatch(entry.id))),
        ]);
        if (!active) return;

        const staleJobIds = new Set<string>();
        const staleBatchIds = new Set<string>();
        const hydratedJobs: JobResponse[] = [];
        const hydratedBatches: BatchResponse[] = [];

        jobResults.forEach((result, index) => {
          const trackedId = pruned.jobs[index].id;
          if (result.status === "rejected") {
            if (
              result.reason instanceof ApiError &&
              result.reason.status === 404
            ) {
              staleJobIds.add(trackedId);
            }
            return;
          }
          const job = result.value;
          // Drop completed jobs whose cached file already expired (still in History)
          if (job.status === "completed" && !job.file_available) {
            staleJobIds.add(job.id);
            return;
          }
          hydratedJobs.push(job);
          if (isTerminalJobStatus(job.status)) {
            announcedTerminalRef.current.add(job.id);
          } else {
            ensureJobSubscription(job.id);
          }
        });

        batchResults.forEach((result, index) => {
          const trackedId = pruned.batches[index].id;
          if (result.status === "rejected") {
            if (
              result.reason instanceof ApiError &&
              result.reason.status === 404
            ) {
              staleBatchIds.add(trackedId);
            }
            return;
          }
          const batch = result.value;
          const allTerminal =
            batch.jobs.length > 0 &&
            batch.jobs.every((j) => isTerminalJobStatus(j.status));
          const hasAvailableFile = batch.jobs.some((j) => j.file_available);
          if (
            isTerminalBatchStatus(batch.status) &&
            allTerminal &&
            batch.completed_items > 0 &&
            !hasAvailableFile
          ) {
            staleBatchIds.add(batch.id);
            return;
          }
          hydratedBatches.push(batch);
          if (isTerminalBatchStatus(batch.status) && allTerminal) {
            announcedTerminalRef.current.add(`batch:${batch.id}`);
          } else {
            ensureBatchSubscription(batch.id);
          }
        });

        setQueueJobs(hydratedJobs.slice(0, MAX_RECENT_QUEUE_JOBS));
        setBatches(hydratedBatches.slice(0, MAX_RECENT_BATCHES));

        if (staleJobIds.size > 0 || staleBatchIds.size > 0) {
          updatePersonalQueue((prev) =>
            removeTrackedItems(prev, staleJobIds, staleBatchIds),
          );
        }
      } finally {
        if (active) {
          setIsQueueLoading(false);
        }
      }
    };

    void hydratePersonalQueue();

    const jobStreams = jobStreamsRef.current;
    const batchStreams = batchStreamsRef.current;

    return () => {
      active = false;
      inspectAbortRef.current?.abort();
      jobStreams.forEach((unsub) => unsub());
      jobStreams.clear();
      batchStreams.forEach((unsub) => unsub());
      batchStreams.clear();
    };
  }, [ensureBatchSubscription, ensureJobSubscription, updatePersonalQueue]);

  // Safety-net reconciliation while any job/batch is active so dropped SSE streams never leave the UI stuck
  const hasActiveQueueItems =
    queueJobs.some((job) => !isTerminalJobStatus(job.status)) ||
    batches.some(
      (batch) =>
        !isTerminalBatchStatus(batch.status) ||
        batch.jobs.some((job) => !isTerminalJobStatus(job.status)),
    );

  React.useEffect(() => {
    if (!hasActiveQueueItems) return;
    let active = true;

    const reconcileActive = async () => {
      const activeJobIds = queueJobsRef.current
        .filter((job) => !isTerminalJobStatus(job.status))
        .map((job) => job.id);
      const activeBatchIds = batchesRef.current
        .filter(
          (batch) =>
            !isTerminalBatchStatus(batch.status) ||
            batch.jobs.some((job) => !isTerminalJobStatus(job.status)),
        )
        .map((batch) => batch.id);

      const [jobResults, batchResults] = await Promise.all([
        Promise.allSettled(activeJobIds.map((id) => getJob(id))),
        Promise.allSettled(activeBatchIds.map((id) => getBatch(id))),
      ]);
      if (!active) return;

      for (const result of jobResults) {
        if (result.status !== "fulfilled") continue;
        const fresh = result.value;
        applyJobUpdate(fresh);
        if (!isTerminalJobStatus(fresh.status)) {
          ensureJobSubscription(fresh.id);
        }
      }

      for (const result of batchResults) {
        if (result.status !== "fulfilled") continue;
        const fresh = result.value;
        applyBatchUpdate(fresh);
        const allTerminal =
          fresh.jobs.length > 0 &&
          fresh.jobs.every((job) => isTerminalJobStatus(job.status));
        if (!isTerminalBatchStatus(fresh.status) || !allTerminal) {
          ensureBatchSubscription(fresh.id);
        }
      }
    };

    const timer = window.setInterval(() => {
      void reconcileActive();
    }, 3_000);

    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [
    applyBatchUpdate,
    applyJobUpdate,
    ensureBatchSubscription,
    ensureJobSubscription,
    hasActiveQueueItems,
  ]);

  // Auto-dismiss downloaded items after 2 minutes while staying on the page
  React.useEffect(() => {
    const dismissExpired = () => {
      const { expiredJobIds, expiredBatchIds } =
        getAutoDismissInfo(personalQueue);
      if (expiredJobIds.size === 0 && expiredBatchIds.size === 0) {
        return;
      }
      expiredJobIds.forEach((id) => closeJobStream(id));
      expiredBatchIds.forEach((id) => closeBatchStream(id));
      setQueueJobs((prev) => prev.filter((item) => !expiredJobIds.has(item.id)));
      setBatches((prev) => prev.filter((item) => !expiredBatchIds.has(item.id)));
      updatePersonalQueue((prev) =>
        removeTrackedItems(prev, expiredJobIds, expiredBatchIds),
      );
    };

    const { expiredJobIds, expiredBatchIds, nextWakeMs } =
      getAutoDismissInfo(personalQueue);

    if (expiredJobIds.size > 0 || expiredBatchIds.size > 0) {
      dismissExpired();
      return;
    }

    if (nextWakeMs === null) return;

    const timer = window.setTimeout(
      dismissExpired,
      Math.max(250, nextWakeMs + 50),
    );
    return () => window.clearTimeout(timer);
  }, [closeBatchStream, closeJobStream, personalQueue, updatePersonalQueue]);

  // Keep personal queue state synced across browser tabs on the same device
  React.useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== PERSONAL_QUEUE_STORAGE_KEY) return;
      const latest = loadPersonalQueue();
      setPersonalQueue(latest);
      const trackedJobIds = new Set(latest.jobs.map((e) => e.id));
      const trackedBatchIds = new Set(latest.batches.map((e) => e.id));
      setQueueJobs((prev) => prev.filter((item) => trackedJobIds.has(item.id)));
      setBatches((prev) => prev.filter((item) => trackedBatchIds.has(item.id)));
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void syncCompletedQueueItems();
        triggerHistoryRefresh(false);
      }
    };
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [syncCompletedQueueItems, triggerHistoryRefresh]);

  // Inspect YouTube video or playlist
  const handleInspect = React.useCallback(
    async (
      link: string,
      options?: { mode?: InfoMode; refresh?: boolean },
    ) => {
      inspectAbortRef.current?.abort();
      const controller = new AbortController();
      inspectAbortRef.current = controller;

      setIsInspecting(true);
      setInspectError(null);

      try {
        const result = await fetchMediaInfo(
          {
            link,
            mode: options?.mode ?? "auto",
            refresh: options?.refresh ?? forceRefresh,
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setMediaInfo(result);
        announce(
          result.kind === "playlist"
            ? `Loaded playlist ${result.title} with ${result.entry_count} videos`
            : `Loaded video ${result.title}`,
        );
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") {
          return;
        }
        const message = getErrorMessage(
          error,
          "Could not extract media metadata for this link.",
        );
        setInspectError(message);
        setMediaInfo(null);
      } finally {
        if (inspectAbortRef.current === controller) {
          setIsInspecting(false);
        }
      }
    },
    [announce, forceRefresh],
  );

  const handleSwitchToPlaylist = React.useCallback(() => {
    if (!mediaInfo || mediaInfo.kind !== "video") return;
    const playlistUrl = mediaInfo.playlist_id
      ? `https://www.youtube.com/playlist?list=${encodeURIComponent(mediaInfo.playlist_id)}`
      : url.trim();
    if (!playlistUrl) return;
    setUrl(playlistUrl);
    void handleInspect(playlistUrl, {
      mode: "playlist",
      refresh: forceRefresh,
    });
  }, [forceRefresh, handleInspect, mediaInfo, url]);

  const handleInspectPlaylistVideo = React.useCallback(
    (entryUrl: string) => {
      setUrl(entryUrl);
      void handleInspect(entryUrl, { mode: "video", refresh: forceRefresh });
    },
    [forceRefresh, handleInspect],
  );

  // Start single video conversion
  const handleCreateDownload = React.useCallback(
    async (option: DownloadOption) => {
      if (!mediaInfo || mediaInfo.kind !== "video") return;
      setIsSubmittingJob(true);
      try {
        const job = await createDownload({
          link: mediaInfo.url,
          option,
        });
        const alreadyActiveOnDevice = queueJobsRef.current.some(
          (existing) =>
            existing.id === job.id && !isTerminalJobStatus(existing.status),
        );
        const joinedInFlightJob =
          alreadyActiveOnDevice ||
          job.status === "downloading" ||
          job.status === "converting";

        updatePersonalQueue((prev) => addTrackedJob(prev, job.id));
        setQueueJobs((prev) => upsertJobList(prev, job));

        if (job.cache_hit && job.status === "completed") {
          announcedTerminalRef.current.add(job.id);
          const autoHref = resolveFileUrl(job.download_url);
          const shouldAutoSave =
            autoDownloadRef.current &&
            job.file_available &&
            Boolean(autoHref) &&
            !autoDownloadedRef.current.has(job.id);
          if (shouldAutoSave && autoHref) {
            autoDownloadedRef.current.add(job.id);
            updatePersonalQueue((prev) => markJobDownloaded(prev, job.id));
            triggerBrowserDownload(autoHref, job.file_name);
          }
          toast.success(`Cache hit: ${job.title}`, {
            description: shouldAutoSave
              ? "Cached file is saving automatically..."
              : "File is ready for immediate download.",
          });
          announce(`Cached download ready for ${job.title}`);
        } else if (!isTerminalJobStatus(job.status)) {
          announcedTerminalRef.current.delete(job.id);
          ensureJobSubscription(job.id);
          if (joinedInFlightJob) {
            toast.info(`Already in progress: ${job.title}`, {
              description: "Attached to the active conversion instead of duplicating it.",
            });
            announce(`Attached to active download for ${job.title}`);
          } else {
            toast.info(`Queued: ${job.title}`, {
              description: `${option.type.toUpperCase()} · ${option.quality}`,
            });
            announce(`Queued ${option.type} download for ${job.title}`);
          }
        }

        triggerHistoryRefresh(false);
      } catch (error) {
        toast.error("Failed to queue download", {
          description: getErrorMessage(
            error,
            "The backend rejected the download request.",
          ),
        });
      } finally {
        setIsSubmittingJob(false);
      }
    },
    [
      announce,
      ensureJobSubscription,
      mediaInfo,
      triggerHistoryRefresh,
      updatePersonalQueue,
    ],
  );

  const registerCreatedBatch = React.useCallback(
    (batch: BatchResponse, option: DownloadOption) => {
      updatePersonalQueue((prev) => addTrackedBatch(prev, batch.id));
      setBatches((prev) => upsertBatchList(prev, batch));

      const allTerminal =
        batch.jobs.length > 0 &&
        batch.jobs.every((j) => isTerminalJobStatus(j.status));
      if (!isTerminalBatchStatus(batch.status) || !allTerminal) {
        announcedTerminalRef.current.delete(`batch:${batch.id}`);
        autoDownloadedRef.current.delete(`batch:${batch.id}`);
        ensureBatchSubscription(batch.id);
        toast.info(`Batch queued: ${batch.title}`, {
          description: `${batch.total_items} videos · ${option.type.toUpperCase()} ${option.quality}`,
        });
      } else {
        const key = `batch:${batch.id}`;
        announcedTerminalRef.current.add(key);
        const zipHref = resolveFileUrl(batch.zip_download_url);
        const shouldAutoSaveZip =
          autoDownloadRef.current &&
          batch.zip_ready &&
          Boolean(zipHref) &&
          !autoDownloadedRef.current.has(key);
        if (shouldAutoSaveZip && zipHref) {
          autoDownloadedRef.current.add(key);
          updatePersonalQueue((prev) => markBatchDownloaded(prev, batch.id));
          triggerBrowserDownload(zipHref);
        }
        toast.success(`Batch ready: ${batch.title}`, {
          description: shouldAutoSaveZip
            ? `${batch.completed_items} cached tracks · Saving ZIP automatically...`
            : `${batch.completed_items} tracks ready for download.`,
        });
      }

      announce(
        `Queued batch download of ${batch.total_items} videos from ${batch.title}`,
      );
      triggerHistoryRefresh(false);
    },
    [
      announce,
      ensureBatchSubscription,
      triggerHistoryRefresh,
      updatePersonalQueue,
    ],
  );

  // Start playlist batch conversion
  const handleCreateBatch = React.useCallback(
    async (videoIds: string[], option: DownloadOption) => {
      if (!mediaInfo || mediaInfo.kind !== "playlist") return;
      setIsSubmittingJob(true);
      try {
        const batch = await createBatch({
          link: mediaInfo.url,
          video_ids: videoIds,
          option,
        });
        registerCreatedBatch(batch, option);
      } catch (error) {
        toast.error("Failed to queue playlist batch", {
          description: getErrorMessage(
            error,
            "The backend rejected the batch download request.",
          ),
        });
      } finally {
        setIsSubmittingJob(false);
      }
    },
    [mediaInfo, registerCreatedBatch],
  );

  // Re-queue an entire playlist from its history accordion using the same format/quality
  const handleRedownloadBatch = React.useCallback(
    async (batch: HistoryBatchSummary) => {
      const link = resolveYouTubePlaylistUrl(batch.source_url, batch.playlist_id);
      if (!link) {
        toast.error("Cannot re-download playlist", {
          description: "This history entry does not include a playlist URL.",
        });
        return;
      }

      const option: DownloadOption = {
        type: batch.media_type,
        quality: batch.requested_quality,
      };

      setBatchBusy(batch.id, true);
      try {
        const created = await createBatch({ link, option });
        registerCreatedBatch(created, option);
      } catch (error) {
        toast.error("Failed to re-download playlist", {
          description: getErrorMessage(
            error,
            "The backend rejected the batch download request.",
          ),
        });
      } finally {
        setBatchBusy(batch.id, false);
      }
    },
    [registerCreatedBatch, setBatchBusy],
  );

  // Cancel active job
  const handleCancelJob = React.useCallback(
    async (jobId: string) => {
      setJobBusy(jobId, true);
      try {
        const updated = await cancelJob(jobId);
        closeJobStream(jobId);
        announcedTerminalRef.current.add(updated.id);

        if (updated.batch_id) {
          try {
            const refreshedBatch = await getBatch(updated.batch_id);
            setBatches((prev) => upsertBatchList(prev, refreshedBatch));
          } catch {
            // SSE or next history refresh will reconcile
          }
        } else {
          setQueueJobs((prev) => upsertJobList(prev, updated));
        }

        toast.info(`Cancelled: ${updated.title}`);
        announce(`Cancelled ${updated.title}`);
        triggerHistoryRefresh(false);
      } catch (error) {
        toast.error("Unable to cancel job", {
          description: getErrorMessage(error, "Cancel request failed."),
        });
      } finally {
        setJobBusy(jobId, false);
      }
    },
    [announce, closeJobStream, setJobBusy, triggerHistoryRefresh],
  );

  // Retry failed/cancelled/expired job
  const handleRetryJob = React.useCallback(
    async (jobId: string) => {
      setJobBusy(jobId, true);
      try {
        const retried = await retryJob(jobId);
        announcedTerminalRef.current.delete(retried.id);
        autoDownloadedRef.current.delete(retried.id);

        if (retried.batch_id) {
          announcedTerminalRef.current.delete(`batch:${retried.batch_id}`);
          autoDownloadedRef.current.delete(`batch:${retried.batch_id}`);
          try {
            const refreshedBatch = await getBatch(retried.batch_id);
            updatePersonalQueue((prev) =>
              resetBatchTrackDownload(prev, refreshedBatch.id, retried.id),
            );
            setBatches((prev) => upsertBatchList(prev, refreshedBatch));
            ensureBatchSubscription(refreshedBatch.id);
          } catch {
            updatePersonalQueue((prev) => addTrackedJob(prev, retried.id));
            setQueueJobs((prev) => upsertJobList(prev, retried));
            if (!isTerminalJobStatus(retried.status)) {
              ensureJobSubscription(retried.id);
            }
          }
        } else {
          updatePersonalQueue((prev) => addTrackedJob(prev, retried.id));
          setQueueJobs((prev) => upsertJobList(prev, retried));
          if (!isTerminalJobStatus(retried.status)) {
            ensureJobSubscription(retried.id);
          }
        }

        toast.info(`Re-queued: ${retried.title}`);
        announce(`Re-queued ${retried.title}`);
        triggerHistoryRefresh(false);
      } catch (error) {
        toast.error("Unable to retry job", {
          description: getErrorMessage(error, "Retry request failed."),
        });
      } finally {
        setJobBusy(jobId, false);
      }
    },
    [
      announce,
      ensureBatchSubscription,
      ensureJobSubscription,
      setJobBusy,
      triggerHistoryRefresh,
      updatePersonalQueue,
    ],
  );

  // Cancel all active jobs in a playlist batch
  const handleCancelBatch = React.useCallback(
    async (batchId: string) => {
      setBatchBusy(batchId, true);
      try {
        const updated = await cancelBatch(batchId);
        closeBatchStream(batchId);
        announcedTerminalRef.current.add(`batch:${updated.id}`);
        for (const job of updated.jobs) {
          if (isTerminalJobStatus(job.status)) {
            closeJobStream(job.id);
            announcedTerminalRef.current.add(job.id);
          }
        }
        setBatches((prev) => upsertBatchList(prev, updated));
        toast.info(`Cancelled remaining tracks: ${updated.title}`);
        announce(`Cancelled active tracks in ${updated.title}`);
        triggerHistoryRefresh(false);
      } catch (error) {
        toast.error("Unable to cancel batch", {
          description: getErrorMessage(error, "Batch cancel request failed."),
        });
      } finally {
        setBatchBusy(batchId, false);
      }
    },
    [
      announce,
      closeBatchStream,
      closeJobStream,
      setBatchBusy,
      triggerHistoryRefresh,
    ],
  );

  // Retry all failed or cancelled jobs in a playlist batch
  const handleRetryFailedBatch = React.useCallback(
    async (batchId: string) => {
      setBatchBusy(batchId, true);
      try {
        const updated = await retryFailedBatchJobs(batchId);
        announcedTerminalRef.current.delete(`batch:${updated.id}`);
        autoDownloadedRef.current.delete(`batch:${updated.id}`);
        const requeuedIds = updated.jobs
          .filter((job) => !isTerminalJobStatus(job.status))
          .map((job) => job.id);
        for (const jobId of requeuedIds) {
          announcedTerminalRef.current.delete(jobId);
          autoDownloadedRef.current.delete(jobId);
        }
        updatePersonalQueue((prev) =>
          resetBatchTracksDownload(prev, updated.id, requeuedIds),
        );
        setBatches((prev) => upsertBatchList(prev, updated));
        ensureBatchSubscription(updated.id);
        toast.info(`Re-queued failed tracks: ${updated.title}`, {
          description: `${requeuedIds.length} ${
            requeuedIds.length === 1 ? "track" : "tracks"
          } queued.`,
        });
        announce(`Re-queued failed tracks in ${updated.title}`);
        triggerHistoryRefresh(false);
      } catch (error) {
        toast.error("Unable to retry failed tracks", {
          description: getErrorMessage(error, "Batch retry request failed."),
        });
      } finally {
        setBatchBusy(batchId, false);
      }
    },
    [
      announce,
      ensureBatchSubscription,
      setBatchBusy,
      triggerHistoryRefresh,
      updatePersonalQueue,
    ],
  );

  // Track user download clicks & manual dismiss / clear on personal queue
  const handleMarkJobDownloaded = React.useCallback(
    (jobId: string, batchId?: string | null) => {
      if (batchId) {
        const targetBatch = batches.find((b) => b.id === batchId);
        const availableTrackIds = targetBatch
          ? targetBatch.jobs.filter((j) => j.file_available).map((j) => j.id)
          : [];
        const batchIsTerminal = targetBatch
          ? isTerminalBatchStatus(targetBatch.status) &&
            targetBatch.jobs.every((j) => isTerminalJobStatus(j.status))
          : false;
        updatePersonalQueue((prev) =>
          markBatchTrackDownloaded(
            prev,
            batchId,
            jobId,
            availableTrackIds,
            batchIsTerminal,
          ),
        );
      } else {
        updatePersonalQueue((prev) => markJobDownloaded(prev, jobId));
      }
    },
    [batches, updatePersonalQueue],
  );

  const handleMarkBatchDownloaded = React.useCallback(
    (batchId: string) => {
      updatePersonalQueue((prev) => markBatchDownloaded(prev, batchId));
    },
    [updatePersonalQueue],
  );

  // Verify file availability before triggering a native streaming download
  const handleDownloadJob = React.useCallback(
    async (job: JobResponse, batchId?: string | null) => {
      setJobBusy(job.id, true);
      try {
        const latest = await getJob(job.id);
        setQueueJobs((prev) =>
          prev.some((item) => item.id === latest.id)
            ? prev.map((item) => (item.id === latest.id ? latest : item))
            : prev,
        );
        setHistoryEntries((prev) => updateJobInHistoryEntries(prev, latest));

        const href = resolveFileUrl(latest.download_url);
        if (!latest.file_available || !href) {
          if (latest.batch_id) {
            try {
              const latestBatch = await getBatch(latest.batch_id);
              setBatches((prev) =>
                prev.some((b) => b.id === latestBatch.id)
                  ? prev.map((b) =>
                      b.id === latestBatch.id ? latestBatch : b,
                    )
                  : prev,
              );
            } catch {
              // Ignore parent batch refresh failure during single-track check
            }
          }
          const reasonText = formatExpiredReason(latest.expired_reason);
          toast.error("File no longer available", {
            description: `${reasonText} Re-queue "${latest.title}" to download again.`,
            action: {
              label: "Re-queue",
              onClick: () => void handleRetryJob(latest.id),
            },
          });
          announce(`Download expired for ${latest.title}`);
          triggerHistoryRefresh(false);
          return;
        }

        handleMarkJobDownloaded(latest.id, batchId ?? latest.batch_id);
        triggerBrowserDownload(href, latest.file_name);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          closeJobStream(job.id);
          updatePersonalQueue((prev) => removeTrackedJob(prev, job.id));
          setQueueJobs((prev) => prev.filter((item) => item.id !== job.id));
          setHistoryEntries(
            (prev) => removeJobFromHistoryEntries(prev, job.id).entries,
          );
          toast.error("Download not found", {
            description: `"${job.title}" was already deleted from history.`,
          });
          triggerHistoryRefresh(false);
          return;
        }
        toast.error("Could not start download", {
          description: getErrorMessage(
            error,
            "Failed to verify download availability.",
          ),
        });
      } finally {
        setJobBusy(job.id, false);
      }
    },
    [
      announce,
      closeJobStream,
      handleMarkJobDownloaded,
      handleRetryJob,
      setJobBusy,
      triggerHistoryRefresh,
      updatePersonalQueue,
    ],
  );

  // Verify batch ZIP availability before triggering a native streaming download
  const handleDownloadBatchZip = React.useCallback(
    async (batch: Pick<BatchResponse, "id" | "title">) => {
      setBatchBusy(batch.id, true);
      try {
        const latest = await getBatch(batch.id);
        setBatches((prev) =>
          prev.some((item) => item.id === latest.id)
            ? prev.map((item) => (item.id === latest.id ? latest : item))
            : prev,
        );

        const href = resolveFileUrl(latest.zip_download_url);
        if (!latest.zip_ready || !href) {
          toast.error("ZIP archive unavailable", {
            description:
              "Cached files for this batch have expired. Re-queue individual tracks below to download again.",
          });
          announce(`ZIP archive unavailable for ${latest.title}`);
          triggerHistoryRefresh(false);
          return;
        }

        handleMarkBatchDownloaded(latest.id);
        triggerBrowserDownload(href);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          closeBatchStream(batch.id);
          updatePersonalQueue((prev) => removeTrackedBatch(prev, batch.id));
          setBatches((prev) => prev.filter((item) => item.id !== batch.id));
          toast.error("Batch not found", {
            description: `"${batch.title}" is no longer available.`,
          });
          triggerHistoryRefresh(false);
          return;
        }
        toast.error("Could not download ZIP", {
          description: getErrorMessage(
            error,
            "Failed to verify batch ZIP availability.",
          ),
        });
      } finally {
        setBatchBusy(batch.id, false);
      }
    },
    [
      announce,
      closeBatchStream,
      handleMarkBatchDownloaded,
      setBatchBusy,
      triggerHistoryRefresh,
      updatePersonalQueue,
    ],
  );

  const handleDismissJob = React.useCallback(
    (jobId: string) => {
      closeJobStream(jobId);
      setQueueJobs((prev) => prev.filter((item) => item.id !== jobId));
      updatePersonalQueue((prev) => removeTrackedJob(prev, jobId));
    },
    [closeJobStream, updatePersonalQueue],
  );

  const handleDismissBatch = React.useCallback(
    (batchId: string) => {
      closeBatchStream(batchId);
      setBatches((prev) => prev.filter((item) => item.id !== batchId));
      updatePersonalQueue((prev) => removeTrackedBatch(prev, batchId));
    },
    [closeBatchStream, updatePersonalQueue],
  );

  const handleClearFinishedQueue = React.useCallback(() => {
    const finishedJobIds = new Set(
      queueJobs
        .filter((j) => isTerminalJobStatus(j.status))
        .map((j) => j.id),
    );
    const finishedBatchIds = new Set(
      batches
        .filter(
          (b) =>
            isTerminalBatchStatus(b.status) &&
            b.jobs.every((j) => isTerminalJobStatus(j.status)),
        )
        .map((b) => b.id),
    );
    if (finishedJobIds.size === 0 && finishedBatchIds.size === 0) return;

    finishedJobIds.forEach((id) => closeJobStream(id));
    finishedBatchIds.forEach((id) => closeBatchStream(id));
    setQueueJobs((prev) => prev.filter((item) => !finishedJobIds.has(item.id)));
    setBatches((prev) => prev.filter((item) => !finishedBatchIds.has(item.id)));
    updatePersonalQueue((prev) =>
      removeTrackedItems(prev, finishedJobIds, finishedBatchIds),
    );
    announce("Cleared finished items from your queue");
  }, [
    announce,
    batches,
    closeBatchStream,
    closeJobStream,
    queueJobs,
    updatePersonalQueue,
  ]);

  // Delete job from persistent history (soft-delete with a 15-second undo window)
  const handleDeleteHistoryJob = React.useCallback(
    async (job: JobResponse) => {
      const jobId = job.id;
      setJobBusy(jobId, true);
      try {
        await deleteHistoryItem(jobId);
        closeJobStream(jobId);
        updatePersonalQueue((prev) => removeTrackedJob(prev, jobId));
        setQueueJobs((prev) => prev.filter((item) => item.id !== jobId));
        setBatches((prev) =>
          prev.map((batch) =>
            batch.jobs.some((j) => j.id === jobId)
              ? {
                  ...batch,
                  jobs: batch.jobs.filter((j) => j.id !== jobId),
                }
              : batch,
          ),
        );
        const deletionPreview = removeJobFromHistoryEntries(
          historyEntriesRef.current,
          jobId,
        );
        setHistoryEntries(
          (prev) => removeJobFromHistoryEntries(prev, jobId).entries,
        );
        if (deletionPreview.removedEntry) {
          setHistoryTotal((prev) => Math.max(0, prev - 1));
        }
        if (deletionPreview.removedJob) {
          setHistoryTotalJobs((prev) => Math.max(0, prev - 1));
        }

        const undoToastId = toast.success("Removed from download history", {
          description: job.title,
          duration: 15_000,
          action: (
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="ml-1 shrink-0 gap-1 rounded-full border-status-success/40 bg-status-success/15 px-2.5 text-status-success shadow-xs transition-colors hover:bg-status-success/25 hover:text-status-success"
              onClick={() => {
                toast.dismiss(undoToastId);
                void (async () => {
                  try {
                    await restoreHistoryItem(jobId);
                    toast.info("Restored to download history", {
                      description: job.title,
                    });
                    announce("Restored item to download history");
                    triggerHistoryRefresh(false);
                  } catch (restoreError) {
                    toast.error("Could not restore history item", {
                      description: getErrorMessage(
                        restoreError,
                        "The undo window may have expired.",
                      ),
                    });
                    triggerHistoryRefresh(false);
                  }
                })();
              }}
            >
              <RotateCcw aria-hidden="true" className="size-3" />
              Undo
            </Button>
          ),
        });
        announce("Removed item from download history");
        triggerHistoryRefresh(false);
      } catch (error) {
        toast.error("Could not delete history item", {
          description: getErrorMessage(error, "Delete request failed."),
        });
      } finally {
        setJobBusy(jobId, false);
      }
    },
    [
      announce,
      closeJobStream,
      setJobBusy,
      triggerHistoryRefresh,
      updatePersonalQueue,
    ],
  );

  const handleMediaTypeFilterChange = React.useCallback((value: string) => {
    setIsHistoryLoading(true);
    setHistoryMediaType(value);
    setHistoryOffset(0);
  }, []);

  const handleStatusFilterChange = React.useCallback((value: string) => {
    setIsHistoryLoading(true);
    setHistoryStatus(value);
    setHistoryOffset(0);
  }, []);

  const handleDatePresetChange = React.useCallback(
    (preset: HistoryDatePreset) => {
      if (preset !== "custom") {
        setIsHistoryLoading(true);
      }
      setHistoryDatePreset(preset);
      setHistoryOffset(0);
    },
    [],
  );

  const handleCustomDateRangeChange = React.useCallback(
    (from: string, to: string) => {
      setIsHistoryLoading(true);
      setHistoryCustomFrom(from);
      setHistoryCustomTo(to);
      setHistoryOffset(0);
    },
    [],
  );

  const handleHistoryOffsetChange = React.useCallback((nextOffset: number) => {
    setIsHistoryLoading(true);
    setHistoryOffset(nextOffset);
  }, []);

  const handleHistoryPageSizeChange = React.useCallback(
    (nextSize: HistoryPageSize) => {
      if (nextSize === historyPageSize) return;
      setIsHistoryLoading(true);
      patchUserPreferences({ historyPageSize: nextSize });
      setHistoryOffset(0);
    },
    [historyPageSize],
  );

  const handleLoadMoreBatchJobs = React.useCallback(
    async (batchId: string, count: number) => {
      const targetEntry = historyEntriesRef.current.find(
        (entry): entry is Extract<HistoryEntry, { kind: "batch" }> =>
          entry.kind === "batch" && entry.batch.id === batchId,
      );
      if (!targetEntry || !targetEntry.has_more_jobs) return;

      const capturedQueryKey = historyQueryKeyRef.current;
      const offset = targetEntry.jobs.length;

      setLoadingHistoryBatchIds((prev) => {
        const next = new Set(prev);
        next.add(batchId);
        return next;
      });

      try {
        const dateRange = resolveHistoryDateRange(
          historyDatePreset,
          historyCustomFrom,
          historyCustomTo,
        );
        const res = await getHistoryBatchJobs(batchId, {
          limit: Math.max(1, Math.min(count, 100)),
          offset,
          media_type: historyMediaType,
          status: historyStatus,
          q: debouncedHistorySearch,
          ...dateRange,
        });

        if (capturedQueryKey !== historyQueryKeyRef.current) return;

        setHistoryEntries((prev) =>
          prev.map((entry) => {
            if (entry.kind !== "batch" || entry.batch.id !== batchId) {
              return entry;
            }
            const existingIds = new Set(entry.jobs.map((job) => job.id));
            const appended = res.items.filter(
              (job) => !existingIds.has(job.id),
            );
            const mergedJobs = [...entry.jobs, ...appended];
            loadedBatchCountsRef.current.set(batchId, mergedJobs.length);
            return {
              ...entry,
              batch: res.batch,
              jobs: mergedJobs,
              matched_count: res.total,
              has_more_jobs: res.has_more && mergedJobs.length < res.total,
            };
          }),
        );
      } catch (error) {
        toast.error("Could not load playlist tracks", {
          description: getErrorMessage(
            error,
            "Failed to load more tracks for this playlist.",
          ),
        });
      } finally {
        setLoadingHistoryBatchIds((prev) => {
          const next = new Set(prev);
          next.delete(batchId);
          return next;
        });
      }
    },
    [
      debouncedHistorySearch,
      historyCustomFrom,
      historyCustomTo,
      historyDatePreset,
      historyMediaType,
      historyStatus,
    ],
  );

  return (
    <div className="flex min-h-screen flex-col">
      <Header
        health={health}
        healthState={healthState}
        isCheckingHealth={isCheckingHealth}
        onRefreshHealth={() => void refreshHealth()}
      />

      <main
        id="workspace-main"
        className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-8 px-4 py-6 sm:px-6 sm:py-8"
      >
        {health?.yt_dlp_update_available &&
        health.yt_dlp_latest_version &&
        dismissedYtdlpVersion !== health.yt_dlp_latest_version ? (
          <Alert className="border-status-warning/40 bg-status-warning/10">
            <ArrowUpCircle
              aria-hidden="true"
              className="size-4 text-status-warning"
            />
            <div className="col-start-2 flex items-start justify-between gap-3">
              <div className="space-y-1">
                <AlertTitle className="text-foreground">
                  yt-dlp update available ({health.yt_dlp_version} &rarr;{" "}
                  {health.yt_dlp_latest_version})
                </AlertTitle>
                <AlertDescription className="text-muted-foreground">
                  Restart{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">
                    start.bat
                  </code>{" "}
                  (or{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">
                    ./start.sh
                  </code>
                  ) and press{" "}
                  <strong className="font-semibold text-foreground">Y</strong>{" "}
                  when prompted to keep YouTube downloads working smoothly.
                </AlertDescription>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={() =>
                  setDismissedYtdlpVersion(health.yt_dlp_latest_version ?? null)
                }
                aria-label="Dismiss yt-dlp update notice"
                className="shrink-0 text-muted-foreground hover:text-foreground"
              >
                <X aria-hidden="true" className="size-3.5" />
              </Button>
            </div>
          </Alert>
        ) : null}

        <UrlInspector
          url={url}
          onUrlChange={setUrl}
          forceRefresh={forceRefresh}
          onForceRefreshChange={setForceRefresh}
          isLoading={isInspecting}
          error={inspectError}
          onInspect={(link, opts) => void handleInspect(link, opts)}
          onClearError={() => setInspectError(null)}
        />

        {!isInspecting && mediaInfo ? (
          <div>
            {mediaInfo.kind === "video" ? (
              <VideoPreviewCard
                key={mediaInfo.video_id}
                video={mediaInfo}
                isSubmitting={isSubmittingJob}
                preferredMediaType={userPreferences.mediaType}
                preferredMp3Quality={userPreferences.mp3Quality}
                preferredMp4Quality={userPreferences.mp4Quality}
                onPreferencesChange={patchUserPreferences}
                onDownload={(opt) => void handleCreateDownload(opt)}
                onSwitchToPlaylist={handleSwitchToPlaylist}
              />
            ) : (
              <PlaylistPreviewCard
                key={mediaInfo.playlist_id}
                playlist={mediaInfo}
                isSubmitting={isSubmittingJob}
                preferredMediaType={userPreferences.mediaType}
                preferredMp3Quality={userPreferences.mp3Quality}
                preferredMp4Quality={userPreferences.mp4Quality}
                onPreferencesChange={patchUserPreferences}
                onQueueBatch={(ids, opt) => void handleCreateBatch(ids, opt)}
                onInspectVideo={handleInspectPlaylistVideo}
              />
            )}
          </div>
        ) : null}

        <DownloadQueue
          jobs={queueJobs}
          batches={batches}
          busyJobIds={busyJobIds}
          busyBatchIds={busyBatchIds}
          downloadedJobAt={downloadedJobAt}
          downloadedBatchAt={downloadedBatchAt}
          batchDownloadedTrackIds={batchDownloadedTrackIds}
          isInitialLoading={isQueueLoading}
          autoDownload={userPreferences.autoDownload}
          onAutoDownloadChange={(enabled) =>
            patchUserPreferences({ autoDownload: enabled })
          }
          onCancelJob={(id) => void handleCancelJob(id)}
          onRetryJob={(id) => void handleRetryJob(id)}
          onCancelBatch={(id) => void handleCancelBatch(id)}
          onRetryFailedBatch={(id) => void handleRetryFailedBatch(id)}
          onDownloadJob={(job, batchId) => void handleDownloadJob(job, batchId)}
          onDownloadBatchZip={(batch) => void handleDownloadBatchZip(batch)}
          onDismissJob={handleDismissJob}
          onDismissBatch={handleDismissBatch}
          onClearFinished={handleClearFinishedQueue}
        />

        <HistoryPanel
          entries={historyEntries}
          total={historyTotal}
          totalJobs={historyTotalJobs}
          limit={historyPageSize}
          offset={historyOffset}
          searchQuery={historySearch}
          mediaTypeFilter={historyMediaType}
          statusFilter={historyStatus}
          datePreset={historyDatePreset}
          customDateFrom={historyCustomFrom}
          customDateTo={historyCustomTo}
          isLoading={isHistoryLoading}
          error={historyError}
          busyJobIds={busyJobIds}
          busyBatchIds={busyBatchIds}
          loadingBatchIds={loadingHistoryBatchIds}
          onSearchChange={setHistorySearch}
          onMediaTypeFilterChange={handleMediaTypeFilterChange}
          onStatusFilterChange={handleStatusFilterChange}
          onDatePresetChange={handleDatePresetChange}
          onCustomDateRangeChange={handleCustomDateRangeChange}
          onOffsetChange={handleHistoryOffsetChange}
          onLimitChange={handleHistoryPageSizeChange}
          onLoadMoreBatchJobs={(batchId, count) =>
            void handleLoadMoreBatchJobs(batchId, count)
          }
          onRefresh={() => {
            triggerHistoryRefresh(true);
            void syncCompletedQueueItems();
          }}
          onDownloadJob={(job) => void handleDownloadJob(job)}
          onDownloadBatchZip={(batch) => void handleDownloadBatchZip(batch)}
          onRedownloadBatch={(batch) => void handleRedownloadBatch(batch)}
          onRetryJob={(id) => void handleRetryJob(id)}
          onDeleteJob={(job) => void handleDeleteHistoryJob(job)}
        />
      </main>

      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {liveAnnouncement}
      </div>
    </div>
  );
}
