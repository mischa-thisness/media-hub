<#
.SYNOPSIS
    Builds and packages MediaHub for Windows (server, web UI, icon, and native WebView2 MediaHub.exe).

.PARAMETER Arch
    Target Windows architecture: x64 or arm64 (auto-detected if omitted).

.PARAMETER SelfContained
    Bundle the .NET 8 desktop runtime inside the output directory so no separate .NET install is required.

.PARAMETER InstallDir
    Destination directory for the packaged Windows app (defaults to %LOCALAPPDATA%\Programs\MediaHub).

.PARAMETER SkipInstall
    Build into dist\windows\MediaHub inside the repo without installing to %LOCALAPPDATA%\Programs\MediaHub or creating Start Menu shortcuts.
#>
[CmdletBinding()]
param(
    [ValidateSet("x64", "arm64", "")]
    [string]$Arch = "",
    [switch]$SelfContained,
    [string]$InstallDir = "",
    [switch]$SkipInstall
)

$ErrorActionPreference = "Stop"

# $ErrorActionPreference does not react to a native command's exit code
# (and $PSNativeCommandUseErrorActionPreference needs pwsh 7.4+), so every
# npm/node/dotnet call goes through this helper. Without it a failed tsc or
# vite build would continue and install stale server/web output.
function Invoke-Native {
    param(
        [Parameter(Mandatory = $true)][string]$Description,
        [Parameter(Mandatory = $true)][scriptblock]$Command
    )
    $global:LASTEXITCODE = 0
    & $Command
    if ($LASTEXITCODE -ne 0) { throw "$Description failed with exit code $LASTEXITCODE" }
}

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
if ([string]::IsNullOrWhiteSpace($Arch)) {
    $Arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "x64" }
}
$Rid = "win-$Arch"

if ([string]::IsNullOrWhiteSpace($InstallDir)) {
    $InstallDir = if ($SkipInstall) {
        Join-Path $Root "dist\windows\MediaHub-$Arch"
    } else {
        Join-Path $env:LOCALAPPDATA "Programs\MediaHub"
    }
}

Write-Host "==> Checking toolchain (Node.js 22+ & .NET 8 SDK)..." -ForegroundColor Cyan
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) { throw "Node.js 22+ is required. Install via: winget install OpenJS.NodeJS" }
$nodeVer = (& node -v).Trim()
Write-Host "    Node: $nodeVer"
# The absolute node.exe recorded for MediaHub.exe and the MediaHubDaemon task: the logon supervisor never
# searches PATH, so it must be told which node to run (SEC-18).
$NodeExe = (Get-Command node -CommandType Application -ErrorAction SilentlyContinue |
    Where-Object { $_.Source -like "*\node.exe" } | Select-Object -First 1).Source
if ($NodeExe) {
    $NodeExe = (Resolve-Path $NodeExe).Path
    Write-Host "    node.exe: $NodeExe"
} else {
    Write-Warning "node on PATH is not a node.exe file (a shim?); MediaHub.exe will only find Node.js in Program Files\nodejs or %LOCALAPPDATA%\Programs\nodejs."
}

$dotnetCmd = Get-Command dotnet -ErrorAction SilentlyContinue
if (-not $dotnetCmd) { throw ".NET 8 SDK is required. Install via: winget install Microsoft.DotNet.SDK.8" }
$dotnetVer = (& dotnet --version).Trim()
Write-Host "    .NET SDK: $dotnetVer"

Write-Host "==> Building MediaHub server..." -ForegroundColor Cyan
Push-Location (Join-Path $Root "server")
try {
    Invoke-Native "server npm ci" { npm ci --no-audit --no-fund }
    Invoke-Native "server build (npm run build)" { npm run build }
} finally {
    Pop-Location
}

Write-Host "==> Building MediaHub web UI..." -ForegroundColor Cyan
Push-Location (Join-Path $Root "web")
try {
    Invoke-Native "web UI npm ci" { npm ci --no-audit --no-fund }
    Invoke-Native "web UI build (npm run build)" { npm run build }
} finally {
    Pop-Location
}

Write-Host "==> Generating native multi-resolution Windows icon (MediaHub.ico)..." -ForegroundColor Cyan
$IconPath = Join-Path $Root "windows\MediaHubApp\MediaHub.ico"
Invoke-Native "icon generation (make-icon.mjs)" { node (Join-Path $Root "scripts\make-icon.mjs") $IconPath }

