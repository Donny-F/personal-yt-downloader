[CmdletBinding()]
param(
    [switch]$SetupOnly,
    [switch]$NoBrowser,
    [switch]$NoPause,
    [switch]$Dev,
    [switch]$Rebuild,
    [switch]$UpdateYtDlp,
    [switch]$SkipYtDlpCheck,
    [switch]$Tui,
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
    Write-Host "Personal YT Downloader Launcher (Windows)" -ForegroundColor Cyan
    Write-Host "Usage:"
    Write-Host "  start.bat [-SetupOnly] [-NoBrowser] [-NoPause] [-Dev] [-Rebuild] [-UpdateYtDlp] [-SkipYtDlpCheck] [-Tui] [-Help]"
    Write-Host ""
    Write-Host "Options:"
    Write-Host "  -SetupOnly       Install/verify tools and dependencies, then exit without starting servers."
    Write-Host "  -NoBrowser       Start servers without opening the web app in your browser automatically."
    Write-Host "  -NoPause         Do not wait for a keypress if an error occurs."
    Write-Host "  -Dev             Run in development mode (Next.js HMR + FastAPI auto-reload) instead of production build mode."
    Write-Host "  -Rebuild         Force a fresh production build of the web app before launching."
    Write-Host "  -UpdateYtDlp     Upgrade yt-dlp to the latest version immediately without prompting."
    Write-Host "  -SkipYtDlpCheck  Skip checking PyPI for yt-dlp updates on startup."
    Write-Host "  -Tui             Launch in dev mode with the Turborepo split-pane TUI (pnpm dev)."
    Write-Host "  -Help            Show this help message."
    Write-Host ""
    exit 0
}

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location -LiteralPath $RepoRoot

$script:UseNpxPnpm = $false

function Write-Step {
    param([string]$Message)
    Write-Host ""
    Write-Host $Message -ForegroundColor Cyan
}

function Write-Ok {
    param([string]$Message)
    Write-Host "  [OK] $Message" -ForegroundColor Green
}

function Write-Info {
    param([string]$Message)
    Write-Host "  $Message" -ForegroundColor Gray
}

function Write-Warn {
    param([string]$Message)
    Write-Host "  [WARN] $Message" -ForegroundColor Yellow
}

function Write-Fail {
    param([string]$Message)
    Write-Host "  [ERROR] $Message" -ForegroundColor Red
}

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

    $extraDirs = @()
    if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
        $extraDirs += (Join-Path $env:USERPROFILE ".local\bin")
        $extraDirs += (Join-Path $env:USERPROFILE ".cargo\bin")
    }
    if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
        $extraDirs += (Join-Path $env:APPDATA "npm")
    }
    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        $extraDirs += (Join-Path $env:LOCALAPPDATA "pnpm")
    }
    if (-not [string]::IsNullOrWhiteSpace($env:ProgramFiles)) {
        $extraDirs += (Join-Path $env:ProgramFiles "nodejs")
    }

    foreach ($dir in $extraDirs) {
        if ((-not [string]::IsNullOrWhiteSpace($dir)) -and (Test-Path -LiteralPath $dir -PathType Container)) {
            $candidates.Add($dir)
        }
    }

    $seen = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)
    $finalParts = New-Object System.Collections.Generic.List[string]
    foreach ($part in $candidates) {
        $normalized = $part.TrimEnd("\")
        if ($seen.Add($normalized)) {
            $finalParts.Add($part)
        }
    }

    $env:PATH = ($finalParts -join ";")
}

function Invoke-Pnpm {
    param(
        [Parameter(Mandatory = $true)]
        [string[]]$Arguments
    )

    $global:LASTEXITCODE = 0
    if ($script:UseNpxPnpm) {
        & npx --yes pnpm@12.26.0 @Arguments
    } else {
        & pnpm @Arguments
    }
}

function Get-IPv4RangeRank {
    param([string]$Ip)
    if ($Ip -like "192.168.*") { return 1 }
    if ($Ip -like "10.*") { return 2 }
    if ($Ip -match '^172\.(1[6-9]|2[0-9]|3[0-1])\.') { return 3 }
    return 4
}

