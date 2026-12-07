#!/bin/sh
# Regenerates what the macOS engine's build takes from Apple tools that run on macOS only, into
# darwin/apple-tools beside this script, which is committed: build-engine.sh cross-compiles the
# engine from Linux, where none of these tools run.
# - mtl_internal_shaders_autogen.metallib: ANGLE's internal Metal shaders, compiled by Xcode's
#   Metal toolchain from mtl_internal_shaders_autogen.metal; the engine embeds it
#   (ANGLE_METAL_INTERNAL_SHADERS, Source/ThirdParty/ANGLE/PlatformWPE.cmake).
# - mach_exc.h, mach_excUser.c, MachExceptionsServer.h and mach_excServer.c: mig's stubs of
#   Source/WTF/wtf/mac/MachExceptions.defs (WTF_MACH_EXCEPTIONS_STUBS,
#   Source/WTF/wtf/PlatformWPE.cmake).
# - inputs.sha256: the checksums of the sources (and of this script) the outputs come from.
#   build-engine.sh checks them, so a build never pairs changed sources with stale outputs.
# Every output is the same for arm64 and x86_64.
#
# Run it on a Mac with Xcode and its Metal toolchain (`xcodebuild -downloadComponent
# MetalToolchain`) when build-engine.sh reports the outputs out of date, after an ANGLE or WTF
# update changed one of the sources, and commit the directory.
# Usage: apple-tools.sh
set -e
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
out=$here/apple-tools
shaders=Source/ThirdParty/ANGLE/src/libANGLE/renderer/metal/shaders/mtl_internal_shaders_autogen.metal
defs=Source/WTF/wtf/mac/MachExceptions.defs
[ "$(uname -s)" = Darwin ] || { echo "$0: runs on macOS, where Xcode's tools are" >&2; exit 1; }
if [ -z "$DEVELOPER_DIR" ]; then
	DEVELOPER_DIR=$(xcode-select -p)
	case $DEVELOPER_DIR in
	*/Contents/Developer) ;;
	*) DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer ;;
	esac
	export DEVELOPER_DIR
fi
xcrun -sdk macosx -f metal >/dev/null 2>&1 || {
	echo "$0: no Metal toolchain in $DEVELOPER_DIR: run xcodebuild -downloadComponent MetalToolchain" >&2
	exit 1
}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$root"
xcrun -sdk macosx metal -c "$shaders" -o "$work/shaders.air" --std=macos-metal2.1 -mmacosx-version-min=10.14
xcrun -sdk macosx metallib "$work/shaders.air" -o "$work/mtl_internal_shaders_autogen.metallib"
cp "$defs" "$work/"
(cd "$work" && xcrun -sdk macosx mig -header mach_exc.h -user mach_excUser.c \
	-sheader MachExceptionsServer.h -server mach_excServer.c \
	-DMACH_EXC_SERVER_TASKIDTOKEN_STATE -isysroot "$(xcrun -sdk macosx --show-sdk-path)" \
	MachExceptions.defs)

rm -rf "$out"
mkdir -p "$out"
for file in mtl_internal_shaders_autogen.metallib mach_exc.h mach_excUser.c MachExceptionsServer.h mach_excServer.c; do
	cp "$work/$file" "$out/"
done
shasum -a 256 "$shaders" "$defs" WebKitBuild/darwin/apple-tools.sh >"$out/inputs.sha256"
echo "apple-tools: regenerated $out with $(xcrun -sdk macosx metal --version | head -n 1)"
