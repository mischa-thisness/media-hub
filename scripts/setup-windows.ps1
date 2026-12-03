<#
.SYNOPSIS
    First-time Windows environment setup for MediaHub: creates media directories,
    initializes %LOCALAPPDATA%\MediaHub\secrets.json, optionally installs dependencies via winget,
    and optionally registers the silent logon Scheduled Task (MediaHubDaemon).

.PARAMETER InstallDeps
    Install recommended prerequisites via winget (Node.js, .NET 8 SDK, mpv.net, FFmpeg, Transmission).
    The package list is printed first and winget shows each license/source agreement and asks before
    accepting it.

.PARAMETER AcceptAgreements
    With -InstallDeps: run winget unattended, accepting the source and package agreements of the listed
    packages on your behalf (the old behaviour). Only use it once you have read those agreements.

.PARAMETER RegisterDaemon
    Register a Windows logon Scheduled Task named MediaHubDaemon to keep the local server running at 127.0.0.1:3100.

.PARAMETER ServerDir
    Path to the MediaHub server directory (defaults to %LOCALAPPDATA%\Programs\MediaHub\server if installed, otherwise repo server\).
#>
[CmdletBinding()]
param(
    [switch]$InstallDeps,
    [switch]$AcceptAgreements,
    [switch]$RegisterDaemon,
    [string]$ServerDir = ""
)

$ErrorActionPreference = "Stop"

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$DataDir = Join-Path $env:LOCALAPPDATA "MediaHub"
$MediaRoot = Join-Path $env:USERPROFILE "Media"
$DownloadsTor = Join-Path $env:USERPROFILE "Downloads\tor"

Write-Host "==> Creating MediaHub data & library folders..." -ForegroundColor Cyan
$dirs = @(
    $DataDir,
    (Join-Path $MediaRoot "Movies"),
    (Join-Path $MediaRoot "TV"),
    (Join-Path $MediaRoot "Music"),
    (Join-Path $MediaRoot "Audiobooks"),
    (Join-Path $MediaRoot "Books"),
    (Join-Path $MediaRoot "Games"),
    (Join-Path $DownloadsTor "incom"),
    (Join-Path $DownloadsTor "comp")
)
foreach ($d in $dirs) {
    New-Item -ItemType Directory -Force -Path $d | Out-Null
}
Write-Host "    Data dir:  $DataDir"
Write-Host "    Media dir: $MediaRoot"

$SecretsFile = Join-Path $DataDir "secrets.json"
if (-not (Test-Path $SecretsFile)) {
    $template = @{
        tmdbApiKey = ""
        prowlarrApiKey = ""
        transmissionRpcUrl = "http://127.0.0.1:9091/transmission/rpc"
    } | ConvertTo-Json -Depth 2
    # UTF-8 without a BOM: Windows PowerShell 5.1's "Set-Content -Encoding UTF8" writes one (COR-13).
    [System.IO.File]::WriteAllText($SecretsFile, $template + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding $false))
    Write-Host "==> Created $SecretsFile (add your free TMDB API key before launching)." -ForegroundColor Yellow
} else {
    Write-Host "    Existing secrets.json preserved at $SecretsFile"
}

if ($InstallDeps) {
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if (-not $winget) {
        Write-Warning "winget is not available. Please install Node.js 22+, .NET 8 SDK, mpv.net (or mpv), FFmpeg, and Transmission manually."
    } else {
        $packages = @(
            @{ Id = "OpenJS.NodeJS"; Name = "Node.js 22+" },
            @{ Id = "Microsoft.DotNet.SDK.8"; Name = ".NET 8 SDK" },
            @{ Id = "stax76.mpv.net"; Name = "mpv.net (Hardware-accelerated player with IPC)" },
            @{ Id = "Gyan.FFmpeg"; Name = "FFmpeg / FFprobe" },
            @{ Id = "Transmission.Transmission"; Name = "Transmission BitTorrent" }
        )
        Write-Host "==> winget will install these packages:" -ForegroundColor Cyan
        foreach ($pkg in $packages) { Write-Host "    $($pkg.Id)  ($($pkg.Name))" }
        if ($AcceptAgreements) {
            Write-Host "    -AcceptAgreements: accepting the winget source agreement and each package's license unattended." -ForegroundColor Yellow
        } else {
            Write-Host "    winget shows each source/package agreement and asks before accepting it (use -AcceptAgreements to skip the prompts)."
        }
        foreach ($pkg in $packages) {
            Write-Host "==> Installing $($pkg.Name) ($($pkg.Id))..." -ForegroundColor Cyan
            $wingetArgs = @("install", "--id", $pkg.Id, "-e")
            if ($AcceptAgreements) {
                $wingetArgs += @("--accept-source-agreements", "--accept-package-agreements", "--silent")
            }
            & winget @wingetArgs
            if ($LASTEXITCODE -ne 0) {
                Write-Warning "winget install $($pkg.Id) exited with code $LASTEXITCODE (it may already be installed or was declined)."
            }
        }
    }
}

