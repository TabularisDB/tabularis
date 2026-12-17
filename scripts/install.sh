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

# Reads the asset whose name ends with $1 from the asset list. Sets $asset_name,
# $asset_digest and $asset_url.
find_asset_entry() {
	line=$(find_asset "$tmp/assets.tsv" "$1")
	[ -n "$line" ] || fail "release $tag has no '*$1' file. See $RELEASES_PAGE"
	asset_name=$(printf '%s\n' "$line" | cut -f1)
	asset_digest=$(printf '%s\n' "$line" | cut -f2)
	asset_url=$(printf '%s\n' "$line" | cut -f3)
}

# Sets $expected to the SHA-256 GitHub lists for the asset, or stops if there is none.
read_expected_sha256() {
	case "$asset_digest" in
	sha256:*) expected=${asset_digest#sha256:} ;;
	*) fail "GitHub lists no SHA-256 digest for $asset_name, so it can't be checked. Nothing was installed." ;;
	esac
}

# Only downloads from this repository's releases.
check_download_url() {
	case "$asset_url" in
	https://github.com/"$REPO"/releases/download/*) ;;
	*) fail "unexpected download URL for $asset_name: $asset_url" ;;
	esac
}

# Downloads the asset into $tmp. Sets $asset_file.
fetch_asset() {
	say "Downloading $asset_name"
	asset_file="$tmp/$asset_name"
	curl -fL --proto '=https' --tlsv1.2 --retry 3 --progress-bar -o "$asset_file" "$asset_url" ||
		fail "the download of $asset_url failed."
}

verify_sha256() {
	actual=$(sha256_of "$asset_file")
	if [ "$actual" != "$expected" ]; then
		fail "$asset_name doesn't match the digest GitHub lists for it (expected $expected, got $actual). Nothing was installed."
	fi
	say "Checked SHA-256 of $asset_name"
}

# Downloads the asset whose name ends with $1 into $tmp and checks its digest.
# Sets $asset_name and $asset_file.
download_asset() {
	find_asset_entry "$1"
	read_expected_sha256
	check_download_url
	fetch_asset
	verify_sha256
}

is_root() {
	[ "$(id -u)" -eq 0 ]
}

# Runs "$@" as root: directly when already root, otherwise through sudo.
as_root() {
	if is_root; then
		"$@"
	else
		sudo "$@"
	fi
}

# A member of one of the groups distributions give sudo rights to.
in_sudo_group() {
	for group in $(id -Gn 2>/dev/null); do
		case "$group" in
		sudo | wheel | admin) return 0 ;;
		esac
	done
	return 1
}

# Root, or a user sudo will let in: a cached or passwordless sudo, or a member of
# a sudo group. Anyone else gets the AppImage rather than a password prompt that
# can't succeed.
can_be_root() {
	is_root && return 0
	have sudo || return 1
	sudo -n true 2>/dev/null || in_sudo_group
}

has_deb_tools() {
	have apt-get && have dpkg
}

has_rpm_tools() {
	have rpm && { have dnf || have yum || have zypper; }
}

# True on Apple silicon, also from a shell running under Rosetta, where uname
# reports x86_64.
on_apple_silicon() {
	[ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = 1 ]
}

# Prints the end of the macOS asset name for this Mac.
macos_asset_suffix() {
	arch=$(uname -m)
	if [ "$arch" = x86_64 ] && on_apple_silicon; then
		arch=arm64
	fi
	case "$arch" in
	arm64 | aarch64) echo _aarch64.app.tar.gz ;;
	x86_64) echo _x64.app.tar.gz ;;
	*) fail "there is no macOS build for $arch. See $RELEASES_PAGE" ;;
	esac
}

# Unpacks the downloaded archive into $tmp/app.
extract_app() {
	mkdir "$tmp/app"
	tar -xzf "$asset_file" -C "$tmp/app"
	[ -d "$tmp/app/tabularis.app" ] || fail "$asset_name doesn't contain tabularis.app. Nothing was installed."
}

# Sets $apps to /Applications, or ~/Applications when that isn't writable.
choose_apps_dir() {
	apps=/Applications
	if [ ! -w "$apps" ]; then
		apps="$HOME/Applications"
		mkdir -p "$apps"
	fi
	if [ -e "$apps/tabularis.app" ] && [ ! -w "$apps/tabularis.app" ]; then
		fail "$apps/tabularis.app exists and you can't replace it. Remove it, or run the script as its owner. Nothing was installed."
	fi
}

