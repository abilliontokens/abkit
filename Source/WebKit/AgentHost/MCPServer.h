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

// MCP mode (`ABHost --mcp`): a Model Context Protocol server on the standard
// streams, newline-delimited JSON-RPC 2.0, serving clients of the handshake
// era (`initialize`, up to 2025-11-25) and of the 2026-07-28 revision
// (per-request `_meta`, `server/discover`). Its one tool, `browser`, runs
// JavaScript cells in a ScriptRuntime, one at a time, in the order asked.

#include "Json.h"
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <optional>
#include <string>

namespace AgentHost {

class Host;
class ScriptRuntime;
class Transport;
struct CellOutput;

class MCPServer {
public:
    // `quit` is called once, with the process's exit status, when the client is done.
    MCPServer(Host&, std::function<void(int)>&& quit);
    ~MCPServer();

    // Starts the runtime (with the prelude of `preludeDirectory`, when not empty) and serves the two
    // descriptors. Returns false, having said why on standard error, when the runtime cannot run.
    bool start(int input, int output, const std::string& preludeDirectory);
    // Drops the runtime and writes out what is still queued.
    void stop();

private:
    struct Call {
        // The request's id, as JSON text.
        std::string id;
        std::string code;
        unsigned timeout;
        // Whether the request is of the 2026-07-28 revision.
        bool modern;
    };

    void handleMessage(std::string&&);
    void handleClosed(const char* error);
    void handleRequest(const std::string& id, const std::string& method, const Json& params, bool modern);
    void handleCancelled(const Json& params);
    void callTool(const std::string& id, const Json& params, bool modern);
    void runNext();
    void cellFinished(CellOutput&&);

    void sendResult(const std::string& id, Json& result, bool modern);
    void sendError(const std::string& id, int code, std::string_view message, const Json& data = { });

    Host& m_host;
    std::function<void(int)> m_quit;
    std::unique_ptr<ScriptRuntime> m_runtime;
    std::shared_ptr<Transport> m_transport;
    std::deque<Call> m_queue;
    std::optional<Call> m_running;
    // Counts the cells run, so that a finished cell's answer goes to its own request.
    uint64_t m_lastRun { 0 };
    // Set by stop(): what arrives later is not looked at.
    bool m_stopped { false };
};

} // namespace AgentHost
