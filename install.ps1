# ABKit installer for Windows
# Usage: irm https://stencil.so/abkit.ps1 | iex
#        & ([scriptblock]::Create((irm https://stencil.so/abkit.ps1))) -Version v0.2.8
#        & ([scriptblock]::Create((irm https://stencil.so/abkit.ps1))) -Uninstall
#
# -Version installs that release (v<version>) instead of the newest stable
# one; -Uninstall removes the engine and its versions, unless Tern manages it.
#
# Installs the engine where omp and Tern look for it, in the layout omp keeps:
# the release unpacks as %USERPROFILE%\.o2\lib\abkit-versions\<version>, and
# the junction %USERPROFILE%\.o2\lib\abkit is pointed at it, so a running host
# keeps its own version's files. omp then updates it to newer releases. Older
# versions nothing runs from are deleted. An engine Tern manages is left to
# Tern. A plain engine folder there (a local build, a release unpacked by hand)
# is replaced once nothing runs from it.
#
# Releases come from the build service ($env:ABKIT_BUILD_URL, default
# https://build.stencil.so) and are checked against its sha256 before install.
# The installer then starts the host once, so an engine that cannot run here
# is never installed.

param(
    [string]$Version,
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
# Windows PowerShell 5.1 downloads crawl while it draws a progress bar.
$ProgressPreference = "SilentlyContinue"

if ($PSVersionTable.PSVersion -lt [version]"5.1") {
    throw "Windows PowerShell 5.1 or newer is required (found $($PSVersionTable.PSVersion)). Install PowerShell 7 from https://aka.ms/powershell and re-run the installer."
}
# The build service requires TLS 1.2, which Windows PowerShell 5.1 does not always offer by default.
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$BuildUrl = if ($env:ABKIT_BUILD_URL) { $env:ABKIT_BUILD_URL.TrimEnd("/") } else { "https://build.stencil.so" }
$LibDir = Join-Path $env:USERPROFILE ".o2\lib"
$EngineDir = Join-Path $LibDir "abkit"
$VersionsDir = Join-Path $LibDir "abkit-versions"

# PROCESSOR_ARCHITEW6432 holds the OS architecture when 32-bit PowerShell runs
# on 64-bit Windows.
$RawArchitecture = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$Target = switch ($RawArchitecture) {
    "AMD64" { "windows-x86_64" }
    "ARM64" { "windows-arm64" }
    default { throw "Unsupported Windows architecture: $RawArchitecture" }
}

# The junction or folder at $Path, or $null when nothing is there.
function Get-Entry {
    param([string]$Path)
    return Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
}

# Where junction $Item points, or $null when it is a plain folder. Windows
# PowerShell 5.1 lists a link's targets, PowerShell 7 names its one.
function Get-LinkTarget {
    param($Item)
    if (-not $Item -or -not $Item.LinkType) {
        return $null
    }
    return [System.IO.Path]::GetFullPath(@($Item.Target)[0])
}

# Name of the app that manages the engine (Tern): the `name`, else the
# `manager`, of the manager.json two folders above the engine's real path, as
# omp judges it. $null when none does.
function Get-EngineManager {
    $item = Get-Entry $EngineDir
    if (-not $item) {
        return $null
    }
    $real = Get-LinkTarget $item
    if (-not $real) {
        $real = $item.FullName
    }
    $manifest = Join-Path (Split-Path -Parent (Split-Path -Parent $real)) "manager.json"
    try {
        $json = Get-Content -Raw -LiteralPath $manifest -ErrorAction Stop | ConvertFrom-Json
    } catch {
        return $null
    }
    if ($json.name) {
        return "$($json.name)"
    }
    if ($json.manager) {
        return "$($json.manager)"
    }
    return $null
}

# Ids of the processes whose executables are in folder $Dir: hosts and their
# helpers.
function Get-ProcessesIn {
    param([string]$Dir)
    $prefix = [System.IO.Path]::GetFullPath($Dir).TrimEnd("\") + "\"
    return @(Get-CimInstance Win32_Process |
        Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase) } |
        ForEach-Object { $_.ProcessId })
}

# Fail when the plain engine folder is in use: its hosts find their helpers
# through its path, so it cannot be replaced or removed under them.
function Assert-FolderIdle {
    $item = Get-Entry $EngineDir
    if (-not $item -or $item.LinkType) {
        return
    }
    $running = Get-ProcessesIn $EngineDir
    if ($running.Count -gt 0) {
        throw "$EngineDir is in use (process $($running -join ', ')); close what runs ABKit (omp, Tern) and re-run the installer"
    }
}

# Move folder $Path aside and delete it, so it goes whole or not at all.
# Returns whether it went: Windows refuses to move a folder a process runs
# from.
function Remove-Folder {
    param([string]$Path)
    $gone = Join-Path (Split-Path -Parent $Path) ".$(Split-Path -Leaf $Path)-$PID-gone"
    try {
        Move-Item -LiteralPath $Path -Destination $gone
    } catch {
        return $false
    }
    Remove-Item -Recurse -Force -LiteralPath $gone -ErrorAction SilentlyContinue
    return $true
}

