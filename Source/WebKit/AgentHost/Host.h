/*
 * Copyright (C) 2026 Stencil
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions
 * are met:
 * 1. Redistributions of source code must retain the above copyright
 *    notice, this list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright
 *    notice, this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
 * "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
 * LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
 * A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
 * HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
 * SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
 * LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
 * DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
 * THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
 * (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */

#pragma once

// The protocol's process side: the handshake, the envelope, the operations
// that belong to no block (`open`, `blocks`, `clipboard`) and what blocks
// share: the display, the website data stores and the frame stream. Requests
// come from the frame stream or, in MCP mode, from the process's own scripts.

#include "Json.h"
#include "Present.h"
#include "Transport.h"
#include "Utilities.h"
#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <utility>
#include <wpe/webkit.h>
#include <wpe/wpe-platform.h>

namespace AgentHost {

class Block;

// The protocol's revision, which the welcome reports. It goes up with each fix or change a client may
// need (a client refuses a host older than it needs); a new capability is an op the welcome lists instead.
// Hosts without one are revision 0. 1: a navigation after a process swap no longer waits out the
// responsiveness timeout and reloads, dropped navigations and opened media files no longer fail pages.
// 2: a full capture honors a crop in document coordinates.
constexpr unsigned protocolRevision = 2;

// The build's identity, written by BuildIdentity.cmake.
extern const char buildCommit[];
extern const char buildDate[];

// The answer one request is owed. It is given once: by whoever handles the
// request, or with a failure when the last holder lets go of it unanswered
// (the block closed, the page went away).
class Responder {
public:
    // Where the answer goes, as the JSON text `{"ok":VALUE}` or `{"error":{"kind","message"}}`: into a
    // frame to the client, or to the script in this process that asked.
    using Sink = std::function<void(std::string_view answer)>;

    explicit Responder(Sink&&);
    ~Responder();

    void ok(std::string_view value = "{}");
    void ok(const Json& value) { ok(value.serialize()); }
    void fail(const char* kind, std::string_view message);
    void invalid(std::string_view message) { fail("invalid", message); }
    void notFound(std::string_view message) { fail("not_found", message); }
    void unsupported(std::string_view message) { fail("unsupported", message); }
    void failed(std::string_view message) { fail("failed", message); }

    // What is said when the request is dropped without an answer.
    void setUnansweredMessage(std::string&& message) { m_unanswered = std::move(message); }

    // Whether the request has its answer.
    bool answered() const { return m_answered; }

private:
    void send(std::string_view body);

    Sink m_sink;
    std::string m_unanswered { "the browser block closed before answering" };
    bool m_answered { false };
};

using Reply = std::shared_ptr<Responder>;

// The scales a block renders at (device pixels per CSS pixel).
constexpr double minScale = 0.25;
constexpr double maxScale = 8;

// The `scale` member of `open` and `viewport` (device pixels per CSS pixel, `minScale` to `maxScale`), left as it
// is when missing. Returns false after refusing the request.
bool readScale(const Json& operation, double& scale, const Reply&);

class Host {
public:
    // `dataDirectory`: where profiles keep their website data; empty for none (every profile is then ephemeral).
    // `inspectorAddress`: HOST:PORT a remote inspector serves the host's views from; empty for none (nothing
    // about the engine changes, and the views stay uninspectable).
    Host(std::string&& dataDirectory, std::string&& inspectorAddress);
    ~Host();

    // Sets up the engine and the display. Returns false when the host cannot run.
    bool start();
    // Serves the frame protocol on the two descriptors. `quit` is called once, with the process's exit status,
    // when the client is done.
    void serve(int input, int output, std::function<void(int)>&& quit);
    // Closes every block and writes out what is still queued.
    void stop();

    // Handles one `browser` op (the body of a request) from inside the process, as a frame's: `sink` gets the
    // answer, maybe before this returns.
    void request(const Json& operation, Responder::Sink&&);

    // Whether a remote inspector serves the host's views. It is what the `--inspector` option names.
    bool inspectorEnabled() const { return !m_inspectorAddress.empty(); }

    WPEDisplay* display() const { return m_display.get(); }
    // The context of every block's web view: it loads the host's extension into their web processes.
    WebKitWebContext* context() const { return m_context.get(); }
    // The token tagging this process's calls into frames.
    const std::string& frameToken() const { return m_frameToken; }
    // A directory for what is not to outlive this process: made when first asked for, removed by stop().
    // Empty when it cannot be made.
    const std::string& temporaryDirectory();
#if defined(_WIN32)
    // Whether pages draw with the GPU. They do until a web process crashes in the graphics stack (a display
    // driver, Direct3D or ANGLE), which the host's web process extension writes down in a file of the host's;
    // from then on pages draw in software, which leaves the GPU and its driver out.
    bool drawsWithGPU();
#endif
    // Dark or light appearance. It is the display's, so every block's: the last request wins.
    void setDarkAppearance(bool);
    // Applies the system's appearance: the Mac's (dark or light) on macOS, light elsewhere.
    void followSystemAppearance();

    // A new block for a page's Web Inspector, whose page the engine made in `view` (Block::openInspector()).
    std::shared_ptr<Block> adoptInspector(WPEView*);
    // Closes block `identifier`, if it is one.
    void endBlock(uint64_t identifier);

    // The client a `present` target names (`{"mach":NAME}` on macOS), reached once and shared by every block
    // presented to it. Null, after failing `reply`, when it cannot be reached.
    std::shared_ptr<PresentClient> presentClient(const Json& target, const Reply&);

private:
    void handleFrame(std::string&&);
    void handleClosed(const char* error);
    void dispatch(const Json& operation, const Reply&);

    void open(const Json& operation, const Reply&);
    void listBlocks(const Reply&);
    void clipboard(const Json& operation, const Reply&);
    void clearProfile(const Json& operation, const Reply&);
    void preconnect(const Json& operation, const Reply&);
    void closeBlock(uint64_t, const Reply&);
    void presentClientGone(const std::string& service);

    GRef<WebKitNetworkSession> sessionForProfile(const std::optional<std::string>& profile);
    GRef<WebKitNetworkSession> sessionInDirectory(const std::string& directory);

    std::string m_dataDirectory;
    std::string m_inspectorAddress;
    std::string m_temporaryDirectory;
    uint64_t m_lastPrivateStore { 0 };
    std::function<void(int)> m_quit;
    std::shared_ptr<Transport> m_transport;
    GRef<WPEDisplay> m_display;
    GRef<WebKitWebContext> m_context;
    std::map<std::string, GRef<WebKitNetworkSession>> m_sessions;
    std::map<uint64_t, std::shared_ptr<Block>> m_blocks;
    // The clients blocks are presented to, by service.
    std::map<std::string, std::shared_ptr<PresentClient>> m_presentClients;
    uint64_t m_lastBlock { 0 };
    std::string m_frameToken;
#if defined(_WIN32)
    // Where web processes write down a crash in the graphics stack (the module's path), in the temporary
    // directory; empty until the first web process starts, or without that directory.
    std::string m_graphicsCrashFile;
    bool m_drawsWithGPU { true };
#endif
};

} // namespace AgentHost
