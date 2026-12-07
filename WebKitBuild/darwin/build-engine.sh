#!/bin/sh
# Builds the macOS engine for TARGET (darwin-arm64 or darwin-x64) from nothing and packages it into
# OUT_DIR (package-engine.sh): a cross-compilation with clang and LLVM's ld64.lld against the macOS
# SDK and Homebrew's bottles of the formulas beside this script (formulas) with their runtime
# dependencies, poured into a sysroot of their own (bottles.py), then build-deps.sh,
# configure-wpe-darwin.sh and the build. The engine needs macOS 26 (MACOSX_DEPLOYMENT_TARGET below);
# darwin-x64 builds against Homebrew's last Intel bottles (macOS 14's).
#
# Runner: ubuntu-24.04 (x64; ubuntu-24.04-arm works too), for either target. It installs what is
# missing, with sudo:
#   apt: cmake ninja-build pkgconf python3 python3-venv perl ruby gperf unifdef yasm libglib2.0-dev
#        libglib2.0-dev-bin g++ git file patch zip xz-utils curl ca-certificates gnupg ccache, and
#        clang-23 lld-23 llvm-23 from apt.llvm.org (llvm-toolchain-noble-23)
#   clang's builtins for macOS (libclang_rt.osx.a, which apt.llvm.org's clang lacks) into its
#   resource directory, built from LLVM 23.1.7's compiler-rt
#   the macOS 26.1 SDK (github.com/joseluisq/macosx-sdks) into darwin/sdk
#   rcodesign 0.29.0 (GitHub release binary) into darwin/tools
# On another Linux distribution the same tools have to be installed already. On macOS it needs
# Homebrew's llvm, lld, cmake, ninja, pkgconf, gperf, yasm and glib (for GLib's tools); the SDK
# and rcodesign it fetches as on Linux. yasm assembles libvpx's x86 code for darwin-x64.
# Nothing it runs at build time is Apple's: ANGLE's Metal shaders and WTF's MIG stubs come compiled
# ahead from darwin/apple-tools, which apple-tools.sh regenerates on a Mac when this script reports
# them out of date.
#
# Environment:
#   CCACHE_DIR             compile through ccache with this cache
#   WEBKIT_DARWIN_SDK      an unpacked macOS SDK to use instead of darwin/sdk's
#   WEBKIT_LLVM_BIN        the LLVM tools' directory (default: /usr/lib/llvm-23/bin, or Homebrew's
#                          llvm)
#   JOBS, NICE             ninja's parallelism (default: as many jobs as the memory carries, at most
#                          one per CPU; WebKitBuild/ninja.sh) and the build's niceness (default: 10)
#   BUILD_MINUTES          build the engine for at most that long, then exit 3; running again
#                          resumes
#   MACOS_SIGN_P12, MACOS_SIGN_P12_PASSWORD
#                          the Developer ID package-engine.sh signs with (else ad hoc)
# Intermediate files stay in darwin/work/TARGET (the sysroot, build-deps.sh's prefix and builds) and
# WebKitBuild/wpe-darwin-ARCH (the engine's build).
#
# Usage: build-engine.sh darwin-arm64|darwin-x64 OUT_DIR
set -e
case $1 in
darwin-arm64) arch=arm64 ;;
darwin-x64) arch=x86_64 ;;
*) echo "usage: $0 darwin-arm64|darwin-x64 OUT_DIR" >&2; exit 2 ;;
esac
[ -n "$2" ] || { echo "usage: $0 darwin-arm64|darwin-x64 OUT_DIR" >&2; exit 2; }
target=$1
mkdir -p "$2"
out=$(cd "$2" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
llvm_version=23
sdk_version=26.1
sdk_sha256=beee7212d265a6d2867d0236cc069314b38d5fb3486a6515734e76fa210c784c
rcodesign_version=0.29.0

sudo_if_needed() {
	if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi
}

# The runners' name resolution fails now and then: package lists and downloads are retried.
apt_get() {
	sudo_if_needed apt-get -q -o Acquire::Retries=5 "$@"
}
apt_update() {
	for attempt in 1 2 3 4 5; do
		apt_get update && return 0
		sleep $((attempt * 10))
	done
	return 1
}
download() {
	curl -fsSL --retry 5 --retry-all-errors --retry-delay 5 "$@"
}
sha256() {
	if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}

case $(uname -s) in
Linux)
	if command -v apt-get >/dev/null; then
		packages="cmake ninja-build pkgconf python3 python3-venv perl ruby gperf unifdef yasm libglib2.0-dev libglib2.0-dev-bin g++ git file patch zip xz-utils curl ca-certificates gnupg"
		[ -n "$CCACHE_DIR" ] && packages="$packages ccache"
		missing=
		for package in $packages clang-$llvm_version lld-$llvm_version llvm-$llvm_version; do
			dpkg -s "$package" >/dev/null 2>&1 || missing="$missing $package"
		done
		if [ -n "$missing" ]; then
			export DEBIAN_FRONTEND=noninteractive
			apt_update
			apt_get install -y --no-install-recommends $packages
			if ! dpkg -s "llvm-$llvm_version" >/dev/null 2>&1; then
				codename=$(. /etc/os-release && echo "$VERSION_CODENAME")
				download https://apt.llvm.org/llvm-snapshot.gpg.key | sudo_if_needed tee /etc/apt/trusted.gpg.d/apt.llvm.org.asc >/dev/null
				echo "deb http://apt.llvm.org/$codename/ llvm-toolchain-$codename-$llvm_version main" \
					| sudo_if_needed tee /etc/apt/sources.list.d/llvm-$llvm_version.list >/dev/null
				apt_update
			fi
			apt_get install -y --no-install-recommends clang-$llvm_version lld-$llvm_version llvm-$llvm_version
		fi
		: "${WEBKIT_LLVM_BIN:=/usr/lib/llvm-$llvm_version/bin}"
	else
		# Another distribution: the tools above are installed already, LLVM's on PATH.
		: "${WEBKIT_LLVM_BIN:=$(dirname "$(command -v clang || echo /usr/bin/clang)")}"
	fi
	rcodesign_asset=apple-codesign-$rcodesign_version-$(uname -m)-unknown-linux-musl
	case $(uname -m) in
	x86_64) rcodesign_sha256=dbe85cedd8ee4217b64e9a0e4c2aef92ab8bcaaa41f20bde99781ff02e600002 ;;
	aarch64) rcodesign_sha256=4af92c87ddf52f5f2d1258a3b4e56c7dcb8f1b2468df744976c5f139e031961f ;;
	*) echo "$0: no rcodesign for $(uname -m) hosts" >&2; exit 1 ;;
	esac
	;;
