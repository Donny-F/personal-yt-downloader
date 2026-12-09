"use client";

import * as React from "react";
import { cn } from "cn";
import {
  Popover,
  PopoverArrow,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";

interface InfoTooltipProps {
  children: React.ReactElement;
  content: React.ReactNode;
  side?: React.ComponentProps<typeof PopoverContent>["side"];
  align?: React.ComponentProps<typeof PopoverContent>["align"];
  sideOffset?: number;
  className?: string;
  /**
   * "tooltip" renders the compact high-contrast tooltip bubble with arrow.
   * "popover" renders the standard popover card surface for rich/interactive content.
   */
  variant?: "tooltip" | "popover";
  /** Hover open delay in milliseconds for mouse pointers. */
  hoverDelayMs?: number;
  /** Optional accessible label when variant="popover" renders a dialog region. */
  ariaLabel?: string;
}

const HOVER_CLOSE_DELAY_MS = 120;

export function InfoTooltip({
  children,
  content,
  side = "top",
  align = "center",
  sideOffset,
  className,
  variant = "tooltip",
  hoverDelayMs = 150,
  ariaLabel,
}: InfoTooltipProps) {
  const [open, setOpen] = React.useState(false);
  const pinnedRef = React.useRef(false);
  const restoreFocusRef = React.useRef(false);
  const openTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  const clearTimers = React.useCallback(() => {
    if (openTimerRef.current !== null) {
      clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  React.useEffect(() => clearTimers, [clearTimers]);

  const scheduleHoverOpen = React.useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (open || openTimerRef.current !== null) return;
    openTimerRef.current = setTimeout(() => {
      openTimerRef.current = null;
      setOpen(true);
    }, hoverDelayMs);
  }, [hoverDelayMs, open]);

  const scheduleHoverClose = React.useCallback(() => {
    if (openTimerRef.current !== null) {
      clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (pinnedRef.current) return;
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
    }
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      if (!pinnedRef.current) {
        setOpen(false);
      }
    }, HOVER_CLOSE_DELAY_MS);
  }, []);

  const togglePinned = React.useCallback(() => {
    clearTimers();
    if (open && pinnedRef.current) {
      pinnedRef.current = false;
      setOpen(false);
    } else {
      pinnedRef.current = true;
      setOpen(true);
    }
  }, [clearTimers, open]);

  const handleOpenChange = React.useCallback(
    (nextOpen: boolean) => {
      clearTimers();
      if (!nextOpen) {
        pinnedRef.current = false;
      }
      setOpen(nextOpen);
    },
    [clearTimers],
  );

  const handleTriggerPointerEnter = React.useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      if (event.pointerType !== "mouse") return;
      scheduleHoverOpen();
    },
    [scheduleHoverOpen],
  );

  const handleTriggerPointerLeave = React.useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      if (event.pointerType !== "mouse") return;
      scheduleHoverClose();
    },
    [scheduleHoverClose],
  );

  const handleContentPointerEnter = React.useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      if (event.pointerType !== "mouse") return;
      if (closeTimerRef.current !== null) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    },
    [],
  );

  const handleContentPointerLeave = React.useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      if (event.pointerType !== "mouse") return;
      scheduleHoverClose();
    },
    [scheduleHoverClose],
  );

  const handleTriggerClick = React.useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      event.preventDefault();
      togglePinned();
    },
    [togglePinned],
  );

  const handleTriggerKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      if (
        (event.key === "Enter" || event.key === " ") &&
        event.currentTarget.tagName !== "BUTTON"
      ) {
        event.preventDefault();
        togglePinned();
      }
    },
    [togglePinned],
  );

  const resolvedSideOffset = sideOffset ?? (variant === "tooltip" ? 0 : 6);

  return (
    <Popover open={open} onOpenChange={handleOpenChange} modal={false}>
      <PopoverTrigger
        asChild
        onPointerEnter={handleTriggerPointerEnter}
        onPointerLeave={handleTriggerPointerLeave}
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeyDown}
      >
        {children}
      </PopoverTrigger>
      <PopoverContent
        role={variant === "tooltip" ? "tooltip" : undefined}
        aria-label={ariaLabel}
        side={side}
        align={align}
        sideOffset={resolvedSideOffset}
        collisionPadding={12}
        onPointerEnter={handleContentPointerEnter}
        onPointerLeave={handleContentPointerLeave}
        onEscapeKeyDown={() => {
          restoreFocusRef.current = true;
        }}
        onOpenAutoFocus={(event) => {
          if (variant !== "popover" || !pinnedRef.current) {
            event.preventDefault();
          }
        }}
        onCloseAutoFocus={(event) => {
          if (!restoreFocusRef.current) {
            event.preventDefault();
          }
          restoreFocusRef.current = false;
        }}
        className={cn(
          variant === "tooltip"
            ? "inline-flex w-fit max-w-[min(20rem,calc(100vw-1.5rem))] flex-row items-center gap-1.5 rounded-md bg-foreground px-3 py-1.5 text-xs leading-relaxed text-background shadow-sm ring-0"
            : "w-72 max-w-[calc(100vw-1.5rem)] p-3 text-xs",
          className,
        )}
      >
        {content}
        {variant === "tooltip" ? (
          <PopoverArrow className="z-50 size-2.5 translate-y-[calc(-50%_-_2px)] rotate-45 rounded-[2px] bg-foreground fill-foreground" />
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
