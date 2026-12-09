"use client";

import { useTheme } from "next-themes";
import {
  Activity,
  BookOpen,
  ExternalLink,
  Monitor,
  Moon,
  RefreshCw,
  Sun,
} from "lucide-react";
import { API_BASE, getApiBase, type HealthResponse } from "@/lib/api";
import { parseIsoTimestampMs } from "@/lib/format";
import { useIsClient } from "@/lib/hooks";
import { BrandLogo } from "@/components/brand-logo";
import { InfoTooltip } from "@/components/info-tooltip";
import { PhoneQrPopover } from "@/components/phone-qr-popover";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Separator } from "@/components/ui/separator";

export type HealthState = "checking" | "online" | "degraded" | "offline";

function formatCleanupSchedule(
  nextCleanupAt: string | null | undefined,
  intervalSeconds: number | null | undefined,
): string | null {
  const targetMs = parseIsoTimestampMs(nextCleanupAt);
  if (targetMs == null) return null;
  const timeLabel = new Intl.DateTimeFormat(undefined, {
    timeStyle: "medium",
  }).format(new Date(targetMs));
  if (!intervalSeconds || intervalSeconds <= 0) {
    return timeLabel;
  }
  const mins = Math.round(intervalSeconds / 60);
  const intervalLabel =
    mins >= 60 && mins % 60 === 0 ? `every ${mins / 60}h` : `every ${Math.max(1, mins)}m`;
  return `${timeLabel} (${intervalLabel})`;
}

interface HeaderProps {
  health: HealthResponse | null;
  healthState: HealthState;
  isCheckingHealth: boolean;
  onRefreshHealth: () => void;
}

