[CmdletBinding()]
param(
    [switch]$SetupOnly,
    [switch]$NoBrowser,
    [switch]$NoPause,
    [switch]$Plain,
    [switch]$HideLogs,
    [switch]$UpdateYtDlp,
    [switch]$SkipYtDlpCheck,
    [switch]$Help
)

$ErrorActionPreference = "Continue"

try {
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [Console]::InputEncoding = $utf8NoBom
    [Console]::OutputEncoding = $utf8NoBom
} catch {
    # Ignore when running without an interactive console handle
}

if ($Help) {
    Write-Host ""
    Write-Host "Personal YT Downloader (Standalone Windows Launcher)" -ForegroundColor Cyan
    Write-Host "Usage:"
    Write-Host "  start.bat [-SetupOnly] [-NoBrowser] [-NoPause] [-Plain] [-HideLogs] [-UpdateYtDlp] [-SkipYtDlpCheck] [-Help]"
    Write-Host ""
    Write-Host "Options:"
    Write-Host "  -SetupOnly       Install/verify Python runtime and dependencies, then exit."
    Write-Host "  -NoBrowser       Start the server without automatically opening your browser."
    Write-Host "  -NoPause         Do not pause on errors."
    Write-Host "  -Plain           Disable the sticky pinned-header TUI and stream plain logs."
    Write-Host "  -HideLogs        Start with server logs hidden (press [L] to toggle)."
    Write-Host "  -UpdateYtDlp     Upgrade yt-dlp immediately without prompting."
    Write-Host "  -SkipYtDlpCheck  Skip checking PyPI for yt-dlp updates on startup."
    Write-Host "  -Help            Show this help message."
    Write-Host ""
    exit 0
}

$AppRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location -LiteralPath $AppRoot

function Write-Step { param([string]$Message) Write-Host ""; Write-Host $Message -ForegroundColor Cyan }
function Write-Ok   { param([string]$Message) Write-Host "  [OK] $Message" -ForegroundColor Green }
function Write-Info { param([string]$Message) Write-Host "  $Message" -ForegroundColor Gray }
function Write-Warn { param([string]$Message) Write-Host "  [WARN] $Message" -ForegroundColor Yellow }
function Write-Fail { param([string]$Message) Write-Host "  [ERROR] $Message" -ForegroundColor Red }

function Test-CommandExists {
    param([Parameter(Mandatory = $true)][string]$Name)
    return ($null -ne (Get-Command $Name -ErrorAction SilentlyContinue))
}

function Refresh-SessionPath {
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $candidates = New-Object System.Collections.Generic.List[string]
    foreach ($segment in @($machinePath, $userPath, $env:PATH)) {
        if (-not [string]::IsNullOrWhiteSpace($segment)) {
            foreach ($entry in ($segment -split ";")) {
                $trimmed = $entry.Trim()
                if (-not [string]::IsNullOrWhiteSpace($trimmed)) {
                    $candidates.Add($trimmed)
                }
            }
        }
    }
    if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
        foreach ($extra in @((Join-Path $env:USERPROFILE ".local\bin"), (Join-Path $env:USERPROFILE ".cargo\bin"))) {
            if (Test-Path -LiteralPath $extra -PathType Container) {
                $candidates.Add($extra)
            }
        }
    }
    $seen = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)
    $finalParts = New-Object System.Collections.Generic.List[string]
    foreach ($part in $candidates) {
        $norm = $part.TrimEnd("\")
        if (-not [string]::IsNullOrWhiteSpace($norm) -and $seen.Add($norm)) {
            $finalParts.Add($part)
        }
    }
    if ($finalParts.Count -gt 0) {
        $env:PATH = ($finalParts -join ";")
    }
}

Refresh-SessionPath

# ------------------------------------------------------------------
# [1/4] uv (auto-manages Python 3.11+ — no Node.js required)
# ------------------------------------------------------------------
Write-Step "[1/4] Checking uv (Python runtime manager)..."

