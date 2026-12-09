#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

let uqrEncode = null;
try {
  const uqr = await import("uqr");
  if (typeof uqr.encode === "function") {
    uqrEncode = uqr.encode;
  }
} catch {
  // Optional QR rendering if dependencies are not installed
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const MAX_LOG_ENTRIES = 2500;
const RENDER_INTERVAL_MS = 33;
const SPINNER_INTERVAL_MS = 140;
const HEALTH_POLL_INTERVAL_MS = 600;
const BROWSER_API_GRACE_MS = 4000;
const TOAST_DURATION_MS = 3500;
const SPINNER_FRAMES = ["◐", "◓", "◑", "◒"];

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  inverse: "\x1b[7m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  magenta: "\x1b[35m",
  white: "\x1b[37m",
  gray: "\x1b[90m",
  brightWhite: "\x1b[97m",
  brightGreen: "\x1b[92m",
  brightCyan: "\x1b[96m",
  brightYellow: "\x1b[93m",
  brightRed: "\x1b[91m",
  qrBlackOnWhite: "\x1b[30;107m",
};

const SGR_REGEX = /^\x1b\[[0-9;]*m/;
const OSC_REGEX = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const NON_SGR_CSI_REGEX = /\x1b\[[0-9;?]*[ -/]*[@-ln-~]/g;
const ESC_OTHER_REGEX = /\x1b[@-Z\\-_]/g;

function printUsage() {
  process.stdout.write(
    [
      "",
      "Personal YT Downloader Interactive Launcher",
      "",
      "Usage:",
      "  node scripts/launcher.mjs [options]",
      "",
      "Options:",
      "  --mode <prod|dev>   Launch mode: prod (default, built app) or dev (HMR + reload)",
      "  --prod              Shorthand for --mode prod",
      "  --dev               Shorthand for --mode dev",
      "  --web-port <port>   Override Web port (defaults to WEB_PORT or 3000)",
      "  --api-port <port>   Override API port (defaults to API_PORT or 8000)",
      "  --lan-ip <ip>       Override detected LAN IP shown for phone access",
      "  --no-browser        Do not open the web app in a browser automatically",
      "  --logs-hidden       Start with developer logs collapsed (press L to toggle)",
      "  --plain             Disable pinned TUI and stream logs directly",
      "  -h, --help          Show this help message",
      "",
    ].join("\n"),
  );
}

function parseCliArgs(argv) {
  const options = {
    mode: "prod",
    webPort: null,
    apiPort: null,
    lanIp: null,
    detectedLanIp: null,
    noBrowser: false,
    logsHidden: false,
    plain: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else if (arg === "--prod") {
      options.mode = "prod";
    } else if (arg === "--dev") {
      options.mode = "dev";
    } else if (arg === "--mode" && i + 1 < argv.length) {
      options.mode = argv[++i] === "dev" ? "dev" : "prod";
    } else if (arg.startsWith("--mode=")) {
      options.mode = arg.slice("--mode=".length) === "dev" ? "dev" : "prod";
    } else if (arg === "--no-browser") {
      options.noBrowser = true;
    } else if (arg === "--logs-hidden") {
      options.logsHidden = true;
    } else if (arg === "--plain") {
      options.plain = true;
    } else if (arg === "--web-port" && i + 1 < argv.length) {
      options.webPort = argv[++i];
    } else if (arg.startsWith("--web-port=")) {
      options.webPort = arg.slice("--web-port=".length);
    } else if (arg === "--api-port" && i + 1 < argv.length) {
      options.apiPort = argv[++i];
    } else if (arg.startsWith("--api-port=")) {
      options.apiPort = arg.slice("--api-port=".length);
    } else if (arg === "--lan-ip" && i + 1 < argv.length) {
      options.lanIp = argv[++i];
    } else if (arg.startsWith("--lan-ip=")) {
      options.lanIp = arg.slice("--lan-ip=".length);
    } else if (arg === "--detected-lan-ip" && i + 1 < argv.length) {
      options.detectedLanIp = argv[++i];
    } else if (arg.startsWith("--detected-lan-ip=")) {
      options.detectedLanIp = arg.slice("--detected-lan-ip=".length);
    }
  }

  return options;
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

function loadRootEnv() {
  return {
    ...parseEnvFile(path.join(REPO_ROOT, ".env")),
    ...parseEnvFile(path.join(REPO_ROOT, ".env.local")),
  };
}

function parsePort(raw, fallback) {
  if (raw == null) return fallback;
  const trimmed = String(raw).trim();
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    if (parsed >= 1 && parsed <= 65535) {
      return parsed;
    }
  }
  return fallback;
}

function ipv4RangeRank(ip) {
  if (ip.startsWith("192.168.")) return 1;
  if (ip.startsWith("10.")) return 2;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return 3;
  return 4;
}

function detectLocalLanIpv4() {
  const virtualPattern =
    /vEthernet|WSL|Hyper-V|Docker|VirtualBox|VMware|Loopback|Tailscale|ZeroTier|WireGuard|NordLynx|utun|docker|br-|veth|virbr/i;
  const interfaces = os.networkInterfaces();
  const candidates = [];

  for (const [ifaceName, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    const isVirtual = virtualPattern.test(ifaceName);
    for (const entry of entries) {
      if (entry.family !== "IPv4" || entry.internal || !entry.address) continue;
      const ip = entry.address;
      if (ip.startsWith("127.") || ip.startsWith("169.254.") || ip === "0.0.0.0") {
        continue;
      }
      candidates.push({
        ip,
        score: (isVirtual ? 10 : 0) + ipv4RangeRank(ip),
      });
    }
  }

  if (candidates.length === 0) return "";
  candidates.sort((a, b) => a.score - b.score);
  return candidates[0].ip;
}

function normalizeHostCandidate(raw) {
  if (!raw) return "";
  const first = String(raw)
    .split(",")
    .map((item) => item.trim())
    .find(Boolean);
  if (!first) return "";
  try {
    const parsed = new URL(
      /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(first) ? first : `http://${first}`,
    );
    return parsed.hostname || "";
  } catch {
    return first.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").replace(/:\d+$/, "");
  }
}

function resolveConfig(cliOptions) {
  const rootEnv = loadRootEnv();
  const readEnv = (key) => process.env[key] ?? rootEnv[key] ?? "";

  const webPort = parsePort(
    cliOptions.webPort ?? readEnv("WEB_PORT"),
    3000,
  );
  const apiPort = parsePort(
    cliOptions.apiPort ?? readEnv("API_PORT"),
    8000,
  );

  const configuredLan =
    (cliOptions.lanIp && cliOptions.lanIp.trim()) ||
    normalizeHostCandidate(readEnv("LOCAL_IP")) ||
    (cliOptions.detectedLanIp && cliOptions.detectedLanIp.trim()) ||
    detectLocalLanIpv4();

  return {
    mode: cliOptions.mode === "dev" ? "dev" : "prod",
    webPort,
    apiPort,
    lanIp: configuredLan,
    webUrl: `http://localhost:${webPort}`,
    lanUrl: configuredLan ? `http://${configuredLan}:${webPort}` : "",
    apiDocsUrl: `http://localhost:${apiPort}/docs`,
    noBrowser: cliOptions.noBrowser,
    logsHidden: cliOptions.logsHidden,
    plain: cliOptions.plain,
  };
}

function isWideCodePoint(code) {
  return (
    code >= 0x1100 &&
    (code <= 0x115f ||
      code === 0x2329 ||
      code === 0x232a ||
      (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1faff) ||
      (code >= 0x20000 && code <= 0x3fffd))
  );
}

function charDisplayWidth(ch) {
  const code = ch.codePointAt(0);
  if (code == null || code < 0x20 || (code >= 0x7f && code < 0xa0)) return 0;
  return isWideCodePoint(code) ? 2 : 1;
}

function visibleWidth(str) {
  let width = 0;
  let i = 0;
  while (i < str.length) {
    if (str[i] === "\x1b") {
      const match = SGR_REGEX.exec(str.slice(i));
      if (match) {
        i += match[0].length;
        continue;
      }
      i += 1;
      continue;
    }
    const cp = str.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    width += charDisplayWidth(ch);
    i += ch.length;
  }
  return width;
}

function truncateAnsi(str, maxWidth) {
  if (maxWidth <= 0) return "";
  let width = 0;
  let i = 0;
  let out = "";
  let hasEscape = false;

  while (i < str.length) {
    if (str[i] === "\x1b") {
      const match = SGR_REGEX.exec(str.slice(i));
      if (match) {
        out += match[0];
        hasEscape = true;
        i += match[0].length;
        continue;
      }
      i += 1;
      continue;
    }
    const cp = str.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const w = charDisplayWidth(ch);
    if (width + w > maxWidth) {
      break;
    }
    out += ch;
    width += w;
    i += ch.length;
  }

  return hasEscape ? `${out}${ANSI.reset}` : out;
}

function wrapAnsiText(text, maxWidth, firstPrefix = "", contPrefix = "") {
  const width = Math.max(10, maxWidth);
  const firstPrefixWidth = visibleWidth(firstPrefix);
  const contPrefixWidth = visibleWidth(contPrefix);
  const firstAvail = Math.max(4, width - firstPrefixWidth);
  const contAvail = Math.max(4, width - contPrefixWidth);

  const lines = [];
  let current = firstPrefix;
  let currentWidth = 0;
  let avail = firstAvail;
  let activeSgr = "";

  let i = 0;
  while (i < text.length) {
    if (text[i] === "\x1b") {
      const match = SGR_REGEX.exec(text.slice(i));
      if (match) {
        const seq = match[0];
        current += seq;
        if (seq === "\x1b[0m" || seq === "\x1b[m") {
          activeSgr = "";
        } else {
          activeSgr += seq;
        }
        i += seq.length;
        continue;
      }
      i += 1;
      continue;
    }

    const cp = text.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const w = charDisplayWidth(ch);

    if (currentWidth + w > avail && currentWidth > 0) {
      lines.push(`${current}${ANSI.reset}`);
      current = `${contPrefix}${activeSgr}`;
      currentWidth = 0;
      avail = contAvail;
    }

    current += ch;
    currentWidth += w;
    i += ch.length;
  }

  lines.push(`${current}${ANSI.reset}`);
  return lines;
}

function sanitizeLogLine(rawLine) {
  let line = rawLine;
  // If progress output overwrote via \r, keep the final non-empty segment
  if (line.includes("\r")) {
    const segments = line.split("\r");
    line = "";
    for (let idx = segments.length - 1; idx >= 0; idx -= 1) {
      if (segments[idx].length > 0) {
        line = segments[idx];
        break;
      }
    }
  }

  line = line
    .replace(OSC_REGEX, "")
    .replace(NON_SGR_CSI_REGEX, "")
    .replace(ESC_OTHER_REGEX, "")
    .replace(/\t/g, "  ")
    // Strip remaining non-printable control bytes except ESC (\x1b)
    .replace(/[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f]/g, "");

  return line;
}

function padBetween(left, right, totalWidth) {
  const leftW = visibleWidth(left);
  const rightW = visibleWidth(right);
  if (leftW + rightW + 1 <= totalWidth) {
    const gap = " ".repeat(totalWidth - leftW - rightW);
    return `${left}${gap}${right}`;
  }
  return truncateAnsi(left, totalWidth);
}

function openBrowser(url) {
  try {
    let child;
    if (process.platform === "win32") {
      child = spawn("cmd.exe", ["/c", "start", "", url], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
    } else if (process.platform === "darwin") {
      child = spawn("open", [url], {
        detached: true,
        stdio: "ignore",
      });
    } else {
      child = spawn("xdg-open", [url], {
        detached: true,
        stdio: "ignore",
      });
    }
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function buildTerminalQrLines(text) {
  if (!uqrEncode || !text) return null;
  try {
    const encoded = uqrEncode(text, { ecc: "M", border: 2 });
    const matrix = encoded.data;
    const size = matrix.length;
    const lines = [];
    for (let y = 0; y < size; y += 2) {
      const topRow = matrix[y];
      const bottomRow = y + 1 < size ? matrix[y + 1] : null;
      let rowStr = ANSI.qrBlackOnWhite;
      for (let x = 0; x < size; x += 1) {
        const top = Boolean(topRow[x]);
        const bottom = bottomRow ? Boolean(bottomRow[x]) : false;
        if (top && bottom) {
          rowStr += "█";
        } else if (top) {
          rowStr += "▀";
        } else if (bottom) {
          rowStr += "▄";
        } else {
          rowStr += " ";
        }
      }
      lines.push(`${rowStr}${ANSI.reset}`);
    }
    return { lines, width: size };
  } catch {
    return null;
  }
}

function probeHttp(url, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    try {
      const req = http.get(
        url,
        {
          agent: false,
          headers: { Connection: "close" },
          timeout: timeoutMs,
        },
        (res) => {
          const ok =
            typeof res.statusCode === "number" &&
            res.statusCode >= 200 &&
            res.statusCode < 500;
          const chunks = [];
          res.on("data", (chunk) => {
            if (chunks.length < 16) chunks.push(chunk);
          });
          res.on("end", () => {
            let json = null;
            if (ok && chunks.length > 0) {
              try {
                json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
              } catch {
                json = null;
              }
            }
            done({ ok, json });
          });
        },
      );
      req.on("timeout", () => {
        req.destroy();
        done({ ok: false, json: null });
      });
      req.on("error", () => done({ ok: false, json: null }));
    } catch {
      done({ ok: false, json: null });
    }
  });
}

function killProcessTreeSync(child) {
  if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore
      }
    }
  } else {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore
      }
    }
  }
}

