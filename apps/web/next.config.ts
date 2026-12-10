import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { NextConfig } from "next";

function findRepoRoot(startDir: string): string {
  let current = startDir;
  for (let depth = 0; depth < 5; depth += 1) {
    if (fs.existsSync(path.join(current, "pnpm-workspace.yaml"))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(startDir, "../..");
}

function parseEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {};
  const result: Record<string, string> = {};
  const content = fs.readFileSync(filePath, "utf8");

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const line = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;

    const key = line.slice(0, eqIndex).trim();
    if (!key) continue;

    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      const commentIndex = value.search(/\s+#/);
      if (commentIndex !== -1) {
        value = value.slice(0, commentIndex).trim();
      }
    }
    result[key] = value;
  }

  return result;
}

function loadRootEnv(): Record<string, string> {
  const repoRoot = findRepoRoot(process.cwd());
  return {
    ...parseEnvFile(path.join(repoRoot, ".env")),
    ...parseEnvFile(path.join(repoRoot, ".env.local")),
  };
}

function normalizeDevOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Preserve wildcard patterns supported by Next.js allowedDevOrigins (e.g. "*.local")
  if (trimmed.includes("*")) {
    return trimmed
      .replace(/^https?:\/\//i, "")
      .replace(/\/.*$/, "")
      .replace(/:\d+$/, "");
  }

  try {
    const parsed = new URL(
      /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed)
        ? trimmed
        : `http://${trimmed}`,
    );
    return parsed.hostname || null;
  } catch {
    return trimmed
      .replace(/^https?:\/\//i, "")
      .replace(/\/.*$/, "")
      .replace(/:\d+$/, "");
  }
}

function detectLocalIpv4Addresses(): string[] {
  const interfaces = os.networkInterfaces();
  const addresses: string[] = [];

  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === "IPv4" && !entry.internal && entry.address) {
        addresses.push(entry.address);
      }
    }
  }

  return addresses;
}

const rootEnv = loadRootEnv();
const readEnv = (key: string): string =>
  (process.env[key] ?? rootEnv[key] ?? "").trim();

const configuredDevOrigins = [
  ...readEnv("LOCAL_IP").split(","),
  ...readEnv("ALLOWED_DEV_ORIGINS").split(","),
]
  .map(normalizeDevOrigin)
  .filter((origin): origin is string => Boolean(origin));

const allowedDevOrigins = Array.from(
  new Set([
    "localhost",
    "127.0.0.1",
    ...configuredDevOrigins,
    ...detectLocalIpv4Addresses(),
  ]),
);

function parsePort(raw: string, fallback: string): string {
  if (!/^\d+$/.test(raw)) return fallback;
  const num = Number(raw);
  return num >= 1 && num <= 65535 ? String(num) : fallback;
}

const configuredApiPort = parsePort(readEnv("API_PORT"), "8000");
const configuredPublicApiUrl = readEnv("NEXT_PUBLIC_API_URL");
const effectivePublicApiUrl =
  configuredPublicApiUrl || `http://localhost:${configuredApiPort}`;

const isStaticExport =
  process.env.STATIC_EXPORT === "1" ||
  process.env.STATIC_EXPORT?.toLowerCase() === "true";

const nextConfig: NextConfig = {
  ...(isStaticExport
    ? {
        output: "export",
        env: {
          NEXT_PUBLIC_STATIC_EXPORT: "1",
          NEXT_PUBLIC_API_URL: "same-origin",
        },
      }
    : {
        allowedDevOrigins,
        ...(process.env.NEXT_PUBLIC_API_URL?.trim()
          ? {}
          : { env: { NEXT_PUBLIC_API_URL: effectivePublicApiUrl } }),
      }),
  transpilePackages: ["@yt-downloader/shared"],
  images: {
    unoptimized: true,
  },
};

export default nextConfig;