# One install at a time per folder: two at once could both find no app and the
# second mv would then put its bundle inside the first one. The EXIT trap
# removes the lock.
lock_apps_dir() {
	if ! mkdir "$apps/.tabularis.app.lock" 2>/dev/null; then
		fail "another Tabularis install is running in $apps. If none is, remove $apps/.tabularis.app.lock and try again."
	fi
	lock="$apps/.tabularis.app.lock"
}

# The installed app, and the two names used while replacing it. They sit in the
# same folder, so every move below is a rename on one disk.
set_app_paths() {
	installed_app="$apps/tabularis.app"
	staged_app="$apps/.tabularis.app.new.$$"
	previous_app="$apps/.tabularis.app.old.$$"
}

# Moves the downloaded app next to the installed one.
stage_new_app() {
	rm -rf "$staged_app"
	if ! mv "$tmp/app/tabularis.app" "$staged_app"; then
		rm -rf "$staged_app"
		fail "couldn't copy tabularis.app into $apps. Nothing was changed."
	fi
}

# Renames the installed app out of the way, if there is one.
move_installed_app_aside() {
	rm -rf "$previous_app"
	[ -e "$installed_app" ] || return 0
	if ! mv "$installed_app" "$previous_app"; then
		rm -rf "$staged_app"
		fail "couldn't move the installed $installed_app aside. Nothing was changed."
	fi
}

restore_previous_app() {
	if [ -e "$previous_app" ]; then
		mv "$previous_app" "$installed_app" || true
	fi
}

put_new_app_in_place() {
	if ! mv "$staged_app" "$installed_app"; then
		restore_previous_app
		rm -rf "$staged_app"
		fail "couldn't put the new tabularis.app in place. The previous one was kept."
	fi
}

# Swaps the new app in by renames, so a failure at any step leaves the installed
# app as it was.
replace_installed_app() {
	set_app_paths
	stage_new_app
	move_installed_app_aside
	put_new_app_in_place
	rm -rf "$previous_app"
}

install_macos() {
	suffix=$(macos_asset_suffix)
	need tar
	choose_apps_dir
	lock_apps_dir
	download_asset "$suffix"
	extract_app
	replace_installed_app
	say "Installed Tabularis $version in $installed_app"
	say "Open it from Launchpad, or run: open -a \"$installed_app\""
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

# Copies the file $1 to $2 and makes the copy executable.
copy_executable() {
	cp "$1" "$2" && chmod 755 "$2"
}

# Copies the AppImage next to $target, then renames it over $target: a rename
# replaces a running copy without "text file busy". The staging file is our
# own, so two installs at once can't mix their copies.
place_appimage() {
	mkdir -p "$bin_dir"
	staged_appimage=$(mktemp "$bin_dir/.tabularis.XXXXXX")
	if ! copy_executable "$asset_file" "$staged_appimage" || ! mv -f "$staged_appimage" "$target"; then
		rm -f "$staged_appimage"
		fail "couldn't write $target. Nothing was changed."
	fi
}

# Quotes a path for a quoted Exec argument of a .desktop file: \, ", ` and $ get
# a backslash, which the string escaping then doubles, and % becomes %%.
desktop_exec_arg() {
	printf '%s' "$1" | sed -e 's/\\/\\\\\\\\/g' -e 's/["`$]/\\\\&/g' -e 's/%/%%/g'
}

# The same menu entry and file types as the .deb.
write_desktop_entry() {
	apps_dir="$data_dir/applications"
	mkdir -p "$apps_dir"
	cat >"$apps_dir/tabularis.desktop" <<EOF
[Desktop Entry]
Name=Tabularis
Exec="$(desktop_exec_arg "$target")" %u
Icon=tabularis
Terminal=false
Type=Application
Categories=Development;
MimeType=text/csv;text/tab-separated-values;application/json;application/x-ndjson;application/vnd.apache.parquet;x-scheme-handler/tabularis;
StartupWMClass=tabularis
EOF
	if have update-desktop-database; then
		update-desktop-database "$apps_dir" >/dev/null 2>&1 || true
	fi
}

# The icon the .deb and .rpm install, from the same release. Only cosmetic, so a
# failed download doesn't stop the install.
install_icon() {
	icon_dir="$data_dir/icons/hicolor/128x128/apps"
	mkdir -p "$icon_dir"
	curl -fsSL --proto '=https' --tlsv1.2 -o "$icon_dir/tabularis.png" "https://raw.githubusercontent.com/$REPO/$tag/src-tauri/icons/128x128.png" ||
		rm -f "$icon_dir/tabularis.png"
}

# How to start the app, and what is missing to run it.
appimage_hints() {
	case ":$PATH:" in
	*":$bin_dir:"*) say "Open it from your app menu, or run: tabularis" ;;
	*) say "Open it from your app menu, or run: $target ($bin_dir is not on your PATH)" ;;
	esac
	# The AppImage runtime is static, but it mounts itself with fusermount.
	if ! have fusermount3 && ! have fusermount; then
		say "Note: the AppImage needs FUSE (the fusermount3 or fusermount command), which wasn't found. Install fuse3 from your distribution, or start the app with APPIMAGE_EXTRACT_AND_RUN=1."
	fi
}