async function stopProcessTree(child) {
  if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  const exitPromise = new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once("exit", () => resolve());
  });

  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      try {
        child.kill();
      } catch {
        // Ignore
      }
    }
    await Promise.race([
      exitPromise,
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
    return;
  }

  try {
    process.kill(-child.pid, "SIGINT");
  } catch {
    try {
      child.kill("SIGINT");
    } catch {
      // Ignore
    }
  }

  const exitedGracefully = await Promise.race([
    exitPromise.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
  ]);

  if (!exitedGracefully) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore
      }
    }
    await Promise.race([
      exitPromise,
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
  }
}

function createPlainBanner(config) {
  const modeTag = config.mode === "dev" ? " (dev)" : "";
  const lines = [
    "",
    `${ANSI.green}==================================================${ANSI.reset}`,
    `${ANSI.brightGreen}  Personal YT Downloader${modeTag} is starting...${ANSI.reset}`,
    `${ANSI.gray}--------------------------------------------------${ANSI.reset}`,
    `  On this PC:    ${ANSI.brightCyan}${config.webUrl}${ANSI.reset}`,
  ];
  if (config.lanUrl) {
    lines.push(
      `  On your phone: ${ANSI.brightCyan}${config.lanUrl}${ANSI.reset}  ${ANSI.gray}(same Wi-Fi)${ANSI.reset}`,
    );
  }
  lines.push(`  API Docs:      ${ANSI.white}${config.apiDocsUrl}${ANSI.reset}`);
  lines.push(`${ANSI.gray}--------------------------------------------------${ANSI.reset}`);
  lines.push(`${ANSI.yellow}  Press Ctrl+C to stop.${ANSI.reset}`);
  lines.push(`${ANSI.green}==================================================${ANSI.reset}`);
  lines.push("");
  return lines.join("\n");
}

