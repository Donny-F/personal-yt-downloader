"use client";

import * as React from "react";
import { toast } from "sonner";
import type {
  BatchResponse,
  DownloadOption,
  InfoMode,
  InfoResponse,
  JobResponse,
} from "@yt-downloader/shared";
import {
  ApiError,
  cancelJob,
  checkHealth,
  createBatch,
  createDownload,
  deleteHistoryItem,
  fetchMediaInfo,
  getBatch,
  getBatches,
  getHistory,
  isTerminalBatchStatus,
  isTerminalJobStatus,
  retryJob,
  subscribeBatchEvents,
  subscribeJobEvents,
  type HealthResponse,
} from "@/lib/api";
import { DownloadQueue } from "@/components/download-queue";
import { Header, type HealthState } from "@/components/header";
import { HistoryPanel } from "@/components/history-panel";
import { PlaylistPreviewCard } from "@/components/playlist-preview-card";
import { UrlInspector } from "@/components/url-inspector";
import { VideoPreviewCard } from "@/components/video-preview-card";

const HISTORY_PAGE_SIZE = 15;
const MAX_RECENT_QUEUE_JOBS = 12;
const MAX_RECENT_BATCHES = 6;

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

  // URL inspector & media preview state
  const [url, setUrl] = React.useState("");
  const [forceRefresh, setForceRefresh] = React.useState(false);
  const [isInspecting, setIsInspecting] = React.useState(false);
  const [inspectError, setInspectError] = React.useState<string | null>(null);
  const [mediaInfo, setMediaInfo] = React.useState<InfoResponse | null>(null);
  const [isSubmittingJob, setIsSubmittingJob] = React.useState(false);

  // Live queue state
  const [queueJobs, setQueueJobs] = React.useState<JobResponse[]>([]);
  const [batches, setBatches] = React.useState<BatchResponse[]>([]);
  const [isQueueLoading, setIsQueueLoading] = React.useState(true);
  const [busyJobIds, setBusyJobIds] = React.useState<Set<string>>(
    () => new Set(),
  );

  // Persistent PostgreSQL history state
  const [historyItems, setHistoryItems] = React.useState<JobResponse[]>([]);
  const [historyTotal, setHistoryTotal] = React.useState(0);
  const [historyOffset, setHistoryOffset] = React.useState(0);
  const [historySearch, setHistorySearch] = React.useState("");
  const [debouncedHistorySearch, setDebouncedHistorySearch] =
    React.useState("");
  const [historyMediaType, setHistoryMediaType] = React.useState("all");
  const [historyStatus, setHistoryStatus] = React.useState("all");
  const [isHistoryLoading, setIsHistoryLoading] = React.useState(true);
  const [historyError, setHistoryError] = React.useState<string | null>(null);
  const [historyRefreshTick, setHistoryRefreshTick] = React.useState(0);

  // Centralized polite screen reader announcer
  const [liveAnnouncement, setLiveAnnouncement] = React.useState("");

  // Mutable refs for lifecycle management
  const inspectAbortRef = React.useRef<AbortController | null>(null);
  const jobStreamsRef = React.useRef<Map<string, () => void>>(new Map());
  const batchStreamsRef = React.useRef<Map<string, () => void>>(new Map());
  const announcedTerminalRef = React.useRef<Set<string>>(new Set());
  const historyReqIdRef = React.useRef(0);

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

    const loadHistory = async () => {
      try {
        const res = await getHistory({
          limit: HISTORY_PAGE_SIZE,
          offset: historyOffset,
          media_type: historyMediaType,
          status: historyStatus,
          q: debouncedHistorySearch,
        });
        if (!active || reqId !== historyReqIdRef.current) return;
        setHistoryItems(res.items);
        setHistoryTotal(res.total);
        setHistoryError(null);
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
    historyOffset,
    historyMediaType,
    historyStatus,
    debouncedHistorySearch,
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

  const ensureJobSubscription = React.useCallback(
    (jobId: string) => {
      if (jobStreamsRef.current.has(jobId)) return;

      const unsubscribe = subscribeJobEvents(
        jobId,
        (updatedJob) => {
          setQueueJobs((prev) => upsertJobList(prev, updatedJob));
          setHistoryItems((prev) => {
            const idx = prev.findIndex((item) => item.id === updatedJob.id);
            if (idx === -1) return prev;
            const copy = [...prev];
            copy[idx] = updatedJob;
            return copy;
          });

          if (isTerminalJobStatus(updatedJob.status)) {
            jobStreamsRef.current.delete(jobId);
            if (!announcedTerminalRef.current.has(updatedJob.id)) {
              announcedTerminalRef.current.add(updatedJob.id);
              if (updatedJob.status === "completed") {
                toast.success(`Ready: ${updatedJob.title}`, {
                  description: `${updatedJob.media_type.toUpperCase()} · ${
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
            }
          }
        },
        () => {
          // EventSource reconnects automatically for transient drops; no toast spam.
        },
      );

      jobStreamsRef.current.set(jobId, unsubscribe);
    },
    [announce, triggerHistoryRefresh],
  );

  const ensureBatchSubscription = React.useCallback(
    (batchId: string) => {
      if (batchStreamsRef.current.has(batchId)) return;

      const unsubscribe = subscribeBatchEvents(
        batchId,
        (updatedBatch) => {
          setBatches((prev) => upsertBatchList(prev, updatedBatch));

          const allItemsTerminal =
            updatedBatch.jobs.length > 0 &&
            updatedBatch.jobs.every((item) => isTerminalJobStatus(item.status));

          if (isTerminalBatchStatus(updatedBatch.status) && allItemsTerminal) {
            batchStreamsRef.current.delete(batchId);
            const key = `batch:${updatedBatch.id}`;
            if (!announcedTerminalRef.current.has(key)) {
              announcedTerminalRef.current.add(key);
              if (updatedBatch.status === "completed") {
                toast.success(`Batch ready: ${updatedBatch.title}`, {
                  description: updatedBatch.zip_ready
                    ? `${updatedBatch.completed_items} tracks packaged into ZIP.`
                    : `${updatedBatch.completed_items} tracks completed.`,
                });
                announce(`Batch download completed for ${updatedBatch.title}`);
              } else if (updatedBatch.status === "partial_failed") {
                toast.warning(`Batch finished with issues: ${updatedBatch.title}`, {
                  description: `${updatedBatch.completed_items} completed, ${updatedBatch.failed_items} failed.`,
                });
                announce(
                  `Batch finished with ${updatedBatch.failed_items} failed items`,
                );
              } else if (updatedBatch.status === "failed") {
                toast.error(`Batch failed: ${updatedBatch.title}`);
                announce(`Batch failed for ${updatedBatch.title}`);
              }
              triggerHistoryRefresh(false);
            }
          }
        },
        () => {
          // Transient SSE reconnects are handled natively by EventSource.
        },
      );

      batchStreamsRef.current.set(batchId, unsubscribe);
    },
    [announce, triggerHistoryRefresh],
  );

  // Hydrate active jobs and recent batches on mount
  React.useEffect(() => {
    let active = true;

    const hydrateQueue = async () => {
      try {
        const [batchesRes, historyRes] = await Promise.allSettled([
          getBatches(),
          getHistory({ limit: 25, offset: 0 }),
        ]);
        if (!active) return;

        if (batchesRes.status === "fulfilled") {
          const sortedBatches = [...batchesRes.value]
            .sort(
              (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
            )
            .slice(0, MAX_RECENT_BATCHES);

          setBatches(sortedBatches);
          sortedBatches.forEach((batch) => {
            const allTerminal =
              batch.jobs.length > 0 &&
              batch.jobs.every((j) => isTerminalJobStatus(j.status));
            if (isTerminalBatchStatus(batch.status) && allTerminal) {
              announcedTerminalRef.current.add(`batch:${batch.id}`);
            } else {
              ensureBatchSubscription(batch.id);
            }
          });
        }

        if (historyRes.status === "fulfilled") {
          const activeStandalone = historyRes.value.items.filter(
            (job) => !job.batch_id && !isTerminalJobStatus(job.status),
          );
          historyRes.value.items.forEach((job) => {
            if (isTerminalJobStatus(job.status)) {
              announcedTerminalRef.current.add(job.id);
            }
          });
          if (activeStandalone.length > 0) {
            setQueueJobs(activeStandalone);
            activeStandalone.forEach((job) => ensureJobSubscription(job.id));
          }
        }
      } finally {
        if (active) {
          setIsQueueLoading(false);
        }
      }
    };

    void hydrateQueue();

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
  }, [ensureBatchSubscription, ensureJobSubscription]);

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
    void handleInspect(mediaInfo.url, {
      mode: "playlist",
      refresh: forceRefresh,
    });
  }, [forceRefresh, handleInspect, mediaInfo]);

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
        setQueueJobs((prev) => upsertJobList(prev, job));

        if (job.cache_hit && job.status === "completed") {
          announcedTerminalRef.current.add(job.id);
          toast.success(`Cache hit: ${job.title}`, {
            description: "File is ready for immediate download.",
          });
          announce(`Cached download ready for ${job.title}`);
        } else if (!isTerminalJobStatus(job.status)) {
          announcedTerminalRef.current.delete(job.id);
          ensureJobSubscription(job.id);
          toast.info(`Queued: ${job.title}`, {
            description: `${option.type.toUpperCase()} · ${option.quality}`,
          });
          announce(`Queued ${option.type} download for ${job.title}`);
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
    [announce, ensureJobSubscription, mediaInfo, triggerHistoryRefresh],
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
        setBatches((prev) => upsertBatchList(prev, batch));

        const allTerminal =
          batch.jobs.length > 0 &&
          batch.jobs.every((j) => isTerminalJobStatus(j.status));
        if (!isTerminalBatchStatus(batch.status) || !allTerminal) {
          announcedTerminalRef.current.delete(`batch:${batch.id}`);
          ensureBatchSubscription(batch.id);
        }

        toast.info(`Batch queued: ${batch.title}`, {
          description: `${batch.total_items} videos · ${option.type.toUpperCase()} ${option.quality}`,
        });
        announce(
          `Queued batch download of ${batch.total_items} videos from ${batch.title}`,
        );
        triggerHistoryRefresh(false);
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
    [announce, ensureBatchSubscription, mediaInfo, triggerHistoryRefresh],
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

        if (retried.batch_id) {
          announcedTerminalRef.current.delete(`batch:${retried.batch_id}`);
          try {
            const refreshedBatch = await getBatch(retried.batch_id);
            setBatches((prev) => upsertBatchList(prev, refreshedBatch));
            ensureBatchSubscription(refreshedBatch.id);
          } catch {
            setQueueJobs((prev) => upsertJobList(prev, retried));
            if (!isTerminalJobStatus(retried.status)) {
              ensureJobSubscription(retried.id);
            }
          }
        } else {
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
    ],
  );

  // Delete job from persistent history
  const handleDeleteHistoryJob = React.useCallback(
    async (jobId: string) => {
      setJobBusy(jobId, true);
      try {
        await deleteHistoryItem(jobId);
        closeJobStream(jobId);
        setQueueJobs((prev) => prev.filter((item) => item.id !== jobId));
        setHistoryItems((prev) => prev.filter((item) => item.id !== jobId));
        setHistoryTotal((prev) => Math.max(0, prev - 1));
        toast.success("Removed from download history");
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
    [announce, closeJobStream, setJobBusy, triggerHistoryRefresh],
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

  const handleHistoryOffsetChange = React.useCallback((nextOffset: number) => {
    setIsHistoryLoading(true);
    setHistoryOffset(nextOffset);
  }, []);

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
                onDownload={(opt) => void handleCreateDownload(opt)}
                onSwitchToPlaylist={handleSwitchToPlaylist}
              />
            ) : (
              <PlaylistPreviewCard
                key={mediaInfo.playlist_id}
                playlist={mediaInfo}
                isSubmitting={isSubmittingJob}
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
          isInitialLoading={isQueueLoading}
          onCancelJob={(id) => void handleCancelJob(id)}
          onRetryJob={(id) => void handleRetryJob(id)}
        />

        <HistoryPanel
          items={historyItems}
          total={historyTotal}
          limit={HISTORY_PAGE_SIZE}
          offset={historyOffset}
          searchQuery={historySearch}
          mediaTypeFilter={historyMediaType}
          statusFilter={historyStatus}
          isLoading={isHistoryLoading}
          error={historyError}
          busyJobIds={busyJobIds}
          onSearchChange={setHistorySearch}
          onMediaTypeFilterChange={handleMediaTypeFilterChange}
          onStatusFilterChange={handleStatusFilterChange}
          onOffsetChange={handleHistoryOffsetChange}
          onRefresh={() => triggerHistoryRefresh(true)}
          onRetryJob={(id) => void handleRetryJob(id)}
          onDeleteJob={(id) => void handleDeleteHistoryJob(id)}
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