install_appimage() {
	download_asset _amd64.AppImage
	bin_dir="${XDG_BIN_HOME:-$HOME/.local/bin}"
	data_dir="${XDG_DATA_HOME:-$HOME/.local/share}"
	target="$bin_dir/tabularis"
	place_appimage
	write_desktop_entry
	install_icon
	say "Installed Tabularis $version in $target"
	appimage_hints
}

# Prints deb, rpm or appimage: TABULARIS_INSTALL_METHOD if set, otherwise the
# system package when this user can install one.
choose_linux_method() {
	if [ -n "${TABULARIS_INSTALL_METHOD:-}" ]; then
		printf '%s\n' "$TABULARIS_INSTALL_METHOD"
	elif can_be_root && has_deb_tools; then
		echo deb
	elif can_be_root && has_rpm_tools; then
		echo rpm
	else
		echo appimage
	fi
}

# Stops before the download if the method $1 can't work here.
check_linux_method() {
	case "$1" in
	deb) has_deb_tools || fail "installing the .deb needs apt-get and dpkg. Use TABULARIS_INSTALL_METHOD=appimage instead." ;;
	rpm) has_rpm_tools || fail "installing the .rpm needs rpm and dnf, yum or zypper. Use TABULARIS_INSTALL_METHOD=appimage instead." ;;
	appimage) return 0 ;;
	*) fail "TABULARIS_INSTALL_METHOD must be deb, rpm or appimage, not '$1'." ;;
	esac
	can_be_root || fail "installing the .$1 needs root or sudo. Run the script as root, or set TABULARIS_INSTALL_METHOD=appimage."
	# Asks for the sudo password once, before the download.
	as_root true || fail "sudo failed. Run the script as root, or set TABULARIS_INSTALL_METHOD=appimage."
}

install_linux() {
	case "$(uname -m)" in
	x86_64 | amd64) ;;
	*) fail "there is no Linux build for $(uname -m) yet; the releases have x86_64 packages only. See $RELEASES_PAGE" ;;
	esac
	method=$(choose_linux_method)
	check_linux_method "$method"
	case "$method" in
	deb) install_deb ;;
	rpm) install_rpm ;;
	appimage) install_appimage ;;
	esac
}

# Prints macos or linux.
detect_os() {
	case "$(uname -s)" in
	Darwin) echo macos ;;
	Linux) echo linux ;;
	*) fail "this script installs Tabularis on macOS and Linux. On Windows, run in PowerShell: irm https://raw.githubusercontent.com/TabularisDB/tabularis/main/scripts/install.ps1 | iex" ;;
	esac
}

# Prints the tag_name of the release JSON in $1.
read_tag_name() {
	split_json "$1" | sed -n 's/^[[:space:]]*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1
}

# Reads the latest release. Sets $tag and $version, and writes the asset list
# to $tmp/assets.tsv.
fetch_latest_release() {
	curl -fsSL --proto '=https' --tlsv1.2 -H 'Accept: application/vnd.github+json' -o "$tmp/release.json" "$RELEASE_API" ||
		fail "couldn't read the latest release from $RELEASE_API"
	tag=$(read_tag_name "$tmp/release.json")
	[ -n "$tag" ] || fail "couldn't read the latest release from $RELEASE_API"
	version=${tag#v}
	list_assets "$tmp/release.json" >"$tmp/assets.tsv"
}

# Removes the download folder and the lock this install took, if any.
clean_up() {
	rm -rf "$tmp"
	if [ -n "$lock" ]; then
		rmdir "$lock" 2>/dev/null || true
	fi
}

main() {
	need curl
	need awk
	os=$(detect_os)

	tmp=$(mktemp -d 2>/dev/null || mktemp -d -t tabularis)
	lock=
	trap clean_up EXIT
	trap 'exit 1' HUP INT TERM

	fetch_latest_release
	say "Installing Tabularis $version"
	case "$os" in
	macos) install_macos ;;
	linux) install_linux ;;
	esac
}

# Everything runs from here, so a download cut short can't run half a script.
main "$@"
