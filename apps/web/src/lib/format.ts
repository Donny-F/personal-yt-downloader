import type { ExpiredReason } from "@yt-downloader/shared";

export function formatViews(count: number | null | undefined): string {
  if (count == null || !Number.isFinite(count) || count < 0) {
    return "";
  }
  return new Intl.NumberFormat("en", {
    notation: count >= 10_000 ? "compact" : "standard",
    maximumFractionDigits: count >= 1_000_000 ? 1 : 0,
  }).format(count);
}

export function formatUploadDate(raw: string | null | undefined): string {
  if (!raw) return "";
  const compact = /^(\d{4})(\d{2})(\d{2})$/.exec(raw.trim());
  const date = compact
    ? new Date(
        Date.UTC(
          Number(compact[1]),
          Number(compact[2]) - 1,
          Number(compact[3]),
        ),
      )
    : new Date(raw);

  if (Number.isNaN(date.getTime())) {
    return raw;
  }

  return new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(date);
}

export function formatEta(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) {
    return "";
  }
  const total = Math.ceil(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

const NAIVE_ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

export function parseIsoTimestampMs(
  iso: string | null | undefined,
): number | null {
  if (!iso) return null;
  const trimmed = iso.trim();
  if (!trimmed) return null;
  const normalized = NAIVE_ISO_DATETIME_RE.test(trimmed)
    ? `${trimmed.replace(" ", "T")}Z`
    : trimmed;
  const ts = Date.parse(normalized);
  return Number.isNaN(ts) ? null : ts;
}

export function formatRemainingTtl(
  expiresAt: string | null | undefined,
  nowMs: number,
): { label: string; expired: boolean } | null {
  const target = parseIsoTimestampMs(expiresAt);
  if (target == null) return null;

  const diffMs = target - nowMs;
  if (diffMs <= 0) {
    return { label: "Expired", expired: true };
  }

  const totalMinutes = Math.floor(diffMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return {
      label: remHours > 0 ? `${days}d ${remHours}h left` : `${days}d left`,
      expired: false,
    };
  }
  if (hours > 0) {
    return {
      label: minutes > 0 ? `${hours}h ${minutes}m left` : `${hours}h left`,
      expired: false,
    };
  }
  if (minutes > 0) {
    return { label: `${minutes}m left`, expired: false };
  }
  return { label: "<1m left", expired: false };
}

export function formatRelativeTime(
  iso: string | null | undefined,
  nowMs: number,
): string {
  const ts = parseIsoTimestampMs(iso);
  if (ts == null) return "—";

  const diffSeconds = Math.round((ts - nowMs) / 1000);
  const abs = Math.abs(diffSeconds);
  const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

  if (abs < 60) return "just now";
  if (abs < 3600) return rtf.format(Math.round(diffSeconds / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(diffSeconds / 3600), "hour");
  if (abs < 86400 * 30) {
    return rtf.format(Math.round(diffSeconds / 86400), "day");
  }
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
  }).format(new Date(ts));
}

export function formatExactTimestamp(iso: string | null | undefined): string {
  if (!iso) return "";
  const ts = parseIsoTimestampMs(iso);
  if (ts == null) return iso;
  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(ts));
}

export function formatQualityDisplay(
  requested: string,
  matched: string | null | undefined,
): { label: string; remapped: boolean } {
  if (matched && matched !== requested) {
    return { label: `${requested} → ${matched}`, remapped: true };
  }
  return { label: matched || requested, remapped: false };
}

const BARE_YOUTUBE_HOST_RE =
  /^(?:(?:www\.|m\.|music\.)?youtube\.com|(?:www\.)?youtube-nocookie\.com|(?:www\.)?youtu\.be)(?:\/|$)/i;

export function normalizeYouTubeLink(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (
    !/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed) &&
    BARE_YOUTUBE_HOST_RE.test(trimmed)
  ) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

export function validateYouTubeLink(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "Paste a YouTube video or playlist URL to inspect.";
  }

  if (/\s/.test(trimmed)) {
    return "Enter a single YouTube link without spaces.";
  }

  const normalized = normalizeYouTubeLink(trimmed);

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return "Enter a valid YouTube link (for example, youtube.com/watch?v=... or youtu.be/...).";
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "Only http:// and https:// URLs are supported.";
  }

  const host = parsed.hostname.toLowerCase();
  const isYouTubeHost =
    host === "youtu.be" ||
    host === "www.youtu.be" ||
    host === "youtube.com" ||
    host.endsWith(".youtube.com") ||
    host === "youtube-nocookie.com" ||
    host.endsWith(".youtube-nocookie.com");

  if (!isYouTubeHost) {
    return "Use a YouTube link (youtube.com, youtu.be, or music.youtube.com).";
  }

  return null;
}

function toSafeHttpUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

export function resolveYouTubeVideoUrl(
  sourceUrl: string | null | undefined,
  videoId: string | null | undefined,
): string | null {
  const safe = toSafeHttpUrl(sourceUrl);
  if (safe) return safe;
  const id = videoId?.trim();
  return id ? `https://www.youtube.com/watch?v=${encodeURIComponent(id)}` : null;
}

export function resolveYouTubePlaylistUrl(
  sourceUrl: string | null | undefined,
  playlistId: string | null | undefined,
): string | null {
  const safe = toSafeHttpUrl(sourceUrl);
  if (safe) return safe;
  const id = playlistId?.trim();
  return id
    ? `https://www.youtube.com/playlist?list=${encodeURIComponent(id)}`
    : null;
}

export function formatExpiredReason(
  reason: ExpiredReason | null | undefined,
  ttlExpired = false,
): string {
  switch (reason) {
    case "size_limit":
      return "Removed to stay under the cache size limit.";
    case "file_limit":
      return "Removed to stay under the max cached files limit.";
    case "ttl":
      return "Expired after the file retention period ended.";
    case "missing_file":
      return "File is no longer available on disk.";
    default:
      return ttlExpired
        ? "Expired after the file retention period ended."
        : "File is no longer cached on disk.";
  }
}

export function formatStageLabel(stage: string, status: string): string {
  const normalized = stage?.trim();
  if (!normalized || normalized.toLowerCase() === status.toLowerCase()) {
    switch (status) {
      case "queued":
        return "Waiting in queue";
      case "downloading":
        return "Downloading media";
      case "converting":
        return "Processing with FFmpeg";
      case "completed":
        return "Ready to download";
      case "failed":
        return "Failed";
      case "cancelled":
        return "Cancelled";
      default:
        return status;
    }
  }
  return normalized.replace(/_/g, " ");
}
