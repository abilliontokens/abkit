# Cross-compiles for macOS (arm64 or x86_64) from a Linux or macOS host with
# clang and LLVM's ld64.lld, against an unpacked macOS SDK and the Homebrew
# bottles bottles.py poured into a sysroot of their own: the engine
# (configure-wpe-darwin.sh) and build-deps.sh's BoringSSL and TLS module.
#
# WEBKIT_DARWIN_ARCH (arm64 or x86_64), WEBKIT_DARWIN_SDK (the SDK's directory),
# WEBKIT_DARWIN_PREFIX (the poured bottles), WEBKIT_DARWIN_DEPS (build-deps.sh's
# prefix) and WEBKIT_LLVM_BIN (the directory of clang, ld64.lld and the llvm-*
# tools; without it they are looked for on PATH), each a cache variable or else
# an environment variable. The deployment target is CMAKE_OSX_DEPLOYMENT_TARGET,
# or else MACOSX_DEPLOYMENT_TARGET (build-engine.sh exports it).
foreach (_var IN ITEMS WEBKIT_DARWIN_ARCH WEBKIT_DARWIN_SDK WEBKIT_DARWIN_PREFIX WEBKIT_DARWIN_DEPS WEBKIT_LLVM_BIN)
    if (NOT ${_var})
        set(${_var} "$ENV{${_var}}")
    endif ()
endforeach ()
# try_compile projects read this file again, without the cache.
list(APPEND CMAKE_TRY_COMPILE_PLATFORM_VARIABLES
    WEBKIT_DARWIN_ARCH WEBKIT_DARWIN_SDK WEBKIT_DARWIN_PREFIX WEBKIT_DARWIN_DEPS WEBKIT_LLVM_BIN)

if (WEBKIT_DARWIN_ARCH STREQUAL "x86_64")
    # Nehalem (SSE4.2, POPCNT, no AVX), Bun's baseline; code for later
    # extensions is picked at run time.
    set(WEBKIT_DARWIN_CPU_FLAGS -march=nehalem)
elseif (NOT WEBKIT_DARWIN_ARCH STREQUAL "arm64")
    message(FATAL_ERROR "WEBKIT_DARWIN_ARCH is arm64 or x86_64, not '${WEBKIT_DARWIN_ARCH}'")
endif ()
if (NOT EXISTS "${WEBKIT_DARWIN_SDK}/SDKSettings.json")
    message(FATAL_ERROR "WEBKIT_DARWIN_SDK names no macOS SDK: '${WEBKIT_DARWIN_SDK}'")
endif ()
if (NOT CMAKE_OSX_DEPLOYMENT_TARGET)
    if (NOT DEFINED ENV{MACOSX_DEPLOYMENT_TARGET})
        message(FATAL_ERROR "set CMAKE_OSX_DEPLOYMENT_TARGET or MACOSX_DEPLOYMENT_TARGET (darwin/build-engine.sh exports it)")
    endif ()
    set(CMAKE_OSX_DEPLOYMENT_TARGET "$ENV{MACOSX_DEPLOYMENT_TARGET}" CACHE STRING "")
endif ()

set(CMAKE_SYSTEM_NAME Darwin)
set(CMAKE_SYSTEM_PROCESSOR ${WEBKIT_DARWIN_ARCH})
set(CMAKE_OSX_ARCHITECTURES ${WEBKIT_DARWIN_ARCH} CACHE STRING "")
set(CMAKE_OSX_SYSROOT ${WEBKIT_DARWIN_SDK} CACHE PATH "")

if (WEBKIT_LLVM_BIN)
    set(WEBKIT_LLVM_HINTS HINTS "${WEBKIT_LLVM_BIN}" NO_DEFAULT_PATH)
endif ()
find_program(WEBKIT_CLANG clang ${WEBKIT_LLVM_HINTS} REQUIRED)
find_program(WEBKIT_CLANGXX clang++ ${WEBKIT_LLVM_HINTS} REQUIRED)
find_program(WEBKIT_LLVM_AR llvm-ar ${WEBKIT_LLVM_HINTS} REQUIRED)
find_program(WEBKIT_LLVM_RANLIB llvm-ranlib ${WEBKIT_LLVM_HINTS} REQUIRED)
find_program(WEBKIT_LLVM_INSTALL_NAME_TOOL llvm-install-name-tool ${WEBKIT_LLVM_HINTS} REQUIRED)
# Homebrew keeps lld in a formula of its own, so the linker may be on PATH only.
find_program(WEBKIT_LD64_LLD ld64.lld HINTS "${WEBKIT_LLVM_BIN}" REQUIRED)

foreach (_lang IN ITEMS C OBJC ASM)
    set(CMAKE_${_lang}_COMPILER ${WEBKIT_CLANG} CACHE FILEPATH "")
    set(CMAKE_${_lang}_COMPILER_TARGET ${WEBKIT_DARWIN_ARCH}-apple-macos)
endforeach ()
foreach (_lang IN ITEMS CXX OBJCXX)
    set(CMAKE_${_lang}_COMPILER ${WEBKIT_CLANGXX} CACHE FILEPATH "")
    set(CMAKE_${_lang}_COMPILER_TARGET ${WEBKIT_DARWIN_ARCH}-apple-macos)
