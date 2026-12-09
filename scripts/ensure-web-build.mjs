#!/usr/bin/env node

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const WEB_DIR = path.join(REPO_ROOT, "apps", "web");
const SHARED_DIR = path.join(REPO_ROOT, "packages", "shared");
const NEXT_DIR = path.join(WEB_DIR, ".next");
const BUILD_ID_PATH = path.join(NEXT_DIR, "BUILD_ID");
const ROUTES_MANIFEST_PATH = path.join(NEXT_DIR, "routes-manifest.json");
const STAMP_PATH = path.join(NEXT_DIR, ".launcher-build-stamp.json");
const STAMP_VERSION = 1;

const ANSI = {
  reset: "\x1b[0m",
  green: "\x1b[32m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
  red: "\x1b[31m",
};

function colorize(color, text) {
  if (!process.stdout.isTTY) return text;
  return `${color}${text}${ANSI.reset}`;
}

function parseArgs(argv) {
  const options = {
    force: false,
    checkOnly: false,
    help: false,
  };
  for (const arg of argv) {
    if (arg === "--force" || arg === "-f") {
      options.force = true;
    } else if (arg === "--check-only") {
      options.checkOnly = true;
    } else if (arg === "-h" || arg === "--help") {
      options.help = true;
    }
  }
  return options;
}

function printUsage() {
  process.stdout.write(
    [
      "",
      "Personal YT Downloader Web Build Checker",
      "",
      "Usage:",
      "  node scripts/ensure-web-build.mjs [--force] [--check-only] [--help]",
      "",
      "Options:",
      "  --force       Force a fresh production build even if inputs are unchanged",
      "  --check-only  Print build status and exit (0 = up to date, 2 = rebuild needed)",
      "  -h, --help    Show this help message",
      "",
    ].join("\n"),
  );
}

function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const result = {};
  const content = fs.readFileSync(filePath, "utf8");

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const line = trimmed.startsWith("export ")
      ? trimmed.slice(7).trim()
      : trimmed;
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

function parsePort(raw, fallback) {
  if (!raw) return fallback;
  const trimmed = String(raw).trim();
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (num >= 1 && num <= 65535) return String(num);
  }
  return fallback;
}

function resolveEffectivePublicApiUrl() {
  const mergedEnv = {
    ...parseEnvFile(path.join(REPO_ROOT, ".env")),
    ...parseEnvFile(path.join(REPO_ROOT, ".env.local")),
    ...parseEnvFile(path.join(WEB_DIR, ".env")),
    ...parseEnvFile(path.join(WEB_DIR, ".env.local")),
  };
  const readEnv = (key) => (process.env[key] ?? mergedEnv[key] ?? "").trim();

  const apiPort = parsePort(readEnv("API_PORT"), "8000");
  const explicitUrl = readEnv("NEXT_PUBLIC_API_URL");
  return explicitUrl || `http://localhost:${apiPort}`;
}

function collectFilesRecursive(dirPath, out) {
  if (!fs.existsSync(dirPath)) return;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (
      entry.name === "node_modules" ||
      entry.name === ".next" ||
      entry.name === ".turbo" ||
      entry.name === ".DS_Store"
    ) {
      continue;
    }
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(fullPath, out);
    } else if (entry.isFile()) {
      out.push(fullPath);
    }
  }
}

function collectBuildInputFiles() {
  const files = [];

  collectFilesRecursive(path.join(WEB_DIR, "src"), files);
  collectFilesRecursive(path.join(WEB_DIR, "public"), files);
  collectFilesRecursive(path.join(SHARED_DIR, "src"), files);

  const staticCandidates = [
    path.join(WEB_DIR, "package.json"),
    path.join(WEB_DIR, "next.config.ts"),
    path.join(WEB_DIR, "next.config.mjs"),
    path.join(WEB_DIR, "next.config.js"),
    path.join(WEB_DIR, "tsconfig.json"),
    path.join(WEB_DIR, "postcss.config.mjs"),
    path.join(WEB_DIR, "postcss.config.js"),
    path.join(WEB_DIR, "postcss.config.cjs"),
    path.join(WEB_DIR, "components.json"),
    path.join(SHARED_DIR, "package.json"),
    path.join(SHARED_DIR, "tsconfig.json"),
    path.join(REPO_ROOT, "pnpm-lock.yaml"),
  ];

  for (const candidate of staticCandidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      files.push(candidate);
    }
  }

  const uniqueSorted = Array.from(new Set(files)).sort((a, b) =>
    a.localeCompare(b),
  );
  return uniqueSorted;
}

function computeBuildFingerprint(effectiveApiUrl) {
  const hash = crypto.createHash("sha256");
  hash.update(`stamp-v${STAMP_VERSION}\n`);
  hash.update(`effectivePublicApiUrl=${effectiveApiUrl}\n`);

  const files = collectBuildInputFiles();
  for (const filePath of files) {
    const rel = path.relative(REPO_ROOT, filePath).replace(/\\/g, "/");
    hash.update(`file:${rel}\n`);
    hash.update(fs.readFileSync(filePath));
    hash.update("\n");
  }

  return hash.digest("hex");
}

