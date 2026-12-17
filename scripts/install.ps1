# Install the Tabularis desktop app on Windows from the latest stable GitHub release.
#
#   irm https://raw.githubusercontent.com/TabularisDB/tabularis/main/scripts/install.ps1 | iex
#
# Downloads the x64 setup.exe, checks it against the SHA-256 digest that GitHub
# lists for the release asset, and runs it silently. The installer puts
# Tabularis in your user profile, so no administrator rights are needed.
#
# Everything runs inside one script block: an error stops the install without
# closing the PowerShell window it was pasted into, and nothing is left behind
# in the caller's session.

& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'

    $repo = 'TabularisDB/tabularis'
    $releaseApi = "https://api.github.com/repos/$repo/releases/latest"
    $releasesPage = "https://github.com/$repo/releases/latest"

    # The machine's architecture. A 32-bit PowerShell on 64-bit Windows reports x86
    # in PROCESSOR_ARCHITECTURE and the real one in PROCESSOR_ARCHITEW6432.
    function Get-WindowsArchitecture {
        if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    }

    function Assert-WindowsX64 {
        if ($env:OS -ne 'Windows_NT') {
            throw 'This script installs Tabularis on Windows. On macOS and Linux, run: curl -fsSL https://raw.githubusercontent.com/TabularisDB/tabularis/main/scripts/install.sh | sh'
        }
        $arch = Get-WindowsArchitecture
        if ($arch -ne 'AMD64') {
            throw "There is no Tabularis build for Windows on $arch; the releases have x64 installers only. See $releasesPage"
        }
    }

    # Windows PowerShell 5.1 may not offer TLS 1.2 by default. Runs $Action with
    # TLS 1.2 added, unless the session leaves the choice to the OS
    # (SystemDefault, 0), and puts the caller's setting back afterwards.
    function Invoke-WithTls12([scriptblock]$Action) {
        $callerProtocol = [Net.ServicePointManager]::SecurityProtocol
        if ([int]$callerProtocol -ne 0) {
            [Net.ServicePointManager]::SecurityProtocol = $callerProtocol -bor [Net.SecurityProtocolType]::Tls12
        }
        try {
            & $Action
        } finally {
            [Net.ServicePointManager]::SecurityProtocol = $callerProtocol
        }
    }

    function Get-LatestRelease {
        try {
            Invoke-RestMethod -Uri $releaseApi -Headers @{ Accept = 'application/vnd.github+json' } -UseBasicParsing
        } catch {
            throw "Couldn't read the latest release from ${releaseApi}: $($_.Exception.Message)"
        }
    }

    # The NSIS installer, not the WinGet variant (tabularis_<version>_winget_x64-setup.exe).
    function Find-SetupAsset($Release) {
        $asset = $Release.assets | Where-Object { $_.name -match '^tabularis_[^_]+_x64-setup\.exe$' } | Select-Object -First 1
        if (-not $asset) {
            throw "Release $($Release.tag_name) has no x64 setup.exe. See $releasesPage"
        }
        $asset
    }

    # The SHA-256 GitHub lists for the asset, or an error if there is none.
    function Get-ExpectedSha256($Asset) {
        if ($Asset.digest -notmatch '^sha256:([0-9a-f]{64})$') {
            throw "GitHub lists no SHA-256 digest for $($Asset.name), so it can't be checked. Nothing was installed."
        }
        $Matches[1]
    }

    # Only downloads from this repository's releases.
    function Assert-DownloadUrl($Asset) {
        if (-not $Asset.browser_download_url.StartsWith("https://github.com/$repo/releases/download/")) {
            throw "Unexpected download URL for $($Asset.name): $($Asset.browser_download_url)"
        }
    }

    function Assert-Sha256($Path, $Name, $Expected) {
        $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant()
        if ($actual -ne $Expected) {
            throw "$Name doesn't match the digest GitHub lists for it (expected $Expected, got $actual). Nothing was installed."
        }
        Write-Host "Checked SHA-256 of $Name"
    }

    function Invoke-SilentInstaller($Path) {
        $process = Start-Process -FilePath $Path -ArgumentList '/S' -Wait -PassThru
        if ($process.ExitCode -ne 0) {
            throw "The installer exited with code $($process.ExitCode)."
        }
    }

    function New-TempFolder {
        $path = Join-Path ([IO.Path]::GetTempPath()) ('tabularis-install-' + [Guid]::NewGuid())
        New-Item -ItemType Directory -Path $path | Out-Null
        $path
    }

    # Downloads the asset into $Folder and returns the file's path.
    function Save-Asset($Asset, $Folder) {
        $path = Join-Path $Folder $Asset.name
        Write-Host "Downloading $($Asset.name)"
        Invoke-WebRequest -Uri $Asset.browser_download_url -OutFile $path -UseBasicParsing
        $path
    }

    # Downloads the setup.exe into a new temp folder, checks it, runs it, and
    # removes the folder whatever happens.
    function Install-SetupAsset($Asset, $Expected, $Version) {
        $tmp = New-TempFolder
        try {
            $installer = Save-Asset $Asset $tmp
            Assert-Sha256 $installer $Asset.name $Expected
            Write-Host "Installing Tabularis $Version"
            Invoke-SilentInstaller $installer
        } finally {
            Remove-Item -Recurse -Force -LiteralPath $tmp -ErrorAction SilentlyContinue
        }
    }

    function Write-InstalledMessage($Version) {
        $exe = Join-Path $env:LOCALAPPDATA 'tabularis\tabularis.exe'
        if (Test-Path -LiteralPath $exe) {
            Write-Host "Installed Tabularis $Version in $(Split-Path $exe). Open it from the Start menu."
        } else {
            Write-Host "Installed Tabularis $Version. Open it from the Start menu."
        }
    }

    Assert-WindowsX64
    Invoke-WithTls12 {
        $release = Get-LatestRelease
        $version = $release.tag_name -replace '^v', ''
        $asset = Find-SetupAsset $release
        $expected = Get-ExpectedSha256 $asset
        Assert-DownloadUrl $asset
        Install-SetupAsset $asset $expected $version
        Write-InstalledMessage $version
    }
}
