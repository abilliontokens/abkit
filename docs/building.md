# Building

Every platform builds the WPE port with CMake and Ninja and packages the result as one relocatable engine
directory ([installing.md](installing.md)). One script per platform does all of it, as CI runs it:

```sh
WebKitBuild/<darwin|linux|win>/build-engine.sh TARGET OUT_DIR
```

`TARGET` is one of `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `linux-musl-x64`, `linux-musl-arm64`,
`windows-x64`, `windows-arm64`. With `CCACHE_DIR` set, compiles go through ccache. `WebKitBuild/smoke-engine.py
OUT_DIR` then checks the package: the host starts, loads a page, runs script, paints the page's images, captures a
frame and exits cleanly.
On macOS it also verifies pixel readback across two WebGL contexts with interleaved command-buffer
submission, including reading the older context after the newer context completes.

`python3 WebKitBuild/e2e-engine.py OUT_DIR [TEST...]` runs the macOS headless end-to-end tests for capability
negotiation, Mac key bindings, clipboard isolation, page context menus, live input, capture resolution, and the
Web Inspector's lifecycle, Mach presentation and menu selection. It compiles a small IOSurface receiver with the
system clang into a temporary directory; it opens no GUI windows, sends no desktop input and uses no network. Each test
has its own host, waits have timeouts, and the suite has a 110-second deadline. Other platforms print a skip.
Run without `TEST` names for the full suite; the script's usage lists the individual names. The
`clipboard-system` test is skipped unless `ABKIT_E2E_CLIPBOARD=1`: opting in overwrites the system pasteboard
and restores its previous **plain text only** (not images or other formats). All other tests leave it untouched.

The x64 targets compile for Nehalem (SSE4.2 and POPCNT, no AVX), the baseline Bun builds for; code using later
extensions (AVX2, AVX-512) is chosen at run time from what the CPU reports. Each configure script passes
`-march=nehalem` (macOS and Windows: their `toolchain.cmake`), so a Windows build directory configured before that
keeps its old flags until it is configured afresh.

CI (`.github/workflows/release.yml`) runs the eight builds on Linux runners (the macOS and Windows engines
cross-compiled), smoke-tests each on its own system, and on a `v<version>` tag publishes the archives to
build.stencil.so.

## macOS

`WebKitBuild/darwin/build-engine.sh darwin-arm64|darwin-x64 OUT_DIR` cross-compiles from Linux (CI: ubuntu-24.04
for both targets) or macOS with clang and LLVM's ld64.lld against the macOS 26.1 SDK; on Ubuntu it installs what
is missing itself (apt, LLVM from apt.llvm.org), elsewhere the header of the script lists what it needs (macOS:
Homebrew's llvm, lld, cmake, ninja, pkgconf, gperf, yasm and glib). Its steps:

1. It fetches the SDK (github.com/joseluisq/macosx-sdks) and rcodesign; builds clang's builtins for macOS
   (`libclang_rt.osx.a`, from LLVM's compiler-rt) into clang's resource directory when clang has none, as
   apt.llvm.org's has none; and pours Homebrew's bottles of
   `WebKitBuild/darwin/formulas` with their runtime dependencies into `WebKitBuild/darwin/work/TARGET/sysroot`
   (`WebKitBuild/darwin/bottles.py`, with LLVM's `llvm-otool` and `llvm-install-name-tool`): darwin-arm64 takes
   the bottles for macOS 26, darwin-x64 Homebrew's last Intel ones (macOS 14's), as Homebrew no longer builds any.
2. `WebKitBuild/darwin/build-deps.sh`: libsoup with Safari's HTTP/2 preface, ALPN list and request header order
   (`patches/libsoup-safari.patch`), and glib-networking's TLS backend on BoringSSL with Safari's ClientHello
   (`Source/GIOBoringSSL`, `patches/`), into `WebKitBuild/darwin/work/TARGET/deps` (shared steps in
   `WebKitBuild/safari-deps.sh`). Sources are pinned by version and checksum.
3. `WebKitBuild/configure-wpe-darwin.sh arm64|x86_64` configures `WebKitBuild/wpe-darwin-ARCH` with
   `WebKitBuild/darwin/toolchain.cmake`.
4. `ninja -C WebKitBuild/wpe-darwin-ARCH`.
5. `WebKitBuild/package-engine.sh BUILD_DIR OUT_DIR`: the library, helpers, host, viewer and extension, libsoup
   and the TLS backend, the inspector's frontend, and every Homebrew library they load, rewired to `@rpath` inside
   the package; GStreamer's plugins and scanner, and fontconfig's configuration, which the engine finds through
   `useBundledRuntimePathsIfPresent()` (`Source/WebCore/platform/graphics/BundledRuntime.cpp`). Plugins for
   desktop toolkits, X11, GL and Python are left out.

Steps 2 to 5 read the environment build-engine.sh sets; their headers list it.

Nothing the build runs is Apple's. What it needs from Apple tools that run on macOS only is compiled ahead and
committed in `WebKitBuild/darwin/apple-tools`: ANGLE's internal Metal shaders (Xcode's Metal toolchain; the engine
loads them as a binary, `Source/ThirdParty/ANGLE/PlatformWPE.cmake`, since compiled from source in each web process
they cost it up to two seconds before its first page loads) and the MIG stubs of WTF's Mach exception handler.
build-engine.sh refuses to build when a source they come from changed since (an ANGLE or WTF update):
`WebKitBuild/darwin/apple-tools.sh` regenerates them on a Mac with Xcode and its Metal toolchain (`xcodebuild
-downloadComponent MetalToolchain`).

`package-engine.sh` signs every executable and library with rcodesign, ad hoc, or with the Developer ID in the
PKCS #12 file `MACOS_SIGN_P12` names (`MACOS_SIGN_P12_PASSWORD` its password): then with the hardened runtime and
a secure timestamp, the executables with `WebKitBuild/darwin/entitlements.plist` (JIT, microphone, camera).
`APPLE_API_KEY_ID=… APPLE_API_ISSUER_ID=… WebKitBuild/darwin/notarize-engine.sh OUT_DIR KEY_P8` notarizes such a
package with an App Store Connect API key, through rcodesign too. Releases do both, with the Developer ID and key
Tern's releases use (the workflow's `MACOS_CERTIFICATE_P12` and `APPLE_API_KEY_*` secrets).

The engine has what Safari has: media through GStreamer (played silently), Web Audio, MediaStream, WebRTC (the
bundled libwebrtc), MSE, WebCodecs, Encrypted Media (ClearKey), WebGL and WebGPU, WebAuthn, gamepads, pointer
lock, PDF.js, speech, device orientation and gesture events, `<model>`, an HTTP cache partitioned by top-level site,
color-managed images (lcms2), `hyphens: auto` (through CoreFoundation), and `PaymentRequest` with no payment method
behind it, as in Safari without Apple Pay; `configure-wpe-darwin.sh` says why each is on or off. It runs on
macOS 26 and later (its deployment target, which the bottles it bundles are built for). It draws with Metal (through
ANGLE), so it needs a Metal device: every Mac that runs a current macOS has one, but a virtual machine without a GPU
(GitHub's Intel macOS runners) does not, and there pages fail to load. CI smoke-tests both targets on an
Apple-silicon Mac, darwin-x64 under Rosetta.

## Linux

`WebKitBuild/linux/build-engine.sh linux-x64|linux-arm64|linux-musl-x64|linux-musl-arm64 OUT_DIR` builds in a
container; the host needs only Docker (CI: vmon for x64, Blacksmith for arm64; another architecture works through
emulation, slowly). The container is `WebKitBuild/linux/Dockerfile.glibc` (Ubuntu 22.04, clang 20) or
`Dockerfile.musl` (Alpine 3.22, with apt.llvm.org's clang 20 on its own glibc compiling for Alpine: under musl's
allocator clang builds the engine about 1.8 times slower), and in it:

1. `WebKitBuild/linux/build-deps.sh` builds pinned sources: the same Safari-shaped libsoup and BoringSSL TLS
   module as macOS (shared steps in `WebKitBuild/safari-deps.sh`, plus `linux/patches/`), Mesa for EGL/GLES on
   llvmpipe, and on glibc a newer GLib, Brotli and fontconfig, and libjxl (on a static Highway), which Ubuntu
   22.04 lacks: JPEG XL decodes on every Linux engine.
2. `WebKitBuild/configure-wpe-linux.sh BUILD_DIR DEPS_PREFIX`, then `ninja`.
3. `WebKitBuild/package-engine-linux.sh BUILD_DIR OUT_DIR DEPS_PREFIX`: every library but the C library (and on
   glibc libstdc++ and libgcc_s) goes into `lib/` behind `$ORIGIN` run paths, with GStreamer's plugins and
   scanner, fontconfig's configuration and DejaVu as a last-resort font, xkb keymaps and (musl) ICU data, found
   through `useBundledRuntimePathsIfPresent()`. Packaging fails if `ldd` reports a missing library or symbol
   version.

A glibc engine runs on glibc 2.35 and later (Ubuntu 22.04, Debian 12, Fedora 36 and newer) with the system's
libstdc++; a musl engine on musl 1.2.5 and later with nothing else from the system. The feature set is macOS's
(media through GStreamer, Web Audio, MediaStream, WebRTC, MSE, WebCodecs, ClearKey Encrypted Media through
OpenSSL, WebGL, PDF.js, speech through Flite, and Safari's TLS handshake), drawn in software. Off on Linux:
WebGPU (the tree's only implementation is Metal's), WebAuthn (its UI-process code is Cocoa's), the bubblewrap
sandbox and libhyphen, so `hyphens: auto` does not hyphenate (neither relocates). The Safari-matching runtime
defaults of macOS apply on Linux too.

## Windows

`WebKitBuild/win/build-engine.sh windows-x64|windows-arm64 OUT_DIR` cross-compiles from Linux (CI: ubuntu-24.04
for both targets) with clang-cl and lld-link; on Ubuntu it installs what is missing itself (apt, LLVM from
apt.llvm.org, `xwin`), elsewhere the header of the script lists what it needs (macOS: Homebrew's llvm and lld,
and `xwin`). Its steps:

1. `xwin` splats the Windows SDK and the MSVC CRT (accepting Microsoft's license); `WebKitBuild/win/fetch-deps.py
   x64|arm64` fetches MSYS2's `clang64`/`clangarm64` GLib stack (GLib, libsoup, HarfBuzz, ICU, fontconfig, …)
   and clang's Windows builtins. All of them are C libraries on the UCRT, so the MSVC-ABI build links them as
   they are.
2. `WebKitBuild/configure-wpe-win.sh x64|arm64` configures `WebKitBuild/wpe-win-ARCH` with
   `WebKitBuild/win/toolchain.cmake`.
3. `ninja -C WebKitBuild/wpe-win-ARCH`.
4. `WebKitBuild/package-engine-win.sh x64|arm64 BUILD_DIR OUT_DIR`: the DLL, helpers, `ABHost.exe`,
   `extensions/ABHostExtension.dll`, the inspector's frontend, every DLL they import from the build or the MSYS2
   sysroot, GIO's OpenSSL TLS module (over the Windows certificate store) and fontconfig's configuration, which
   GIO and fontconfig find relative to their own DLLs.

The CRT is linked statically ("hybrid CRT": vcruntime and the C++ library in every module, the UCRT from
Windows), so the engine needs no Visual C++ redistributable and every module shares one heap. With `CCACHE_DIR`
set, compiles go through ccache, provided the source path does not begin like a clang-cl option (`/Users`,
`/work`).

Images are color managed (lcms2) and AVIF and JPEG XL decode (libavif, libjxl); `fetch-deps.py` takes them from
MSYS2 with their codec libraries (dav1d, aom, rav1e, SVT-AV1, highway, Brotli), and the package ships those DLLs.
The site-partitioned HTTP cache and `PaymentRequest` (no payment method) are on, as on macOS and Linux.
Off on Windows, each needing port work: media (GStreamer, and with it Web Audio, MediaStream, WebRTC, MSE,
WebCodecs, Encrypted Media), WebGL and WebGPU, the GPU process, gamepads, WebAuthn and speech. TLS is MSYS2's
stock libsoup and OpenSSL, not Safari's handshake. The web process draws with Direct3D 11, falling back to the WARP
software renderer where there is no hardware device.
