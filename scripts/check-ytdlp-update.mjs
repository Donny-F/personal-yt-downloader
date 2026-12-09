#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const API_DIR = path.join(REPO_ROOT, "apps", "api");
const PYPI_URL = "https://pypi.org/pypi/yt-dlp/json";
const DEFAULT_PROMPT_TIMEOUT_SECONDS = 8;

const ANSI = {
  reset: "\x1b[0m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
  red: "\x1b[31m",
  bold: "\x1b[1m",
};

function colorize(color, text) {
  if (!process.stdout.isTTY) return text;
  return `${color}${text}${ANSI.reset}`;
}

function parseArgs(argv) {
  const options = {
    update: false,
    nonInteractive: false,
    timeoutSeconds: DEFAULT_PROMPT_TIMEOUT_SECONDS,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else if (arg === "--update") {
      options.update = true;
    } else if (arg === "--non-interactive") {
      options.nonInteractive = true;
    } else if (arg === "--timeout" && i + 1 < argv.length) {
      const parsed = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 60) {
        options.timeoutSeconds = parsed;
      }
    }
  }
  return options;
}

function printUsage() {
  process.stdout.write(
    [
      "",
      "Personal YT Downloader yt-dlp Update Checker",
      "",
      "Usage:",
      "  node scripts/check-ytdlp-update.mjs [--update] [--non-interactive] [--timeout <sec>]",
      "",
      "Options:",
      "  --update           Upgrade yt-dlp immediately without prompting",
      "  --non-interactive  Check and print notice only; never prompt for input",
      "  --timeout <sec>    Seconds before auto-skipping the prompt (default: 8)",
      "  -h, --help         Show this help message",
      "",
    ].join("\n"),
  );
}

function parseVersionTuple(version) {
  if (!version) return [];
  const matches = String(version).trim().match(/\d+/g);
  return matches ? matches.map((part) => Number.parseInt(part, 10)) : [];
}

function isNewerVersion(current, latest) {
  const cur = parseVersionTuple(current);
  const lat = parseVersionTuple(latest);
  if (cur.length === 0 || lat.length === 0) return false;
  const maxLen = Math.max(cur.length, lat.length);
  for (let i = 0; i < maxLen; i += 1) {
    const a = cur[i] ?? 0;
    const b = lat[i] ?? 0;
    if (b > a) return true;
    if (b < a) return false;
  }
  return false;
}

function getInstalledYtdlpVersion() {
  const result = spawnSync(
    "uv",
    [
      "run",
      "--no-sync",
      "python",
      "-c",
      "import yt_dlp.version; print(yt_dlp.version.__version__)",
    ],
    {
      cwd: API_DIR,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    },
  );
  if (result.status !== 0) return null;
  const ver = (result.stdout || "").trim().split(/\r?\n/).pop()?.trim();
  return ver || null;
}

async function fetchLatestYtdlpVersion(timeoutMs = 2500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(PYPI_URL, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!resp.ok) return null;
    const payload = await resp.json();
    const version = payload?.info?.version;
    return typeof version === "string" && version.trim() ? version.trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function runCommand(command, args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      stdio: "inherit",
    });
    child.on("error", () => resolve(1));
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

async function upgradeYtdlp() {
  process.stdout.write(
    `${colorize(ANSI.cyan, "  Updating yt-dlp (uv lock --upgrade-package yt-dlp && uv sync)...")}\n`,
  );
  const lockExit = await runCommand(
    "uv",
    ["lock", "--upgrade-package", "yt-dlp"],
    API_DIR,
  );
  if (lockExit !== 0) {
    process.stdout.write(
      `${colorize(ANSI.yellow, "  [WARN] Could not upgrade yt-dlp lockfile; continuing with current version.")}\n`,
    );
    return false;
  }
  const syncExit = await runCommand("uv", ["sync"], API_DIR);
  if (syncExit !== 0) {
    process.stdout.write(
      `${colorize(ANSI.yellow, "  [WARN] Could not sync upgraded yt-dlp; continuing with current version.")}\n`,
    );
    return false;
  }
  const updatedVer = getInstalledYtdlpVersion();
  process.stdout.write(
    `${colorize(ANSI.green, `  [OK] yt-dlp updated${updatedVer ? ` to ${updatedVer}` : ""}.`)}\n`,
  );
  return true;
}

function promptYesNoWithTimeout(seconds) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      resolve("skip");
      return;
    }

    let remaining = seconds;
    let settled = false;

    const renderPrompt = () => {
      process.stdout.write(
        `\r\x1b[K  ${colorize(ANSI.bold, "Update yt-dlp now?")} [y/N] ${colorize(ANSI.gray, `(continuing in ${remaining}s...)`)} `,
      );
    };

    const cleanup = (answer) => {
      if (settled) return;
      settled = true;
      clearInterval(interval);
      process.stdin.off("data", onData);
      try {
        process.stdin.setRawMode(false);
        process.stdin.pause();
      } catch {
        // Ignore
      }
      process.stdout.write("\r\x1b[K");
      resolve(answer);
    };

    const onData = (chunk) => {
      const str = chunk.toString("utf8");
      if (str.includes("\x03")) {
        cleanup("abort");
        return;
      }
      const ch = str[0];
      if (ch === "y" || ch === "Y") {
        cleanup("yes");
      } else if (ch === "n" || ch === "N" || ch === "\r" || ch === "\n" || ch === "\x1b") {
        cleanup("no");
      }
    };

    try {
      process.stdin.setRawMode(true);
      process.stdin.resume();
    } catch {
      resolve("skip");
      return;
    }

    renderPrompt();
    process.stdin.on("data", onData);

    const interval = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        cleanup("timeout");
      } else {
        renderPrompt();
      }
    }, 1000);
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    process.exit(0);
  }

  const installed = getInstalledYtdlpVersion();
  const latest = await fetchLatestYtdlpVersion();

  if (options.update) {
    if (installed && latest && !isNewerVersion(installed, latest)) {
      process.stdout.write(
        `${colorize(ANSI.green, `  [OK] yt-dlp ${installed} is already up to date.`)}\n`,
      );
      process.exit(0);
    }
    await upgradeYtdlp();
    process.exit(0);
  }

  // Offline or PyPI unreachable — never slow down or block startup
  if (!installed || !latest) {
    process.exit(0);
  }

  if (!isNewerVersion(installed, latest)) {
    process.stdout.write(
      `${colorize(ANSI.green, `  [OK] yt-dlp ${installed} is up to date.`)}\n`,
    );
    process.exit(0);
  }

  process.stdout.write(
    `${colorize(ANSI.yellow, `  [UPDATE] Newer yt-dlp available: ${installed} -> ${latest}`)}\n`,
  );

  if (options.nonInteractive || !process.stdin.isTTY || !process.stdout.isTTY) {
    process.stdout.write(
      `${colorize(ANSI.gray, "  Tip: Run start.bat -UpdateYtDlp (or ./start.sh --update-ytdlp) to upgrade.")}\n`,
    );
    process.exit(0);
  }

  const answer = await promptYesNoWithTimeout(options.timeoutSeconds);
  if (answer === "abort") {
    process.stdout.write(
      `${colorize(ANSI.yellow, "  Startup cancelled.")}\n`,
    );
    process.exit(130);
  }
  if (answer === "yes") {
    await upgradeYtdlp();
  } else {
    process.stdout.write(
      `${colorize(ANSI.gray, "  Skipping yt-dlp update for now.")}\n`,
    );
  }
  process.exit(0);
}

void main();
