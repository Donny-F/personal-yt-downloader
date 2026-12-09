"use client";

import * as React from "react";
import {
  AlertCircle,
  ClipboardPaste,
  Info,
  Loader2,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { normalizeYouTubeLink, validateYouTubeLink } from "@/lib/format";
import { useIsClient } from "@/lib/hooks";
import { InfoTooltip } from "@/components/info-tooltip";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";

interface UrlInspectorProps {
  url: string;
  onUrlChange: (value: string) => void;
  forceRefresh: boolean;
  onForceRefreshChange: (value: boolean) => void;
  isLoading: boolean;
  error: string | null;
  onInspect: (link: string, options?: { refresh?: boolean }) => void;
  onClearError: () => void;
}

export function UrlInspector({
  url,
  onUrlChange,
  forceRefresh,
  onForceRefreshChange,
  isLoading,
  error,
  onInspect,
  onClearError,
}: UrlInspectorProps) {
  const inputId = React.useId();
  const hintId = React.useId();
  const errorId = React.useId();
  const refreshSwitchId = React.useId();
  const inputRef = React.useRef<HTMLInputElement>(null);
  const isClient = useIsClient();
  const showPasteButton =
    !isClient ||
    (typeof window !== "undefined" &&
      window.isSecureContext &&
      typeof navigator !== "undefined" &&
      typeof navigator.clipboard?.readText === "function");

  const [validationError, setValidationError] = React.useState<string | null>(
    null,
  );
  const [hasInteracted, setHasInteracted] = React.useState(false);

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const next = e.target.value;
    onUrlChange(next);
    if (!hasInteracted) {
      setHasInteracted(true);
    }
    if (validationError) {
      const nextErr = validateYouTubeLink(next);
      if (!nextErr) {
        setValidationError(null);
      }
    }
    if (error) {
      onClearError();
    }
  };

  const handleBlur = () => {
    if (!hasInteracted || !url.trim()) return;
    setValidationError(validateYouTubeLink(url));
  };

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setHasInteracted(true);
    const err = validateYouTubeLink(url);
    if (err) {
      setValidationError(err);
      inputRef.current?.focus();
      return;
    }
    setValidationError(null);
    const normalized = normalizeYouTubeLink(url);
    onUrlChange(normalized);
    onInspect(normalized, { refresh: forceRefresh });
  };

  const handlePaste = async () => {
    if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
      toast.error(
        "Clipboard access isn't available here. Paste the link directly into the URL field.",
      );
      inputRef.current?.focus();
      return;
    }
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) {
        toast.info("Clipboard is empty.");
        inputRef.current?.focus();
        return;
      }
      onUrlChange(text);
      setHasInteracted(true);
      onClearError();
      const err = validateYouTubeLink(text);
      setValidationError(err);
      if (!err) {
        const normalized = normalizeYouTubeLink(text);
        onUrlChange(normalized);
        onInspect(normalized, { refresh: forceRefresh });
      } else {
        inputRef.current?.focus();
      }
    } catch {
      toast.error(
        "Clipboard permission denied. Paste the link directly into the URL field.",
      );
      inputRef.current?.focus();
    }
  };

  const handleClear = () => {
    onUrlChange("");
    setValidationError(null);
    setHasInteracted(false);
    onClearError();
    inputRef.current?.focus();
  };

  const describedBy = validationError ? `${hintId} ${errorId}` : hintId;

  return (
    <section className="space-y-4">
      <div className="flex flex-col gap-1">
        <h1
          id="inspector-heading"
          tabIndex={-1}
          className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl"
        >
          Inspect &amp; convert media
        </h1>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Paste any YouTube video or playlist link to inspect real available
          streams, convert to MP3 or native MP4, and track live progress.
        </p>
      </div>

      <Card>
        <CardContent>
          <form
            noValidate
            onSubmit={handleSubmit}
            aria-labelledby="inspector-heading"
            className="space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor={inputId} className="text-sm font-medium">
                YouTube video or playlist URL
              </Label>

              <div className="flex items-center gap-2">
                <Switch
                  id={refreshSwitchId}
                  size="sm"
                  checked={forceRefresh}
                  onCheckedChange={onForceRefreshChange}
                  disabled={isLoading}
                />
                <Label
                  htmlFor={refreshSwitchId}
                  className="cursor-pointer text-xs font-normal text-muted-foreground"
                >
                  <RefreshCw aria-hidden="true" className="size-3" />
                  Bypass cache
                </Label>
                <InfoTooltip
                  side="top"
                  align="end"
                  content="Re-check YouTube for the latest video info, quality options, or playlist updates instead of reusing saved results (saved for 30 min)."
                >
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="About bypass cache"
                    className="size-5 text-muted-foreground hover:text-foreground"
                  >
                    <Info aria-hidden="true" className="size-3" />
                  </Button>
                </InfoTooltip>
              </div>
            </div>

            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <div className="relative flex-1">
                <Input
                  ref={inputRef}
                  id={inputId}
                  name="link"
                  type="url"
                  inputMode="url"
                  autoComplete="url"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="go"
                  required
                  value={url}
                  onChange={handleInputChange}
                  onBlur={handleBlur}
                  aria-invalid={validationError ? "true" : "false"}
                  aria-describedby={describedBy}
                  placeholder="https://www.youtube.com/watch?v=dQw4w9WgXcQ"
                  className="h-10 pr-9 font-mono text-sm"
                />
                {url ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    onClick={handleClear}
                    aria-label="Clear URL input"
                    className="absolute top-1/2 right-1.5 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    <X aria-hidden="true" className="size-3.5" />
                  </Button>
                ) : null}
              </div>

              <div className="flex items-center gap-2">
                {showPasteButton ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="lg"
                    onClick={handlePaste}
                    disabled={isLoading}
                    className="h-10 flex-1 gap-1.5 px-3 sm:flex-none"
                  >
                    <ClipboardPaste aria-hidden="true" className="size-4" />
                    Paste
                  </Button>
                ) : null}
                <Button
                  type="submit"
                  size="lg"
                  disabled={isLoading}
                  className="h-10 flex-1 gap-1.5 px-4 sm:flex-none"
                >
                  {isLoading ? (
                    <>
                      <Loader2
                        aria-hidden="true"
                        className="size-4 animate-spin"
                      />
                      Inspecting
                    </>
                  ) : (
                    <>
                      <Search aria-hidden="true" className="size-4" />
                      Inspect
                    </>
                  )}
                </Button>
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <p id={hintId} className="text-xs text-muted-foreground">
                Supports standard watch links, youtu.be short links, Shorts, and
                public playlists. Active livestreams are not supported.
              </p>
              {validationError ? (
                <p
                  id={errorId}
                  role="alert"
                  className="flex items-center gap-1.5 text-xs font-medium text-destructive"
                >
                  <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" />
                  {validationError}
                </p>
              ) : null}
            </div>
          </form>
        </CardContent>
      </Card>

      {error ? (
        <Alert variant="destructive">
          <AlertCircle aria-hidden="true" className="size-4" />
          <AlertTitle>Unable to inspect link</AlertTitle>
          <AlertDescription className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <span>{error}</span>
            {url.trim() ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() =>
                  onInspect(normalizeYouTubeLink(url), { refresh: true })
                }
                className="w-fit shrink-0 border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive"
              >
                <RefreshCw aria-hidden="true" className="size-3" />
                Retry fresh
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      {isLoading ? (
        <Card role="status">
          <span className="sr-only">Loading media metadata...</span>
          <CardContent className="grid gap-6 lg:grid-cols-[320px_1fr]">
            <div className="space-y-3">
              <Skeleton className="aspect-video w-full rounded-lg" />
              <div className="flex flex-wrap gap-2">
                <Skeleton className="h-4 w-28" />
                <Skeleton className="h-4 w-20" />
                <Skeleton className="h-4 w-24" />
              </div>
            </div>
            <div className="space-y-4">
              <div className="space-y-2">
                <Skeleton className="h-6 w-4/5" />
                <Skeleton className="h-4 w-2/5" />
              </div>
              <Skeleton className="h-8 w-56 rounded-lg" />
              <div className="grid gap-2.5 sm:grid-cols-2">
                <Skeleton className="h-16 w-full rounded-lg" />
                <Skeleton className="h-16 w-full rounded-lg" />
                <Skeleton className="h-16 w-full rounded-lg" />
                <Skeleton className="h-16 w-full rounded-lg" />
              </div>
              <div className="flex justify-end pt-2">
                <Skeleton className="h-10 w-44 rounded-lg" />
              </div>
            </div>
          </CardContent>
        </Card>
      ) : null}
    </section>
  );
}
