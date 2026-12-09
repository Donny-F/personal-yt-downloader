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
import { useIsClient } from "@/lib/hooks";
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
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

export type HealthState = "checking" | "online" | "degraded" | "offline";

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
          <div className="flex items-center gap-2.5">
            <span
              aria-hidden="true"
              className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-xs"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                className="size-4.5"
                aria-hidden="true"
              >
                <path
                  d="M6.5 5.25 18.25 12 6.5 18.75V5.25Z"
                  fill="currentColor"
                />
              </svg>
            </span>
            <span className="truncate text-sm font-semibold tracking-tight text-foreground">
              YT Studio
            </span>
          </div>
          <Separator
            orientation="vertical"
            className="hidden h-4 sm:inline-block"
          />
          <span className="hidden truncate text-xs text-muted-foreground sm:inline">
            MP3 &amp; MP4 Media Workbench
          </span>
        </div>

        <nav
          aria-label="Workspace utilities"
          className="flex items-center gap-2"
        >
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onRefreshHealth}
                className="h-8 gap-1.5 px-1.5"
                aria-label={`Backend status: ${statusMeta.label}. Click to refresh.`}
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
            </TooltipTrigger>
            <TooltipContent side="bottom" align="end" className="max-w-xs">
              <div className="space-y-1.5 text-xs">
                <p className="flex items-center gap-1.5 font-medium">
                  <Activity aria-hidden="true" className="size-3.5" />
                  {statusMeta.detail}
                </p>
                <div className="space-y-0.5 font-mono text-[11px] opacity-85">
                  <div>Endpoint: {apiBase}</div>
                  {health ? (
                    <>
                      <div>FFmpeg: {health.ffmpeg ? "available" : "missing"}</div>
                      {health.yt_dlp_version ? (
                        <div>yt-dlp: {health.yt_dlp_version}</div>
                      ) : null}
                    </>
                  ) : null}
                </div>
                <p className="text-[11px] opacity-75">Click to re-check now</p>
              </div>
            </TooltipContent>
          </Tooltip>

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
