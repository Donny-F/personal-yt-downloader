"use client";

import { useSyncExternalStore } from "react";
import {
  HISTORY_PAGE_SIZE_OPTIONS,
  MP3_QUALITIES,
  type HistoryPageSize,
  type MediaType,
  type Mp3Quality,
  type Mp4QualityOption,
} from "@yt-downloader/shared";

export const USER_PREFERENCES_STORAGE_KEY = "yt-studio:user-preferences:v1";

export interface UserPreferences {
  mediaType: MediaType;
  mp3Quality: Mp3Quality;
  mp4Quality: string;
  autoDownload: boolean;
  historyPageSize: HistoryPageSize;
}

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  mediaType: "mp4",
  mp3Quality: "320kbps",
  mp4Quality: "1080p",
  autoDownload: false,
  historyPageSize: 15,
};

const prefListeners = new Set<() => void>();
let cachedRaw: string | null | undefined;
let cachedSnapshot: UserPreferences = DEFAULT_USER_PREFERENCES;

function isValidMediaType(value: unknown): value is MediaType {
  return value === "mp3" || value === "mp4";
}

function isValidMp3Quality(value: unknown): value is Mp3Quality {
  return (
    typeof value === "string" &&
    (MP3_QUALITIES as readonly string[]).includes(value)
  );
}

function isValidMp4Quality(value: unknown): value is string {
  return typeof value === "string" && /^\d{3,4}p$/i.test(value.trim());
}

function isValidHistoryPageSize(value: unknown): value is HistoryPageSize {
  return (
    typeof value === "number" &&
    (HISTORY_PAGE_SIZE_OPTIONS as readonly number[]).includes(value)
  );
}

function parsePreferencesJson(raw: string | null): UserPreferences {
  if (!raw) return DEFAULT_USER_PREFERENCES;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return DEFAULT_USER_PREFERENCES;
    }
    const obj = parsed as Record<string, unknown>;
    return {
      mediaType: isValidMediaType(obj.mediaType)
        ? obj.mediaType
        : DEFAULT_USER_PREFERENCES.mediaType,
      mp3Quality: isValidMp3Quality(obj.mp3Quality)
        ? obj.mp3Quality
        : DEFAULT_USER_PREFERENCES.mp3Quality,
      mp4Quality: isValidMp4Quality(obj.mp4Quality)
        ? obj.mp4Quality.trim().toLowerCase()
        : DEFAULT_USER_PREFERENCES.mp4Quality,
      autoDownload:
        typeof obj.autoDownload === "boolean"
          ? obj.autoDownload
          : DEFAULT_USER_PREFERENCES.autoDownload,
      historyPageSize: isValidHistoryPageSize(obj.historyPageSize)
        ? obj.historyPageSize
        : DEFAULT_USER_PREFERENCES.historyPageSize,
    };
  } catch {
    return DEFAULT_USER_PREFERENCES;
  }
}

export function loadUserPreferences(): UserPreferences {
  if (typeof window === "undefined") {
    return DEFAULT_USER_PREFERENCES;
  }
  try {
    const raw = window.localStorage.getItem(USER_PREFERENCES_STORAGE_KEY);
    if (raw === cachedRaw) {
      return cachedSnapshot;
    }
    cachedRaw = raw;
    cachedSnapshot = parsePreferencesJson(raw);
    return cachedSnapshot;
  } catch {
    return cachedSnapshot;
  }
}

function emitPreferencesChange(): void {
  prefListeners.forEach((listener) => listener());
}

export function saveUserPreferences(prefs: UserPreferences): void {
  const serialized = JSON.stringify(prefs);
  cachedRaw = serialized;
  cachedSnapshot = prefs;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(USER_PREFERENCES_STORAGE_KEY, serialized);
    } catch {
      // Ignore quota or private-mode storage errors
    }
  }
  emitPreferencesChange();
}

export function patchUserPreferences(patch: Partial<UserPreferences>): void {
  const current = loadUserPreferences();
  const next: UserPreferences = { ...current, ...patch };
  if (
    next.mediaType === current.mediaType &&
    next.mp3Quality === current.mp3Quality &&
    next.mp4Quality === current.mp4Quality &&
    next.autoDownload === current.autoDownload &&
    next.historyPageSize === current.historyPageSize
  ) {
    return;
  }
  saveUserPreferences(next);
}

function subscribePreferences(listener: () => void): () => void {
  prefListeners.add(listener);
  const handleStorage = (event: StorageEvent) => {
    if (event.key === USER_PREFERENCES_STORAGE_KEY || event.key === null) {
      cachedRaw = undefined;
      listener();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", handleStorage);
  }
  return () => {
    prefListeners.delete(listener);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", handleStorage);
    }
  };
}

function getServerPreferencesSnapshot(): UserPreferences {
  return DEFAULT_USER_PREFERENCES;
}

export function useUserPreferences(): UserPreferences {
  return useSyncExternalStore(
    subscribePreferences,
    loadUserPreferences,
    getServerPreferencesSnapshot,
  );
}

function parseQualityHeight(quality: string): number | null {
  const match = /(\d+)/.exec(quality);
  if (!match) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function resolvePreferredMp4Quality(
  preferred: string,
  options: Mp4QualityOption[],
): string {
  if (options.length === 0) return "";

  const exact = options.find(
    (opt) => opt.quality.toLowerCase() === preferred.toLowerCase(),
  );
  if (exact) return exact.quality;

  const targetHeight = parseQualityHeight(preferred);
  if (targetHeight !== null) {
    let best = options[0];
    let bestDiff = Math.abs(best.height - targetHeight);
    for (let i = 1; i < options.length; i += 1) {
      const candidate = options[i];
      const diff = Math.abs(candidate.height - targetHeight);
      if (
        diff < bestDiff ||
        (diff === bestDiff && candidate.height < best.height)
      ) {
        best = candidate;
        bestDiff = diff;
      }
    }
    return best.quality;
  }

  return (
    options.find((opt) => opt.quality === "1080p")?.quality ??
    options[0]?.quality ??
    ""
  );
}

export function resolvePreferredTargetQuality(
  preferred: string,
  targets: string[],
): string {
  if (targets.length === 0) return "1080p";
  const exact = targets.find(
    (target) => target.toLowerCase() === preferred.toLowerCase(),
  );
  if (exact) return exact;

  const targetHeight = parseQualityHeight(preferred);
  if (targetHeight !== null) {
    let best = targets[0];
    let bestHeight = parseQualityHeight(best) ?? 0;
    let bestDiff = Math.abs(bestHeight - targetHeight);
    for (let i = 1; i < targets.length; i += 1) {
      const candidate = targets[i];
      const height = parseQualityHeight(candidate) ?? 0;
      const diff = Math.abs(height - targetHeight);
      if (diff < bestDiff || (diff === bestDiff && height < bestHeight)) {
        best = candidate;
        bestHeight = height;
        bestDiff = diff;
      }
    }
    return best;
  }

  return targets.includes("1080p") ? "1080p" : targets[0];
}