function Get-LocalLanIPv4 {
    $scored = New-Object System.Collections.Generic.List[object]

    try {
        $netIps = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop
        foreach ($item in $netIps) {
            $ip = $item.IPAddress
            if ([string]::IsNullOrWhiteSpace($ip)) { continue }
            if (($ip -like "127.*") -or ($ip -like "169.254.*") -or ($ip -eq "0.0.0.0")) { continue }

            $alias = ""
            if ($null -ne $item.InterfaceAlias) {
                $alias = [string]$item.InterfaceAlias
            }

            $isVirtual = ($alias -match 'vEthernet|WSL|Hyper-V|Docker|VirtualBox|VMware|Loopback|Tailscale|ZeroTier|WireGuard|NordLynx')
            $virtualPenalty = 0
            if ($isVirtual) {
                $virtualPenalty = 10
            }

            $statePenalty = 0
            if (($null -ne $item.AddressState) -and ([string]$item.AddressState -ne "Preferred")) {
                $statePenalty = 5
            }

            $score = $virtualPenalty + $statePenalty + (Get-IPv4RangeRank -Ip $ip)
            $scored.Add([PSCustomObject]@{
                Ip    = $ip
                Score = $score
            })
        }
    } catch {
        # Fallback below using System.Net.Dns
    }

    if ($scored.Count -eq 0) {
        try {
            $hostName = [System.Net.Dns]::GetHostName()
            $addresses = [System.Net.Dns]::GetHostAddresses($hostName)
            foreach ($addr in $addresses) {
                if ($addr.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) { continue }
                $ip = $addr.IPAddressToString
                if ([string]::IsNullOrWhiteSpace($ip)) { continue }
                if (($ip -like "127.*") -or ($ip -like "169.254.*") -or ($ip -eq "0.0.0.0")) { continue }

                $scored.Add([PSCustomObject]@{
                    Ip    = $ip
                    Score = (Get-IPv4RangeRank -Ip $ip)
                })
            }
        } catch {
            return $null
        }
    }

    if ($scored.Count -eq 0) {
        return $null
    }

    $best = $scored | Sort-Object -Property Score | Select-Object -First 1
    return $best.Ip
}

function Get-EnvFileValue {
    param(
        [string]$FilePath,
        [string]$Key
    )

    if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) {
        return $null
    }

    $found = $null
    foreach ($rawLine in (Get-Content -LiteralPath $FilePath -ErrorAction SilentlyContinue)) {
        $trimmed = $rawLine.Trim()
        if ([string]::IsNullOrWhiteSpace($trimmed) -or $trimmed.StartsWith("#")) {
            continue
        }
        if ($trimmed.StartsWith("export ")) {
            $trimmed = $trimmed.Substring(7).Trim()
        }
        $eqIdx = $trimmed.IndexOf("=")
        if ($eqIdx -le 0) {
            continue
        }
        $k = $trimmed.Substring(0, $eqIdx).Trim()
        if ($k -ne $Key) {
            continue
        }
        $val = $trimmed.Substring($eqIdx + 1).Trim()
        if (($val.Length -ge 2) -and (
            ($val.StartsWith('"') -and $val.EndsWith('"')) -or
            ($val.StartsWith("'") -and $val.EndsWith("'"))
        )) {
            $val = $val.Substring(1, $val.Length - 2)
        } else {
            $val = ($val -replace '\s+#.*$', '').Trim()
        }
        $found = $val
    }

    return $found
}

