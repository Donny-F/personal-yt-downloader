"use client";

import * as React from "react";
import { Check, Copy, QrCode, Smartphone } from "lucide-react";
import { toast } from "sonner";
import { encode } from "uqr";
import { useIsClient } from "@/lib/hooks";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";

interface PhoneQrPopoverProps {
  lanIp: string | null | undefined;
  webPort: number | null | undefined;
}

function buildQrSvgPath(data: boolean[][]): string {
  const parts: string[] = [];
  for (let y = 0; y < data.length; y += 1) {
    const row = data[y];
    for (let x = 0; x < row.length; x += 1) {
      if (row[x]) {
        parts.push(`M${x},${y}h1v1h-1z`);
      }
    }
  }
  return parts.join("");
}

export function PhoneQrPopover({ lanIp, webPort }: PhoneQrPopoverProps) {
  const isClient = useIsClient();
  const [copied, setCopied] = React.useState(false);

  const phoneUrl = React.useMemo(() => {
    if (!isClient) return null;
    const currentHost = window.location.hostname.trim();
    const lowerHost = currentHost.toLowerCase();
    const isLocalLoopback =
      lowerHost === "localhost" ||
      lowerHost === "127.0.0.1" ||
      lowerHost === "::1";

    const targetHost = isLocalLoopback
      ? lanIp?.trim() || ""
      : currentHost || lanIp?.trim() || "";
    if (!targetHost) return null;

    const protocol = window.location.protocol === "https:" ? "https:" : "http:";
    const activePort =
      window.location.port ||
      (webPort && webPort !== 80 && webPort !== 443 ? String(webPort) : "");
    return activePort
      ? `${protocol}//${targetHost}:${activePort}`
      : `${protocol}//${targetHost}`;
  }, [isClient, lanIp, webPort]);

  const qrData = React.useMemo(() => {
    if (!phoneUrl) return null;
    try {
      const encoded = encode(phoneUrl, { ecc: "M", border: 2 });
      return {
        size: encoded.size,
        path: buildQrSvgPath(encoded.data),
      };
    } catch {
      return null;
    }
  }, [phoneUrl]);

  if (!phoneUrl || !qrData) {
    return null;
  }

  const handleCopy = async () => {
    let ok = false;
    if (
      typeof navigator !== "undefined" &&
      window.isSecureContext &&
      navigator.clipboard?.writeText
    ) {
      try {
        await navigator.clipboard.writeText(phoneUrl);
        ok = true;
      } catch {
        ok = false;
      }
    }

    if (!ok && typeof document !== "undefined") {
      try {
        const textarea = document.createElement("textarea");
        textarea.value = phoneUrl;
        textarea.setAttribute("readonly", "");
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.select();
        ok = document.execCommand("copy");
        textarea.remove();
      } catch {
        ok = false;
      }
    }

    if (ok) {
      setCopied(true);
      toast.success("LAN link copied", { description: phoneUrl });
      window.setTimeout(() => setCopied(false), 2000);
    } else {
      toast.error("Could not copy link to clipboard.");
    }
  };

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8 gap-1.5 px-2.5"
          aria-label="Show QR code to open on your phone"
        >
          <QrCode aria-hidden="true" className="size-3.5" />
          <span className="hidden sm:inline">Phone QR</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 space-y-3 p-4">
        <div className="space-y-1">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
            <Smartphone aria-hidden="true" className="size-4 text-primary" />
            Open on your phone
          </div>
          <p className="text-xs text-muted-foreground">
            Scan with your phone camera while connected to the same Wi-Fi.
          </p>
        </div>

        <div className="flex justify-center">
          <div className="rounded-xl bg-white p-2.5 shadow-xs ring-1 ring-border">
            <svg
              role="img"
              aria-label={`QR code for ${phoneUrl}`}
              viewBox={`0 0 ${qrData.size} ${qrData.size}`}
              shapeRendering="crispEdges"
              className="size-44"
            >
              <rect width={qrData.size} height={qrData.size} fill="#ffffff" />
              <path d={qrData.path} fill="#09090b" />
            </svg>
          </div>
        </div>

        <Separator />

        <div className="flex items-center justify-between gap-2">
          <code className="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1 font-mono text-[11px] text-foreground">
            {phoneUrl}
          </code>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => void handleCopy()}
            className="shrink-0 gap-1"
          >
            {copied ? (
              <>
                <Check aria-hidden="true" className="size-3" />
                Copied
              </>
            ) : (
              <>
                <Copy aria-hidden="true" className="size-3" />
                Copy
              </>
            )}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
