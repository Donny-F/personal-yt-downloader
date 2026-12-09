"use client";

import * as React from "react";
import { Timer } from "lucide-react";
import { parseIsoTimestampMs } from "@/lib/format";
import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

let secondTimestamp = Date.now();
const secondListeners = new Set<() => void>();
let secondTimer: ReturnType<typeof setInterval> | null = null;

function subscribeSecondClock(listener: () => void): () => void {
  secondListeners.add(listener);
  if (typeof window !== "undefined" && secondTimer === null) {
    secondTimestamp = Date.now();
    secondTimer = setInterval(() => {
      secondTimestamp = Date.now();
      secondListeners.forEach((fn) => fn());
    }, 1_000);
  }
  return () => {
    secondListeners.delete(listener);
    if (secondListeners.size === 0 && secondTimer !== null) {
      clearInterval(secondTimer);
      secondTimer = null;
    }
  };
}

function getSecondSnapshot(): number {
  return secondTimestamp;
}

function getServerSecondSnapshot(): number | null {
  return null;
}

function useSecondNow(): number | null {
  return React.useSyncExternalStore(
    subscribeSecondClock,
    getSecondSnapshot,
    getServerSecondSnapshot,
  );
}

function formatCountdown(remainingSeconds: number): string {
  if (remainingSeconds <= 0) {
    return "Cleaning up...";
  }
  const hrs = Math.floor(remainingSeconds / 3600);
  const mins = Math.floor((remainingSeconds % 3600) / 60);
  const secs = remainingSeconds % 60;
  if (hrs > 0) {
    return `Cleanup in ${hrs}h ${String(mins).padStart(2, "0")}m`;
  }
  if (mins > 0) {
    return `Cleanup in ${mins}m ${String(secs).padStart(2, "0")}s`;
  }
  return `Cleanup in ${secs}s`;
}

function formatCleanupInterval(intervalSeconds: number | null | undefined): string {
  if (!intervalSeconds || intervalSeconds <= 0) {
    return "periodically";
  }
  const mins = Math.round(intervalSeconds / 60);
  if (mins <= 1) return "every 1 min";
  if (mins % 60 === 0 && mins >= 60) {
    const hrs = mins / 60;
    return hrs === 1 ? "every 1 hour" : `every ${hrs} hours`;
  }
  return `every ${mins} min`;
}

function formatLocalTime(timestampMs: number): string {
  return new Intl.DateTimeFormat(undefined, {
    timeStyle: "medium",
  }).format(new Date(timestampMs));
}

interface CleanupTipProps {
  nextCleanupAt: string | null | undefined;
  cleanupIntervalSeconds: number | null | undefined;
  onCleanupDue: () => void;
}

export function CleanupTip({
  nextCleanupAt,
  cleanupIntervalSeconds,
  onCleanupDue,
}: CleanupTipProps) {
  const nowMs = useSecondNow();
  const triggeredForRef = React.useRef<string | null>(null);

  const targetMs = parseIsoTimestampMs(nextCleanupAt);
  const remainingSeconds =
    targetMs != null && nowMs != null
      ? Math.max(0, Math.ceil((targetMs - nowMs) / 1000))
      : null;

  React.useEffect(() => {
    if (!nextCleanupAt || remainingSeconds == null || remainingSeconds > 0) {
      return;
    }
    if (triggeredForRef.current === nextCleanupAt) {
      return;
    }
    triggeredForRef.current = nextCleanupAt;
    const timer = window.setTimeout(() => {
      onCleanupDue();
    }, 2_000);
    return () => window.clearTimeout(timer);
  }, [nextCleanupAt, onCleanupDue, remainingSeconds]);

  if (targetMs == null || remainingSeconds == null) {
    return null;
  }

  return (
    <aside
      aria-label="Cache cleanup schedule"
      className="pointer-events-none fixed bottom-3 left-3 z-20"
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            tabIndex={0}
            className="pointer-events-auto inline-flex rounded-full focus-visible:outline-2 focus-visible:outline-ring"
          >
            <Badge
              variant="outline"
              className="h-7 gap-1.5 rounded-full border-border/80 bg-card/85 px-2.5 font-mono text-[11px] font-normal text-muted-foreground shadow-sm backdrop-blur-sm tabular-nums select-none"
            >
              <Timer aria-hidden="true" className="size-3 shrink-0" />
              <span>{formatCountdown(remainingSeconds)}</span>
            </Badge>
          </span>
        </TooltipTrigger>
        <TooltipContent side="top" align="start" className="max-w-xs">
          <div className="space-y-0.5 text-xs">
            <p className="font-medium">
              Next cleanup at {formatLocalTime(targetMs)}
            </p>
            <p className="opacity-80">
              Runs {formatCleanupInterval(cleanupIntervalSeconds)} to delete
              expired files from disk.
            </p>
          </div>
        </TooltipContent>
      </Tooltip>
    </aside>
  );
}
