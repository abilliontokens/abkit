if (is_apple)
    # On an Apple OS ANGLE is the EGL itself, drawing with Metal as it does
    # for the Cocoa port; none of the system-EGL sources below apply.
    include(PlatformCocoa.cmake)
    # Unlike the Cocoa port, WPE uses one share group from several threads at
    # once: Skia's painting workers, the compositor and the main thread, and
    # every WebGL context hands its drawing buffer's texture to the
    # compositor through it. Shared objects and their name tables are only
    # synchronized with the share-context lock, here one mutex per share
    # group as in ANGLE's own build (BUILD.gn).
    list(APPEND ANGLE_DEFINITIONS
        ANGLE_ENABLE_SHARE_CONTEXT_LOCK=1
        ANGLE_ENABLE_CONTEXT_MUTEX=1
    )
    # The Cocoa port links the Quartz umbrella framework on a Mac. Its PDF and Quick Look parts load
    # the system's WebKit into every process, which then holds two copies of the WebRTC classes.
    # QuartzCore is the part ANGLE uses.
    if (QUARTZ_LIBRARY MATCHES "Quartz\\.framework")
        find_library(QUARTZCORE_LIBRARY QuartzCore)
        list(REMOVE_ITEM ANGLEGLESv2_LIBRARIES ${QUARTZ_LIBRARY})
        list(APPEND ANGLEGLESv2_LIBRARIES ${QUARTZCORE_LIBRARY})
    endif ()

    # The Metal backend draws its blits, clears and mipmaps with an internal shader library.
    # Compiled from source as each web process starts, it costs that process up to two seconds
    # whenever the system's Metal compiler cache misses (a new engine build, an evicted cache),
    # and the page's first load waits behind it. It is loaded as a binary instead
    # (ANGLE_METAL_HAS_PREBUILT_INTERNAL_SHADERS, as in ANGLE's own build, BUILD.gn):
    # ANGLE_METAL_INTERNAL_SHADERS names the library Apple's Metal toolchain compiled from
    # src/libANGLE/renderer/metal/shaders/mtl_internal_shaders_autogen.metal. The toolchain runs
    # on macOS only and WPE for an Apple OS is cross-compiled (WebKitBuild/darwin), so the
    # library is compiled ahead of the build (WebKitBuild/darwin/apple-tools.sh); one library
    # serves every Mac.
    set(ANGLE_METAL_INTERNAL_SHADERS "" CACHE FILEPATH "ANGLE's internal Metal shader library (.metallib), compiled from mtl_internal_shaders_autogen.metal")
    if (NOT EXISTS "${ANGLE_METAL_INTERNAL_SHADERS}")
        message(FATAL_ERROR "ANGLE_METAL_INTERNAL_SHADERS names no file ('${ANGLE_METAL_INTERNAL_SHADERS}'): WebKitBuild/configure-wpe-darwin.sh sets it to WebKitBuild/darwin/apple-tools/mtl_internal_shaders_autogen.metallib")
    endif ()
    set(_angle_metal_dir "${CMAKE_CURRENT_BINARY_DIR}/metal")
    set(_angle_metal_header "${_angle_metal_dir}/mtl_internal_shaders_metallib.h")
    add_custom_command(
        OUTPUT ${_angle_metal_header}
        COMMAND ${CMAKE_COMMAND} -E make_directory ${_angle_metal_dir}
        COMMAND ${PYTHON_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/src/libANGLE/renderer/metal/shaders/embed_in_header.py
            --source ${ANGLE_METAL_INTERNAL_SHADERS} --variable-name gDefaultMetallib --header ${_angle_metal_header}
        DEPENDS ${ANGLE_METAL_INTERNAL_SHADERS} ${CMAKE_CURRENT_SOURCE_DIR}/src/libANGLE/renderer/metal/shaders/embed_in_header.py
        VERBATIM)
    list(APPEND ANGLE_SOURCES ${_angle_metal_header})
    list(APPEND ANGLE_PRIVATE_INCLUDE_DIRECTORIES ${_angle_metal_dir})
    list(APPEND ANGLE_DEFINITIONS ANGLE_METAL_HAS_PREBUILT_INTERNAL_SHADERS)
    return ()
endif ()

if (is_win)
    # On Windows ANGLE is the EGL itself too, drawing with Direct3D 11 as it
    # does for the Win port.
    include(PlatformWin.cmake)
    # Unlike the Win port, WPE draws from several threads at once (Skia's
    # painting workers, the compositor, the main thread), each with its own
    # context. Direct3D 11 contexts share one device context and one state
    # cache per display, so every call must hold the global lock and treat a
    # call on another context than the last as a context switch; without
    # both, tiles repainted after the first frame drew with another thread's
    # state (missing or garbage pixels) or crashed in StateManager11. EGL
    # calls hold the global lock too (global_state.h): eglSwapBuffers on the
    # compositor thread presented while the painting workers drew, and
    # Intel's threaded driver crashed in its Present. The lock is recursive,
    # as some EGL entry points hold it already.
    list(APPEND ANGLE_DEFINITIONS
        ANGLE_ENABLE_SHARE_CONTEXT_LOCK=1
        ANGLE_FORCE_CONTEXT_CHECK_EVERY_CALL=1
        ANGLE_ENABLE_GLOBAL_MUTEX_RECURSION=1
    )
    # The web process presents into its embedder's window: with a flip-model
    # swap chain at most one frame ahead (see NativeWindow11Win32.cpp).
    list(APPEND ANGLE_DEFINITIONS ANGLE_HWND_FLIP_MODEL_SWAP_CHAIN=1)
    return ()
endif ()

if (is_android)
    list(APPEND ANGLE_DEFINITIONS ANGLE_PLATFORM_ANDROID)
else ()
    list(APPEND ANGLE_DEFINITIONS ANGLE_PLATFORM_LINUX EGL_NO_PLATFORM_SPECIFIC_TYPES)
endif ()
include(linux.cmake)

if (USE_OPENGL)
    # Enable GLSL compiler output.
    list(APPEND ANGLE_DEFINITIONS ANGLE_ENABLE_GLSL)
endif ()

if (USE_ANGLE_EGL OR ENABLE_WEBGL)
    list(APPEND ANGLE_SOURCES
        ${gl_backend_sources}

        ${angle_system_utils_sources_linux}
        ${angle_system_utils_sources_posix}

        ${angle_dma_buf_sources}

        ${libangle_gl_egl_dl_sources}
        ${libangle_gl_egl_sources}
        ${libangle_gl_sources}

        ${libangle_gpu_info_util_sources}
        ${libangle_gpu_info_util_linux_sources}
    )

    list(APPEND ANGLE_DEFINITIONS
        ANGLE_ENABLE_OPENGL
        USE_SYSTEM_EGL
    )

    list(APPEND ANGLEGLESv2_LIBRARIES
        ${CMAKE_DL_LIBS}
        Threads::Threads
    )
endif ()
