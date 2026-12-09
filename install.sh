#!/bin/sh
set -e

# ABKit installer for Linux and macOS
# Usage: curl -fsSL https://stencil.so/abkit.sh | sh
#        curl -fsSL https://stencil.so/abkit.sh | sh -s -- --version v0.2.8
#        curl -fsSL https://stencil.so/abkit.sh | sh -s -- --uninstall
#
# Options:
#   --version <tag>  Install this release (v<version>) instead of the newest
#                    stable one
#   --uninstall      Remove the engine and its versions, unless Tern manages it
#
# Installs the engine where omp and Tern look for it, in the layout omp keeps:
# the release unpacks as ~/.o2/lib/abkit-versions/<version>, and a new link
# ~/.o2/lib/abkit pointing at it is renamed over the old one, so a running host
# keeps its own version's files. omp then updates it to newer releases. Older
# versions nothing runs from are deleted. An engine Tern manages is left to
# Tern. A plain engine folder there (a local build, a release unpacked by hand)
# is replaced once nothing runs from it.
#
# Releases come from the build service (ABKIT_BUILD_URL, default
# https://build.stencil.so) and are checked against its sha256 before install.
# The installer then starts the host once, so an engine that cannot run here
# is never installed.

BUILD_URL="${ABKIT_BUILD_URL:-https://build.stencil.so}"
while [ "${BUILD_URL%/}" != "$BUILD_URL" ]; do
    BUILD_URL="${BUILD_URL%/}"
done
LIB_DIR="$HOME/.o2/lib"
ENGINE_DIR="$LIB_DIR/abkit"
VERSIONS_DIR="$LIB_DIR/abkit-versions"
OS="$(uname -s)"

# Parse arguments
REQUESTED=""
UNINSTALL=""
while [ $# -gt 0 ]; do
    case "$1" in
        --version)
            if [ -z "$2" ]; then
                echo "Missing value for --version"
                exit 1
            fi
            REQUESTED="$2"
            shift 2
            ;;
        --version=*)
            REQUESTED="${1#*=}"
            if [ -z "$REQUESTED" ]; then
                echo "Missing value for --version"
                exit 1
            fi
            shift
            ;;
        --uninstall)
            UNINSTALL=1
            shift
            ;;
        *)
            echo "Unknown option: $1"
            exit 1
            ;;
    esac
done

if [ -n "$UNINSTALL" ] && [ -n "$REQUESTED" ]; then
    echo "--uninstall does not combine with --version"
    exit 1
fi

# Paths this run stages beside the engine, on its file system, and removes on exit.
STAGING="$LIB_DIR/.abkit-$$-download"
STAGED_LINK="$LIB_DIR/.abkit-$$-link"
RETIRED="$LIB_DIR/.abkit-$$-retired"
trap 'rm -rf "$STAGING" "$STAGED_LINK"' EXIT
trap 'exit 1' HUP INT TERM

# The string value of field "$1" in the one-line JSON on stdin (last
# occurrence). Escaped quotes inside JSON strings never end in `"<key>"`, so
# string contents cannot fake a key.
json_string() {
    sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p"
}

# The members of the build service answer's top-level `file` object (the
# requested target's file). `build.files[]` lists every target's file under the
# `files` key, so its sha256s never match here.
json_file_object() {
    sed -n 's/.*"file"[[:space:]]*:[[:space:]]*{\([^}]*\)}.*/\1/p'
}

# Hex sha256 of file "$1".
sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | cut -d ' ' -f 1
    else
        shasum -a 256 "$1" | cut -d ' ' -f 1
    fi
}

# True when $1 exists, including as a dangling symlink.
path_exists() {
    [ -e "$1" ] || [ -L "$1" ]
}

# The real path of directory $1; fails when it is none.
real_dir() {
    (cd -P -- "$1" 2>/dev/null && pwd -P)
}

