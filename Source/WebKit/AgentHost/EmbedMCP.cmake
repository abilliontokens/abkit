# Writes OUTPUT, a source defining AgentHost::mcpToolDescription() (TOOL_DESCRIPTION's text) and
# AgentHost::mcpPrelude() (the *.js files of PRELUDE_DIR, in name order, joined into one script), which
# MCP mode embeds. Run by the build whenever one of them changes, or a script is added or removed
# (cmake -DTOOL_DESCRIPTION=… -DPRELUDE_DIR=… -DOUTPUT=… -P EmbedMCP.cmake).

# A file's bytes as the elements of a C array (bytes, not a string literal, which compilers limit in length).
function(bytes_of path variable)
    file(READ "${path}" hex HEX)
    string(REGEX REPLACE "([0-9a-f][0-9a-f])" "0x\\1," hex "${hex}")
    string(REGEX REPLACE "(0x..,0x..,0x..,0x..,0x..,0x..,0x..,0x..,0x..,0x..,0x..,0x..,0x..,0x..,0x..,0x..,)" "\\1\n" hex "${hex}")
    set(${variable} "${hex}" PARENT_SCOPE)
endfunction()

set(description "")
if (EXISTS "${TOOL_DESCRIPTION}")
    bytes_of("${TOOL_DESCRIPTION}" description)
endif ()

file(GLOB scripts "${PRELUDE_DIR}/*.js")
list(SORT scripts)
set(prelude "")
foreach (script IN LISTS scripts)
    bytes_of("${script}" bytes)
    # A newline between files, so that one ending in a line comment does not swallow the next.
    string(APPEND prelude "${bytes}0x0a,\n")
endforeach ()

set(source "// Written by EmbedMCP.cmake from MCP/browser.md and MCP/prelude/*.js.
#include <cstddef>
#include <string_view>
namespace AgentHost {
static const unsigned char toolDescription[] = {
${description}0x00 };
static const unsigned char prelude[] = {
${prelude}0x00 };
std::string_view mcpToolDescription() { return { reinterpret_cast<const char*>(toolDescription), sizeof(toolDescription) - 1 }; }
std::string_view mcpPrelude() { return { reinterpret_cast<const char*>(prelude), sizeof(prelude) - 1 }; }
} // namespace AgentHost
")
file(WRITE "${OUTPUT}" "${source}")
