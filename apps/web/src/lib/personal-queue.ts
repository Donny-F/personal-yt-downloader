export const PERSONAL_QUEUE_STORAGE_KEY = "yt-studio:personal-queue:v1";
export const AUTO_DISMISS_AFTER_DOWNLOAD_MS = 2 * 60 * 1000;

const MAX_TRACKED_JOBS = 25;
const MAX_TRACKED_BATCHES = 10;

export interface TrackedJobEntry {
  id: string;
  addedAt: number;
  downloadedAt: number | null;
}

export interface TrackedBatchEntry {
  id: string;
  addedAt: number;
  downloadedAt: number | null;
  downloadedJobIds: string[];
}

export interface PersonalQueueState {
  jobs: TrackedJobEntry[];
  batches: TrackedBatchEntry[];
}

export function createEmptyPersonalQueue(): PersonalQueueState {
  return { jobs: [], batches: [] };
}

function isValidJobEntry(raw: unknown): raw is TrackedJobEntry {
  if (!raw || typeof raw !== "object") return false;
  const item = raw as Record<string, unknown>;
  return (
    typeof item.id === "string" &&
    item.id.length > 0 &&
    typeof item.addedAt === "number" &&
    Number.isFinite(item.addedAt) &&
    (item.downloadedAt === null ||
      (typeof item.downloadedAt === "number" &&
        Number.isFinite(item.downloadedAt)))
  );
}

function isValidBatchEntry(raw: unknown): raw is TrackedBatchEntry {
  if (!raw || typeof raw !== "object") return false;
  const item = raw as Record<string, unknown>;
  return (
    typeof item.id === "string" &&
    item.id.length > 0 &&
    typeof item.addedAt === "number" &&
    Number.isFinite(item.addedAt) &&
    (item.downloadedAt === null ||
      (typeof item.downloadedAt === "number" &&
        Number.isFinite(item.downloadedAt))) &&
    Array.isArray(item.downloadedJobIds) &&
    item.downloadedJobIds.every((id) => typeof id === "string")
  );
}

export function loadPersonalQueue(): PersonalQueueState {
  if (typeof window === "undefined") {
    return createEmptyPersonalQueue();
  }
  try {
    const raw = window.localStorage.getItem(PERSONAL_QUEUE_STORAGE_KEY);
    if (!raw) return createEmptyPersonalQueue();
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return createEmptyPersonalQueue();
    }
    const obj = parsed as Record<string, unknown>;
    const jobs = Array.isArray(obj.jobs)
      ? obj.jobs.filter(isValidJobEntry).slice(0, MAX_TRACKED_JOBS)
      : [];
    const batches = Array.isArray(obj.batches)
      ? obj.batches.filter(isValidBatchEntry).slice(0, MAX_TRACKED_BATCHES)
      : [];
    return { jobs, batches };
  } catch {
    return createEmptyPersonalQueue();
  }
}

export function savePersonalQueue(state: PersonalQueueState): void {
  if (typeof window === "undefined") return;
  try {
    const normalized: PersonalQueueState = {
      jobs: state.jobs.slice(0, MAX_TRACKED_JOBS),
      batches: state.batches.slice(0, MAX_TRACKED_BATCHES),
    };
    window.localStorage.setItem(
      PERSONAL_QUEUE_STORAGE_KEY,
      JSON.stringify(normalized),
    );
  } catch {
    // Ignore quota or private-mode storage errors
  }
}

/**
 * On page mount / reload, drop any queue items the user has already clicked
 * Download on during a previous page visit.
 */
export function pruneDownloadedOnReload(
  state: PersonalQueueState,
): PersonalQueueState {
  return {
    jobs: state.jobs.filter((entry) => entry.downloadedAt === null),
    batches: state.batches.filter((entry) => entry.downloadedAt === null),
  };
}

export function addTrackedJob(
  state: PersonalQueueState,
  jobId: string,
  now: number = Date.now(),
): PersonalQueueState {
  const remaining = state.jobs.filter((entry) => entry.id !== jobId);
  return {
    ...state,
    jobs: [
      { id: jobId, addedAt: now, downloadedAt: null },
      ...remaining,
    ].slice(0, MAX_TRACKED_JOBS),
  };
}

export function addTrackedBatch(
  state: PersonalQueueState,
  batchId: string,
  now: number = Date.now(),
): PersonalQueueState {
  const existing = state.batches.find((entry) => entry.id === batchId);
  const remaining = state.batches.filter((entry) => entry.id !== batchId);
  return {
    ...state,
    batches: [
      {
        id: batchId,
        addedAt: existing?.addedAt ?? now,
        downloadedAt: null,
        downloadedJobIds: existing?.downloadedJobIds ?? [],
      },
      ...remaining,
    ].slice(0, MAX_TRACKED_BATCHES),
  };
}