# Build service target of this host, e.g. macos-arm64 or linux-musl-x86_64.
# On macOS, hw.optional.arm64 stays correct inside a Rosetta shell, where
# `uname -m` reports the translated x86_64.
host_target() {
    case "$OS" in
        Linux)  platform="linux" ;;
        Darwin) platform="macos" ;;
        *)      echo "Unsupported OS: $OS; on Windows, use https://stencil.so/abkit.ps1" >&2; return 1 ;;
    esac
    if [ "$platform" = "macos" ] && [ "$(sysctl -in hw.optional.arm64 2>/dev/null || /usr/sbin/sysctl -in hw.optional.arm64 2>/dev/null)" = "1" ]; then
        arch="arm64"
    else
        case "$(uname -m)" in
            x86_64|amd64)  arch="x86_64" ;;
            aarch64|arm64) arch="arm64" ;;
            *)             echo "Unsupported architecture: $(uname -m)" >&2; return 1 ;;
        esac
    fi
    if [ "$platform" = "linux" ]; then
        if [ -f /etc/alpine-release ] || { command -v ldd >/dev/null 2>&1 && ldd --version 2>&1 | grep -qi musl; }; then
            platform="linux-musl"
        fi
    fi
    echo "$platform-$arch"
}

# Name of the app that manages the engine (Tern): the `name`, else the
# `manager`, of the manager.json two folders above the engine's real path, as
# omp judges it. Empty when none does.
engine_manager() {
    real="$(real_dir "$ENGINE_DIR")" || return 0
    manifest="$(dirname "$(dirname "$real")")/manager.json"
    [ -f "$manifest" ] || return 0
    manifest_json="$(tr -d '\r\n' < "$manifest")"
    name="$(printf '%s\n' "$manifest_json" | json_string name)"
    if [ -z "$name" ]; then
        name="$(printf '%s\n' "$manifest_json" | json_string manager)"
    fi
    printf '%s' "$name"
}