function main() {
  const cliOptions = parseCliArgs(process.argv.slice(2));
  if (cliOptions.help) {
    printUsage();
    process.exit(0);
  }

  const config = resolveConfig(cliOptions);
  const webDir = path.join(REPO_ROOT, "apps", "web");
  const apiDir = path.join(REPO_ROOT, "apps", "api");

  if (config.mode === "prod") {
    const buildIdPath = path.join(webDir, ".next", "BUILD_ID");
    if (!fs.existsSync(buildIdPath)) {
      process.stderr.write(
        `${ANSI.brightRed}[Personal YT Downloader] Web production build not found (.next/BUILD_ID is missing).${ANSI.reset}\n` +
          `Run "node scripts/ensure-web-build.mjs" or "start.bat" first, or pass "--dev" to launch in dev mode.\n`,
      );
      process.exit(1);
    }
  }

  const interactive =
    !config.plain &&
    Boolean(process.stdout.isTTY) &&
    Boolean(process.stdin.isTTY);

  const services = {
    web: {
      name: "Web",
      status: "starting",
      exitCode: null,
      signal: null,
      child: null,
      probing: false,
    },
    api: {
      name: "API",
      status: "starting",
      exitCode: null,
      signal: null,
      child: null,
      probing: false,
    },
  };

  const qrArt = config.lanUrl ? buildTerminalQrLines(config.lanUrl) : null;

  const state = {
    logs: [],
    filter: "all", // "all" | "web" | "api"
    logsVisible: !config.logsHidden,
    qrVisible: false,
    ytdlpUpdateHint: "",
    scrollOffset: 0, // display lines above bottom (0 = follow live)
    spinnerIndex: 0,
    browserOpened: false,
    browserGraceTimer: null,
    shuttingDown: false,
    tuiActive: false,
    toastText: "",
    toastTimer: null,
    renderTimer: null,
    spinnerTimer: null,
    healthTimer: null,
  };

  function setToast(message, durationMs = TOAST_DURATION_MS) {
    state.toastText = message;
    if (state.toastTimer) {
      clearTimeout(state.toastTimer);
    }
    state.toastTimer = setTimeout(() => {
      state.toastText = "";
      state.toastTimer = null;
      scheduleRender();
    }, durationMs);
    scheduleRender();
  }

  function appendLog(source, rawLine, isStderr = false) {
    const clean = sanitizeLogLine(rawLine);

    if (!interactive) {
      const prefix =
        source === "web"
          ? `${ANSI.cyan}[web]${ANSI.reset} `
          : source === "api"
            ? `${ANSI.magenta}[api]${ANSI.reset} `
            : `${ANSI.yellow}[sys]${ANSI.reset} `;
      const target = isStderr ? process.stderr : process.stdout;
      target.write(`${prefix}${clean}${ANSI.reset}\n`);
    }

    const entry = {
      source,
      text: clean,
      isStderr,
      wrapCacheKey: "",
      wrapCacheRows: null,
    };
    state.logs.push(entry);
    if (state.logs.length > MAX_LOG_ENTRIES) {
      state.logs.splice(0, state.logs.length - MAX_LOG_ENTRIES);
    }

    if (
      state.scrollOffset > 0 &&
      (state.filter === "all" || state.filter === source || source === "sys")
    ) {
      // Keep user's viewport anchored when scrolled up
      const cols = Math.max(20, process.stdout.columns || 100);
      const wrapped = getWrappedRowsForEntry(entry, cols, state.filter === "all");
      state.scrollOffset += wrapped.length;
    }

    scheduleRender();
  }

  function formatServiceBadge(svc) {
    if (svc.status === "ready") {
      return `${ANSI.brightGreen}● ${svc.name}: Ready${ANSI.reset}`;
    }
    if (svc.status === "starting") {
      const frame = SPINNER_FRAMES[state.spinnerIndex % SPINNER_FRAMES.length];
      return `${ANSI.brightYellow}${frame} ${svc.name}: Starting${ANSI.reset}`;
    }
    if (svc.status === "error") {
      const detail =
        svc.exitCode !== null ? ` (${svc.exitCode})` : "";
      return `${ANSI.brightRed}× ${svc.name}: Error${detail}${ANSI.reset}`;
    }
    return `${ANSI.gray}○ ${svc.name}: Stopped${ANSI.reset}`;
  }

  function getFilteredLogs() {
    if (state.filter === "all") return state.logs;
    return state.logs.filter(
      (entry) => entry.source === state.filter || entry.source === "sys",
    );
  }

  function getWrappedRowsForEntry(entry, cols, showSourceTag) {
    const cacheKey = `${cols}:${showSourceTag ? 1 : 0}`;
    if (entry.wrapCacheKey === cacheKey && entry.wrapCacheRows) {
      return entry.wrapCacheRows;
    }

    let firstPrefix = "";
    let contPrefix = "";
    if (showSourceTag || entry.source === "sys") {
      if (entry.source === "web") {
        firstPrefix = `${ANSI.cyan}[web]${ANSI.reset} `;
        contPrefix = "      ";
      } else if (entry.source === "api") {
        firstPrefix = `${ANSI.magenta}[api]${ANSI.reset} `;
        contPrefix = "      ";
      } else {
        firstPrefix = `${ANSI.yellow}[sys]${ANSI.reset} `;
        contPrefix = "      ";
      }
    }

    const wrapped = wrapAnsiText(entry.text, cols, firstPrefix, contPrefix);
    entry.wrapCacheKey = cacheKey;
    entry.wrapCacheRows = wrapped;
    return wrapped;
  }

  function buildDisplayLogRows(cols) {
    const filtered = getFilteredLogs();
    const rows = [];
    const showSourceTag = state.filter === "all";

    for (const entry of filtered) {
      const wrapped = getWrappedRowsForEntry(entry, cols, showSourceTag);
      for (const line of wrapped) {
        rows.push(line);
      }
    }

    return rows;
  }

  function buildHeaderLines(cols) {
    const width = Math.max(20, cols);
    const doubleBar = `${ANSI.green}${"=".repeat(width)}${ANSI.reset}`;
    const singleBar = `${ANSI.gray}${"-".repeat(width)}${ANSI.reset}`;

    const modeSuffix =
      config.mode === "dev" ? ` ${ANSI.yellow}(dev)${ANSI.reset}` : "";
    const title = `${ANSI.bold}${ANSI.brightGreen}  Personal YT Downloader${ANSI.reset}${modeSuffix}`;
    const badges = `${formatServiceBadge(services.web)}   ${formatServiceBadge(services.api)}  `;
    const titleLine =
      visibleWidth(title) + visibleWidth(badges) + 1 <= width
        ? padBetween(title, badges, width)
        : truncateAnsi(`${title}  ${badges}`, width);

    const lines = [doubleBar, titleLine, singleBar];

    const pcLine = `  ${ANSI.white}On this PC:${ANSI.reset}    ${ANSI.brightCyan}${config.webUrl}${ANSI.reset}`;
    lines.push(truncateAnsi(pcLine, width));

    if (config.lanUrl) {
      const phoneLine = `  ${ANSI.white}On your phone:${ANSI.reset} ${ANSI.brightCyan}${config.lanUrl}${ANSI.reset}  ${ANSI.gray}(same Wi-Fi)${ANSI.reset}`;
      lines.push(truncateAnsi(phoneLine, width));
    }

    const docsLine = `  ${ANSI.white}API Docs:${ANSI.reset}      ${ANSI.white}${config.apiDocsUrl}${ANSI.reset}`;
    lines.push(truncateAnsi(docsLine, width));
    lines.push(singleBar);

    const qrPart = qrArt
      ? `  •  [Q] ${state.qrVisible ? "Back to logs" : "Phone QR"}`
      : "";
    const stopHint = state.shuttingDown
      ? `${ANSI.brightYellow}  Stopping servers...${ANSI.reset}`
      : width >= 78
        ? `${ANSI.brightYellow}  Press Ctrl+C to stop.${ANSI.reset}  ${ANSI.gray}•  [O] Open${qrPart}  •  [L] ${state.logsVisible ? "Hide" : "Show"} logs${ANSI.reset}`
        : `${ANSI.brightYellow}  Ctrl+C Stop${ANSI.reset} ${ANSI.gray}• [O] Open${qrArt ? " • [Q] QR" : ""} • [L] Logs${ANSI.reset}`;

    const rightNotice = state.toastText
      ? `${ANSI.brightGreen}${state.toastText}${ANSI.reset}  `
      : state.ytdlpUpdateHint
        ? `${ANSI.brightYellow}${state.ytdlpUpdateHint}${ANSI.reset}  `
        : "";
    lines.push(
      rightNotice
        ? padBetween(stopHint, rightNotice, width)
        : truncateAnsi(stopHint, width),
    );
    lines.push(doubleBar);

    return lines;
  }

  function buildTabLabel(key, label, filterId, hasError = false) {
    const active = state.filter === filterId;
    const errorDot = hasError ? `${ANSI.brightRed}!${ANSI.reset}` : "";
    if (active) {
      return `${ANSI.inverse}${ANSI.bold} [${key}] ${label} ${ANSI.reset}${errorDot}`;
    }
    return `${ANSI.gray} [${key}] ${label} ${ANSI.reset}${errorDot}`;
  }

  function render() {
    if (!interactive || !state.tuiActive) return;

    const cols = Math.max(20, process.stdout.columns || 100);
    const rows = Math.max(10, process.stdout.rows || 30);

    const frameLines = buildHeaderLines(cols);
    const remainingRows = Math.max(0, rows - frameLines.length);

    if (state.qrVisible && qrArt) {
      if (remainingRows >= qrArt.lines.length + 3 && cols >= qrArt.width + 4) {
        const leftPad = " ".repeat(Math.max(2, Math.floor((cols - qrArt.width) / 2)));
        frameLines.push("");
        for (const qrLine of qrArt.lines) {
          frameLines.push(`${leftPad}${qrLine}`);
        }
        frameLines.push("");
        const caption = `Scan with your phone camera (same Wi-Fi): ${config.lanUrl}`;
        const capPad = " ".repeat(Math.max(2, Math.floor((cols - caption.length) / 2)));
        frameLines.push(
          truncateAnsi(
            `${capPad}${ANSI.brightCyan}${caption}${ANSI.reset}`,
            cols,
          ),
        );
        if (frameLines.length < rows) {
          const hint = "Press [Q] to return to live logs";
          const hintPad = " ".repeat(Math.max(2, Math.floor((cols - hint.length) / 2)));
          frameLines.push(
            truncateAnsi(`${hintPad}${ANSI.gray}${hint}${ANSI.reset}`, cols),
          );
        }
      } else {
        if (remainingRows > 0) frameLines.push("");
        if (remainingRows > 1) {
          frameLines.push(
            truncateAnsi(
              `  ${ANSI.brightYellow}Resize this window taller (${qrArt.lines.length + 12}+ rows) to view the terminal QR code.${ANSI.reset}`,
              cols,
            ),
          );
        }
        if (remainingRows > 2) {
          frameLines.push(
            truncateAnsi(
              `  ${ANSI.gray}Or open ${ANSI.brightCyan}${config.webUrl}${ANSI.gray} and click Phone QR in the header. Press [Q] to return.${ANSI.reset}`,
              cols,
            ),
          );
        }
      }
      while (frameLines.length < rows) {
        frameLines.push("");
      }
    } else if (!state.logsVisible) {
      if (remainingRows > 0) {
        frameLines.push("");
      }
      if (remainingRows > 1) {
        frameLines.push(
          truncateAnsi(
            `  ${ANSI.gray}Developer logs are hidden. Press ${ANSI.white}[L]${ANSI.gray} to show live Web & API logs.${ANSI.reset}`,
            cols,
          ),
        );
      }
      if (
        remainingRows > 2 &&
        (services.web.status === "error" || services.api.status === "error")
      ) {
        const failedNames = [services.web, services.api]
          .filter((s) => s.status === "error")
          .map((s) => s.name)
          .join(" & ");
        frameLines.push(
          truncateAnsi(
            `  ${ANSI.brightRed}[!] ${failedNames} exited with an error — press [L] to inspect logs.${ANSI.reset}`,
            cols,
          ),
        );
      }
      while (frameLines.length < rows) {
        frameLines.push("");
      }
    } else if (remainingRows >= 2) {
      const logViewportHeight = remainingRows - 2;
      const displayRows = buildDisplayLogRows(cols);
      const maxOffset = Math.max(0, displayRows.length - logViewportHeight);
      if (state.scrollOffset > maxOffset) {
        state.scrollOffset = maxOffset;
      }

      const tabLeft =
        `  ${ANSI.gray}Logs:${ANSI.reset} ` +
        `${buildTabLabel("1", "All", "all")} ` +
        `${buildTabLabel("2", "Web", "web", services.web.status === "error")} ` +
        `${buildTabLabel("3", "API", "api", services.api.status === "error")}`;

      const scrollRight =
        state.scrollOffset > 0
          ? `${ANSI.brightYellow}Scrolled (-${state.scrollOffset}) • [End] Live${ANSI.reset}  `
          : cols >= 70
            ? `${ANSI.gray}Live • [↑/↓] Scroll${ANSI.reset}  `
            : `${ANSI.gray}Live${ANSI.reset}  `;

      frameLines.push(padBetween(tabLeft, scrollRight, cols));
      frameLines.push(`${ANSI.gray}${"-".repeat(cols)}${ANSI.reset}`);

      if (logViewportHeight > 0) {
        if (displayRows.length === 0) {
          frameLines.push(
            truncateAnsi(
              `  ${ANSI.gray}Waiting for logs...${ANSI.reset}`,
              cols,
            ),
          );
          for (let i = 1; i < logViewportHeight; i += 1) {
            frameLines.push("");
          }
        } else {
          const endIdx = displayRows.length - state.scrollOffset;
          const startIdx = Math.max(0, endIdx - logViewportHeight);
          const visibleSlice = displayRows.slice(startIdx, endIdx);
          for (const line of visibleSlice) {
            frameLines.push(line);
          }
          for (let i = visibleSlice.length; i < logViewportHeight; i += 1) {
            frameLines.push("");
          }
        }
      }
    } else {
      while (frameLines.length < rows) {
        frameLines.push("");
      }
    }

    const body = frameLines
      .slice(0, rows)
      .map((line) => `${line}${ANSI.reset}\x1b[K`)
      .join("\r\n");

    // Synchronized output avoids visual tearing/flicker in Windows Terminal & modern terminals
    process.stdout.write(`\x1b[?2026h\x1b[H${body}\x1b[?2026l`);
  }

  function scheduleRender() {
    if (!interactive || !state.tuiActive) return;
    if (state.renderTimer) return;
    state.renderTimer = setTimeout(() => {
      state.renderTimer = null;
      render();
    }, RENDER_INTERVAL_MS);
  }

  function enterTui() {
    if (!interactive || state.tuiActive) return;
    state.tuiActive = true;
    process.stdout.write("\x1b[?1049h\x1b[?25l");
    try {
      process.stdin.setRawMode(true);
      process.stdin.resume();
    } catch {
      // Ignore if raw mode cannot be enabled
    }
    render();
  }

  function leaveTui() {
    if (!state.tuiActive) return;
    state.tuiActive = false;
    if (state.renderTimer) {
      clearTimeout(state.renderTimer);
      state.renderTimer = null;
    }
    try {
      if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
        process.stdin.setRawMode(false);
      }
      process.stdin.pause();
    } catch {
      // Ignore
    }
    process.stdout.write("\x1b[?25h\x1b[?1049l");
  }

  function stopBackgroundTimers() {
    if (state.spinnerTimer) {
      clearInterval(state.spinnerTimer);
      state.spinnerTimer = null;
    }
    if (state.healthTimer) {
      clearInterval(state.healthTimer);
      state.healthTimer = null;
    }
    if (state.toastTimer) {
      clearTimeout(state.toastTimer);
      state.toastTimer = null;
    }
    if (state.browserGraceTimer) {
      clearTimeout(state.browserGraceTimer);
      state.browserGraceTimer = null;
    }
    if (state.renderTimer) {
      clearTimeout(state.renderTimer);
      state.renderTimer = null;
    }
  }

  function maybeStopPollingTimers() {
    const anyStarting =
      services.web.status === "starting" || services.api.status === "starting";
    if (!anyStarting) {
      if (state.spinnerTimer) {
        clearInterval(state.spinnerTimer);
        state.spinnerTimer = null;
      }
      if (state.healthTimer) {
        clearInterval(state.healthTimer);
        state.healthTimer = null;
      }
    }
  }

  function openBrowserNow() {
    if (state.browserOpened || config.noBrowser || state.shuttingDown) return;
    if (state.browserGraceTimer) {
      clearTimeout(state.browserGraceTimer);
      state.browserGraceTimer = null;
    }
    state.browserOpened = true;
    if (openBrowser(config.webUrl)) {
      if (interactive) {
        setToast("Opened browser");
      } else {
        appendLog("sys", `Opened ${config.webUrl} in your browser.`);
      }
    }
  }

  function maybeAutoOpenBrowser() {
    if (state.browserOpened || config.noBrowser || state.shuttingDown) return;
    if (services.web.status !== "ready") return;

    // Wait briefly for API too so the UI opens healthy, but don't block forever
    if (services.api.status !== "starting") {
      openBrowserNow();
      return;
    }

    if (!state.browserGraceTimer) {
      state.browserGraceTimer = setTimeout(() => {
        state.browserGraceTimer = null;
        openBrowserNow();
      }, BROWSER_API_GRACE_MS);
    }
  }

  async function pollReadiness() {
    if (state.shuttingDown) return;

    if (services.web.status === "starting" && !services.web.probing) {
      services.web.probing = true;
      const { ok } = await probeHttp(`http://127.0.0.1:${config.webPort}/`);
      services.web.probing = false;
      if (ok && services.web.status === "starting" && !state.shuttingDown) {
        services.web.status = "ready";
        maybeAutoOpenBrowser();
        maybeStopPollingTimers();
        scheduleRender();
      }
    }

    if (services.api.status === "starting" && !services.api.probing) {
      services.api.probing = true;
      const { ok, json } = await probeHttp(`http://127.0.0.1:${config.apiPort}/health`);
      services.api.probing = false;
      if (ok && services.api.status === "starting" && !state.shuttingDown) {
        services.api.status = "ready";
        if (
          json &&
          json.yt_dlp_update_available === true &&
          typeof json.yt_dlp_latest_version === "string"
        ) {
          state.ytdlpUpdateHint = `yt-dlp ${json.yt_dlp_latest_version} available`;
        }
        maybeAutoOpenBrowser();
        maybeStopPollingTimers();
        scheduleRender();
      }
    }
  }

  function attachStream(stream, source, isStderr) {
    if (!stream) return;
    stream.setEncoding("utf8");
    let buffer = "";

    stream.on("data", (chunk) => {
      buffer += chunk;
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        appendLog(source, line, isStderr);
        newlineIdx = buffer.indexOf("\n");
      }
    });

    stream.on("end", () => {
      if (buffer.length > 0) {
        appendLog(source, buffer, isStderr);
        buffer = "";
      }
    });
  }

  function dumpRecentFailureLogs() {
    const failed = [
      ["web", services.web],
      ["api", services.api],
    ].filter(([, svc]) => svc.status === "error");

    if (failed.length === 0) return;

    process.stderr.write(
      `\n${ANSI.brightRed}[Personal YT Downloader] Services stopped unexpectedly.${ANSI.reset}\n`,
    );
    for (const [id, svc] of failed) {
      const tail = state.logs
        .filter((entry) => entry.source === id || entry.source === "sys")
        .slice(-25);
      process.stderr.write(
        `\n${ANSI.yellow}--- Recent ${svc.name} logs (exit code ${svc.exitCode ?? "unknown"}) ---${ANSI.reset}\n`,
      );
      for (const entry of tail) {
        process.stderr.write(`${entry.text}${ANSI.reset}\n`);
      }
    }
    process.stderr.write("\n");
  }

  async function shutdown(exitCode = 0, unexpectedFailure = false) {
    if (state.shuttingDown) return;
    state.shuttingDown = true;
    stopBackgroundTimers();

    if (interactive && state.tuiActive) {
      render();
    }

    await Promise.all([
      stopProcessTree(services.web.child),
      stopProcessTree(services.api.child),
    ]);

    if (interactive) {
      leaveTui();
      if (unexpectedFailure) {
        dumpRecentFailureLogs();
      } else {
        process.stdout.write(
          `\n${ANSI.green}[Personal YT Downloader] Stopped cleanly.${ANSI.reset}\n`,
        );
      }
    } else if (!unexpectedFailure) {
      process.stdout.write(
        `\n${ANSI.green}[Personal YT Downloader] Stopped cleanly.${ANSI.reset}\n`,
      );
    }

    process.exit(exitCode);
  }

  function handleServiceExit(id, code, signal) {
    const svc = services[id];
    svc.exitCode = code;
    svc.signal = signal;

    if (state.shuttingDown) {
      svc.status = "stopped";
      return;
    }

    const failed = code !== 0 && code !== null;
    svc.status = failed ? "error" : "stopped";
    appendLog(
      "sys",
      failed
        ? `${ANSI.brightRed}${svc.name} exited with code ${code}.${ANSI.reset}`
        : `${ANSI.yellow}${svc.name} stopped${signal ? ` (${signal})` : ""}.${ANSI.reset}`,
      failed,
    );
    maybeAutoOpenBrowser();
    maybeStopPollingTimers();
    scheduleRender();

    const bothDone =
      (services.web.status === "error" || services.web.status === "stopped") &&
      (services.api.status === "error" || services.api.status === "stopped");

    if (bothDone) {
      const anyError =
        services.web.status === "error" || services.api.status === "error";
      const finalCode = anyError
        ? services.api.exitCode || services.web.exitCode || 1
        : 0;
      void shutdown(finalCode, anyError);
    }
  }

  function spawnService(id, command, args, cwd, extraEnv) {
    const svc = services[id];
    try {
      const child = spawn(command, args, {
        cwd,
        env: {
          ...process.env,
          WEB_PORT: String(config.webPort),
          API_PORT: String(config.apiPort),
          ...extraEnv,
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });

      svc.child = child;
      attachStream(child.stdout, id, false);
      attachStream(child.stderr, id, true);

      child.on("error", (err) => {
        appendLog(
          "sys",
          `${ANSI.brightRed}Failed to start ${svc.name}: ${err.message}${ANSI.reset}`,
          true,
        );
        handleServiceExit(id, 1, null);
      });

      child.on("exit", (code, signal) => {
        handleServiceExit(id, code, signal);
      });
    } catch (err) {
      appendLog(
        "sys",
        `${ANSI.brightRed}Failed to spawn ${svc.name}: ${err.message}${ANSI.reset}`,
        true,
      );
      handleServiceExit(id, 1, null);
    }
  }

  function getPageStep() {
    const rows = process.stdout.rows || 30;
    return Math.max(5, Math.floor((rows - 12) / 2));
  }

  function handleKeypressData(chunk) {
    const input = chunk.toString("utf8");
    let i = 0;

    while (i < input.length) {
      // Ctrl+C
      if (input[i] === "\x03") {
        void shutdown(0, false);
        return;
      }

      // Escape sequences (arrow keys, PageUp/Down, Home/End)
      if (input[i] === "\x1b") {
        const rest = input.slice(i);
        if (rest.startsWith("\x1b[A")) {
          state.scrollOffset += 1;
          scheduleRender();
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[B")) {
          state.scrollOffset = Math.max(0, state.scrollOffset - 1);
          scheduleRender();
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[5~")) {
          state.scrollOffset += getPageStep();
          scheduleRender();
          i += 4;
          continue;
        }
        if (rest.startsWith("\x1b[6~")) {
          state.scrollOffset = Math.max(0, state.scrollOffset - getPageStep());
          scheduleRender();
          i += 4;
          continue;
        }
        if (rest.startsWith("\x1b[H") || rest.startsWith("\x1b[1~") || rest.startsWith("\x1bOH")) {
          state.scrollOffset = Number.MAX_SAFE_INTEGER;
          scheduleRender();
          i += rest.startsWith("\x1b[1~") ? 4 : 3;
          continue;
        }
        if (rest.startsWith("\x1b[F") || rest.startsWith("\x1b[4~") || rest.startsWith("\x1bOF")) {
          state.scrollOffset = 0;
          scheduleRender();
          i += rest.startsWith("\x1b[4~") ? 4 : 3;
          continue;
        }
        // Consume unrecognized ANSI escape sequence completely so leftover bytes don't trigger shortcuts
        const csiMatch = /^\x1b\[[0-9;?]*[ -/]*[@-~]/.exec(rest);
        if (csiMatch) {
          i += csiMatch[0].length;
          continue;
        }
        const ss3Match = /^\x1bO[@-~]/.exec(rest);
        if (ss3Match) {
          i += ss3Match[0].length;
          continue;
        }
        i += rest.length > 1 ? 2 : 1;
        continue;
      }

      const key = input[i];
      i += 1;

      if (key === "1") {
        state.filter = "all";
        state.qrVisible = false;
        state.logsVisible = true;
        state.scrollOffset = 0;
        scheduleRender();
      } else if (key === "2") {
        state.filter = "web";
        state.qrVisible = false;
        state.logsVisible = true;
        state.scrollOffset = 0;
        scheduleRender();
      } else if (key === "3") {
        state.filter = "api";
        state.qrVisible = false;
        state.logsVisible = true;
        state.scrollOffset = 0;
        scheduleRender();
      } else if (key === "q" || key === "Q") {
        if (qrArt) {
          state.qrVisible = !state.qrVisible;
          scheduleRender();
        } else {
          setToast("LAN URL unavailable for QR");
        }
      } else if (key === "l" || key === "L") {
        state.qrVisible = false;
        state.logsVisible = !state.logsVisible;
        scheduleRender();
      } else if (key === "o" || key === "O") {
        if (openBrowser(config.webUrl)) {
          setToast("Opened browser");
        } else {
          setToast("Could not open browser");
        }
      } else if (key === "k") {
        state.scrollOffset += 1;
        scheduleRender();
      } else if (key === "j") {
        state.scrollOffset = Math.max(0, state.scrollOffset - 1);
        scheduleRender();
      } else if (key === "u") {
        state.scrollOffset += getPageStep();
        scheduleRender();
      } else if (key === "d") {
        state.scrollOffset = Math.max(0, state.scrollOffset - getPageStep());
        scheduleRender();
      } else if (key === "t") {
        state.scrollOffset = Number.MAX_SAFE_INTEGER;
        scheduleRender();
      } else if (key === "b") {
        state.scrollOffset = 0;
        scheduleRender();
      }
    }
  }

  // Register lifecycle handlers before spawning children
  process.on("SIGINT", () => {
    void shutdown(0, false);
  });
  process.on("SIGTERM", () => {
    void shutdown(0, false);
  });
  process.on("SIGHUP", () => {
    void shutdown(0, false);
  });
  process.on("exit", () => {
    leaveTui();
    killProcessTreeSync(services.web.child);
    killProcessTreeSync(services.api.child);
  });

  if (interactive) {
    enterTui();
    process.stdin.on("data", handleKeypressData);
    process.stdout.on("resize", () => {
      render();
    });
    state.spinnerTimer = setInterval(() => {
      state.spinnerIndex = (state.spinnerIndex + 1) % SPINNER_FRAMES.length;
      render();
    }, SPINNER_INTERVAL_MS);
  } else {
    process.stdout.write(createPlainBanner(config));
  }

  // Launch Web (Next.js) and API (FastAPI via uv)
  const webModeArg = config.mode === "dev" ? "dev" : "start";
  const webExtraEnv =
    config.mode === "dev"
      ? { FORCE_COLOR: "1" }
      : { FORCE_COLOR: "1", NODE_ENV: "production" };

  spawnService(
    "web",
    process.execPath,
    [path.join(webDir, "scripts", "dev.mjs"), webModeArg],
    webDir,
    webExtraEnv,
  );

  const apiArgs =
    config.mode === "dev"
      ? ["run", "python", "-m", "app.dev"]
      : ["run", "python", "-m", "app.dev", "--no-reload"];

  spawnService("api", "uv", apiArgs, apiDir, {
    PYTHONUNBUFFERED: "1",
    FORCE_COLOR: "1",
    CLICOLOR_FORCE: "1",
  });

  state.healthTimer = setInterval(() => {
    void pollReadiness();
  }, HEALTH_POLL_INTERVAL_MS);
  void pollReadiness();
}

main();