export function resetBatchTrackDownload(
  state: PersonalQueueState,
  batchId: string,
  jobId: string,
  now: number = Date.now(),
): PersonalQueueState {
  return resetBatchTracksDownload(state, batchId, [jobId], now);
}

export function resetBatchTracksDownload(
  state: PersonalQueueState,
  batchId: string,
  jobIds: string[],
  now: number = Date.now(),
): PersonalQueueState {
  const existing = state.batches.find((entry) => entry.id === batchId);
  if (!existing) {
    return addTrackedBatch(state, batchId, now);
  }
  const resetIds = new Set(jobIds);
  return {
    ...state,
    batches: state.batches.map((entry) =>
      entry.id === batchId
        ? {
            ...entry,
            downloadedAt: null,
            downloadedJobIds: entry.downloadedJobIds.filter(
              (id) => !resetIds.has(id),
            ),
          }
        : entry,
    ),
  };
}

export function markJobDownloaded(
  state: PersonalQueueState,
  jobId: string,
  now: number = Date.now(),
): PersonalQueueState {
  let changed = false;
  const jobs = state.jobs.map((entry) => {
    if (entry.id !== jobId) return entry;
    changed = true;
    return {
      ...entry,
      downloadedAt: entry.downloadedAt ?? now,
    };
  });
  return changed ? { ...state, jobs } : state;
}

export function markBatchDownloaded(
  state: PersonalQueueState,
  batchId: string,
  now: number = Date.now(),
): PersonalQueueState {
  let changed = false;
  const batches = state.batches.map((entry) => {
    if (entry.id !== batchId) return entry;
    changed = true;
    return {
      ...entry,
      downloadedAt: entry.downloadedAt ?? now,
    };
  });
  return changed ? { ...state, batches } : state;
}

export function markBatchTrackDownloaded(
  state: PersonalQueueState,
  batchId: string,
  jobId: string,
  availableTrackIds: string[],
  batchIsTerminal: boolean,
  now: number = Date.now(),
): PersonalQueueState {
  let changed = false;
  const batches = state.batches.map((entry) => {
    if (entry.id !== batchId) return entry;
    changed = true;
    const downloadedSet = new Set(entry.downloadedJobIds);
    downloadedSet.add(jobId);
    const allAvailableDownloaded =
      batchIsTerminal &&
      availableTrackIds.length > 0 &&
      availableTrackIds.every((id) => downloadedSet.has(id));
    return {
      ...entry,
      downloadedJobIds: Array.from(downloadedSet),
      downloadedAt: allAvailableDownloaded
        ? (entry.downloadedAt ?? now)
        : entry.downloadedAt,
    };
  });
  return changed ? { ...state, batches } : state;
}

export function removeTrackedJob(
  state: PersonalQueueState,
  jobId: string,
): PersonalQueueState {
  const jobs = state.jobs.filter((entry) => entry.id !== jobId);
  return jobs.length === state.jobs.length ? state : { ...state, jobs };
}

export function removeTrackedBatch(
  state: PersonalQueueState,
  batchId: string,
): PersonalQueueState {
  const batches = state.batches.filter((entry) => entry.id !== batchId);
  return batches.length === state.batches.length
    ? state
    : { ...state, batches };
}

export function removeTrackedItems(
  state: PersonalQueueState,
  jobIdsToRemove: Set<string>,
  batchIdsToRemove: Set<string>,
): PersonalQueueState {
  const jobs = state.jobs.filter((entry) => !jobIdsToRemove.has(entry.id));
  const batches = state.batches.filter(
    (entry) => !batchIdsToRemove.has(entry.id),
  );
  if (
    jobs.length === state.jobs.length &&
    batches.length === state.batches.length
  ) {
    return state;
  }
  return { jobs, batches };
}

export function getAutoDismissInfo(
  state: PersonalQueueState,
  now: number = Date.now(),
): {
  expiredJobIds: Set<string>;
  expiredBatchIds: Set<string>;
  nextWakeMs: number | null;
} {
  const expiredJobIds = new Set<string>();
  const expiredBatchIds = new Set<string>();
  let nextWakeMs: number | null = null;

  const inspect = (downloadedAt: number | null, onExpired: () => void) => {
    if (downloadedAt === null) return;
    const remaining = downloadedAt + AUTO_DISMISS_AFTER_DOWNLOAD_MS - now;
    if (remaining <= 0) {
      onExpired();
    } else if (nextWakeMs === null || remaining < nextWakeMs) {
      nextWakeMs = remaining;
    }
  };

  for (const job of state.jobs) {
    inspect(job.downloadedAt, () => expiredJobIds.add(job.id));
  }
  for (const batch of state.batches) {
    inspect(batch.downloadedAt, () => expiredBatchIds.add(batch.id));
  }

  return { expiredJobIds, expiredBatchIds, nextWakeMs };
}