Darwin)
	: "${WEBKIT_LLVM_BIN:=$(brew --prefix llvm)/bin}"
	# Homebrew keeps lld in a formula of its own.
	PATH=$PATH:$(brew --prefix lld)/bin
	rcodesign_asset=apple-codesign-$rcodesign_version-macos-universal
	rcodesign_sha256=d98372d5524226ccf9dc0eda03d4e4f5826182dabb2fc3f2bd303ed9113a748d
	;;
*)
	echo "$0: cross-compiles from Linux or macOS only" >&2
	exit 1
	;;
esac
export WEBKIT_LLVM_BIN
for tool in clang llvm-otool llvm-install-name-tool llvm-strip llvm-ar; do
	[ -x "$WEBKIT_LLVM_BIN/$tool" ] || { echo "$0: no $tool in $WEBKIT_LLVM_BIN" >&2; exit 1; }
done
ld64=$(command -v "$WEBKIT_LLVM_BIN/ld64.lld" || command -v ld64.lld) || { echo "$0: no ld64.lld in $WEBKIT_LLVM_BIN or on PATH" >&2; exit 1; }
echo "build-engine: $target on $(uname -sm), LLVM $("$WEBKIT_LLVM_BIN/clang" --version | head -n 1)"

# Nothing of the build may come from tools that only run on macOS: what it takes from them must be
# what darwin/apple-tools holds for these sources.
if ! (cd "$root" && sha256 -c --quiet WebKitBuild/darwin/apple-tools/inputs.sha256); then
	echo "$0: WebKitBuild/darwin/apple-tools is out of date for the sources above: run" \
		"WebKitBuild/darwin/apple-tools.sh on a Mac with Xcode and commit the result" >&2
	exit 1
fi

