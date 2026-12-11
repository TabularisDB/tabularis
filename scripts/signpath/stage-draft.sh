#!/usr/bin/env bash
set -euo pipefail

[[ "$RELEASE_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
version=${RELEASE_TAG#v}
[[ "$SIGNING_RUN_ID" =~ ^[1-9][0-9]*$ ]]
direct="verified/windows-signed-direct-$SIGNING_RUN_ID"
winget="verified/windows-signed-winget-$SIGNING_RUN_ID"
prefix="tabularis_${version}"
msi="${prefix}_x64_en-US.msi"
nsis="${prefix}_x64-setup.exe"
assets=("$direct/$msi" "$direct/$msi.sig" "$direct/$nsis" "$direct/$nsis.sig"
        "$direct/${prefix}_x64-portable.zip" "$winget/${prefix}_winget_x64-setup.exe")
for asset in "${assets[@]}"; do test -s "$asset"; done

# Work only on the existing draft created by the other platform builds.
release=$(gh release view "$RELEASE_TAG" --json isDraft,tagName,databaseId)
jq -e --arg tag "$RELEASE_TAG" '.isDraft and .tagName == $tag' <<< "$release" >/dev/null
gh release download "$RELEASE_TAG" --pattern latest.json
jq -e --arg version "$version" '.version == $version and
  (.platforms | has("darwin-aarch64") and has("darwin-x86_64") and has("linux-x86_64"))' latest.json >/dev/null

gh release upload "$RELEASE_TAG" "${assets[@]}" --clobber
release_id=$(jq -r .databaseId <<< "$release")
gh api --paginate --slurp "repos/$GITHUB_REPOSITORY/releases/$release_id/assets" | jq 'add' > uploaded.json
for asset in "${assets[@]}"; do
  digest=$(sha256sum "$asset" | cut -d' ' -f1)
  jq -e --arg name "$(basename "$asset")" --arg digest "sha256:$digest" \
    '[.[] | select(.name == $name and .digest == $digest)] | length == 1' uploaded.json >/dev/null
done

# Match tauri-action's existing API asset URLs and default MSI selection.
msi_url=$(jq -er --arg name "$msi" '.[] | select(.name == $name) | .url' uploaded.json)
nsis_url=$(jq -er --arg name "$nsis" '.[] | select(.name == $name) | .url' uploaded.json)
jq --arg msi "$msi_url" --arg nsis "$nsis_url" \
   --arg msig "$(tr -d '\r\n' < "$direct/$msi.sig")" --arg nsig "$(tr -d '\r\n' < "$direct/$nsis.sig")" \
   '.platforms["windows-x86_64-msi"] = {url: $msi, signature: $msig} |
    .platforms["windows-x86_64-nsis"] = {url: $nsis, signature: $nsig} |
    .platforms["windows-x86_64"] = .platforms["windows-x86_64-msi"]' latest.json > merged.json
mv merged.json latest.json
gh release upload "$RELEASE_TAG" latest.json --clobber
