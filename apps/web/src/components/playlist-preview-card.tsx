"use client";

import * as React from "react";
import {
  Database,
  ExternalLink,
  Film,
  Info,
  ListChecks,
  ListVideo,
  Loader2,
  Music,
  Radio,
  Search,
  User,
  Video,
  X,
} from "lucide-react";
import {
  BATCH_MP4_TARGETS,
  formatDuration,
  MP3_QUALITIES,
  type DownloadOption,
  type MediaType,
  type Mp3Quality,
  type PlaylistInfoResponse,
} from "@yt-downloader/shared";
import {
  resolvePreferredTargetQuality,
  type UserPreferences,
} from "@/lib/preferences";
import { InfoTooltip } from "@/components/info-tooltip";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter, CardHeader } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

interface PlaylistPreviewCardProps {
  playlist: PlaylistInfoResponse;
  isSubmitting: boolean;
  preferredMediaType: MediaType;
  preferredMp3Quality: Mp3Quality;
  preferredMp4Quality: string;
  onPreferencesChange: (
    patch: Partial<Pick<UserPreferences, "mediaType" | "mp3Quality" | "mp4Quality">>,
  ) => void;
  onQueueBatch: (videoIds: string[], option: DownloadOption) => void;
  onInspectVideo: (url: string) => void;
}

