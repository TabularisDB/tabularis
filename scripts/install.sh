#!/bin/sh
# Install the Tabularis desktop app from the latest stable GitHub release.
#
#   curl -fsSL https://raw.githubusercontent.com/TabularisDB/tabularis/main/scripts/install.sh | sh
#
# macOS (Apple silicon or Intel): tabularis.app goes to /Applications, or to
# ~/Applications when /Applications isn't writable.
#
# Linux (x86_64): the .deb through apt, or the .rpm through dnf, yum or zypper,
# when the script runs as root or sudo is available. Otherwise (or without
# those package managers) the AppImage goes to ~/.local/bin/tabularis with a
# menu entry. To choose, set TABULARIS_INSTALL_METHOD to deb, rpm or appimage:
#
#   curl -fsSL https://raw.githubusercontent.com/TabularisDB/tabularis/main/scripts/install.sh | TABULARIS_INSTALL_METHOD=appimage sh
#
# Every download is checked against the SHA-256 digest that GitHub lists for
# the release asset before anything is installed.

set -eu

REPO="TabularisDB/tabularis"
RELEASE_API="https://api.github.com/repos/$REPO/releases/latest"
RELEASES_PAGE="https://github.com/$REPO/releases/latest"

say() {
	printf '%s\n' "$*"
}

fail() {
	printf 'tabularis install: %s\n' "$*" >&2
	exit 1
}

have() {
	command -v "$1" >/dev/null 2>&1
}

need() {
	have "$1" || fail "this script needs '$1'. Install it and run the script again."
}

# Puts each JSON member of the file $1 on its own line, so the same parsing
# works on pretty and compact output. Asset names, digests, URLs and tags
# contain no commas or braces.
split_json() {
	# shellcheck disable=SC2020 # each of the three characters becomes a newline
	tr ',{}' '\n\n\n' <"$1"
}

