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

    if ($env:OS -ne 'Windows_NT') {
        throw 'This script installs Tabularis on Windows. On macOS and Linux, run: curl -fsSL https://raw.githubusercontent.com/TabularisDB/tabularis/main/scripts/install.sh | sh'
    }

    # A 32-bit PowerShell on 64-bit Windows reports x86 here and the real
    # architecture in PROCESSOR_ARCHITEW6432.
    $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    if ($arch -ne 'AMD64') {
        throw "There is no Tabularis build for Windows on $arch; the releases have x64 installers only. See $releasesPage"
    }

    # Windows PowerShell 5.1 may not offer TLS 1.2 by default.
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    try {
        $release = Invoke-RestMethod -Uri $releaseApi -Headers @{ Accept = 'application/vnd.github+json' } -UseBasicParsing
    } catch {
        throw "Couldn't read the latest release from ${releaseApi}: $($_.Exception.Message)"
    }
    $version = $release.tag_name -replace '^v', ''

    # The NSIS installer, not the WinGet variant (tabularis_<version>_winget_x64-setup.exe).
    $asset = $release.assets | Where-Object { $_.name -match '^tabularis_[^_]+_x64-setup\.exe$' } | Select-Object -First 1
    if (-not $asset) {
        throw "Release $($release.tag_name) has no x64 setup.exe. See $releasesPage"
    }
    if ($asset.digest -notmatch '^sha256:([0-9a-f]{64})$') {
        throw "GitHub lists no SHA-256 digest for $($asset.name), so it can't be checked. Nothing was installed."
    }
    $expected = $Matches[1]
    if (-not $asset.browser_download_url.StartsWith("https://github.com/$repo/releases/download/")) {
        throw "Unexpected download URL for $($asset.name): $($asset.browser_download_url)"
    }

    $tmp = Join-Path ([IO.Path]::GetTempPath()) ('tabularis-install-' + [Guid]::NewGuid())
    New-Item -ItemType Directory -Path $tmp | Out-Null
    try {
        $installer = Join-Path $tmp $asset.name
        Write-Host "Downloading $($asset.name)"
        Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $installer -UseBasicParsing

        $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $installer).Hash.ToLowerInvariant()
        if ($actual -ne $expected) {
            throw "$($asset.name) doesn't match the digest GitHub lists for it (expected $expected, got $actual). Nothing was installed."
        }
        Write-Host "Checked SHA-256 of $($asset.name)"

        Write-Host "Installing Tabularis $version"
        $process = Start-Process -FilePath $installer -ArgumentList '/S' -Wait -PassThru
        if ($process.ExitCode -ne 0) {
            throw "The installer exited with code $($process.ExitCode)."
        }
    } finally {
        Remove-Item -Recurse -Force -LiteralPath $tmp -ErrorAction SilentlyContinue
    }

    $exe = Join-Path $env:LOCALAPPDATA 'tabularis\tabularis.exe'
    if (Test-Path -LiteralPath $exe) {
        Write-Host "Installed Tabularis $version in $(Split-Path $exe). Open it from the Start menu."
    } else {
        Write-Host "Installed Tabularis $version. Open it from the Start menu."
    }
}
