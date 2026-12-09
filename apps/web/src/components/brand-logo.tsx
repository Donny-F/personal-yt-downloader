"use client";

import * as React from "react";
import { cn } from "@/lib/utils";

interface BrandMarkProps {
  className?: string;
}

export function BrandMark({ className }: BrandMarkProps) {
  const clipId = React.useId();

  return (
    <svg
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      className={cn("size-8 shrink-0", className)}
    >
      <defs>
        <clipPath id={clipId}>
          <circle cx="32" cy="16.5" r="6.8" />
        </clipPath>
      </defs>

      <path
        d="M59.9 23.6C59.3 21.1 57.2 19 54.7 18.4C50.1 17.2 32 17.2 32 17.2C32 17.2 13.9 17.2 9.3 18.4C6.8 19 4.7 21.1 4.1 23.6C2.8 28.2 2.8 38.2 2.8 38.2C2.8 38.2 2.8 48.2 4.1 52.8C4.7 55.3 6.8 57.4 9.3 58C13.9 59.2 32 59.2 32 59.2C32 59.2 50.1 59.2 54.7 58C57.2 57.4 59.3 55.3 59.9 52.8C61.2 48.2 61.2 38.2 61.2 38.2C61.2 38.2 61.2 28.2 59.9 23.6Z"
        className="fill-primary"
      />
      <path
        d="M24 18H40V37.5H45.2C47.1 37.5 48.1 39.8 46.8 41.2L33.8 54.4C32.8 55.4 31.2 55.4 30.2 54.4L17.2 41.2C15.9 39.8 16.9 37.5 18.8 37.5H24V18Z"
        className="fill-primary-foreground"
      />
      <circle cx="32" cy="16.5" r="10.5" className="fill-primary" />
      <circle cx="32" cy="16.5" r="8.2" className="fill-primary-foreground" />
      <g clipPath={`url(#${clipId})`} className="fill-primary">
        <circle cx="32" cy="14" r="2.75" />
        <ellipse cx="32" cy="22.3" rx="6" ry="4.4" />
      </g>
      <path
        d="M29 31.8C29 30.8 30.1 30.2 30.9 30.7L37.4 34.4C38.2 34.9 38.2 36.1 37.4 36.6L30.9 40.3C30.1 40.8 29 40.2 29 39.2V31.8Z"
        className="fill-primary"
      />
    </svg>
  );
}

interface BrandLogoProps {
  className?: string;
}

export function BrandLogo({ className }: BrandLogoProps) {
  return (
    <div className={cn("flex min-w-0 items-center gap-2.5", className)}>
      <BrandMark className="size-8 sm:size-9" />
      <div className="flex min-w-0 flex-col leading-none">
        <span className="text-[9px] font-semibold tracking-[0.26em] text-muted-foreground uppercase">
          Personal
        </span>
        <span className="truncate text-sm tracking-tight sm:text-[15px]">
          <span className="font-extrabold text-primary">YT</span>{" "}
          <span className="font-normal tracking-wide text-foreground">
            DOWNLOADER
          </span>
        </span>
      </div>
    </div>
  );
}