function hasValidBuildArtifacts() {
  try {
    if (!fs.existsSync(BUILD_ID_PATH) || !fs.existsSync(ROUTES_MANIFEST_PATH)) {
      return false;
    }
    const buildId = fs.readFileSync(BUILD_ID_PATH, "utf8").trim();
    return buildId.length > 0;
  } catch {
    return false;
  }
}

function readExistingStamp() {
  try {
    if (!fs.existsSync(STAMP_PATH)) return null;
    const parsed = JSON.parse(fs.readFileSync(STAMP_PATH, "utf8"));
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.version === STAMP_VERSION &&
      typeof parsed.fingerprint === "string"
    ) {
      return parsed;
    }
  } catch {
    // Treat malformed stamp as missing
  }
  return null;
}

function evaluateBuildState(force) {
  const effectiveApiUrl = resolveEffectivePublicApiUrl();
  const fingerprint = computeBuildFingerprint(effectiveApiUrl);

  if (force) {
    return {
      needsBuild: true,
      reason: "forced rebuild requested",
      fingerprint,
      effectiveApiUrl,
    };
  }

  if (!hasValidBuildArtifacts()) {
    return {
      needsBuild: true,
      reason: "first-time production build",
      fingerprint,
      effectiveApiUrl,
    };
  }

  const stamp = readExistingStamp();
  if (!stamp) {
    return {
      needsBuild: true,
      reason: "updating build metadata",
      fingerprint,
      effectiveApiUrl,
    };
  }

  if (stamp.fingerprint !== fingerprint) {
    const reason =
      stamp.apiUrl && stamp.apiUrl !== effectiveApiUrl
        ? `API URL changed to ${effectiveApiUrl}`
        : "frontend changes detected";
    return {
      needsBuild: true,
      reason,
      fingerprint,
      effectiveApiUrl,
    };
  }

  return {
    needsBuild: false,
    reason: "up to date",
    fingerprint,
    effectiveApiUrl,
  };
}

function runNextBuild() {
  return new Promise((resolve) => {
    let nextBin;
    try {
      const webRequire = createRequire(path.join(WEB_DIR, "package.json"));
      nextBin = webRequire.resolve("next/dist/bin/next");
    } catch (err) {
      process.stderr.write(
        `${colorize(ANSI.red, `  [ERROR] Could not resolve Next.js binary in apps/web: ${err.message}`)}\n`,
      );
      resolve(1);
      return;
    }

    const child = spawn(process.execPath, [nextBin, "build"], {
      cwd: WEB_DIR,
      stdio: "inherit",
      env: {
        ...process.env,
        NODE_ENV: "production",
      },
    });

    const forwardSignal = (sig) => {
      if (!child.killed) {
        child.kill(sig);
      }
    };
    process.on("SIGINT", () => forwardSignal("SIGINT"));
    process.on("SIGTERM", () => forwardSignal("SIGTERM"));

    child.on("error", (err) => {
      process.stderr.write(
        `${colorize(ANSI.red, `  [ERROR] Failed to launch next build: ${err.message}`)}\n`,
      );
      resolve(1);
    });

    child.on("exit", (code, signal) => {
      if (signal) {
        resolve(1);
        return;
      }
      resolve(code ?? 1);
    });
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    process.exit(0);
  }

  const state = evaluateBuildState(options.force);

  if (!state.needsBuild) {
    process.stdout.write(
      `${colorize(ANSI.green, "  [OK] Web production build is up to date.")}\n`,
    );
    process.exit(0);
  }

  if (options.checkOnly) {
    process.stdout.write(
      `${colorize(ANSI.gray, `  Web production build needed (${state.reason}).`)}\n`,
    );
    process.exit(2);
  }

  process.stdout.write(
    `${colorize(ANSI.cyan, `  Building optimized web app (${state.reason})...`)}\n`,
  );

  const exitCode = await runNextBuild();
  if (exitCode !== 0) {
    process.stderr.write(
      `${colorize(ANSI.red, `  [ERROR] Web production build failed with exit code ${exitCode}.`)}\n`,
    );
    process.exit(exitCode);
  }

  if (!hasValidBuildArtifacts()) {
    process.stderr.write(
      `${colorize(ANSI.red, "  [ERROR] next build finished but .next/BUILD_ID was not created.")}\n`,
    );
    process.exit(1);
  }

  fs.writeFileSync(
    STAMP_PATH,
    `${JSON.stringify(
      {
        version: STAMP_VERSION,
        fingerprint: state.fingerprint,
        apiUrl: state.effectiveApiUrl,
        builtAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  process.stdout.write(
    `${colorize(ANSI.green, "  [OK] Web production build ready.")}\n`,
  );
  process.exit(0);
}

void main();
