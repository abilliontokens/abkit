# Read after the platform's rules (toolchain.cmake names it CMAKE_USER_MAKE_RULES_OVERRIDE).
# CMake 3.28 (Ubuntu 24.04's) turns on Darwin's run paths only when the host's macOS is 10.5 or
# later (Platform/Darwin.cmake): on another host every library took its build path as install name,
# and everything linking it that path. This is the flag it sets on a Mac.
set(CMAKE_SHARED_LIBRARY_RUNTIME_C_FLAG "-Wl,-rpath,")