if ($RegisterDaemon) {
    # Record the absolute node.exe in the task itself: the logon supervisor never searches PATH (SEC-18).
    $nodeExe = (Get-Command node -CommandType Application -ErrorAction Stop |
        Where-Object { $_.Source -like "*\node.exe" } | Select-Object -First 1).Source
    if (-not $nodeExe) {
        throw "node on PATH is not a node.exe file. Install Node.js 22+ (winget install OpenJS.NodeJS) and try again."
    }
    $nodeExe = (Resolve-Path $nodeExe).Path
    if (-not [System.IO.Path]::IsPathRooted($ServerDir) -and -not [string]::IsNullOrWhiteSpace($ServerDir)) {
        $ServerDir = (Resolve-Path $ServerDir).Path
    }
    if ([string]::IsNullOrWhiteSpace($ServerDir)) {
        $installedServer = Join-Path $env:LOCALAPPDATA "Programs\MediaHub\server"
        $ServerDir = if (Test-Path (Join-Path $installedServer "dist\index.js")) {
            $installedServer
        } else {
            Join-Path $Root "server"
        }
    }
    $entry = Join-Path $ServerDir "dist\index.js"
    if (-not (Test-Path $entry)) {
        throw "Could not find $entry. Run scripts\build-windows.ps1 first, then run setup-windows.ps1 -RegisterDaemon again."
    }

    $exeCandidates = @(
        (Join-Path (Split-Path $ServerDir -Parent) "MediaHub.exe"),
        (Join-Path $env:LOCALAPPDATA "Programs\MediaHub\MediaHub.exe")
    )
    $mediaHubExe = $exeCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $mediaHubExe) {
        throw "Could not find MediaHub.exe. Run scripts\build-windows.ps1 first so MediaHubDaemon can launch silently without a console window, then run setup-windows.ps1 -RegisterDaemon again."
    }

    Write-Host "==> Registering silent logon Scheduled Task 'MediaHubDaemon'..." -ForegroundColor Cyan
    Stop-ScheduledTask -TaskName "MediaHubDaemon" -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($entry, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Milliseconds 300

    Set-Content -Path (Join-Path (Split-Path $mediaHubExe -Parent) "node-path.txt") -Value $nodeExe -Encoding ASCII
    $action = New-ScheduledTaskAction -Execute $mediaHubExe -Argument "--daemon --server-dir `"$ServerDir`" --node `"$nodeExe`"" -WorkingDirectory $ServerDir
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $settings = New-ScheduledTaskSettingsSet `
        -Hidden `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -RestartCount 3 `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -ExecutionTimeLimit ([TimeSpan]::Zero)
    $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

    Register-ScheduledTask -TaskName "MediaHubDaemon" -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
    Start-ScheduledTask -TaskName "MediaHubDaemon"
    Write-Host "    MediaHubDaemon registered and started silently on http://127.0.0.1:3100" -ForegroundColor Green
    Write-Host "    Logs: $(Join-Path $DataDir 'logs\daemon.log')"
}

Write-Host ""
Write-Host "==> Windows setup complete!" -ForegroundColor Green
Write-Host "    Next: Add your TMDB API key to $SecretsFile, then run: .\scripts\build-windows.ps1"
if (-not $RegisterDaemon) {
    Write-Host "    After the build, run .\scripts\setup-windows.ps1 -RegisterDaemon to start the server at logon."
}
