#!/bin/sh
# Configures the WPE port for macOS on arm64 or x86_64, with every Linux-only
# piece off, into WebKitBuild/wpe-darwin-ARCH: cross-compiled from a Linux or
# macOS host with clang (darwin/toolchain.cmake) against the macOS SDK and the
# Homebrew bottles darwin/build-engine.sh fetches and pours.
# Usage: configure-wpe-darwin.sh arm64|x86_64 [extra cmake args]
# Environment, as darwin/build-engine.sh sets it: WEBKIT_DARWIN_SDK,
# WEBKIT_DARWIN_PREFIX (the poured bottles), WEBKIT_DARWIN_DEPS
# (darwin/build-deps.sh's prefix), WEBKIT_DARWIN_PKG_CONFIG_LIBDIR (where the
# prefix's .pc files are), WEBKIT_LLVM_BIN and MACOSX_DEPLOYMENT_TARGET.
#
# On, as in Safari: media, Web Audio, MediaStream, WebRTC, MSE, WebCodecs
# (GStreamer from Homebrew, without its GL sink, and the bundled libwebrtc),
# WebGL and WebGPU (ANGLE and the Metal backend, in the web process),
# WebAuthn, gamepads, pointer lock, the PDF.js viewer, and the DeviceMotion,
# DeviceOrientation and GestureEvent interfaces (a Mac has no motion or
# orientation sensors and the headless host sends no trackpad gestures, so the
# events exist without ever firing, as in Safari on a Mac).
# On as well: the <model> element's interface. No model player is linked into
# this port, so a <model> with a source ends the way it does with no player at
# all: its ready promise rejects and its fallback content renders.
# The HTTP cache is partitioned by top-level site wherever third-party storage
# is blocked, as Safari's is. PaymentRequest is there with no payment method
# behind it: canMakePayment() resolves false and show() rejects, as in Safari
# on a Mac without Apple Pay. Images are color managed (lcms2), and
# hyphens: auto hyphenates through CoreFoundation, as in Safari.
# Speech is on as well: synthesis speaks through the system's synthesizer and
# the recognition interface is present, ending in the permission error Safari
# ends in where the microphone has not been granted.
#
# Off: the GPU process and DMA-BUF frames (frames cross as IOSurfaces or
# shared memory), spell checking, WebXR, and autocapitalize, which macOS
# system WebKit does not have either.
#
# Encrypted Media is on, answered by the in-tree ClearKey CDM as Safari answers
# for org.w3.clearkey, and decrypted by this port's own webkitclearkey element
# (AES-128-CTR, CommonCrypto); Thunder is off, so no other key system is
# advertised.
# The legacy WebKitMediaKeys API is built too, so its interfaces exist as they
# do in Safari, but it claims no key system: the media engine has no path from a
# legacy CDM session to a decryptor.
#
# libsoup comes from darwin/build-deps.sh's prefix, ahead of Homebrew's: it has
# Brotli and sends the HTTP/2 preface and the header order Safari sends.
#
# The two things the build needs from Apple tools that run on macOS only, ANGLE's
# internal Metal shaders and the MIG stubs of WTF's Mach exception handler, come
# compiled ahead from darwin/apple-tools (darwin/apple-tools.sh).
set -e
arch=$1
case $arch in
arm64|x86_64) shift ;;
*) echo "usage: $0 arm64|x86_64 [extra cmake args]" >&2; exit 2 ;;
esac
root=$(cd "$(dirname "$0")/.." && pwd)
deps=$WEBKIT_DARWIN_DEPS
prefix=$WEBKIT_DARWIN_PREFIX
[ -f "$deps/lib/pkgconfig/libsoup-3.0.pc" ] || { echo "run WebKitBuild/darwin/build-engine.sh, or set its environment and run darwin/build-deps.sh first" >&2; exit 1; }
apple_tools=$root/WebKitBuild/darwin/apple-tools
# Keg-only formulas sit under opt/; the .pc files the prefix links and the macOS libraries' are
# where Homebrew's pkg-config looks by default. OpenSSL is openssl@3, the formula darwin/formulas
# names: openssl@4, which other formulas depend on, is linked into the prefix too.
export PKG_CONFIG_LIBDIR="$WEBKIT_DARWIN_PKG_CONFIG_LIBDIR"
exec cmake -S "$root" -B "$root/WebKitBuild/wpe-darwin-$arch" -G Ninja \
	-DCMAKE_TOOLCHAIN_FILE="$root/WebKitBuild/darwin/toolchain.cmake" \
	-DWEBKIT_DARWIN_ARCH="$arch" -DWEBKIT_DARWIN_SDK="$WEBKIT_DARWIN_SDK" \
	-DWEBKIT_DARWIN_PREFIX="$prefix" -DWEBKIT_DARWIN_DEPS="$deps" -DWEBKIT_LLVM_BIN="$WEBKIT_LLVM_BIN" \
	-DCMAKE_OSX_DEPLOYMENT_TARGET="$MACOSX_DEPLOYMENT_TARGET" \
	-DANGLE_METAL_INTERNAL_SHADERS="$apple_tools/mtl_internal_shaders_autogen.metallib" \
	-DWTF_MACH_EXCEPTIONS_STUBS="$apple_tools" \
	-DPORT=WPE -DCMAKE_BUILD_TYPE=Release \
	-DCMAKE_PREFIX_PATH="$deps;$prefix;$prefix/opt/icu4c;$prefix/opt/sqlite;$prefix/opt/curl;$prefix/opt/openssl@3" \
	-DOPENSSL_ROOT_DIR="$prefix/opt/openssl@3" \
	-DENABLE_TOOLS=OFF -DENABLE_API_TESTS=OFF -DENABLE_LAYOUT_TESTS=OFF -DENABLE_MINIBROWSER=OFF \
	-DENABLE_DOCUMENTATION=OFF -DENABLE_INTROSPECTION=OFF -DENABLE_JOURNALD_LOG=OFF \
	-DENABLE_WPE_PLATFORM_DRM=OFF -DENABLE_WPE_PLATFORM_WAYLAND=OFF -DENABLE_WPE_PLATFORM_HEADLESS=ON \
	-DENABLE_WPE_LEGACY_API=OFF -DENABLE_WPE_QT_API=OFF \
	-DUSE_ATK=OFF -DUSE_FLITE=OFF -DUSE_GBM=OFF -DUSE_LIBBACKTRACE=OFF -DUSE_LIBDRM=OFF \
	-DUSE_LIBHYPHEN=OFF -DUSE_SYSPROF_CAPTURE=OFF -DUSE_LCMS=ON \
	-DENABLE_BUBBLEWRAP_SANDBOX=OFF -DENABLE_VIDEO=ON -DENABLE_WEB_AUDIO=ON -DUSE_GSTREAMER=ON -DUSE_GSTREAMER_GL=OFF \
	-DENABLE_MEDIA_STREAM=ON -DENABLE_MEDIA_RECORDER=ON -DENABLE_WEB_CODECS=ON -DENABLE_MEDIA_SOURCE=ON -DENABLE_MEDIA_SOURCE_IN_WORKERS=ON \
	-DENABLE_WEB_RTC=ON -DENABLE_AV1=ON -DENABLE_WEBGPU=ON \
	-DENABLE_SPEECH_SYNTHESIS=ON -DENABLE_SPELLCHECK=OFF -DENABLE_GAMEPAD=ON -DENABLE_WEB_AUTHN=ON \
	-DENABLE_WEBDRIVER=OFF -DENABLE_GPU_PROCESS=OFF -DENABLE_PDFJS=ON -DENABLE_THUNDER=OFF \
	-DENABLE_WEBXR=OFF -DENABLE_ENCRYPTED_MEDIA=ON -DENABLE_LEGACY_ENCRYPTED_MEDIA=ON -DENABLE_WEBGL=ON \
	-DENABLE_POINTER_LOCK=ON \
	-DENABLE_PICTURE_IN_PICTURE_API=ON -DENABLE_VIDEO_PRESENTATION_MODE=ON -DENABLE_WIRELESS_PLAYBACK_TARGET=ON \
	-DENABLE_DEVICE_ORIENTATION=ON -DENABLE_MAC_GESTURE_EVENTS=ON \
	-DENABLE_AUTOCAPITALIZE=OFF \
	-DENABLE_MODEL_ELEMENT=ON \
	-DENABLE_NAVIGATOR_STANDALONE=ON \
	-DENABLE_CACHE_PARTITIONING=ON -DENABLE_PAYMENT_REQUEST=ON \
	"$@"
