"use client";

import { memo } from "react";
import { ChevronDown, RotateCcw } from "lucide-react";
import type { DownloadOption, MediaType } from "@yt-downloader/shared";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

interface TrackOptionsProps {
  id: string;
  title: string;
  type: MediaType;
  quality: string;
  qualities: readonly string[];
  customized: boolean;
  disabled: boolean;
  alternateQuality: string;
  onChange: (id: string, option: DownloadOption | null) => void;
}

export const TrackOptions = memo(function TrackOptions({
  id, title, type, quality, qualities, alternateQuality, customized, disabled, onChange,
}: TrackOptionsProps) {
  const qualityLabel = type === "mp3" ? "Bitrate" : "Target resolution";
  return (
    <div className="flex items-center gap-1.5">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            aria-label={`Format for ${title}: ${type.toUpperCase()}`}
            className="h-8 w-17 justify-between gap-1 px-2 font-mono text-xs md:h-7"
          >
            {type.toUpperCase()}
            <ChevronDown aria-hidden="true" className="size-3 text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuRadioGroup value={type} onValueChange={(value) => {
            if (value !== type) onChange(id, { type: value as MediaType, quality: alternateQuality });
          }}>
            <DropdownMenuRadioItem value="mp3">MP3 Audio</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="mp4">MP4 Video</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            aria-label={`${qualityLabel} for ${title}: ${quality}`}
            className="h-8 w-24 justify-between gap-1 px-2 font-mono text-xs md:h-7"
          >
            {quality}
            <ChevronDown aria-hidden="true" className="size-3 text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuRadioGroup value={quality} onValueChange={(value) => {
            if (value !== quality) onChange(id, { type, quality: value });
          }}>
            {qualities.map((value) => (
              <DropdownMenuRadioItem key={value} value={value} className="font-mono text-xs">
                {value}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <div className="w-6">
        {customized ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={disabled}
            onClick={() => onChange(id, null)}
            aria-label={`Reset settings for ${title}`}
            title="Reset to defaults"
            className="text-primary"
          >
            <RotateCcw aria-hidden="true" />
          </Button>
        ) : null}
      </div>
    </div>
  );
});