# rcodesign, which signs the engine; fetched again when the one there is another host's.
tools=$here/tools
RCODESIGN=$tools/rcodesign-$rcodesign_version/rcodesign
if ! "$RCODESIGN" --version >/dev/null 2>&1; then
	mkdir -p "$tools"
	download -o "$tools/rcodesign.tar.gz" \
		"https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F$rcodesign_version/$rcodesign_asset.tar.gz"
	echo "$rcodesign_sha256  $tools/rcodesign.tar.gz" | sha256 -c - >/dev/null || { echo "$0: rcodesign: checksum mismatch" >&2; exit 1; }
	rm -rf "$tools/rcodesign-$rcodesign_version"
	mkdir -p "$tools/rcodesign-$rcodesign_version"
	tar -xzf "$tools/rcodesign.tar.gz" -C "$tools/rcodesign-$rcodesign_version" --strip-components 1
	rm "$tools/rcodesign.tar.gz"
fi
export RCODESIGN

# The macOS SDK.
if [ -z "$WEBKIT_DARWIN_SDK" ]; then
	WEBKIT_DARWIN_SDK=$here/sdk/MacOSX$sdk_version.sdk
	if [ ! -f "$WEBKIT_DARWIN_SDK/SDKSettings.json" ]; then
		mkdir -p "$here/sdk"
		download -o "$here/sdk/sdk.tar.xz" \
			"https://github.com/joseluisq/macosx-sdks/releases/download/$sdk_version/MacOSX$sdk_version.sdk.tar.xz"
		echo "$sdk_sha256  $here/sdk/sdk.tar.xz" | sha256 -c - >/dev/null || { echo "$0: the SDK: checksum mismatch" >&2; exit 1; }
		rm -rf "$WEBKIT_DARWIN_SDK"
		tar -xJf "$here/sdk/sdk.tar.xz" -C "$here/sdk"
		rm "$here/sdk/sdk.tar.xz"
	fi
fi
export WEBKIT_DARWIN_SDK

# clang's builtins for macOS, libclang_rt.osx.a (complex division and the like, which macOS's own
# libraries lack), which the clang driver links into every macOS binary when its resource directory
# has them. apt.llvm.org's clang is built for Linux only, so they are built here, for both Mac
# architectures, from compiler-rt's sources with compiler-rt's own build, as LLVM's releases build
# them; Homebrew's clang has them.
builtins=$("$WEBKIT_LLVM_BIN/clang" -print-resource-dir)/lib/darwin/libclang_rt.osx.a
if [ ! -f "$builtins" ]; then
	llvm_tag=llvmorg-23.1.7
	llvm_commit=6532c21545b74e8dbc62183785d397da73e2442e
	llvm_src=$here/src/llvm-project
	if [ "$(git -C "$llvm_src" rev-parse HEAD 2>/dev/null)" != "$llvm_commit" ]; then
		rm -rf "$llvm_src"
		git clone -q --depth 1 --filter=blob:none --sparse --branch "$llvm_tag" \
			https://github.com/llvm/llvm-project "$llvm_src"
		git -C "$llvm_src" sparse-checkout set compiler-rt/cmake compiler-rt/include compiler-rt/lib/builtins \
			compiler-rt/lib/profile third-party/siphash cmake llvm/cmake/modules
		[ "$(git -C "$llvm_src" rev-parse HEAD)" = "$llvm_commit" ] || { echo "$0: $llvm_tag is not $llvm_commit" >&2; exit 1; }
	fi
	rm -rf "$here/work/builtins"
	cmake -S "$llvm_src/compiler-rt/lib/builtins" -B "$here/work/builtins" -G Ninja -DCMAKE_BUILD_TYPE=Release \
		-DCMAKE_SYSTEM_NAME=Darwin -DCMAKE_OSX_SYSROOT="$WEBKIT_DARWIN_SDK" \
		-DCMAKE_C_COMPILER="$WEBKIT_LLVM_BIN/clang" -DCMAKE_CXX_COMPILER="$WEBKIT_LLVM_BIN/clang++" \
		-DCMAKE_ASM_COMPILER="$WEBKIT_LLVM_BIN/clang" -DCMAKE_C_COMPILER_TARGET=arm64-apple-macos \
		-DCMAKE_CXX_COMPILER_TARGET=arm64-apple-macos -DCMAKE_ASM_COMPILER_TARGET=arm64-apple-macos \
		-DCMAKE_AR="$WEBKIT_LLVM_BIN/llvm-ar" -DCMAKE_RANLIB="$WEBKIT_LLVM_BIN/llvm-ranlib" \
		-DCMAKE_LIPO="$WEBKIT_LLVM_BIN/llvm-lipo" \
		-DCMAKE_EXE_LINKER_FLAGS="--ld-path=$ld64 -mlinker-version=907" \
		-DCOMPILER_RT_STANDALONE_BUILD=ON -DLLVM_CMAKE_DIR="$llvm_src/llvm/cmake/modules" \
		-DDARWIN_macosx_CACHED_SYSROOT="$WEBKIT_DARWIN_SDK" -DDARWIN_macosx_OVERRIDE_SDK_VERSION="$sdk_version" \
		-DDARWIN_osx_ARCHS="arm64;x86_64" -DDARWIN_osx_BUILTIN_ARCHS="arm64;x86_64" \
		-DCOMPILER_RT_ENABLE_IOS=OFF -DCOMPILER_RT_ENABLE_WATCHOS=OFF -DCOMPILER_RT_ENABLE_TVOS=OFF \
		-DCOMPILER_RT_ENABLE_XROS=OFF >/dev/null
	ninja -C "$here/work/builtins" >/dev/null
	sudo_if_needed mkdir -p "$(dirname "$builtins")"
	sudo_if_needed cp "$here/work/builtins/lib/darwin/libclang_rt.osx.a" "$builtins"
	echo "build-engine: built clang's builtins for macOS into $builtins"