if (-not (Test-CommandExists "uv")) {
    Write-Info "uv not found. Installing standalone uv..."
    $global:LASTEXITCODE = 0
    & powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072; irm https://astral.sh/uv/install.ps1 | iex"
    Refresh-SessionPath
}

if (-not (Test-CommandExists "uv")) {
    Write-Fail "uv could not be installed or verified."
    Write-Info "Install uv manually from https://docs.astral.sh/uv/getting-started/installation/ and run start.bat again."
    exit 1
}

$uvVersion = (& uv --version 2>$null)
Write-Ok "$uvVersion"

# ------------------------------------------------------------------
# [2/4] Environment file (.env)
# ------------------------------------------------------------------
Write-Step "[2/4] Checking environment file (.env)..."

$envFile = Join-Path $AppRoot ".env"
$envExample = Join-Path $AppRoot ".env.example"

if (-not (Test-Path -LiteralPath $envFile)) {
    if (Test-Path -LiteralPath $envExample) {
        Copy-Item -LiteralPath $envExample -Destination $envFile -ErrorAction Stop
        Write-Ok "Created .env from .env.example."
    } else {
        Write-Warn ".env not found; using built-in defaults."
    }
} else {
    Write-Ok "Using existing .env."
}

# ------------------------------------------------------------------
# [3/4] Python dependencies & FFmpeg check
# ------------------------------------------------------------------
Write-Step "[3/4] Syncing Python runtime & dependencies..."

$apiDir = Join-Path $AppRoot "api"
if (-not (Test-Path -LiteralPath $apiDir -PathType Container)) {
    Write-Fail "Backend directory not found at: $apiDir"
    exit 1
}

$hasSystemFfmpeg = Test-CommandExists "ffmpeg"
$uvSyncArgs = @("sync", "--no-dev")
if ($hasSystemFfmpeg) {
    Write-Ok "System FFmpeg detected on PATH (skipping ~100 MB bundled FFmpeg download)."
} else {
    Write-Info "System FFmpeg not found on PATH; including bundled FFmpeg fallback."
    $uvSyncArgs += @("--extra", "bundled-ffmpeg")
}

Push-Location -LiteralPath $apiDir
try {
    $global:LASTEXITCODE = 0
    & uv @uvSyncArgs
    $syncExit = $LASTEXITCODE
} finally {
    Pop-Location
}

if ($syncExit -ne 0) {
    Write-Fail "uv sync failed with exit code $syncExit."
    exit $syncExit
}
Write-Ok "Backend dependencies ready."

if (-not $SkipYtDlpCheck -and ($UpdateYtDlp -or (-not $SetupOnly))) {
    $checkArgs = @("run", "--no-sync", "python", "-m", "app.cli", "--check-ytdlp-only")
    if ($UpdateYtDlp) { $checkArgs += "--update-ytdlp" }
    if (-not $hasSystemFfmpeg) { $checkArgs += "--bundled-ffmpeg" }
    Push-Location -LiteralPath $apiDir
    try {
        $global:LASTEXITCODE = 0
        & uv @checkArgs
        if ($LASTEXITCODE -eq 130) {
            exit 0
        }
    } finally {
        Pop-Location
    }
}

if ($SetupOnly) {
    Write-Step "[4/4] Setup complete!"
    Write-Ok "Run start.bat to launch Personal YT Downloader."
    exit 0
}

# ------------------------------------------------------------------
# [4/4] Launch single-server UI + API
# ------------------------------------------------------------------
Write-Step "[4/4] Starting Personal YT Downloader..."

$cliArgs = @("run", "--no-sync", "python", "-m", "app.cli", "--skip-ytdlp-check")
if ($NoBrowser) { $cliArgs += "--no-browser" }
if ($Plain) { $cliArgs += "--plain" }
if ($HideLogs) { $cliArgs += "--hide-logs" }
if (-not $hasSystemFfmpeg) { $cliArgs += "--bundled-ffmpeg" }

Push-Location -LiteralPath $apiDir
try {
    $global:LASTEXITCODE = 0
    & uv @cliArgs
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