function Get-ConfiguredPort {
    param(
        [string]$Key,
        [int]$DefaultPort
    )

    $candidates = @(
        [Environment]::GetEnvironmentVariable($Key),
        (Get-EnvFileValue -FilePath (Join-Path $RepoRoot ".env.local") -Key $Key),
        (Get-EnvFileValue -FilePath (Join-Path $RepoRoot ".env") -Key $Key)
    )

    foreach ($raw in $candidates) {
        if ([string]::IsNullOrWhiteSpace($raw)) { continue }
        $trimmed = $raw.Trim()
        if ($trimmed -match '^\d+$') {
            $parsed = [int]$trimmed
            if (($parsed -ge 1) -and ($parsed -le 65535)) {
                return $parsed
            }
        }
    }

    return $DefaultPort
}

function Start-BrowserWatcher {
    param([string]$Url)

    $watcherScript = @"
`$target = '$Url'
`$deadline = (Get-Date).AddSeconds(60)
while ((Get-Date) -lt `$deadline) {
    try {
        `$response = Invoke-WebRequest -Uri `$target -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
        if (`$response.StatusCode -ge 200 -and `$response.StatusCode -lt 500) {
            Start-Process `$target
            break
        }
    } catch {
        if (`$null -ne `$_.Exception.Response) {
            Start-Process `$target
            break
        }
    }
    Start-Sleep -Seconds 1
}
"@

    try {
        $bytes = [System.Text.Encoding]::Unicode.GetBytes($watcherScript)
        $encoded = [Convert]::ToBase64String($bytes)
        Start-Process -FilePath "powershell" -WindowStyle Hidden -ArgumentList @(
            "-NoProfile",
            "-ExecutionPolicy", "Bypass",
            "-EncodedCommand", $encoded
        ) | Out-Null
    } catch {
        Write-Warn "Could not launch automatic browser opener; open $Url manually once started."
    }
}

Write-Host ""
Write-Host "==================================================" -ForegroundColor Cyan
Write-Host "  Personal YT Downloader - One-Click Setup & Launcher" -ForegroundColor Cyan
Write-Host "==================================================" -ForegroundColor Cyan

# Ensure common user tool directories are visible in PATH from the start
Refresh-SessionPath

# ------------------------------------------------------------------
# [1/5] Node.js & pnpm
# ------------------------------------------------------------------
Write-Step "[1/5] Checking Node.js & pnpm..."

if (-not (Test-CommandExists "node")) {
    Write-Info "Node.js not found. Attempting automatic installation via winget..."
    if (Test-CommandExists "winget") {
        $global:LASTEXITCODE = 0
        & winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
        Refresh-SessionPath
    } else {
        Write-Warn "winget is not available on this system."
    }
}

if (-not (Test-CommandExists "node")) {
    Write-Fail "Node.js is required but could not be installed automatically."
    Write-Info "Please install Node.js (LTS) from: https://nodejs.org/"
    Write-Info "After installing, close this window and run start.bat again."
    exit 1
}

$nodeVersion = (& node --version 2>$null)
Write-Ok "Node.js $nodeVersion"

if (-not (Test-CommandExists "pnpm")) {
    Write-Info "pnpm not found. Attempting to install pnpm@12.26.0 via npm..."
    if (Test-CommandExists "npm") {
        $global:LASTEXITCODE = 0
        & npm install -g pnpm@12.26.0
        Refresh-SessionPath
    }
}

if (Test-CommandExists "pnpm") {
    $global:LASTEXITCODE = 0
    $pnpmVersion = (& pnpm --version 2>$null)
    if ($LASTEXITCODE -eq 0 -and (-not [string]::IsNullOrWhiteSpace($pnpmVersion))) {
        Write-Ok "pnpm $pnpmVersion"
    } else {
        $script:UseNpxPnpm = $true
    }
} else {
    $script:UseNpxPnpm = $true
}

if ($script:UseNpxPnpm) {
    if (Test-CommandExists "npx") {
        Write-Warn "pnpm binary not available on PATH; using 'npx --yes pnpm@12.26.0' fallback."
    } else {
        Write-Fail "Neither pnpm nor npx is available. Please reinstall Node.js from https://nodejs.org/"
        exit 1
    }
}

# ------------------------------------------------------------------
# [2/5] uv (auto-manages Python 3.11+)
# ------------------------------------------------------------------
Write-Step "[2/5] Checking uv (Python runtime manager)..."

if (-not (Test-CommandExists "uv")) {
    Write-Info "uv not found. Installing standalone uv..."
    $global:LASTEXITCODE = 0
    & powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072; irm https://astral.sh/uv/install.ps1 | iex"
    Refresh-SessionPath
}

$uvOk = $false
$uvVersion = ""
if (Test-CommandExists "uv") {
    $global:LASTEXITCODE = 0
    $uvVersion = (& uv --version 2>$null)
    if ($LASTEXITCODE -eq 0 -and (-not [string]::IsNullOrWhiteSpace($uvVersion))) {
        $uvOk = $true
    }
}

if (-not $uvOk) {
    Write-Fail "uv could not be installed or verified."
    Write-Info "Please install uv manually from: https://docs.astral.sh/uv/getting-started/installation/"
    Write-Info "Then close this window and run start.bat again."
    exit 1
}

Write-Ok "$uvVersion"

# ------------------------------------------------------------------
# [3/5] Environment file (.env)
# ------------------------------------------------------------------
Write-Step "[3/5] Checking environment file (.env)..."

$envFile = Join-Path $RepoRoot ".env"
$envExample = Join-Path $RepoRoot ".env.example"

if (-not (Test-Path -LiteralPath $envFile)) {
    if (Test-Path -LiteralPath $envExample) {
        try {
            Copy-Item -LiteralPath $envExample -Destination $envFile -ErrorAction Stop
            Write-Ok "Created .env from .env.example."
        } catch {
            Write-Fail "Failed to copy .env.example to .env: $($_.Exception.Message)"
            exit 1
        }
    } else {
        Write-Warn ".env and .env.example were not found; continuing with default settings."
    }
} else {
    Write-Ok "Using existing .env."
}

# ------------------------------------------------------------------
# [4/5] Install dependencies
# ------------------------------------------------------------------
Write-Step "[4/5] Installing dependencies..."

Write-Info "Installing Node.js workspace dependencies (pnpm install)..."
Set-Location -LiteralPath $RepoRoot
Invoke-Pnpm @("install")
if ($LASTEXITCODE -ne 0) {
    Write-Fail "pnpm install failed with exit code $LASTEXITCODE."
    exit $LASTEXITCODE
}
Write-Ok "Frontend & workspace dependencies ready."

$apiDir = Join-Path $RepoRoot "apps\api"
if (-not (Test-Path -LiteralPath $apiDir -PathType Container)) {
    Write-Fail "Backend directory not found at: $apiDir"
    exit 1
}

Write-Info "Installing backend dependencies & Python runtime (uv sync in apps/api)..."
$uvSyncExit = 0
Push-Location -LiteralPath $apiDir
try {
    $global:LASTEXITCODE = 0
    & uv sync
    $uvSyncExit = $LASTEXITCODE
} finally {
    Pop-Location
}

if ($uvSyncExit -ne 0) {
    Write-Fail "uv sync failed with exit code $uvSyncExit."
    exit $uvSyncExit
}
Write-Ok "Backend dependencies ready."

$ytdlpCheckHelper = Join-Path $RepoRoot "scripts\check-ytdlp-update.mjs"
if ((-not $SkipYtDlpCheck) -and (Test-Path -LiteralPath $ytdlpCheckHelper -PathType Leaf)) {
    if ($UpdateYtDlp -or (-not $SetupOnly)) {
        $ytdlpArgs = @($ytdlpCheckHelper)
        if ($UpdateYtDlp) {
            $ytdlpArgs += "--update"
        }
        Set-Location -LiteralPath $RepoRoot
        $global:LASTEXITCODE = 0
        & node @ytdlpArgs
        if ($LASTEXITCODE -eq 130) {
            exit 0
        }
    }
}

if ($SetupOnly) {
    if ($Rebuild) {
        $buildHelper = Join-Path $RepoRoot "scripts\ensure-web-build.mjs"
        if (-not (Test-Path -LiteralPath $buildHelper -PathType Leaf)) {
            Write-Fail "Build helper script not found at: $buildHelper"
            exit 1
        }
        Write-Step "Building web production bundle..."
        Set-Location -LiteralPath $RepoRoot
        $global:LASTEXITCODE = 0
        & node $buildHelper --force
        if ($LASTEXITCODE -ne 0) {
            exit $LASTEXITCODE
        }
    }
    Write-Host ""
    Write-Host "==================================================" -ForegroundColor Green
    Write-Host "  Setup complete! All tools and dependencies are ready." -ForegroundColor Green
    Write-Host "  Run start.bat anytime to launch Personal YT Downloader." -ForegroundColor Green
    Write-Host "==================================================" -ForegroundColor Green
    Write-Host ""
    exit 0
}

# ------------------------------------------------------------------
# [5/5] Launch Personal YT Downloader
# ------------------------------------------------------------------
Write-Step "[5/5] Launching Personal YT Downloader..."

$lanIp = Get-LocalLanIPv4
$webPort = Get-ConfiguredPort -Key "WEB_PORT" -DefaultPort 3000
$apiPort = Get-ConfiguredPort -Key "API_PORT" -DefaultPort 8000

if ($Tui) {
    Write-Host ""
    Write-Host "==================================================" -ForegroundColor Green
    Write-Host "  Personal YT Downloader is starting..." -ForegroundColor Green
    Write-Host "--------------------------------------------------" -ForegroundColor DarkGray
    Write-Host "  On this PC:    http://localhost:${webPort}" -ForegroundColor White
    if (-not [string]::IsNullOrWhiteSpace($lanIp)) {
        Write-Host "  On your phone: http://${lanIp}:${webPort}  (same Wi-Fi)" -ForegroundColor White
    }
    Write-Host "  API Docs:      http://localhost:${apiPort}/docs" -ForegroundColor White
    Write-Host "--------------------------------------------------" -ForegroundColor DarkGray
    Write-Host "  Press Ctrl+C to stop." -ForegroundColor Yellow
    Write-Host "==================================================" -ForegroundColor Green
    Write-Host ""

    if (-not $NoBrowser) {
        Start-BrowserWatcher -Url "http://localhost:${webPort}"
    }

    Set-Location -LiteralPath $RepoRoot
    Invoke-Pnpm @("dev")
    exit $LASTEXITCODE
}

$launcherMode = "prod"
if ($Dev) {
    $launcherMode = "dev"
}

if ($launcherMode -eq "prod") {
    $buildHelper = Join-Path $RepoRoot "scripts\ensure-web-build.mjs"
    if (-not (Test-Path -LiteralPath $buildHelper -PathType Leaf)) {
        Write-Fail "Build helper script not found at: $buildHelper"
        exit 1
    }

    $buildArgs = @($buildHelper)
    if ($Rebuild) {
        $buildArgs += "--force"
    }

    Set-Location -LiteralPath $RepoRoot
    $global:LASTEXITCODE = 0
    & node @buildArgs
    if ($LASTEXITCODE -ne 0) {
        Write-Fail "Web production build failed with exit code $LASTEXITCODE."
        exit $LASTEXITCODE
    }
}

$launcherPath = Join-Path $RepoRoot "scripts\launcher.mjs"
if (-not (Test-Path -LiteralPath $launcherPath -PathType Leaf)) {
    Write-Fail "Launcher script not found at: $launcherPath"
    exit 1
}

$launcherArgs = @(
    $launcherPath,
    "--mode", $launcherMode,
    "--web-port", "$webPort",
    "--api-port", "$apiPort"
)
if (-not [string]::IsNullOrWhiteSpace($lanIp)) {
    $launcherArgs += @("--detected-lan-ip", $lanIp)
}
if ($NoBrowser) {
    $launcherArgs += "--no-browser"
}

Set-Location -LiteralPath $RepoRoot
$global:LASTEXITCODE = 0
& node @launcherArgs
exit $LASTEXITCODE