# Prints one "name<TAB>digest<TAB>url" line per asset of the release JSON in $1.
list_assets() {
	split_json "$1" | awk '
		/"(name|digest|browser_download_url)"[ \t]*:/ {
			key = $0
			sub(/^[^"]*"/, "", key)
			sub(/".*$/, "", key)
			value = $0
			sub(/^[^:]*:[ \t]*/, "", value)
			if (value ~ /^"/) {
				sub(/^"/, "", value)
				sub(/".*$/, "", value)
			} else {
				value = ""
			}
			if (key == "name") {
				name = value
				digest = ""
			} else if (key == "digest") {
				digest = value
			} else if (name != "") {
				print name "\t" digest "\t" value
				name = ""
			}
		}
	'
}

# Prints the asset line whose name ends with $2 from the asset list in $1.
find_asset() {
	awk -F '\t' -v suffix="$2" '
		length($1) >= length(suffix) && substr($1, length($1) - length(suffix) + 1) == suffix { print; exit }
	' "$1"
}

sha256_of() {
	if have sha256sum; then
		sha256sum "$1" | awk '{ print $1 }'
	elif have shasum; then
		shasum -a 256 "$1" | awk '{ print $1 }'
	elif have openssl; then
		openssl dgst -sha256 -r "$1" | awk '{ print $1 }'
	else
		fail "this script needs sha256sum, shasum or openssl to check the download."
	fi
}

# Downloads the asset whose name ends with $1 into $tmp and checks its digest.
# Sets $asset_name and $asset_file.
download_asset() {
	line=$(find_asset "$tmp/assets.tsv" "$1")
	[ -n "$line" ] || fail "release $tag has no '*$1' file. See $RELEASES_PAGE"
	asset_name=$(printf '%s\n' "$line" | cut -f1)
	digest=$(printf '%s\n' "$line" | cut -f2)
	url=$(printf '%s\n' "$line" | cut -f3)
	case "$digest" in
	sha256:*) expected=${digest#sha256:} ;;
	*) fail "GitHub lists no SHA-256 digest for $asset_name, so it can't be checked. Nothing was installed." ;;
	esac
	case "$url" in
	https://github.com/"$REPO"/releases/download/*) ;;
	*) fail "unexpected download URL for $asset_name: $url" ;;
	esac

	say "Downloading $asset_name"
	asset_file="$tmp/$asset_name"
	curl -fL --proto '=https' --tlsv1.2 --retry 3 --progress-bar -o "$asset_file" "$url" ||
		fail "the download of $url failed."

	actual=$(sha256_of "$asset_file")
	if [ "$actual" != "$expected" ]; then
		fail "$asset_name doesn't match the digest GitHub lists for it (expected $expected, got $actual). Nothing was installed."
	fi
	say "Checked SHA-256 of $asset_name"
}

# Runs "$@" as root: directly when already root, otherwise through sudo.
as_root() {
	if [ "$(id -u)" -eq 0 ]; then
		"$@"
	else
		sudo "$@"
	fi
}

# Root, or a user sudo will let in: a cached or passwordless sudo, or a member of
# the groups distributions give sudo rights to. Anyone else gets the AppImage
# rather than a password prompt that can't succeed.
can_be_root() {
	[ "$(id -u)" -eq 0 ] && return 0
	have sudo || return 1
	sudo -n true 2>/dev/null && return 0
	for group in $(id -Gn 2>/dev/null); do
		case "$group" in
		sudo | wheel | admin) return 0 ;;
		esac
	done
	return 1
}

install_macos() {
	arch=$(uname -m)
	# A shell running under Rosetta reports x86_64 on Apple silicon.
	if [ "$arch" = x86_64 ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = 1 ]; then
		arch=arm64
	fi
	case "$arch" in
	arm64 | aarch64) suffix=_aarch64.app.tar.gz ;;
	x86_64) suffix=_x64.app.tar.gz ;;
	*) fail "there is no macOS build for $arch. See $RELEASES_PAGE" ;;
	esac
	need tar

	download_asset "$suffix"
	mkdir "$tmp/app"
	tar -xzf "$asset_file" -C "$tmp/app"
	[ -d "$tmp/app/tabularis.app" ] || fail "$asset_name doesn't contain tabularis.app. Nothing was installed."

	apps=/Applications
	if [ ! -w "$apps" ]; then
		apps="$HOME/Applications"
		mkdir -p "$apps"
	fi
	if [ -e "$apps/tabularis.app" ] && [ ! -w "$apps/tabularis.app" ]; then
		fail "$apps/tabularis.app exists and you can't replace it. Remove it, or run the script as its owner. Nothing was installed."
	fi
	# Copy the new app next to the old one first, then swap them with renames, so a
	# failed copy leaves the installed app as it was.
	staged="$apps/.tabularis.app.new.$$"
	old="$apps/.tabularis.app.old.$$"
	rm -rf "$staged" "$old"
	if ! mv "$tmp/app/tabularis.app" "$staged"; then
		rm -rf "$staged"
		fail "couldn't copy tabularis.app into $apps. Nothing was changed."
	fi
	if [ -e "$apps/tabularis.app" ] && ! mv "$apps/tabularis.app" "$old"; then
		rm -rf "$staged"
		fail "couldn't move the installed $apps/tabularis.app aside. Nothing was changed."
	fi
	if ! mv "$staged" "$apps/tabularis.app"; then
		if [ -e "$old" ]; then mv "$old" "$apps/tabularis.app" || true; fi
		rm -rf "$staged"
		fail "couldn't put the new tabularis.app in place. The previous one was kept."
	fi
	rm -rf "$old"
	say "Installed Tabularis $version in $apps/tabularis.app"
	say "Open it from Launchpad, or run: open -a \"$apps/tabularis.app\""
}

install_deb() {
	download_asset _amd64.deb
	# The lists may be stale or empty (fresh containers); the package's
	# dependencies come from them.
	as_root apt-get update -qq || say "apt-get update failed; trying the install anyway."
	as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y "$asset_file" ||
		fail "apt-get couldn't install $asset_name. See the messages above."
	say "Installed Tabularis $version from $asset_name. Open it from your app menu, or run: tabularis"
}

install_rpm() {
	download_asset .x86_64.rpm
	# The package itself isn't GPG-signed; its digest was checked above.
	if have dnf; then
		set -- dnf install -y
	elif have yum; then
		set -- yum install -y
	else
		set -- zypper --non-interactive install --allow-unsigned-rpm
	fi
	as_root "$@" "$asset_file" || fail "$1 couldn't install $asset_name. See the messages above."
	say "Installed Tabularis $version from $asset_name. Open it from your app menu, or run: tabularis"
}