export function PlaylistPreviewCard({
  playlist,
  isSubmitting,
  preferredMediaType,
  preferredMp3Quality,
  preferredMp4Quality,
  onPreferencesChange,
  onQueueBatch,
  onInspectVideo,
}: PlaylistPreviewCardProps) {
  const filterId = React.useId();
  const selectAllId = React.useId();
  const qualitySelectId = React.useId();

  const mp3Options: Mp3Quality[] =
    playlist.mp3_qualities.length > 0 ? playlist.mp3_qualities : MP3_QUALITIES;
  const mp4Targets: string[] =
    playlist.default_mp4_targets.length > 0
      ? playlist.default_mp4_targets
      : [...BATCH_MP4_TARGETS];

  const eligibleEntries = React.useMemo(
    () => playlist.entries.filter((entry) => !entry.is_live),
    [playlist.entries],
  );
  const liveCount = playlist.entries.length - eligibleEntries.length;

  const [selectedIds, setSelectedIds] = React.useState<Set<string>>(
    () => new Set(eligibleEntries.map((entry) => entry.video_id)),
  );
  const [filterQuery, setFilterQuery] = React.useState("");
  const [mediaType, setMediaType] = React.useState<MediaType>(preferredMediaType);
  const [mp3Quality, setMp3Quality] = React.useState<Mp3Quality>(
    mp3Options.includes(preferredMp3Quality)
      ? preferredMp3Quality
      : mp3Options.includes("320kbps")
        ? "320kbps"
        : mp3Options[mp3Options.length - 1] ?? "320kbps",
  );
  const [mp4Quality, setMp4Quality] = React.useState<string>(() =>
    resolvePreferredTargetQuality(preferredMp4Quality, mp4Targets),
  );

  const handleMediaTypeChange = (next: MediaType) => {
    setMediaType(next);
    onPreferencesChange({ mediaType: next });
  };

  const handleQualityChange = (val: string) => {
    if (mediaType === "mp3") {
      const next = val as Mp3Quality;
      setMp3Quality(next);
      onPreferencesChange({ mp3Quality: next });
    } else {
      setMp4Quality(val);
      onPreferencesChange({ mp4Quality: val });
    }
  };

  const filteredEntries = React.useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return playlist.entries;
    return playlist.entries.filter(
      (entry) =>
        entry.title.toLowerCase().includes(q) ||
        (entry.channel?.toLowerCase().includes(q) ?? false),
    );
  }, [playlist.entries, filterQuery]);

  const visibleEligibleIds = React.useMemo(
    () =>
      filteredEntries
        .filter((entry) => !entry.is_live)
        .map((entry) => entry.video_id),
    [filteredEntries],
  );

  const visibleSelectedCount = visibleEligibleIds.reduce(
    (acc, id) => acc + (selectedIds.has(id) ? 1 : 0),
    0,
  );

  const selectAllChecked: boolean | "indeterminate" =
    visibleEligibleIds.length === 0
      ? false
      : visibleSelectedCount === visibleEligibleIds.length
        ? true
        : visibleSelectedCount > 0
          ? "indeterminate"
          : false;

  const handleToggleAllVisible = (checked: boolean | "indeterminate") => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked === true) {
        visibleEligibleIds.forEach((id) => next.add(id));
      } else {
        visibleEligibleIds.forEach((id) => next.delete(id));
      }
      return next;
    });
  };

  const handleToggleOne = (videoId: string, checked: boolean | "indeterminate") => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked === true) {
        next.add(videoId);
      } else {
        next.delete(videoId);
      }
      return next;
    });
  };

  const orderedSelectedIds = React.useMemo(
    () =>
      playlist.entries
        .filter((e) => !e.is_live && selectedIds.has(e.video_id))
        .map((e) => e.video_id),
    [playlist.entries, selectedIds],
  );

  const activeQuality = mediaType === "mp3" ? mp3Quality : mp4Quality;
  const selectedCount = orderedSelectedIds.length;

  const handleQueue = () => {
    if (selectedCount === 0 || isSubmitting) return;
    onQueueBatch(orderedSelectedIds, {
      type: mediaType,
      quality: activeQuality,
    });
  };

  return (
    <Card aria-labelledby="playlist-preview-title">
      <CardHeader className="gap-4 border-b">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
          <div className="relative aspect-video w-full shrink-0 overflow-hidden rounded-lg bg-muted ring-1 ring-border sm:w-44">
            {playlist.thumbnail ? (
              <img
                src={playlist.thumbnail}
                alt={playlist.title}
                loading="eager"
                decoding="async"
                className="size-full object-cover"
              />
            ) : (
              <div className="flex size-full items-center justify-center text-muted-foreground">
                <ListVideo aria-hidden="true" className="size-8" />
              </div>
            )}
            <Badge className="pointer-events-none absolute right-2 bottom-2 rounded-md border-transparent bg-black/80 px-1.5 font-mono text-[11px] font-medium text-white tabular-nums">
              {playlist.entry_count} videos
            </Badge>
          </div>

          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline" className="gap-1">
                <ListVideo aria-hidden="true" className="size-3" />
                Playlist
              </Badge>
              {playlist.cached ? (
                <InfoTooltip
                  side="bottom"
                  content="Using saved playlist info (kept for 30 min). Turn on Bypass cache to re-check YouTube for the latest updates."
                >
                  <button
                    type="button"
                    aria-label="Saved playlist info details"
                    className="inline-flex cursor-pointer rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Badge
                      variant="secondary"
                      className="gap-1 transition-colors hover:bg-secondary/80"
                    >
                      <Database aria-hidden="true" className="size-3" />
                      Saved info
                    </Badge>
                  </button>
                </InfoTooltip>
              ) : null}
              {liveCount > 0 ? (
                <Badge variant="destructive" className="gap-1 tabular-nums">
                  <Radio aria-hidden="true" className="size-3" />
                  {liveCount} live skipped
                </Badge>
              ) : null}
            </div>

            <h2
              id="playlist-preview-title"
              className="text-base font-semibold leading-snug tracking-tight text-foreground sm:text-lg"
            >
              {playlist.title}
            </h2>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {playlist.channel ? (
                <span className="inline-flex items-center gap-1 font-medium text-foreground">
                  <User aria-hidden="true" className="size-3.5 text-muted-foreground" />
                  {playlist.channel}
                </span>
              ) : null}
              <span className="tabular-nums">
                {playlist.entries.length} loaded of {playlist.entry_count}{" "}
                entries
              </span>
              <Button
                variant="ghost"
                size="xs"
                asChild
                className="h-6 px-1.5 text-muted-foreground"
              >
                <a
                  href={playlist.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`Open ${playlist.title} playlist on YouTube`}
                >
                  Open on YouTube
                  <ExternalLink aria-hidden="true" className="size-3" />
                </a>
              </Button>
            </div>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {/* Batch output format controls */}
        <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/35 p-3.5 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <Tabs
              value={mediaType}
              onValueChange={(val) => handleMediaTypeChange(val as MediaType)}
              className="w-full sm:w-auto"
            >
              <TabsList className="grid w-full grid-cols-2 sm:w-56">
                <TabsTrigger value="mp3" className="gap-1.5">
                  <Music aria-hidden="true" className="size-3.5" />
                  MP3 Audio
                </TabsTrigger>
                <TabsTrigger value="mp4" className="gap-1.5">
                  <Video aria-hidden="true" className="size-3.5" />
                  MP4 Video
                </TabsTrigger>
              </TabsList>
            </Tabs>

            <div className="flex items-center gap-2">
              <Label
                htmlFor={qualitySelectId}
                className="shrink-0 text-xs font-medium text-muted-foreground"
              >
                {mediaType === "mp3" ? "Bitrate" : "Target resolution"}
              </Label>
              <Select
                value={activeQuality}
                onValueChange={handleQualityChange}
              >
                <SelectTrigger
                  id={qualitySelectId}
                  className="h-8 w-32 bg-background font-mono text-xs tabular-nums"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper">
                  {mediaType === "mp3"
                    ? mp3Options.map((q) => (
                        <SelectItem
                          key={q}
                          value={q}
                          className="font-mono text-xs tabular-nums"
                        >
                          {q}
                        </SelectItem>
                      ))
                    : mp4Targets.map((target) => (
                        <SelectItem
                          key={target}
                          value={target}
                          className="font-mono text-xs tabular-nums"
                        >
                          {target}
                        </SelectItem>
                      ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <p className="flex items-start gap-1.5 text-xs text-muted-foreground lg:max-w-sm lg:text-right">
            <Info aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <span>
              {mediaType === "mp4"
                ? "Each video downloads at its closest available native resolution without upscaling."
                : "Converts selected tracks with embedded ID3 metadata and cover art, bundled into a ZIP."}
            </span>
          </p>
        </div>

        {/* Selection & filter toolbar */}
        <search
          aria-label="Filter playlist entries"
          className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-center gap-2.5">
            <Checkbox
              id={selectAllId}
              checked={selectAllChecked}
              onCheckedChange={handleToggleAllVisible}
              disabled={visibleEligibleIds.length === 0}
            />
            <Label
              htmlFor={selectAllId}
              className="cursor-pointer text-sm font-medium"
            >
              Select all
              {filterQuery.trim() ? " matching" : ""}
            </Label>
            <Separator
              orientation="vertical"
              className="h-4 data-vertical:self-center"
            />
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {selectedCount} / {eligibleEntries.length} selected
            </span>
          </div>

          <div className="relative w-full sm:w-64">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <Label htmlFor={filterId} className="sr-only">
              Filter playlist tracks
            </Label>
            <Input
              id={filterId}
              type="search"
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              placeholder="Filter tracks..."
              className="h-8 pr-8 pl-8 text-xs"
            />
            {filterQuery ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={() => setFilterQuery("")}
                aria-label="Clear playlist filter"
                className="absolute top-1/2 right-1 -translate-y-1/2 text-muted-foreground"
              >
                <X aria-hidden="true" className="size-3" />
              </Button>
            ) : null}
          </div>
        </search>

        {/* Scrollable entry rows */}
        <ScrollArea className="h-[360px] rounded-lg border border-border">
          {filteredEntries.length === 0 ? (
            <div className="flex h-[320px] flex-col items-center justify-center gap-2 p-6 text-center">
              <p className="text-sm font-medium text-foreground">
                No tracks match &ldquo;{filterQuery}&rdquo;
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setFilterQuery("")}
              >
                Clear filter
              </Button>
            </div>
          ) : (
            <div className="divide-y divide-border">
              {filteredEntries.map((entry) => {
                const rowId = `pl-${playlist.playlist_id}-${entry.video_id}`;
                const isSelected = selectedIds.has(entry.video_id);

                return (
                  <div
                    key={`${entry.index}-${entry.video_id}`}
                    className={`flex items-center gap-3 px-3 py-2.5 transition-colors ${
                      entry.is_live
                        ? "bg-muted/30 opacity-70"
                        : isSelected
                          ? "bg-primary/[0.03] hover:bg-muted/50"
                          : "hover:bg-muted/50"
                    }`}
                  >
                    <Checkbox
                      id={rowId}
                      checked={isSelected}
                      disabled={entry.is_live}
                      onCheckedChange={(val) =>
                        handleToggleOne(entry.video_id, val)
                      }
                      aria-label={`Select ${entry.title}`}
                    />

                    <span className="hidden w-6 shrink-0 text-right font-mono text-xs text-muted-foreground tabular-nums sm:inline">
                      {entry.index}
                    </span>

                    <div className="relative h-9 w-16 shrink-0 overflow-hidden rounded bg-muted ring-1 ring-border">
                      {entry.thumbnail ? (
                        <img
                          src={entry.thumbnail}
                          alt=""
                          loading="lazy"
                          decoding="async"
                          className="size-full object-cover"
                        />
                      ) : (
                        <div className="flex size-full items-center justify-center text-muted-foreground">
                          <Film aria-hidden="true" className="size-3.5" />
                        </div>
                      )}
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <Label
                          htmlFor={rowId}
                          className={`block truncate text-sm font-medium ${
                            entry.is_live
                              ? "cursor-not-allowed text-muted-foreground"
                              : "cursor-pointer text-foreground"
                          }`}
                        >
                          {entry.title}
                        </Label>
                        {entry.is_live ? (
                          <Badge
                            variant="destructive"
                            className="h-4.5 shrink-0 gap-1 px-1.5 text-[10px]"
                          >
                            <Radio aria-hidden="true" className="size-2.5" />
                            Live (unsupported)
                          </Badge>
                        ) : null}
                      </div>
                      {entry.channel ? (
                        <p className="truncate text-xs text-muted-foreground">
                          {entry.channel}
                        </p>
                      ) : null}
                    </div>

                    <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                      {entry.is_live ? "LIVE" : formatDuration(entry.duration)}
                    </span>

                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={entry.is_live}
                          onClick={() => onInspectVideo(entry.url)}
                          aria-label={`Inspect ${entry.title} individually`}
                          className="shrink-0"
                        >
                          Inspect
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent side="left">
                        Inspect this single video to pick an exact native stream
                      </TooltipContent>
                    </Tooltip>
                  </div>
                );
              })}
            </div>
          )}
        </ScrollArea>
      </CardContent>

      <CardFooter className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="font-medium text-foreground tabular-nums">
            {selectedCount} {selectedCount === 1 ? "video" : "videos"} selected
          </span>
          <span>&middot;</span>
          <Badge variant="outline" className="font-mono uppercase">
            {mediaType}
          </Badge>
          <Badge variant="secondary" className="font-mono tabular-nums">
            {activeQuality}
          </Badge>
        </div>

        <Button
          type="button"
          size="lg"
          disabled={selectedCount === 0 || isSubmitting}
          onClick={handleQueue}
          className="h-10 w-full gap-2 px-5 sm:w-auto"
        >
          {isSubmitting ? (
            <>
              <Loader2 aria-hidden="true" className="size-4 animate-spin" />
              Queueing batch...
            </>
          ) : (
            <>
              <ListChecks aria-hidden="true" className="size-4" />
              Queue {selectedCount} Selected{" "}
              {selectedCount === 1 ? "Video" : "Videos"}
            </>
          )}
        </Button>
      </CardFooter>
    </Card>
  );
}
