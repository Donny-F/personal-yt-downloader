import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, "..");

function findRepoRoot(startDir) {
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

function resolveWebPort() {
  const repoRoot = findRepoRoot(webDir);
  const rootEnv = {
    ...parseEnvFile(path.join(repoRoot, ".env")),
    ...parseEnvFile(path.join(repoRoot, ".env.local")),
  };
  const raw = (process.env.WEB_PORT ?? rootEnv.WEB_PORT ?? "3000").trim();
  if (/^\d+$/.test(raw)) {
    const num = Number(raw);
    if (num >= 1 && num <= 65535) {
      return String(num);
    }
  }
  console.warn(
    `[web] Invalid WEB_PORT "${raw}"; falling back to default port 3000.`,
  );
  return "3000";
}

const args = process.argv.slice(2);
const mode = args[0] === "start" ? "start" : "dev";
const passthroughArgs =
  args[0] === "dev" || args[0] === "start" ? args.slice(1) : args;

const webPort = resolveWebPort();

if (passthroughArgs.includes("--print-port")) {
  process.stdout.write(`${webPort}\n`);
  process.exit(0);
}

const require = createRequire(import.meta.url);
const nextBin = require.resolve("next/dist/bin/next");

const child = spawn(
  process.execPath,
  [nextBin, mode, "-H", "0.0.0.0", "--port", webPort, ...passthroughArgs],
  {
    cwd: webDir,
    stdio: "inherit",
    env: process.env,
  },
);

const forwardSignal = (signal) => {
  if (!child.killed) {
    child.kill(signal);
  }
};

process.on("SIGINT", () => forwardSignal("SIGINT"));
process.on("SIGTERM", () => forwardSignal("SIGTERM"));

child.on("error", (err) => {
  console.error("[web] Failed to launch Next.js:", err);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