install_appimage() {
	download_asset _amd64.AppImage
	bin_dir="${XDG_BIN_HOME:-$HOME/.local/bin}"
	apps_dir="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
	mkdir -p "$bin_dir" "$apps_dir"
	target="$bin_dir/tabularis"
	# Moving into place replaces a running copy without "text file busy". The
	# staging file is our own, so two installs at once can't mix their copies.
	staged=$(mktemp "$bin_dir/.tabularis.XXXXXX")
	if ! { cp "$asset_file" "$staged" && chmod 755 "$staged" && mv -f "$staged" "$target"; }; then
		rm -f "$staged"
		fail "couldn't write $target. Nothing was changed."
	fi

	cat >"$apps_dir/tabularis.desktop" <<EOF
[Desktop Entry]
Name=Tabularis
Exec="$target" %u
Icon=tabularis
Terminal=false
Type=Application
Categories=Development;
MimeType=text/csv;text/tab-separated-values;application/json;application/x-ndjson;application/vnd.apache.parquet;x-scheme-handler/tabularis;
StartupWMClass=tabularis
EOF
	# The icon the .deb and .rpm install, from the same release. Only cosmetic,
	# so a failed download doesn't stop the install.
	icon_dir="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/128x128/apps"
	mkdir -p "$icon_dir"
	curl -fsSL --proto '=https' --tlsv1.2 -o "$icon_dir/tabularis.png" "https://raw.githubusercontent.com/$REPO/$tag/src-tauri/icons/128x128.png" ||
		rm -f "$icon_dir/tabularis.png"
	if have update-desktop-database; then
		update-desktop-database "$apps_dir" >/dev/null 2>&1 || true
	fi
	say "Installed Tabularis $version in $target"

	case ":$PATH:" in
	*":$bin_dir:"*) say "Open it from your app menu, or run: tabularis" ;;
	*) say "Open it from your app menu, or run: $target ($bin_dir is not on your PATH)" ;;
	esac
	# The AppImage runtime is static, but it mounts itself with fusermount.
	if ! have fusermount3 && ! have fusermount; then
		say "Note: the AppImage needs FUSE (the fusermount3 or fusermount command), which wasn't found. Install fuse3 from your distribution, or start the app with APPIMAGE_EXTRACT_AND_RUN=1."
	fi
}

install_linux() {
	case "$(uname -m)" in
	x86_64 | amd64) ;;
	*) fail "there is no Linux build for $(uname -m) yet; the releases have x86_64 packages only. See $RELEASES_PAGE" ;;
	esac

	method=${TABULARIS_INSTALL_METHOD:-}
	if [ -z "$method" ]; then
		if can_be_root && have apt-get && have dpkg; then
			method=deb
		elif can_be_root && have rpm && { have dnf || have yum || have zypper; }; then
			method=rpm
		else
			method=appimage
		fi
	fi
	case "$method" in
	deb) { have apt-get && have dpkg; } || fail "installing the .deb needs apt-get and dpkg. Use TABULARIS_INSTALL_METHOD=appimage instead." ;;
	rpm) { have rpm && { have dnf || have yum || have zypper; }; } || fail "installing the .rpm needs rpm and dnf, yum or zypper. Use TABULARIS_INSTALL_METHOD=appimage instead." ;;
	esac
	case "$method" in
	deb | rpm)
		can_be_root || fail "installing the .$method needs root or sudo. Run the script as root, or set TABULARIS_INSTALL_METHOD=appimage."
		# Asks for the sudo password once, before the download.
		as_root true || fail "sudo failed. Run the script as root, or set TABULARIS_INSTALL_METHOD=appimage."
		;;
	esac
	case "$method" in
	deb) install_deb ;;
	rpm) install_rpm ;;
	appimage) install_appimage ;;
	*) fail "TABULARIS_INSTALL_METHOD must be deb, rpm or appimage, not '$method'." ;;
	esac
}

main() {
	need curl
	need awk
	case "$(uname -s)" in
	Darwin) os=macos ;;
	Linux) os=linux ;;
	*) fail "this script installs Tabularis on macOS and Linux. On Windows, run in PowerShell: irm https://raw.githubusercontent.com/TabularisDB/tabularis/main/scripts/install.ps1 | iex" ;;
	esac

	tmp=$(mktemp -d 2>/dev/null || mktemp -d -t tabularis)
	trap 'rm -rf "$tmp"' EXIT
	trap 'exit 1' HUP INT TERM

	curl -fsSL --proto '=https' --tlsv1.2 -H 'Accept: application/vnd.github+json' -o "$tmp/release.json" "$RELEASE_API" ||
		fail "couldn't read the latest release from $RELEASE_API"
	tag=$(split_json "$tmp/release.json" | sed -n 's/^[[:space:]]*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
	[ -n "$tag" ] || fail "couldn't read the latest release from $RELEASE_API"
	version=${tag#v}
	list_assets "$tmp/release.json" >"$tmp/assets.tsv"

	say "Installing Tabularis $version"
	case "$os" in
	macos) install_macos ;;
	linux) install_linux ;;
	esac
}

# Everything runs from here, so a download cut short can't run half a script.
main "$@"
