"use client";

import * as React from "react";
import { Download, Film, Loader2, RotateCcw, X } from "lucide-react";
import { toast } from "sonner";
import {
  BATCH_MP4_TARGETS,
  MP3_QUALITIES,
  type BatchDownloadRequest,
  type DownloadOption,
  type DownloadRequest,
  type JobResponse,
} from "@yt-downloader/shared";
import { resolveYouTubeVideoUrl } from "@/lib/format";
import { TrackOptions } from "@/components/track-options";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";

interface RedownloadDialogProps {
  jobs: JobResponse[];
  playlistUrl?: string;
  onQueueVideo: (request: DownloadRequest) => Promise<void>;
  onQueuePlaylist: (request: BatchDownloadRequest) => Promise<void>;
  onAccepted: (partialIds?: string[]) => void;
  onClose: () => void;
}

function original(job: JobResponse): DownloadOption {
  return { type: job.media_type, quality: job.requested_quality };
}

const qualities = { mp3: MP3_QUALITIES, mp4: BATCH_MP4_TARGETS };
const alternateQuality = { mp3: "1080p", mp4: "320kbps" };

export function RedownloadDialog({
  jobs,
  playlistUrl,
  onQueueVideo,
  onQueuePlaylist,
  onAccepted,
  onClose,
}: RedownloadDialogProps) {
  const forceId = React.useId();
  const [items, setItems] = React.useState(() =>
    jobs.map((job) => ({ job, option: original(job) })),
  );
  const [bulk, setBulk] = React.useState(() => original(jobs[0]));
  const [force, setForce] = React.useState(false);
  const [progress, setProgress] = React.useState<number | null>(null);
  const [error, setError] = React.useState("");
  const busy = progress !== null;
  const count = items.length;
  const mp3 = items.reduce(
    (n, item) => n + Number(item.option.type === "mp3"),
    0,
  );
  const change = React.useCallback(
    (id: string, option: DownloadOption | null) => {
      setItems((prev) =>
        prev.map((item) =>
          item.job.id === id
            ? { job: item.job, option: option ?? original(item.job) }
            : item,
        ),
      );
    },
    [],
  );

  const submit = async () => {
    if (busy || !count) return;
    setError("");
    setProgress(0);
    let accepted = 0;
    try {
      if (playlistUrl) {
        await onQueuePlaylist({
          link: playlistUrl,
          option: items[0].option,
          video_ids: items.map(({ job }) => job.video_id),
          video_options: Object.fromEntries(
            items.map(({ job, option }) => [job.video_id, option]),
          ),
          force_download: force,
        });
      } else {
        for (const { job, option } of items) {
          const link = resolveYouTubeVideoUrl(job.source_url, job.video_id);
          if (!link) throw new Error("Missing video URL.");
          await onQueueVideo({ link, option, force_download: force });
          accepted++;
          setProgress(accepted);
        }
        toast.success(
          `${accepted} ${accepted === 1 ? "video" : "videos"} added to the queue`,
        );
        onAccepted();
      }
      onClose();
    } catch (err) {
      // Only retry unsubmitted items, even if History refreshes during submission.
      if (accepted) {
        onAccepted(items.slice(0, accepted).map(({ job }) => job.id));
        setItems(items.slice(accepted));
      }
      const message = err instanceof Error ? err.message : "Please try again.";
      setError(
        `${accepted ? `${accepted} queued. ` : ""}Could not queue ${playlistUrl ? "playlist" : items[accepted].job.title}: ${message}`,
      );
      setProgress(null);
    }
  };

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <AlertDialogContent className="flex max-h-[94dvh] w-[calc(100%-1.5rem)] flex-col gap-3 data-[size=default]:max-w-2xl data-[size=default]:sm:max-w-2xl">
        <AlertDialogHeader className="relative place-items-start pr-7 text-left">
          <AlertDialogTitle>
            Re-download {count} {count === 1 ? "video" : "videos"}
          </AlertDialogTitle>
          {playlistUrl ? (
            <AlertDialogDescription className="text-xs">
              Download these tracks together in one ZIP file.
            </AlertDialogDescription>
          ) : (
            <AlertDialogDescription className="sr-only">
              Choose a format and quality for each video.
            </AlertDialogDescription>
          )}
          <AlertDialogCancel
            variant="ghost"
            size="icon-sm"
            disabled={busy}
            aria-label="Close"
            className="absolute -top-1 -right-1"
          >
            <X aria-hidden="true" />
          </AlertDialogCancel>
        </AlertDialogHeader>
        <div className="min-h-0 space-y-3 overflow-y-auto overscroll-contain p-1">
          {count > 1 ? (
            <div className="flex flex-wrap items-center gap-2">
              <TrackOptions
                id="all"
                title="all videos"
                type={bulk.type}
                quality={bulk.quality}
                qualities={qualities[bulk.type]}
                alternateQuality={alternateQuality[bulk.type]}
                disabled={busy}
                customized={false}
                onChange={(_, option) => {
                  if (option) setBulk(option);
                }}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  setItems(items.map(({ job }) => ({ job, option: bulk })))
                }
              >
                Apply to all
              </Button>
            </div>
          ) : null}
          <ul
            className="max-h-[42dvh] divide-y overflow-y-auto rounded-lg border"
            aria-label="Videos to re-download"
          >
            {items.map(({ job, option }) => (
              <li
                key={job.id}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 p-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]"
              >
                <div className="flex min-w-0 items-center gap-2">
                  {job.thumbnail ? (
                    <img
                      src={job.thumbnail}
                      alt=""
                      loading="lazy"
                      className="h-8 w-14 shrink-0 rounded object-cover"
                    />
                  ) : (
                    <Film
                      aria-hidden="true"
                      className="h-8 w-14 shrink-0 rounded bg-muted p-2 text-muted-foreground"
                    />
                  )}
                  <div className="min-w-0">
                    <p
                      className="truncate text-sm font-medium"
                      title={job.title}
                    >
                      {job.title}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">
                      {job.channel}
                    </p>
                  </div>
                </div>
                <div className="col-span-2 row-start-2 sm:col-span-1 sm:row-start-auto">
                  <TrackOptions
                    id={job.id}
                    title={job.title}
                    type={option.type}
                    quality={option.quality}
                    qualities={qualities[option.type]}
                    alternateQuality={alternateQuality[option.type]}
                    customized={
                      option.type !== job.media_type ||
                      option.quality !== job.requested_quality
                    }
                    disabled={busy}
                    onChange={change}
                  />
                </div>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  disabled={busy || count === 1}
                  aria-label={`Remove ${job.title} from this download`}
                  onClick={() =>
                    setItems(items.filter((item) => item.job.id !== job.id))
                  }
                >
                  <X aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setItems(
                items.map(({ job }) => ({ job, option: original(job) })),
              );
              setBulk(original(items[0].job));
            }}
          >
            <RotateCcw aria-hidden="true" /> Restore original settings
          </Button>
          <div className="flex items-start gap-2">
            <Checkbox
              id={forceId}
              checked={force}
              disabled={busy}
              className="mt-0.5"
              onCheckedChange={(checked) => setForce(checked === true)}
            />
            <div className="space-y-1">
              <Label htmlFor={forceId}>Force download</Label>
              <p className="text-xs text-muted-foreground">
                Download again from YouTube instead of using saved copies.
                Your download history stays the same.
              </p>
            </div>
          </div>
        </div>
        {error ? (
          <p
            role="alert"
            className="max-h-20 overflow-auto text-sm wrap-anywhere text-destructive"
          >
            {error}
          </p>
        ) : null}
        <AlertDialogFooter className="flex-row flex-wrap items-center">
          <span
            className="mr-auto text-xs text-muted-foreground tabular-nums"
            role="status"
          >
            {busy
              ? `Queuing ${progress} / ${count}`
              : [mp3 && `MP3 × ${mp3}`, count - mp3 && `MP4 × ${count - mp3}`]
                  .filter(Boolean)
                  .join(" · ")}
          </span>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <Button type="button" disabled={busy} onClick={() => void submit()}>
            {busy ? (
              <Loader2 aria-hidden="true" className="animate-spin" />
            ) : (
              <Download aria-hidden="true" />
            )}
            Download
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
