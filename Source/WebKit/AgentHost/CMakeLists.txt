# ABHost runs the engine as a headless browser for a parent process, which drives it over the
# host's standard streams. It is an embedder like any other: it uses the installed API only.

set(ABHost_SOURCES
    Block.cpp
    BlockCapture.cpp
    BlockInput.cpp
    BlockNetwork.cpp
    BlockPage.cpp
    BlockPresent.cpp
    BlockScripts.cpp
    BlockSettings.cpp
    Display.cpp
    Host.cpp
    Image.cpp
    Json.cpp
    Keys.cpp
    MCPServer.cpp
    Platform.cpp
    Present.cpp
    ScriptRuntime.cpp
    Transport.cpp
    main.cpp
)

# MCP mode's tool description and prelude, embedded: every MCP/prelude/*.js, in name order. The glob is checked
# on every build, so that a script added or removed is picked up without touching this file.
file(GLOB ABHost_MCP_PRELUDE CONFIGURE_DEPENDS ${CMAKE_CURRENT_SOURCE_DIR}/MCP/prelude/*.js)
file(GLOB ABHost_MCP_DESCRIPTION CONFIGURE_DEPENDS ${CMAKE_CURRENT_SOURCE_DIR}/MCP/browser.md)
set(ABHost_MCP_RESOURCES ${CMAKE_CURRENT_BINARY_DIR}/MCPResources.cpp)
add_custom_command(
    OUTPUT ${ABHost_MCP_RESOURCES}
    COMMAND ${CMAKE_COMMAND} -DTOOL_DESCRIPTION=${CMAKE_CURRENT_SOURCE_DIR}/MCP/browser.md
        -DPRELUDE_DIR=${CMAKE_CURRENT_SOURCE_DIR}/MCP/prelude -DOUTPUT=${ABHost_MCP_RESOURCES}
        -P ${CMAKE_CURRENT_SOURCE_DIR}/EmbedMCP.cmake
    DEPENDS ${CMAKE_CURRENT_SOURCE_DIR}/EmbedMCP.cmake ${ABHost_MCP_PRELUDE} ${ABHost_MCP_DESCRIPTION}
    VERBATIM
)
list(APPEND ABHost_SOURCES ${ABHost_MCP_RESOURCES})

# The build's identity (its commit, and when it was built), which the welcome reports: written on
# every build, so that ABHost always says the build it is from.
set(ABHost_BUILD_IDENTITY ${CMAKE_CURRENT_BINARY_DIR}/BuildIdentity.cpp)
add_custom_target(ABHostBuildIdentity
    COMMAND ${CMAKE_COMMAND} -DSOURCE_DIR=${CMAKE_SOURCE_DIR} -DOUTPUT=${ABHost_BUILD_IDENTITY}
        -P ${CMAKE_CURRENT_SOURCE_DIR}/BuildIdentity.cmake
    BYPRODUCTS ${ABHost_BUILD_IDENTITY}
    VERBATIM
)
list(APPEND ABHost_SOURCES ${ABHost_BUILD_IDENTITY})
set(ABHost_DEPENDENCIES ABHostBuildIdentity)

set(ABHost_PRIVATE_INCLUDE_DIRECTORIES
    ${CMAKE_BINARY_DIR}
    ${DERIVED_SOURCES_WEBKIT_DIR}
    ${FORWARDING_HEADERS_WPE_DIR}
    ${FORWARDING_HEADERS_WPE_JSC_DIR}
    ${JavaScriptCoreGLib_DERIVED_SOURCES_DIR}
    ${JavaScriptCoreGLib_FRAMEWORK_HEADERS_DIR}
    ${WPEPlatform_DERIVED_SOURCES_DIR}
    ${WEBKIT_DIR}/WPEPlatform
)

set(ABHost_PRIVATE_LIBRARIES
    JPEG::JPEG
    PNG::PNG
    WebKit
)

if (APPLE)
    # The display's clipboard may be the Mac's general pasteboard.
    list(APPEND ABHost_SOURCES Pasteboard.mm)
    set_source_files_properties(Pasteboard.mm PROPERTIES COMPILE_OPTIONS -fobjc-arc)
    list(APPEND ABHost_PRIVATE_LIBRARIES "-framework AppKit")
    # Frames go to the client as IOSurfaces, over Mach messages.
    list(APPEND ABHost_PRIVATE_LIBRARIES "-framework IOSurface")
    # The Mac's appearance is read from the global preferences.
    list(APPEND ABHost_PRIVATE_LIBRARIES "-framework CoreFoundation")
endif ()

WEBKIT_EXECUTABLE_DECLARE(ABHost)
WEBKIT_EXECUTABLE(ABHost)

if (APPLE)
    # ABView puts the host's presented blocks in windows. It is a client of the host like any
    # other, in a process of its own: it links nothing of the engine.
    add_executable(ABView View/ABView.m)
    target_compile_options(ABView PRIVATE -fobjc-arc)
    target_link_libraries(ABView PRIVATE
        "-framework AppKit"
        "-framework Carbon"
        "-framework IOSurface"
        "-framework QuartzCore"
    )
endif ()

# The host loads its web process extension from "extensions" beside its own executable.
add_library(ABHostExtension MODULE Extension/AgentHostExtension.cpp)
target_include_directories(ABHostExtension PRIVATE
    ${CMAKE_BINARY_DIR}
    ${DERIVED_SOURCES_WEBKIT_DIR}
    ${FORWARDING_HEADERS_WPE_DIR}
    ${FORWARDING_HEADERS_WPE_JSC_DIR}
    ${JavaScriptCoreGLib_DERIVED_SOURCES_DIR}
    ${JavaScriptCoreGLib_FRAMEWORK_HEADERS_DIR}
)
target_link_libraries(ABHostExtension PRIVATE WebKit)
set_target_properties(ABHostExtension PROPERTIES
    LIBRARY_OUTPUT_DIRECTORY "${CMAKE_RUNTIME_OUTPUT_DIRECTORY}/extensions"
)