# Start host $Exe and send it a hello frame (a 4-byte little-endian length,
# then JSON); throws with its output unless it answers with its welcome.
function Assert-HostStarts {
    param([string]$Exe)
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $Exe
    $info.UseShellExecute = $false
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $process = [System.Diagnostics.Process]::Start($info)
    $errors = $process.StandardError.ReadToEndAsync()
    $hello = [System.Text.Encoding]::UTF8.GetBytes('{"hello":{}}')
    [byte[]]$frame = [System.BitConverter]::GetBytes([int32]$hello.Length) + $hello
    try {
        $process.StandardInput.BaseStream.Write($frame, 0, $frame.Length)
        $process.StandardInput.Close()
    } catch {
        # A host that cannot start is gone before it reads: its output says why.
    }
    $output = $process.StandardOutput.ReadToEnd()
    $process.WaitForExit()
    if ($process.ExitCode -ne 0 -or $output -notmatch '"welcome"') {
        $details = ($output + $errors.Result) -replace "`0", ""
        throw "ABKit cannot start here (exit code $($process.ExitCode)):`n$details"
    }
}

# Point the junction $EngineDir at version folder $Dir. A junction cannot be
# renamed over another, so the old one is removed first (restored on failure).
# A plain folder there is moved aside, and deleted once the junction is in
# (restored on failure).
function Set-EngineLink {
    param([string]$Dir)
    $item = Get-Entry $EngineDir
    $oldTarget = $null
    $retired = $null
    if ($item -and $item.LinkType) {
        $oldTarget = Get-LinkTarget $item
        # Removes the junction only, never what it points to.
        [System.IO.Directory]::Delete($EngineDir)
    } elseif ($item) {
        $retired = Join-Path $LibDir ".abkit-$PID-retired"
        try {
            Move-Item -LiteralPath $EngineDir -Destination $retired
        } catch {
            throw "$EngineDir is in use; close what runs ABKit (omp, Tern) and re-run the installer"
        }
    }
    try {
        New-Item -ItemType Junction -Path $EngineDir -Target $Dir | Out-Null
    } catch {
        if ($oldTarget) {
            New-Item -ItemType Junction -Path $EngineDir -Target $oldTarget -ErrorAction SilentlyContinue | Out-Null
        }
        if ($retired) {
            Move-Item -LiteralPath $retired -Destination $EngineDir -ErrorAction SilentlyContinue
        }
        throw
    }
    if ($retired) {
        Remove-Item -Recurse -Force -LiteralPath $retired -ErrorAction SilentlyContinue
    }
}

# Delete the version folders other than $Keep that nothing runs from.
# Dot-named entries are omp's downloads in progress, or their leftovers, which
# omp clears itself.
function Remove-OldVersions {
    param([string]$Keep)
    Get-ChildItem -LiteralPath $VersionsDir -Directory -Force -ErrorAction SilentlyContinue |
        Where-Object { -not $_.Name.StartsWith(".") -and $_.FullName -ne $Keep } |
        ForEach-Object {
            if ((Get-ProcessesIn $_.FullName).Count -eq 0) {
                $null = Remove-Folder $_.FullName
            }
        }
}