Write-Host "==> Stopping any running MediaHub daemon & UI instances..." -ForegroundColor Cyan
if (-not $SkipInstall) {
    $existingTask = Get-ScheduledTask -TaskName "MediaHubDaemon" -ErrorAction SilentlyContinue
    if ($existingTask) {
        Stop-ScheduledTask -TaskName "MediaHubDaemon" -ErrorAction SilentlyContinue
    }
    $installedEntry = Join-Path $InstallDir "server\dist\index.js"
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($installedEntry, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}
Get-Process -Name "MediaHub" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 400

Write-Host "==> Publishing native Windows desktop shell ($Rid)..." -ForegroundColor Cyan
$Csproj = Join-Path $Root "windows\MediaHubApp\MediaHubApp.csproj"
$StageDir = Join-Path $Root "dist\windows\stage-$Arch"
if (Test-Path $StageDir) { Remove-Item -Recurse -Force $StageDir }

$pubArgs = @(
    "publish", $Csproj,
    "-c", "Release",
    "-r", $Rid,
    "-o", $StageDir
)
if ($SelfContained) {
    $pubArgs += @("--self-contained", "true", "-p:IncludeNativeLibrariesForSelfExtract=true")
} else {
    $pubArgs += @("--no-self-contained")
}
Invoke-Native "dotnet publish" { & dotnet @pubArgs }

Write-Host "==> Staging server & web assets alongside MediaHub.exe..." -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
Copy-Item -Path (Join-Path $StageDir "*") -Destination $InstallDir -Recurse -Force

$DestServer = Join-Path $InstallDir "server"
$DestWebDist = Join-Path $InstallDir "web\dist"
New-Item -ItemType Directory -Force -Path (Join-Path $DestServer "dist") | Out-Null
New-Item -ItemType Directory -Force -Path $DestWebDist | Out-Null

Copy-Item -Path (Join-Path $Root "server\dist\*") -Destination (Join-Path $DestServer "dist") -Recurse -Force
Copy-Item -Path (Join-Path $Root "server\package.json") -Destination $DestServer -Force
if (Test-Path (Join-Path $Root "server\package-lock.json")) {
    Copy-Item -Path (Join-Path $Root "server\package-lock.json") -Destination $DestServer -Force
}
Copy-Item -Path (Join-Path $Root "web\dist\*") -Destination $DestWebDist -Recurse -Force

Write-Host "==> Installing production server dependencies in $DestServer..." -ForegroundColor Cyan
Push-Location $DestServer
try {
    # Lockfile-exact only: no silent fallback to npm install, which could pull versions nobody reviewed.
    Invoke-Native "production npm ci" { npm ci --omit=dev --no-audit --no-fund }
} finally {
    Pop-Location
}

$NodePathFile = Join-Path $InstallDir "node-path.txt"
if ($NodeExe) {
    Set-Content -Path $NodePathFile -Value $NodeExe -Encoding ASCII
    Write-Host "    Recorded $NodeExe in $NodePathFile"
} elseif (Test-Path $NodePathFile) {
    Remove-Item -Force $NodePathFile
}

if (-not $SkipInstall) {
    Write-Host "==> Creating Start Menu shortcut..." -ForegroundColor Cyan
    try {
        $StartMenu = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
        $ShortcutPath = Join-Path $StartMenu "MediaHub.lnk"
        $WshShell = New-Object -ComObject WScript.Shell
        $Shortcut = $WshShell.CreateShortcut($ShortcutPath)
        $Shortcut.TargetPath = Join-Path $InstallDir "MediaHub.exe"
        $Shortcut.WorkingDirectory = $InstallDir
        $Shortcut.IconLocation = (Join-Path $InstallDir "MediaHub.exe") + ",0"
        $Shortcut.Description = "MediaHub - Unified Media Discovery, Download & Playback Hub"
        $Shortcut.Save()
    } catch {
        Write-Warning "Could not create Start Menu shortcut: $_"
    }

    # Restart background Scheduled Task if the user registered MediaHubDaemon (and migrate legacy visible node.exe tasks)
    $task = Get-ScheduledTask -TaskName "MediaHubDaemon" -ErrorAction SilentlyContinue
    if ($task) {
        $mediaHubExe = Join-Path $InstallDir "MediaHub.exe"
        $desiredArgs = "--daemon --server-dir `"$DestServer`""
        if ($NodeExe) { $desiredArgs += " --node `"$NodeExe`"" }
        $currentAction = $task.Actions | Select-Object -First 1
        $needsUpgrade = (-not $currentAction) -or
            ($currentAction.Execute -ne $mediaHubExe) -or
            ($currentAction.Arguments -ne $desiredArgs) -or
            (-not $task.Settings.Hidden)
        if ($needsUpgrade) {
            Write-Host "==> Upgrading MediaHubDaemon task to silent windowless launcher..." -ForegroundColor Cyan
            $newAction = New-ScheduledTaskAction -Execute $mediaHubExe -Argument $desiredArgs -WorkingDirectory $DestServer
            $task.Settings.Hidden = $true
            Set-ScheduledTask -TaskName "MediaHubDaemon" -Action $newAction -Settings $task.Settings | Out-Null
        }
        Write-Host "==> Starting MediaHubDaemon scheduled task (hidden)..." -ForegroundColor Cyan
        Start-ScheduledTask -TaskName "MediaHubDaemon" -ErrorAction SilentlyContinue
    } else {
        # This script only updates an existing task; registering one is setup-windows.ps1's job (COR-38).
        Write-Host "    No MediaHubDaemon logon task yet. To keep the server running at logon, run:" -ForegroundColor Yellow
        Write-Host "    .\scripts\setup-windows.ps1 -RegisterDaemon" -ForegroundColor Yellow
    }
}

Write-Host ""
Write-Host "==> Done! Built native Windows MediaHub at:" -ForegroundColor Green
Write-Host "    $(Join-Path $InstallDir 'MediaHub.exe')" -ForegroundColor White
