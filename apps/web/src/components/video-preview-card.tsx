"use client";

import * as React from "react";
import {
  Calendar,
  ChevronDown,
  Cpu,
  Database,
  Disc3,
  Download,
  ExternalLink,
  Eye,
  Film,
  ListVideo,
  Loader2,
  Music,
  User,
  Video,
  Zap,
} from "lucide-react";
import {
  formatBytes,
  formatDuration,
  MP3_QUALITIES,
  type DownloadOption,
  type MediaType,
  type Mp3Quality,
  type VideoInfoResponse,
} from "@yt-downloader/shared";
import { formatUploadDate, formatViews } from "@/lib/format";
import {
  resolvePreferredMp4Quality,
  type UserPreferences,
} from "@/lib/preferences";
import { InfoTooltip } from "@/components/info-tooltip";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter } from "@/components/ui/card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

interface VideoPreviewCardProps {
  video: VideoInfoResponse;
  isSubmitting: boolean;
  preferredMediaType: MediaType;
  preferredMp3Quality: Mp3Quality;
  preferredMp4Quality: string;
  onPreferencesChange: (
    patch: Partial<Pick<UserPreferences, "mediaType" | "mp3Quality" | "mp4Quality">>,
  ) => void;
  onDownload: (option: DownloadOption) => void;
  onSwitchToPlaylist: () => void;
}

const MP3_PROFILES: Record<Mp3Quality, { label: string; hint: string }> = {
  "96kbps": { label: "Voice & Podcasts", hint: "Smallest file size" },
  "128kbps": { label: "Standard", hint: "Balanced size & clarity" },
  "256kbps": { label: "High Quality", hint: "Crisp music listening" },
  "320kbps": { label: "Studio Max", hint: "Maximum MP3 fidelity" },
};