function Install-Engine {
    $manager = Get-EngineManager
    if ($manager) {
        if ($Version) {
            throw "ABKit in $EngineDir is managed by $manager, which installs its releases itself"
        }
        Write-Host "ABKit in $EngineDir is managed by $manager, which keeps it up to date"
        return
    }
    Assert-FolderIdle

    if ($Version) {
        if ($Version -notmatch '^v?(\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?)$') {
            throw "Not a release tag: $Version"
        }
        Write-Host "Fetching ABKit $($Matches[1])..."
        $apiUrl = "$BuildUrl/api/products/abkit/versions/$($Matches[1])/$Target"
    } else {
        Write-Host "Fetching the latest release..."
        $apiUrl = "$BuildUrl/api/products/abkit/latest/${Target}?channel=stable"
    }
    try {
        $answer = Invoke-RestMethod -Uri $apiUrl -TimeoutSec 60
    } catch {
        throw "Failed to find an ABKit build for $Target at ${apiUrl}: $_"
    }
    # The version names a folder and the file name a file, so both must be plain.
    $release = "$($answer.build.version)"
    $fileName = "$($answer.file.name)"
    $expectedSha256 = "$($answer.file.sha256)".ToLowerInvariant()
    $downloadUrl = $answer.download
    if ($release -notmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$' -or $fileName -notmatch '^[0-9A-Za-z._-]+\.zip$' -or
        -not $downloadUrl -or $expectedSha256 -notmatch '^[0-9a-f]{64}$') {
        throw "Unexpected answer from $apiUrl"
    }

    $versionDir = Join-Path $VersionsDir $release
    $hostExe = Join-Path $versionDir "ABHost.exe"
    if ((Test-Path -LiteralPath $hostExe -PathType Leaf) -and (Get-LinkTarget (Get-Entry $EngineDir)) -eq $versionDir) {
        Remove-OldVersions $versionDir
        Write-Host "ABKit $release is already installed in $EngineDir"
        return
    }

    # A version folder with its host is complete: it is moved into place
    # whole. One without (a partial copy) is replaced.
    if (-not (Test-Path -LiteralPath $hostExe -PathType Leaf)) {
        New-Item -ItemType Directory -Force -Path $VersionsDir | Out-Null
        $staging = Join-Path $LibDir ".abkit-$PID-download"
        Remove-Item -Recurse -Force -LiteralPath $staging -ErrorAction SilentlyContinue
        New-Item -ItemType Directory -Path $staging | Out-Null
        try {
            $archive = Join-Path $staging $fileName
            Write-Host "Downloading $fileName..."
            Invoke-WebRequest -UseBasicParsing -Uri $downloadUrl -OutFile $archive -TimeoutSec 1800
            $actualSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $archive).Hash.ToLowerInvariant()
            if ($actualSha256 -ne $expectedSha256) {
                throw "Checksum mismatch for ${fileName}: expected $expectedSha256, got $actualSha256"
            }
            Add-Type -AssemblyName System.IO.Compression.FileSystem
            [System.IO.Compression.ZipFile]::ExtractToDirectory($archive, $staging)
            Remove-Item -Force -LiteralPath $archive
            $unpacked = Join-Path $staging "abkit"
            $unpackedExe = Join-Path $unpacked "ABHost.exe"
            if (-not (Test-Path -LiteralPath $unpackedExe -PathType Leaf)) {
                throw "$fileName holds no abkit\ABHost.exe"
            }
            Assert-HostStarts $unpackedExe
            [System.IO.File]::WriteAllText((Join-Path $unpacked "VERSION"), "$release`n")
            if (Test-Path -LiteralPath $versionDir) {
                Remove-Item -Recurse -Force -LiteralPath $versionDir
            }
            Move-Item -LiteralPath $unpacked -Destination $versionDir
        } finally {
            Remove-Item -Recurse -Force -LiteralPath $staging -ErrorAction SilentlyContinue
        }
    }
    Set-EngineLink $versionDir
    Remove-OldVersions $versionDir

    Write-Host ""
    Write-Host "[OK] Installed ABKit $release to $EngineDir" -ForegroundColor Green
    Write-Host "omp's browser and Tern use it from there, and omp updates it to newer releases."
    Write-Host "Other agents can run it as an MCP server: $(Join-Path $EngineDir 'ABHost.exe') --mcp"
}

# Remove the engine junction (or plain folder) and every version nothing runs
# from. omp's install lock goes with the last version.
function Uninstall-Engine {
    $manager = Get-EngineManager
    if ($manager) {
        throw "ABKit in $EngineDir is managed by $manager; stop $manager managing it to remove it"
    }
    Assert-FolderIdle

    $removed = $false
    $item = Get-Entry $EngineDir
    if ($item -and $item.LinkType) {
        Write-Host "Removing $EngineDir"
        [System.IO.Directory]::Delete($EngineDir)
        $removed = $true
    } elseif ($item) {
        Write-Host "Removing $EngineDir"
        if (-not (Remove-Folder $EngineDir)) {
            throw "$EngineDir is in use; close what runs ABKit (omp, Tern) and re-run the uninstall"
        }
        $removed = $true
    }
    $kept = $false
    Get-ChildItem -LiteralPath $VersionsDir -Directory -Force -ErrorAction SilentlyContinue | ForEach-Object {
        $running = Get-ProcessesIn $_.FullName
        if ($running.Count -gt 0 -or -not (Remove-Folder $_.FullName)) {
            $holders = if ($running.Count -gt 0) { "process $($running -join ', ') runs from it" } else { "it is in use" }
            Write-Host "Kept $($_.FullName): $holders"
            $kept = $true
            return
        }
        Write-Host "Removed $($_.FullName)"
        $removed = $true
    }
    if (-not $kept) {
        try {
            # Fails while anything is left in it.
            [System.IO.Directory]::Delete($VersionsDir)
        } catch {
        }
        Remove-Item -Force -LiteralPath (Join-Path $LibDir "abkit.install.lock") -ErrorAction SilentlyContinue
    }

    if (-not $removed) {
        Write-Host "No ABKit install found in $EngineDir"
        return
    }
    Write-Host ""
    Write-Host "[OK] Uninstalled ABKit" -ForegroundColor Green
    if ($kept) {
        Write-Host "Re-run with -Uninstall once nothing runs from the versions kept."
    }
    Write-Host "omp downloads it again when its browser needs it; turn its browser.webkit setting off (or set PI_BROWSER_WEBKIT=0) to stop that."
}

if ($Uninstall) {
    if ($Version) {
        throw "-Uninstall does not combine with -Version"
    }
    Uninstall-Engine
} else {
    Install-Engine
}
