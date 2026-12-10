# Windows release signing

Stable `vMAJOR.MINOR.PATCH` tags on commits reachable from `main` use the
SignPath `release-signing` policy. A maintainer approves the requests in
SignPath. Each request identifies the GitHub workflow and uploaded artifact.
Preview builds, nightlies and prereleases use the existing build matrix.

The signing workflow uses the repository secret `SIGNPATH_API_TOKEN` and the
variables `SIGNPATH_ORGANIZATION_ID`, `SIGNPATH_PROJECT_SLUG`,
`SIGNPATH_WINDOWS_APP_CONFIG_SLUG` and `SIGNPATH_WINDOWS_INSTALLERS_CONFIG_SLUG`.
The CI submitter needs read access to the release policy's public certificate.
Alternatively set `SIGNPATH_RELEASE_CERTIFICATE_SHA256` to the 64 hexadecimal
digits of the issued certificate's DER SHA-256 fingerprint. The verifier
checks the exact signer, Windows Authenticode trust and a timestamp using the
runner's standard trust store.

## Build and verification

1. Build the direct and WinGet variants independently. Only the WinGet build
   sets the package manager environment variables that disable the app updater.
2. Build the MSI with Tauri's native MSI updater marker. Set the NSIS updater
   marker in the unsigned executable and submit it through `windows-app`.
3. Verify the signed executable. Bundle NSIS with the pinned Tauri CLI 2.12.4
   and `--no-binary-patching` to preserve the signature. Submit the MSI and
   NSIS together through `windows-installers`. Its MSI rule must sign
   `PFiles/tabularis/tabularis.exe` inside the MSI as well as the installer.
4. Verify installer signatures, the MSI administrative extraction, the actual
   NSIS silent installation, their updater markers and packaged Web UI.
   Package the verified direct MSI payload in the portable ZIP. This preserves
   MSI as the portable application's default updater format.
5. Sign the final direct installers with the existing Tauri updater key.
   Minisign verifies both signatures and rejects a tampered copy of each file.
   Only the verified WinGet NSIS is staged from the managed build.
6. The release workflow waits for Windows verification, then stages macOS and
   Linux packages in the normal release draft. After those builds pass, it adds
   the verified Windows assets, checks GitHub's SHA-256 digests, and merges the
   Windows URLs and signatures into the draft's `latest.json`. Check the draft
   before publishing it. WinGet keeps its dedicated filename and stays out of
   the updater manifest.

## Pre-merge validation

A push changing the signing workflow or scripts on `ci/signpath-windows-test`
builds the latest published stable version using the same two signing jobs.
A manual dispatch from `main` repeats this validation. The jobs record the
source SHA and release tag and upload Actions artifacts for seven days.
Validation jobs have read-only repository permissions.

In the run, review both signer reports, the extracted payloads and the portable
report. On Windows, extract the direct artifact and run
`Get-AuthenticodeSignature .\tabularis_*_x64-setup.exe, .\*.msi` to inspect
the publisher and timestamp. Use a disposable VM for upgrade testing from the
previous stable MSI and NSIS installations before publishing the first draft.