# Ids of the processes running from directory $1, space-separated: hosts and
# their helpers. Linux reads each process's executable, by real path; macOS
# matches command lines, which start with the real path, where clients start
# the engine.
processes_in() {
    dir="$(real_dir "$1")" || return 0
    if [ -d /proc/self ]; then
        for exe in /proc/[0-9]*/exe; do
            target="$(readlink "$exe" 2>/dev/null)" || continue
            case "$target" in
                "$dir"/*)
                    pid="${exe#/proc/}"
                    printf '%s ' "${pid%/exe}"
                    ;;
            esac
        done
    else
        pattern="^\"?$(printf '%s' "$dir" | sed 's/[][\.*^$+?(){}|]/\\&/g')/"
        pgrep -f "$pattern" | tr '\n' ' '
    fi
}

# Fail when the plain engine folder is in use: its hosts find their helpers
# through its path, so it cannot be replaced or removed under them.
assert_folder_idle() {
    if [ -d "$ENGINE_DIR" ] && ! [ -L "$ENGINE_DIR" ]; then
        running="$(processes_in "$ENGINE_DIR")"
        if [ -n "$running" ]; then
            echo "$ENGINE_DIR is in use (process ${running% }); close what runs ABKit (omp, Tern) and re-run the installer"
            exit 1
        fi
    fi
}

# Move directory $1 aside and delete it, so it goes whole or not at all.
remove_dir() {
    gone="$(dirname "$1")/.$(basename "$1")-$$-gone"
    if mv "$1" "$gone"; then
        rm -rf "$gone"
    fi
}

# Whether the host in engine directory $1 starts and answers a hello frame (a
# 4-byte little-endian length, then JSON) with its welcome. Its output is left
# in $STAGING/hello.out.
host_starts() {
    printf '\014\000\000\000{"hello":{}}' | "$1/ABHost" >"$STAGING/hello.out" 2>&1 &&
        grep -q '"welcome"' "$STAGING/hello.out"
}

# Point the link ENGINE_DIR at version folder $1: a new link renamed over the
# old one, so a reader finds one engine or the other. A plain folder there is
# moved aside, and deleted once the link is in (restored on failure).
point_link() {
    rm -f "$STAGED_LINK"
    ln -s "$1" "$STAGED_LINK"
    retired=""
    if [ -d "$ENGINE_DIR" ] && ! [ -L "$ENGINE_DIR" ]; then
        mv "$ENGINE_DIR" "$RETIRED"
        retired=1
    fi
    # Without -h (BSD) or -T (GNU, busybox), mv moves a file into the folder a
    # link names instead of replacing the link. macOS's own mv is named by path,
    # since a GNU one may come first on PATH.
    if [ "$OS" = "Darwin" ]; then
        /bin/mv -fh "$STAGED_LINK" "$ENGINE_DIR" && replaced=1 || replaced=""
    else
        mv -fT "$STAGED_LINK" "$ENGINE_DIR" && replaced=1 || replaced=""
    fi
    if [ -z "$replaced" ]; then
        if [ -n "$retired" ]; then
            mv "$RETIRED" "$ENGINE_DIR"
        fi
        echo "Failed to point $ENGINE_DIR at $1"
        exit 1
    fi
    if [ -n "$retired" ]; then
        rm -rf "$RETIRED"
    fi
}

# Delete the version folders other than $1 that nothing runs from. Dot-named
# entries are omp's downloads in progress, or their leftovers, which omp
# clears itself.
sweep_versions() {
    for folder in "$VERSIONS_DIR"/*; do
        if [ "$folder" = "$1" ] || ! path_exists "$folder"; then
            continue
        fi
        [ -z "$(processes_in "$folder")" ] || continue
        remove_dir "$folder"
    done
}

install_engine() {
    if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
        echo "sha256sum or shasum is required to verify the download"
        exit 1
    fi
    TARGET="$(host_target)"

    MANAGER="$(engine_manager)"
    if [ -n "$MANAGER" ]; then
        if [ -n "$REQUESTED" ]; then
            echo "ABKit in $ENGINE_DIR is managed by $MANAGER, which installs its releases itself"
            exit 1
        fi
        echo "ABKit in $ENGINE_DIR is managed by $MANAGER, which keeps it up to date"
        return
    fi
    assert_folder_idle

    if [ -n "$REQUESTED" ]; then
        if ! printf '%s\n' "$REQUESTED" | grep -Eq '^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; then
            echo "Not a release tag: $REQUESTED"
            exit 1
        fi
        echo "Fetching ABKit ${REQUESTED#v}..."
        API_URL="$BUILD_URL/api/products/abkit/versions/${REQUESTED#v}/$TARGET"
    else
        echo "Fetching the latest release..."
        API_URL="$BUILD_URL/api/products/abkit/latest/$TARGET?channel=stable"
    fi
    if ! ANSWER="$(curl -fsSL --connect-timeout 10 --max-time 60 --retry 3 "$API_URL")"; then
        echo "Failed to find an ABKit build for $TARGET at $API_URL"
        exit 1
    fi
    ANSWER="$(printf '%s' "$ANSWER" | tr -d '\r\n')"

    # build.version is the answer's only "version"; it names a folder, so it
    # must be a plain semver.
    VERSION="$(printf '%s\n' "$ANSWER" | json_string version)"
    FILE_JSON="$(printf '%s\n' "$ANSWER" | json_file_object)"
    FILE_NAME="$(printf '%s\n' "$FILE_JSON" | json_string name)"
    EXPECTED_SHA256="$(printf '%s\n' "$FILE_JSON" | json_string sha256)"
    # Go's JSON encoder writes `&` in the presigned URL as \u0026.
    DOWNLOAD_URL="$(printf '%s\n' "$ANSWER" | json_string download | sed 's/\\u0026/\&/g')"
    if ! printf '%s\n' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' ||
        ! printf '%s\n' "$FILE_NAME" | grep -Eq '^[0-9A-Za-z._-]+\.tar\.gz$' ||
        [ -z "$DOWNLOAD_URL" ] || ! printf '%s\n' "$EXPECTED_SHA256" | grep -Eq '^[0-9a-f]{64}$'; then
        echo "Unexpected answer from $API_URL"
        exit 1
    fi

    VERSION_DIR="$VERSIONS_DIR/$VERSION"
    if [ -L "$ENGINE_DIR" ] && [ -x "$VERSION_DIR/ABHost" ] &&
        [ "$(real_dir "$ENGINE_DIR")" = "$(real_dir "$VERSION_DIR")" ]; then
        sweep_versions "$VERSION_DIR"
        echo "ABKit $VERSION is already installed in $ENGINE_DIR"
        return
    fi

    # A version folder with its host is complete: it is renamed into place
    # whole. One without (a partial copy) is replaced.
    if ! [ -x "$VERSION_DIR/ABHost" ]; then
        mkdir -p "$VERSIONS_DIR"
        rm -rf "$STAGING"
        mkdir "$STAGING"
        echo "Downloading $FILE_NAME..."
        if [ -t 2 ]; then
            progress="--progress-bar"
        else
            progress="--silent"
        fi
        curl -fSL "$progress" --connect-timeout 10 --speed-limit 1024 --speed-time 30 --retry 3 \
            "$DOWNLOAD_URL" -o "$STAGING/$FILE_NAME"
        ACTUAL_SHA256="$(sha256_of "$STAGING/$FILE_NAME")"
        if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
            echo "Checksum mismatch for $FILE_NAME: expected $EXPECTED_SHA256, got $ACTUAL_SHA256"
            exit 1
        fi
        tar -xzf "$STAGING/$FILE_NAME" -C "$STAGING"
        rm -f "$STAGING/$FILE_NAME"
        if ! [ -x "$STAGING/abkit/ABHost" ]; then
            echo "$FILE_NAME holds no abkit/ABHost executable"
            exit 1
        fi
        if ! host_starts "$STAGING/abkit"; then
            echo ""
            echo "✗ ABKit $VERSION cannot start here:"
            tr -d '\000' < "$STAGING/hello.out" | sed 's/^/    /'
            exit 1
        fi
        echo "$VERSION" > "$STAGING/abkit/VERSION"
        rm -rf "$VERSION_DIR"
        mv "$STAGING/abkit" "$VERSION_DIR"
    fi
    point_link "$VERSION_DIR"
    sweep_versions "$VERSION_DIR"

    echo ""
    echo "✓ Installed ABKit $VERSION to $ENGINE_DIR"
    echo "omp's browser and Tern use it from there, and omp updates it to newer releases."
    echo "Other agents can run it as an MCP server: $ENGINE_DIR/ABHost --mcp"
}

# Remove the engine link (or plain folder) and every version nothing runs
# from. omp's install lock goes with the last version.
uninstall_engine() {
    MANAGER="$(engine_manager)"
    if [ -n "$MANAGER" ]; then
        echo "ABKit in $ENGINE_DIR is managed by $MANAGER; stop $MANAGER managing it to remove it"
        exit 1
    fi
    assert_folder_idle

    removed=""
    if [ -L "$ENGINE_DIR" ]; then
        echo "Removing $ENGINE_DIR"
        rm -f "$ENGINE_DIR"
        removed=1
    elif [ -d "$ENGINE_DIR" ]; then
        echo "Removing $ENGINE_DIR"
        remove_dir "$ENGINE_DIR"
        removed=1
    fi
    kept=""
    for folder in "$VERSIONS_DIR"/* "$VERSIONS_DIR"/.[!.]*; do
        path_exists "$folder" || continue
        running="$(processes_in "$folder")"
        if [ -n "$running" ]; then
            echo "Kept $folder: process ${running% } runs from it"
            kept=1
            continue
        fi
        echo "Removing $folder"
        remove_dir "$folder"
        removed=1
    done
    if [ -z "$kept" ]; then
        rmdir "$VERSIONS_DIR" 2>/dev/null || true
        rm -f "$LIB_DIR/abkit.install.lock"
    fi

    if [ -z "$removed" ]; then
        echo "No ABKit install found in $ENGINE_DIR"
        return
    fi
    echo ""
    echo "✓ Uninstalled ABKit"
    if [ -n "$kept" ]; then
        echo "Re-run with --uninstall once nothing runs from the versions kept."
    fi
    echo "omp downloads it again when its browser needs it; turn its browser.webkit setting off (or set PI_BROWSER_WEBKIT=0) to stop that."
}

if [ -n "$UNINSTALL" ]; then
    uninstall_engine
else
    install_engine
fi
