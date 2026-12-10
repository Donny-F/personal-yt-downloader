#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const WEB_DIR = path.join(REPO_ROOT, "apps", "web");
const WEB_OUT_DIR = path.join(WEB_DIR, "out");
const API_DIR = path.join(REPO_ROOT, "apps", "api");
const RELEASE_TEMPLATES_DIR = path.join(REPO_ROOT, "scripts", "release");
const RELEASE_ROOT = path.join(REPO_ROOT, "release");
const BUNDLE_NAME = "yt-downloader";
const BUNDLE_DIR = path.join(RELEASE_ROOT, BUNDLE_NAME);

function parseArgs(argv) {
  const opts = {
    version: null,
    skipBuild: false,
    noZip: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--skip-build") {
      opts.skipBuild = true;
    } else if (arg === "--no-zip") {
      opts.noZip = true;
    } else if (arg === "--version" && i + 1 < argv.length) {
      opts.version = argv[++i];
    }
  }
  return opts;
}

function detectVersion(explicitVersion) {
  if (explicitVersion && explicitVersion.trim()) {
    return explicitVersion.trim().replace(/^refs\/tags\//, "");
  }
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(WEB_DIR, "package.json"), "utf8"),
    );
    if (pkg.version) return `v${pkg.version}`;
  } catch {
    // Fallback below
  }
  return "v0.1.0";
}

function copyFilteredDir(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (
      entry.name === "__pycache__" ||
      entry.name === ".pytest_cache" ||
      entry.name === ".ruff_cache" ||
      entry.name === ".venv" ||
      entry.name === ".DS_Store" ||
      entry.name.endsWith(".pyc") ||
      entry.name.endsWith(".pyo")
    ) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyFilteredDir(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function getDirSizeBytes(targetPath) {
  let total = 0;
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) return stat.size;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    const full = path.join(targetPath, entry.name);
    if (entry.isDirectory()) {
      total += getDirSizeBytes(full);
    } else if (entry.isFile()) {
      total += fs.statSync(full).size;
    }
  }
  return total;
}

function formatMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function createZipArchive(sourceDir, zipPath) {
  const pyScript = `
import os, sys, zipfile
src_dir = sys.argv[1]
zip_path = sys.argv[2]
root_name = os.path.basename(os.path.normpath(src_dir))
with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for dirpath, dirnames, filenames in os.walk(src_dir):
        dirnames.sort()
        filenames.sort()
        for fname in filenames:
            full_path = os.path.join(dirpath, fname)
            rel = os.path.relpath(full_path, src_dir).replace(os.sep, "/")
            arcname = f"{root_name}/{rel}"
            info = zipfile.ZipInfo(arcname)
            st = os.stat(full_path)
            info.compress_type = zipfile.ZIP_DEFLATED
            if rel.endswith(".sh"):
                info.external_attr = (0o100755 & 0xFFFF) << 16
            else:
                info.external_attr = (0o100644 & 0xFFFF) << 16
            with open(full_path, "rb") as fh:
                zf.writestr(info, fh.read())
`;

  const candidates = [
    ["uv", ["run", "--no-sync", "python", "-c", pyScript, sourceDir, zipPath], API_DIR],
    ["python3", ["-c", pyScript, sourceDir, zipPath], REPO_ROOT],
    ["python", ["-c", pyScript, sourceDir, zipPath], REPO_ROOT],
  ];

  for (const [cmd, args, cwd] of candidates) {
    const res = spawnSync(cmd, args, { cwd, stdio: "inherit" });
    if (!res.error && res.status === 0) {
      return;
    }
  }
  throw new Error("Could not create release zip archive (python/uv not available).");
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        "",
        "Personal YT Downloader — Standalone Release Packager",
        "",
        "Usage:",
        "  node scripts/build-release.mjs [--version <v1.0.0>] [--skip-build] [--no-zip]",
        "",
      ].join("\n"),
    );
    return;
  }

  const version = detectVersion(opts.version);

  if (!opts.skipBuild) {
    console.log("[1/3] Building static frontend export (apps/web/out)...");
    const buildRes = spawnSync(
      process.execPath,
      [path.join(WEB_DIR, "scripts", "build-static.mjs")],
      { cwd: WEB_DIR, stdio: "inherit" },
    );
    if (buildRes.status !== 0) {
      process.exit(buildRes.status ?? 1);
    }
  } else {
    console.log("[1/3] Skipping frontend build (--skip-build).");
  }

  if (!fs.existsSync(path.join(WEB_OUT_DIR, "index.html"))) {
    console.error(`[ERROR] Static frontend export not found at ${WEB_OUT_DIR}`);
    process.exit(1);
  }

  console.log(`[2/3] Staging standalone bundle in ${BUNDLE_DIR}...`);
  fs.rmSync(BUNDLE_DIR, { recursive: true, force: true });
  fs.mkdirSync(BUNDLE_DIR, { recursive: true });

  // 1. Prebuilt static UI -> web/
  copyFilteredDir(WEB_OUT_DIR, path.join(BUNDLE_DIR, "web"));

  // 2. Python FastAPI backend -> api/
  const destApi = path.join(BUNDLE_DIR, "api");
  fs.mkdirSync(destApi, { recursive: true });
  copyFilteredDir(path.join(API_DIR, "app"), path.join(destApi, "app"));
  copyFilteredDir(path.join(API_DIR, "alembic"), path.join(destApi, "alembic"));
  for (const fileName of ["alembic.ini", "pyproject.toml", "uv.lock"]) {
    fs.copyFileSync(path.join(API_DIR, fileName), path.join(destApi, fileName));
  }

  // 3. Standalone launchers, config & README
  fs.copyFileSync(
    path.join(RELEASE_TEMPLATES_DIR, "start.bat"),
    path.join(BUNDLE_DIR, "start.bat"),
  );
  const startShContent = fs
    .readFileSync(path.join(RELEASE_TEMPLATES_DIR, "start.sh"), "utf8")
    .replace(/\r\n/g, "\n");
  const destStartSh = path.join(BUNDLE_DIR, "start.sh");
  fs.writeFileSync(destStartSh, startShContent, { encoding: "utf8", mode: 0o755 });

  fs.mkdirSync(path.join(BUNDLE_DIR, "scripts"), { recursive: true });
  fs.copyFileSync(
    path.join(RELEASE_TEMPLATES_DIR, "start.ps1"),
    path.join(BUNDLE_DIR, "scripts", "start.ps1"),
  );
  fs.copyFileSync(
    path.join(RELEASE_TEMPLATES_DIR, "env.example"),
    path.join(BUNDLE_DIR, ".env.example"),
  );
  fs.copyFileSync(
    path.join(RELEASE_TEMPLATES_DIR, "README.md"),
    path.join(BUNDLE_DIR, "README.md"),
  );

  const webBytes = getDirSizeBytes(path.join(BUNDLE_DIR, "web"));
  const apiBytes = getDirSizeBytes(destApi);
  const totalBytes = getDirSizeBytes(BUNDLE_DIR);

  let zipPath = null;
  let zipBytes = 0;
  if (!opts.noZip) {
    zipPath = path.join(RELEASE_ROOT, `${BUNDLE_NAME}-${version}.zip`);
    console.log(`[3/3] Creating archive ${zipPath}...`);
    if (fs.existsSync(zipPath)) {
      fs.rmSync(zipPath, { force: true });
    }
    createZipArchive(BUNDLE_DIR, zipPath);
    zipBytes = fs.statSync(zipPath).size;
  } else {
    console.log("[3/3] Skipping zip archive (--no-zip).");
  }

  console.log("");
  console.log("Standalone release ready:");
  console.log(`  Folder:   ${BUNDLE_DIR}`);
  console.log(`  web/:     ${formatMB(webBytes)} (prebuilt static UI — no node_modules)`);
  console.log(`  api/:     ${formatMB(apiBytes)} (FastAPI source + lockfile)`);
  console.log(`  Unpacked: ${formatMB(totalBytes)}`);
  if (zipPath) {
    console.log(`  Archive:  ${zipPath} (${formatMB(zipBytes)})`);
  }
}

main();