export function VideoPreviewCard({
  video,
  isSubmitting,
  preferredMediaType,
  preferredMp3Quality,
  preferredMp4Quality,
  onPreferencesChange,
  onDownload,
  onSwitchToPlaylist,
}: VideoPreviewCardProps) {
  const mp3Options =
    video.mp3_qualities.length > 0 ? video.mp3_qualities : MP3_QUALITIES;
  const mp4Options = video.mp4_qualities;

  const canUseMp4 =
    video.available_types.includes("mp4") && mp4Options.length > 0;
  const defaultMediaType: MediaType =
    preferredMediaType === "mp3"
      ? "mp3"
      : canUseMp4
        ? "mp4"
        : "mp3";

  const defaultMp3: Mp3Quality = mp3Options.includes(preferredMp3Quality)
    ? preferredMp3Quality
    : mp3Options.includes("320kbps")
      ? "320kbps"
      : mp3Options[mp3Options.length - 1] ?? "320kbps";

  const defaultMp4 = resolvePreferredMp4Quality(
    preferredMp4Quality,
    mp4Options,
  );

  const [mediaType, setMediaType] = React.useState<MediaType>(defaultMediaType);
  const [mp3Quality, setMp3Quality] = React.useState<Mp3Quality>(defaultMp3);
  const [mp4Quality, setMp4Quality] = React.useState<string>(defaultMp4);
  const [descriptionOpen, setDescriptionOpen] = React.useState(false);

  const handleMediaTypeChange = (next: MediaType) => {
    setMediaType(next);
    onPreferencesChange({ mediaType: next });
  };

  const handleMp3QualityChange = (next: Mp3Quality) => {
    setMp3Quality(next);
    onPreferencesChange({ mp3Quality: next });
  };

  const handleMp4QualityChange = (next: string) => {
    setMp4Quality(next);
    onPreferencesChange({ mp4Quality: next });
  };

  const selectedMp4Option = mp4Options.find(
    (opt) => opt.quality === mp4Quality,
  );
  const selectedQuality = mediaType === "mp3" ? mp3Quality : mp4Quality;
  const canSubmit =
    !isSubmitting &&
    Boolean(selectedQuality) &&
    (mediaType === "mp3" || mp4Options.length > 0);

  const viewsText = formatViews(video.view_count);
  const uploadDateText = formatUploadDate(video.upload_date);
  const hasDescription = Boolean(video.description?.trim());

  const handleSubmit = () => {
    if (!canSubmit) return;
    onDownload({
      type: mediaType,
      quality: selectedQuality,
    });
  };

  return (
    <Card aria-labelledby="video-preview-title">
      <CardContent className="grid gap-6 lg:grid-cols-[320px_1fr]">
        {/* Left media preview column */}
        <div className="space-y-3">
          <div className="relative aspect-video overflow-hidden rounded-lg bg-muted ring-1 ring-border">
            {video.thumbnail ? (
              <img
                src={video.thumbnail}
                alt={video.title}
                loading="eager"
                decoding="async"
                className="size-full object-cover"
              />
            ) : (
              <div className="flex size-full items-center justify-center text-muted-foreground">
                <Film aria-hidden="true" className="size-8" />
              </div>
            )}
            {video.duration != null ? (
              <Badge className="pointer-events-none absolute right-2 bottom-2 rounded-md border-transparent bg-black/80 px-1.5 font-mono text-[11px] font-medium text-white tabular-nums">
                {formatDuration(video.duration)}
              </Badge>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground">
            {video.channel ? (
              <span className="inline-flex items-center gap-1 font-medium text-foreground">
                <User aria-hidden="true" className="size-3.5 text-muted-foreground" />
                {video.channel}
              </span>
            ) : null}
            {viewsText ? (
              <span className="inline-flex items-center gap-1 tabular-nums">
                <Eye aria-hidden="true" className="size-3.5" />
                {viewsText} views
              </span>
            ) : null}
            {uploadDateText ? (
              <span className="inline-flex items-center gap-1">
                <Calendar aria-hidden="true" className="size-3.5" />
                {uploadDateText}
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {video.cached ? (
              <InfoTooltip
                side="bottom"
                content="Using saved video info (kept for 30 min). Turn on Bypass cache to re-check YouTube for the latest details."
              >
                <button
                  type="button"
                  aria-label="Saved video info details"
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

            <Button
              variant="ghost"
              size="xs"
              asChild
              className="text-muted-foreground"
            >
              <a
                href={video.url}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`Open ${video.title} on YouTube`}
              >
                Open on YouTube
                <ExternalLink aria-hidden="true" className="size-3" />
              </a>
            </Button>
          </div>
        </div>

        {/* Right details and stream selection column */}
        <div className="min-w-0 space-y-4">
          <div className="space-y-2">
            <h2
              id="video-preview-title"
              className="text-base font-semibold leading-snug tracking-tight text-foreground sm:text-lg"
            >
              {video.title}
            </h2>

            {hasDescription ? (
              <Collapsible
                open={descriptionOpen}
                onOpenChange={setDescriptionOpen}
              >
                <CollapsibleTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="-ml-2 gap-1 text-muted-foreground hover:text-foreground"
                  >
                    <ChevronDown
                      aria-hidden="true"
                      className={`size-3.5 transition-transform duration-150 ${
                        descriptionOpen ? "rotate-180" : ""
                      }`}
                    />
                    {descriptionOpen ? "Hide description" : "Show description"}
                  </Button>
                </CollapsibleTrigger>
                <CollapsibleContent className="mt-2">
                  <div className="max-h-40 overflow-y-auto rounded-lg border border-border bg-muted/40 p-3 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
                    {video.description}
                  </div>
                </CollapsibleContent>
              </Collapsible>
            ) : null}
          </div>

          {video.has_playlist && video.playlist_id ? (
            <Alert className="border-border bg-muted/40">
              <ListVideo aria-hidden="true" className="size-4 text-primary" />
              <AlertTitle>Playlist detected in this link</AlertTitle>
              <AlertDescription className="mt-1 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <span>
                  This video belongs to a playlist. Switch to inspect every
                  track and queue a batch ZIP download.
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onSwitchToPlaylist}
                  className="w-fit shrink-0"
                >
                  <ListVideo aria-hidden="true" className="size-3.5" />
                  Switch to full playlist
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}

          <Separator />

          <Tabs
            value={mediaType}
            onValueChange={(val) => handleMediaTypeChange(val as MediaType)}
            className="gap-3"
          >
            <TabsList className="grid w-full max-w-sm grid-cols-2">
              <TabsTrigger value="mp3" className="gap-1.5">
                <Music aria-hidden="true" className="size-3.5" />
                MP3 Audio
              </TabsTrigger>
              <TabsTrigger value="mp4" className="gap-1.5">
                <Video aria-hidden="true" className="size-3.5" />
                MP4 Video
                <Badge
                  variant="secondary"
                  className="ml-0.5 h-4 px-1.5 font-mono text-[10px] tabular-nums"
                >
                  {mp4Options.length}
                </Badge>
              </TabsTrigger>
            </TabsList>

            <TabsContent value="mp3" className="space-y-3">
              <RadioGroup
                value={mp3Quality}
                onValueChange={(val) =>
                  handleMp3QualityChange(val as Mp3Quality)
                }
                aria-label="Select MP3 audio bitrate"
                className="grid gap-2.5 sm:grid-cols-2"
              >
                {mp3Options.map((quality) => {
                  const id = `mp3-${video.video_id}-${quality}`;
                  const profile = MP3_PROFILES[quality];
                  const isHighest = quality === "320kbps";
                  const isSelected = mp3Quality === quality;

                  return (
                    <label
                      key={quality}
                      htmlFor={id}
                      className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors ${
                        isSelected
                          ? "border-primary bg-primary/5 ring-1 ring-primary/25"
                          : "border-border bg-background hover:bg-muted/50"
                      }`}
                    >
                      <RadioGroupItem id={id} value={quality} className="mt-0.5" />
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-sm font-semibold tabular-nums">
                            {quality}
                          </span>
                          {isHighest ? (
                            <Badge variant="default" className="h-4 px-1.5 text-[10px]">
                              Highest
                            </Badge>
                          ) : null}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {profile.label} &middot; {profile.hint}
                        </p>
                      </div>
                    </label>
                  );
                })}
              </RadioGroup>

              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Disc3 aria-hidden="true" className="size-3.5 shrink-0" />
                Encoded with FFmpeg LAME MP3 including embedded ID3 tags and
                thumbnail cover art.
              </p>
            </TabsContent>

            <TabsContent value="mp4" className="space-y-3">
              {mp4Options.length === 0 ? (
                <Alert>
                  <Video aria-hidden="true" className="size-4" />
                  <AlertTitle>No native MP4 video streams detected</AlertTitle>
                  <AlertDescription>
                    This source only exposed audio streams. Switch to the MP3
                    Audio tab to download the audio track.
                  </AlertDescription>
                </Alert>
              ) : (
                <>
                  <RadioGroup
                    value={mp4Quality}
                    onValueChange={handleMp4QualityChange}
                    aria-label="Select native MP4 video resolution"
                    className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-3"
                  >
                    {mp4Options.map((opt) => {
                      const id = `mp4-${video.video_id}-${opt.quality}`;
                      const isSelected = mp4Quality === opt.quality;

                      return (
                        <label
                          key={opt.quality}
                          htmlFor={id}
                          className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 transition-colors ${
                            isSelected
                              ? "border-primary bg-primary/5 ring-1 ring-primary/25"
                              : "border-border bg-background hover:bg-muted/50"
                          }`}
                        >
                          <RadioGroupItem
                            id={id}
                            value={opt.quality}
                            className="mt-0.5"
                          />
                          <div className="min-w-0 flex-1 space-y-1.5">
                            <div className="flex items-baseline justify-between gap-2">
                              <span className="font-mono text-sm font-semibold tabular-nums">
                                {opt.quality}
                              </span>
                              {opt.fps ? (
                                <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                                  {Math.round(opt.fps)}fps
                                </span>
                              ) : null}
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5">
                              {opt.needs_transcode ? (
                                <Badge
                                  variant="outline"
                                  className="h-4.5 gap-1 px-1.5 text-[10px] font-normal"
                                >
                                  <Cpu aria-hidden="true" className="size-2.5" />
                                  FFmpeg H.264
                                </Badge>
                              ) : (
                                <Badge
                                  variant="secondary"
                                  className="h-4.5 gap-1 px-1.5 text-[10px] font-normal"
                                >
                                  <Zap aria-hidden="true" className="size-2.5" />
                                  Fast remux
                                </Badge>
                              )}
                            </div>

                            <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums">
                              <span>
                                {opt.filesize_approx
                                  ? `~${formatBytes(opt.filesize_approx)}`
                                  : "Size varies"}
                              </span>
                              {opt.vcodec ? (
                                <span className="truncate font-mono text-[10px] uppercase">
                                  {opt.vcodec.split(".")[0]}
                                </span>
                              ) : null}
                            </div>
                          </div>
                        </label>
                      );
                    })}
                  </RadioGroup>

                  <p className="text-xs text-muted-foreground">
                    Showing only exact native resolutions offered by YouTube for
                    this video (no artificial upscaling).
                  </p>
                </>
              )}
            </TabsContent>
          </Tabs>
        </div>
      </CardContent>

      <CardFooter className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Selected output:</span>
          <Badge variant="outline" className="font-mono uppercase">
            {mediaType}
          </Badge>
          {selectedQuality ? (
            <Badge variant="secondary" className="font-mono tabular-nums">
              {selectedQuality}
            </Badge>
          ) : null}
          {mediaType === "mp4" && selectedMp4Option ? (
            <span className="tabular-nums">
              {selectedMp4Option.needs_transcode
                ? "FFmpeg H.264 transcode"
                : "Fast stream remux"}
              {selectedMp4Option.filesize_approx
                ? ` · ~${formatBytes(selectedMp4Option.filesize_approx)}`
                : ""}
            </span>
          ) : mediaType === "mp3" ? (
            <span>ID3 tags + artwork</span>
          ) : null}
        </div>

        <Button
          type="button"
          size="lg"
          disabled={!canSubmit}
          onClick={handleSubmit}
          className="h-10 w-full gap-2 px-5 sm:w-auto"
        >
          {isSubmitting ? (
            <>
              <Loader2 aria-hidden="true" className="size-4 animate-spin" />
              Starting job...
            </>
          ) : (
            <>
              <Download aria-hidden="true" className="size-4" />
              Convert &amp; Download
            </>
          )}
        </Button>
      </CardFooter>
    </Card>
  );
}