fi

export MACOSX_DEPLOYMENT_TARGET=26.0
export WEBKIT_DARWIN_ARCH=$arch
work=$here/work/$target
export WEBKIT_DARWIN_PREFIX=$work/sysroot
export WEBKIT_DARWIN_DEPS=$work/deps

python3 "$here/bottles.py" --arch "$arch" --macos "${MACOSX_DEPLOYMENT_TARGET%%.*}" "$WEBKIT_DARWIN_PREFIX" \
	$(sed 's/#.*//' "$here/formulas")
# The .pc files Homebrew keeps for the libraries macOS has (libffi, zlib, libxml2, ...), which the
# bottles' own name, where Homebrew keeps them (Library/Homebrew/os/mac/pkgconfig of Homebrew/brew
# 7.0.19, in darwin/pkgconfig), pointing at the SDK.
system_pc=$WEBKIT_DARWIN_PREFIX/Homebrew/Library/Homebrew/os/mac/pkgconfig
mkdir -p "$system_pc"
for pc in "$here"/pkgconfig/*.pc; do
	sed "s|^homebrew_sdkroot=.*|homebrew_sdkroot=$WEBKIT_DARWIN_SDK|" "$pc" > "$system_pc/$(basename "$pc")"
done
# Where Homebrew's pkg-config looks by default: the .pc files the prefix links, then the system's.
export WEBKIT_DARWIN_PKG_CONFIG_LIBDIR="$WEBKIT_DARWIN_PREFIX/lib/pkgconfig:$WEBKIT_DARWIN_PREFIX/share/pkgconfig:$system_pc"

sh "$here/build-deps.sh"

if [ -n "$CCACHE_DIR" ]; then
	command -v ccache >/dev/null || { echo "$0: CCACHE_DIR is set but there is no ccache" >&2; exit 1; }
	mkdir -p "$CCACHE_DIR"
	export CCACHE_DIR
	export CCACHE_BASEDIR="$root"
	: "${CCACHE_MAXSIZE:=8G}"
	export CCACHE_MAXSIZE
	# What ccache needs to reuse objects compiled against a precompiled header (toolchain.cmake).
	export CCACHE_SLOPPINESS=pch_defines,time_macros,include_file_mtime,include_file_ctime
	launcher=ccache
	ccache -z >/dev/null
else
	launcher=
fi
sh "$root/WebKitBuild/configure-wpe-darwin.sh" "$arch" \
	-DCMAKE_C_COMPILER_LAUNCHER="$launcher" -DCMAKE_CXX_COMPILER_LAUNCHER="$launcher" \
	-DCMAKE_OBJC_COMPILER_LAUNCHER="$launcher" -DCMAKE_OBJCXX_COMPILER_LAUNCHER="$launcher"

build=$root/WebKitBuild/wpe-darwin-$arch
NICE=${NICE:-10} sh "$root/WebKitBuild/ninja.sh" "$build"
[ -n "$launcher" ] && ccache -s

sh "$root/WebKitBuild/package-engine.sh" "$build" "$out"
