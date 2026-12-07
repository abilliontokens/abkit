#!/bin/sh
# Builds what the macOS engine needs to look like Safari to a server and that Homebrew does not
# provide (../safari-deps.sh), cross-compiled like the engine (toolchain.cmake) into
# WEBKIT_DARWIN_DEPS:
# - libsoup with Brotli, with the HTTP/2 preface, the ALPN list and the request header order
#   Safari sends (patches/libsoup-safari.patch);
# - libgioboringssl.so, a GIO TLS backend on BoringSSL that sends Safari's ClientHello and asks the
#   Security framework for trust: glib-networking's OpenSSL backend
#   (patches/glib-networking-boringssl.patch) with the sources in Source/GIOBoringSSL, linked
#   statically against BoringSSL (patches/boringssl-safari-client-hello.patch);
# - soup-get, a client for checking the two without the engine.
# The poured bottles provide what they link (GLib, nghttp2, Brotli, zstd, libpsl, SQLite); the host
# runs meson, ninja, cmake and GLib's tools (glib-mkenums).
#
# Usage: build-deps.sh [clean]
#   clean   removes the build directories and the prefix first (downloads and sources are kept)
# Environment, as build-engine.sh sets it: WEBKIT_DARWIN_ARCH, WEBKIT_DARWIN_SDK,
# WEBKIT_DARWIN_PREFIX (the poured bottles), WEBKIT_DARWIN_DEPS (the prefix this fills; its build
# directories go beside it, in build/), WEBKIT_DARWIN_PKG_CONFIG_LIBDIR, WEBKIT_LLVM_BIN and
# MACOSX_DEPLOYMENT_TARGET.
#
# Afterwards configure-wpe-darwin.sh finds libsoup in the prefix and package-engine.sh copies
# libsoup and the TLS module into the engine directory. To try them alone on a Mac:
#   GIO_EXTRA_MODULES=DEPS/lib/gio/modules GIO_USE_TLS=boringssl DEPS/bin/soup-get https://tls.peet.ws/api/all
set -e

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
arch=$WEBKIT_DARWIN_ARCH
sdk=$WEBKIT_DARWIN_SDK
[ -n "$arch" ] && [ -n "$sdk" ] && [ -n "$WEBKIT_DARWIN_DEPS" ] && [ -n "$WEBKIT_DARWIN_PREFIX" ] && [ -n "$MACOSX_DEPLOYMENT_TARGET" ] ||
	{ echo "$0: run by build-engine.sh, which sets WEBKIT_DARWIN_* and MACOSX_DEPLOYMENT_TARGET" >&2; exit 2; }
downloads=$here/downloads
sources=$here/src
prefix=$WEBKIT_DARWIN_DEPS
build=$(dirname "$prefix")/build
llvm=${WEBKIT_LLVM_BIN:+$WEBKIT_LLVM_BIN/}
# Homebrew keeps lld in a formula of its own, so the linker may be on PATH only.
ld64=$(command -v "${llvm}ld64.lld" || command -v ld64.lld) || { echo "$0: no ld64.lld" >&2; exit 1; }
SAFARI_DEPS_CMAKE_ARGS="-DCMAKE_TOOLCHAIN_FILE=$here/toolchain.cmake"
. "$root/WebKitBuild/safari-deps.sh"

if [ "$1" = clean ]; then
	rm -rf "$build" "$prefix"
fi
mkdir -p "$downloads" "$sources" "$build" "$prefix"

safari_deps_meson
safari_deps_fetch
safari_deps_build_boringssl

# meson cross-compiles libsoup with the engine's compiler and flags. sqlite is keg-only; without its
# directory libsoup would use the system's while the engine uses Homebrew's. The build machine's
# lookups (GLib's glib-mkenums) stay the host's.
case $arch in
arm64) cpu_family=aarch64 ;;
x86_64) cpu_family=x86_64 ;;
esac
quote() {
	printf "'%s'" "$1"
}
compile="$(quote "--target=$arch-apple-macos"), $(quote -isysroot), $(quote "$sdk"), $(quote "-mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET")"
link="$compile, $(quote "--ld-path=$ld64"), '-mlinker-version=907'"
cat > "$build/meson-cross.ini" <<EOF
[binaries]
c = $(quote "${llvm}clang")
cpp = $(quote "${llvm}clang++")
objc = $(quote "${llvm}clang")
ar = $(quote "${llvm}llvm-ar")
strip = $(quote "${llvm}llvm-strip")
pkg-config = 'pkg-config'

[built-in options]
c_args = [$compile]
cpp_args = [$compile]
objc_args = [$compile]
c_link_args = [$link]
cpp_link_args = [$link]
objc_link_args = [$link]

[properties]
pkg_config_libdir = $(quote "$WEBKIT_DARWIN_PREFIX/opt/sqlite/lib/pkgconfig:$WEBKIT_DARWIN_PKG_CONFIG_LIBDIR")

[host_machine]
system = 'darwin'
subsystem = 'macos'
kernel = 'xnu'
cpu_family = '$cpu_family'
cpu = '$arch'
endian = 'little'
EOF
safari_deps_build_libsoup --cross-file "$build/meson-cross.ini" >/dev/null

(export PKG_CONFIG_LIBDIR="$WEBKIT_DARWIN_PKG_CONFIG_LIBDIR"; safari_deps_build_gioboringssl)

mkdir -p "$prefix/bin"
"${llvm}clang" --target="$arch-apple-macos" -isysroot "$sdk" -mmacosx-version-min="$MACOSX_DEPLOYMENT_TARGET" \
	--ld-path="$ld64" -mlinker-version=907 -O2 -o "$prefix/bin/soup-get" "$here/soup-get.c" \
	$(PKG_CONFIG_LIBDIR="$prefix/lib/pkgconfig:$WEBKIT_DARWIN_PREFIX/opt/sqlite/lib/pkgconfig:$WEBKIT_DARWIN_PKG_CONFIG_LIBDIR" pkg-config --cflags --libs libsoup-3.0)

echo "built into $prefix:"
ls -l "$prefix/lib/libsoup-3.0.0.dylib" "$prefix/lib/gio/modules/libgioboringssl.so" "$prefix/bin/soup-get"