export function Header({
  health,
  healthState,
  isCheckingHealth,
  onRefreshHealth,
}: HeaderProps) {
  const { theme, setTheme, systemTheme } = useTheme();
  const isClient = useIsClient();
  const apiBase = isClient ? getApiBase() : API_BASE;

  const activeTheme = isClient ? (theme ?? "system") : "system";
  const cleanupSchedule = isClient
    ? formatCleanupSchedule(
        health?.next_cleanup_at,
        health?.cleanup_interval_seconds,
      )
    : null;
  const resolvedSystemLabel =
    isClient && systemTheme
      ? `System (${systemTheme === "dark" ? "Dark" : "Light"})`
      : "System";

  const statusMeta = (() => {
    switch (healthState) {
      case "online":
        return {
          label: "API + FFmpeg",
          dotClass: "bg-status-success",
          badgeVariant: "outline" as const,
          detail: "Backend API and FFmpeg encoder are ready.",
        };
      case "degraded":
        return {
          label: "FFmpeg missing",
          dotClass: "bg-status-warning",
          badgeVariant: "outline" as const,
          detail:
            "API is reachable, but FFmpeg was not detected. MP3 encoding and H.264 transcoding require FFmpeg.",
        };
      case "offline":
        return {
          label: "API offline",
          dotClass: "bg-destructive",
          badgeVariant: "destructive" as const,
          detail: `Cannot reach ${apiBase}. Make sure the app is running (start.bat / ./start.sh).`,
        };
      default:
        return {
          label: "Checking API",
          dotClass: "bg-muted-foreground animate-pulse",
          badgeVariant: "secondary" as const,
          detail: `Checking backend health at ${apiBase}/health...`,
        };
    }
  })();

  return (
    <header className="sticky top-0 z-30 border-b border-border bg-surface-chrome/90 backdrop-blur-sm">
      <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-3 px-4 sm:px-6">
        <div className="flex min-w-0 items-center gap-3">
          <BrandLogo />
          <Separator
            orientation="vertical"
            className="hidden h-5 data-vertical:self-center md:block"
          />
          <span className="hidden truncate text-xs text-muted-foreground md:inline">
            MP3 &amp; MP4 YT Downloader
          </span>
        </div>

        <nav
          aria-label="Workspace utilities"
          className="flex items-center gap-2"
        >
          <InfoTooltip
            variant="popover"
            side="bottom"
            align="end"
            ariaLabel="Backend service status"
            content={
              <div className="space-y-2 text-xs">
                <p className="flex items-start gap-1.5 font-medium text-foreground">
                  <Activity
                    aria-hidden="true"
                    className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                  />
                  <span>{statusMeta.detail}</span>
                </p>
                <div className="space-y-0.5 font-mono text-[11px] text-muted-foreground">
                  <div>Endpoint: {apiBase}</div>
                  {health ? (
                    <>
                      <div>FFmpeg: {health.ffmpeg ? "available" : "missing"}</div>
                      {health.yt_dlp_version ? (
                        <div>
                          yt-dlp: {health.yt_dlp_version}
                          {health.yt_dlp_update_available &&
                          health.yt_dlp_latest_version ? (
                            <span className="ml-1 font-medium text-status-warning">
                              (&rarr; {health.yt_dlp_latest_version} available)
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                      {health.yt_dlp_update_available ? (
                        <div className="font-sans text-[11px] text-muted-foreground">
                          Restart start.bat (or ./start.sh) to update yt-dlp.
                        </div>
                      ) : null}
                      {cleanupSchedule ? (
                        <div>Next cleanup: {cleanupSchedule}</div>
                      ) : null}
                    </>
                  ) : null}
                </div>
                <div className="pt-0.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={isCheckingHealth}
                    onClick={onRefreshHealth}
                    className="gap-1.5"
                  >
                    <RefreshCw
                      aria-hidden="true"
                      className={`size-3 ${isCheckingHealth ? "animate-spin" : ""}`}
                    />
                    {isCheckingHealth ? "Checking..." : "Re-check now"}
                  </Button>
                </div>
              </div>
            }
          >
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-8 gap-1.5 px-1.5"
              aria-label={`Backend status: ${statusMeta.label}. Show details.`}
            >
              <Badge
                variant={statusMeta.badgeVariant}
                className="h-6 gap-1.5 rounded-md px-2 font-normal"
              >
                <span
                  aria-hidden="true"
                  className={`size-2 rounded-full ${statusMeta.dotClass}`}
                />
                <span className="hidden sm:inline">{statusMeta.label}</span>
                <span className="sm:hidden">
                  {healthState === "online"
                    ? "Ready"
                    : healthState === "offline"
                      ? "Offline"
                      : healthState === "degraded"
                        ? "No FFmpeg"
                        : "Checking"}
                </span>
                {isCheckingHealth ? (
                  <RefreshCw
                    aria-hidden="true"
                    className="size-3 animate-spin text-muted-foreground"
                  />
                ) : null}
              </Badge>
            </Button>
          </InfoTooltip>

          <PhoneQrPopover
            lanIp={health?.lan_ip}
            webPort={health?.web_port}
          />

          <Button
            variant="outline"
            size="sm"
            asChild
            className="h-8 gap-1.5 px-2.5"
          >
            <a
              href={`${apiBase}/docs`}
              target="_blank"
              rel="noopener noreferrer"
            >
              <BookOpen aria-hidden="true" className="size-3.5" />
              <span className="hidden sm:inline">API Docs</span>
              <ExternalLink
                aria-hidden="true"
                className="size-3 text-muted-foreground"
              />
            </a>
          </Button>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                className="size-8"
                aria-label="Switch color theme"
              >
                {activeTheme === "dark" ? (
                  <Moon aria-hidden="true" className="size-4" />
                ) : activeTheme === "light" ? (
                  <Sun aria-hidden="true" className="size-4" />
                ) : (
                  <Monitor aria-hidden="true" className="size-4" />
                )}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
              <DropdownMenuLabel>Appearance</DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuRadioGroup
                value={activeTheme}
                onValueChange={setTheme}
              >
                <DropdownMenuRadioItem value="light">
                  <Sun aria-hidden="true" className="size-3.5" />
                  Light
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="dark">
                  <Moon aria-hidden="true" className="size-3.5" />
                  Dark
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="system">
                  <Monitor aria-hidden="true" className="size-3.5" />
                  {resolvedSystemLabel}
                </DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </nav>
      </div>
    </header>
  );
}