endforeach ()
set(CMAKE_AR ${WEBKIT_LLVM_AR} CACHE FILEPATH "")
set(CMAKE_RANLIB ${WEBKIT_LLVM_RANLIB} CACHE FILEPATH "")
set(CMAKE_INSTALL_NAME_TOOL ${WEBKIT_LLVM_INSTALL_NAME_TOOL} CACHE FILEPATH "")
set(CMAKE_LINKER ${WEBKIT_LD64_LLD} CACHE FILEPATH "")

# clang shapes what it compiles and links for the linker version it is told,
# and ld64.lld does what Apple's ld 907 did: clang then passes
# -platform_version, the only spelling of the deployment target ld64.lld takes,
# and calls Objective-C methods through objc_msgSend$ stubs, not the
# objc_msgSendClass$ ones only later Apple linkers make (on a Mac clang assumes
# the system's ld otherwise).
set(WEBKIT_DARWIN_LINKER_VERSION -mlinker-version=907)
# Precompiled headers without their inputs' timestamps: the same headers make
# the same PCH in every build directory, so that ccache finds what was compiled
# against it in another one.
foreach (_lang IN ITEMS C CXX OBJC OBJCXX)
    set(CMAKE_${_lang}_FLAGS_INIT "${WEBKIT_DARWIN_CPU_FLAGS} ${WEBKIT_DARWIN_LINKER_VERSION} -Xclang -fno-pch-timestamp")
endforeach ()
# C++ compiles against the SDK's libc++ headers, those of the libc++ macOS has,
# also where clang has headers of its own (Homebrew's, a newer libc++).
foreach (_lang IN ITEMS CXX OBJCXX)
    string(APPEND CMAKE_${_lang}_FLAGS_INIT " -stdlib++-isystem ${WEBKIT_DARWIN_SDK}/usr/include/c++/v1")
endforeach ()
set(WEBKIT_DARWIN_LINKER_FLAGS "--ld-path=${WEBKIT_LD64_LLD} ${WEBKIT_DARWIN_LINKER_VERSION}")
set(CMAKE_EXE_LINKER_FLAGS_INIT "${WEBKIT_DARWIN_LINKER_FLAGS}")
set(CMAKE_SHARED_LINKER_FLAGS_INIT "${WEBKIT_DARWIN_LINKER_FLAGS}")
set(CMAKE_MODULE_LINKER_FLAGS_INIT "${WEBKIT_DARWIN_LINKER_FLAGS}")

# Darwin's run paths, which older CMake turns on on a Mac host only.
set(CMAKE_USER_MAKE_RULES_OVERRIDE "${CMAKE_CURRENT_LIST_DIR}/override.cmake")

set(CMAKE_FIND_ROOT_PATH "${WEBKIT_DARWIN_DEPS}" "${WEBKIT_DARWIN_PREFIX}" "${WEBKIT_DARWIN_SDK}")
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_PACKAGE ONLY)
# The prefixes' programs are macOS's, which this host may not run, so
# find_program never takes one: configure-wpe-darwin.sh names the prefixes in
# CMAKE_PREFIX_PATH, whose bin directories find_program searches first. Their
# glib-compile-resources, pkg-config and python come from the host instead.
file(GLOB WEBKIT_DARWIN_PROGRAM_DIRS LIST_DIRECTORIES true
    "${WEBKIT_DARWIN_DEPS}/bin" "${WEBKIT_DARWIN_PREFIX}/bin" "${WEBKIT_DARWIN_PREFIX}/sbin"
    "${WEBKIT_DARWIN_PREFIX}/opt/*/bin" "${WEBKIT_DARWIN_PREFIX}/opt/*/sbin")
list(APPEND CMAKE_IGNORE_PATH ${WEBKIT_DARWIN_PROGRAM_DIRS})

# What Source/cmake/WebKitXcodeSDK.cmake derives from the macOS SDK with xcrun
# when it configures on a Mac without a toolchain file.
file(READ "${WEBKIT_DARWIN_SDK}/SDKSettings.json" _sdk_settings)
string(JSON WEBKIT_SDK_VERSION GET "${_sdk_settings}" Version)
set(WEBKIT_SDK_NAME macosx)
set(WK_PLATFORM_NAME macosx)
set(WEBKIT_PLATFORM_NAME MacOSX)
set(WEBKIT_SDK_SYSTEM_NAME Darwin)
set(WEBKIT_SDK_TARGET_OS macosx)
set(WEBKIT_SDK_MODULE_OS macos)
set(WEBKIT_SDK_SYSTEM_PREFIX "")
set(WEBKIT_TOOLCHAIN_NAME XcodeDefault)
set(WEBKIT_SDK_IS_MACOS ON)
set(WEBKIT_PLATFORM_MAC ON)
set(WEBKIT_SDK_MIN_VERSION_FLAG "-mmacosx-version-min=${CMAKE_OSX_DEPLOYMENT_TARGET}")
set(USE_APPLE_INTERNAL_SDK OFF CACHE BOOL "")
