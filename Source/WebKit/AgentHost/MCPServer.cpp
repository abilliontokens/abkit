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


#include "MCPServer.h"

#include "Host.h"
#include "ScriptRuntime.h"
#include "Transport.h"
#include <algorithm>
#include <cmath>

namespace AgentHost {

// The revision of per-request `_meta`, and the handshake-era revisions `initialize` negotiates, newest first.
static const char modernVersion[] = "2026-07-28";
// (Not 2025-03-26, whose clients may send batches, which this server does not take.)
static const char* const handshakeVersions[] = { "2025-11-25", "2025-06-18", "2024-11-05" };

static const char protocolVersionKey[] = "io.modelcontextprotocol/protocolVersion";
static const char clientCapabilitiesKey[] = "io.modelcontextprotocol/clientCapabilities";
static const char serverInfoKey[] = "io.modelcontextprotocol/serverInfo";

// JSON-RPC's error codes, and MCP's.
static constexpr int parseError = -32700;
static constexpr int invalidRequest = -32600;
static constexpr int methodNotFound = -32601;
static constexpr int invalidParams = -32602;
static constexpr int internalError = -32603;
static constexpr int unsupportedProtocolVersion = -32022;

// A cell's timeout, in seconds.
static constexpr unsigned defaultTimeout = 30;
static constexpr unsigned minTimeout = 1;
static constexpr unsigned maxTimeout = 300;

static const char toolName[] = "browser";

static Json serverInfo()
{
    auto info = Json::object();
    info.setString("name", "ABHost");
    info.setString("title", "ABKit browser");
    info.setString("version", buildCommit);
    return info;
}

static Json capabilities()
{
    auto tools = Json::object();
    tools.setBoolean("listChanged", false);
    auto result = Json::object();
    result.set("tools", tools);
    return result;
}

static Json tool()
{
    auto code = Json::object();
    code.setString("type", "string");
    code.setString("description", "JavaScript to run, with top-level await; `browser` drives the tabs");
    auto timeout = Json::object();
    timeout.setString("type", "number");
    timeout.setString("description", "Seconds the cell may run: default 30, 1 to 300");
    auto properties = Json::object();
    properties.set("code", code);
    properties.set("timeout", timeout);
    auto required = Json::array();
    required.append(Json::string("code"));
    auto schema = Json::object();
    schema.setString("type", "object");
    schema.set("properties", properties);
    schema.set("required", required);
    schema.setBoolean("additionalProperties", false);

    auto result = Json::object();
    result.setString("name", toolName);
    result.setString("title", "Browser");
    result.setString("description", mcpToolDescription());
    result.set("inputSchema", schema);
    return result;
}

MCPServer::MCPServer(Host& host, std::function<void(int)>&& quit)
    : m_host(host)
    , m_quit(std::move(quit))
{
}

MCPServer::~MCPServer() = default;

bool MCPServer::start(int input, int output, const std::string& preludeDirectory)
{
    m_runtime = std::make_unique<ScriptRuntime>(m_host);
    std::string error;
    if (!m_runtime->start(preludeDirectory, error)) {
        g_printerr("ABHost: %s\n", error.c_str());
        return false;
    }
    m_transport = std::make_shared<Transport>(input, output, Transport::Framing::Lines, [this](std::string&& message) {
        handleMessage(std::move(message));
    }, [this](const char* error) {
        handleClosed(error);
    });
    m_transport->start();
    return true;
}

void MCPServer::stop()
{
    // Nothing is taken from here on, not even what the loop still delivers while the host winds down.
    m_stopped = true;
    m_queue.clear();
    m_running.reset();
    m_runtime.reset();
    if (m_transport)
        m_transport->finish();
}

void MCPServer::handleClosed(const char* error)
{
    if (error)
        g_warning("the MCP stream broke: %s", error);
    if (auto quit = std::exchange(m_quit, nullptr))
        quit(error ? 1 : 0);
}

void MCPServer::handleMessage(std::string&& text)
{
    if (m_stopped || !m_quit)
        return;
    auto message = Json::parse(text);
    if (!message) {
        sendError("null", parseError, "a message is not JSON");
        return;
    }
    if (!message.isObject()) {
        sendError("null", invalidRequest, "a message is a JSON-RPC object (batches are not served)");
        return;
    }
    auto id = message.get("id");
    bool validId = id.isString() || id.isNumber();
    auto method = message.get("method");
    if (!method) {
        // A response: this server asks the client nothing, and answers no answer.
        if (validId && (message.get("result") || message.get("error")))
            return;
        sendError(validId ? id.serialize() : "null", invalidRequest, "a request names its `method`");
        return;
    }
    auto version = message.get("jsonrpc");
    if (!version.isString() || version.toString() != "2.0") {
        sendError(validId ? id.serialize() : "null", invalidRequest, "a message is JSON-RPC 2.0 (`\"jsonrpc\": \"2.0\"`)");
        return;
    }
    if (!method.isString()) {
        sendError(validId ? id.serialize() : "null", invalidRequest, "`method` is a string");
        return;
    }
    if (id && !validId) {
        sendError("null", invalidRequest, "a request's `id` is a string or a number");
        return;
    }
    auto name = method.toString();
    auto params = message.get("params");
    if (params && !params.isObject()) {
        if (id)
            sendError(id.serialize(), invalidParams, "`params` is an object");
        return;
    }
    if (!id) {
        if (name == "notifications/cancelled")
            handleCancelled(params);
        // Other notifications (`notifications/initialized`, progress, roots) need nothing.
        return;
    }

    // A request carrying its revision in `_meta` is of the 2026-07-28 era, served statelessly; one without is of
    // the handshake era, which this server serves without asking for the handshake first.
    auto meta = params ? params.get("_meta") : Json();
    auto requested = meta.isObject() ? meta.get(protocolVersionKey) : Json();
    bool modern = false;
    if (requested) {
        if (!requested.isString() || requested.toString() != modernVersion) {
            auto supported = Json::array();
            supported.append(Json::string(modernVersion));
            auto data = Json::object();
            data.set("supported", supported);
            data.set("requested", requested);
            sendError(id.serialize(), unsupportedProtocolVersion, "Unsupported protocol version", data);
            return;
        }
        if (!meta.get(clientCapabilitiesKey).isObject()) {
            sendError(id.serialize(), invalidParams, std::string("a 2026-07-28 request carries `") + clientCapabilitiesKey + "` in `_meta`");
            return;
        }
        modern = true;
    }
    handleRequest(id.serialize(), name, params, modern);
}

void MCPServer::handleRequest(const std::string& id, const std::string& method, const Json& params, bool modern)
{
    if (method == "server/discover" && !modern) {
        sendError(id, invalidParams, std::string("server/discover carries `") + protocolVersionKey + "` and `" + clientCapabilitiesKey + "` in `_meta`");
        return;
    }
    // The handshake is the older era's alone.
    if (method == "initialize" && !modern) {
        // The client's revision when this server knows it, else the newest of the era.
        std::string version = handshakeVersions[0];
        if (auto asked = params ? params.stringMember("protocolVersion") : std::nullopt) {
            if (std::find_if(std::begin(handshakeVersions), std::end(handshakeVersions), [&](const char* known) { return *asked == known; }) != std::end(handshakeVersions))
                version = *asked;
        }
        auto result = Json::object();
        result.setString("protocolVersion", version);
        result.set("capabilities", capabilities());
        result.set("serverInfo", serverInfo());
        sendResult(id, result, false);
        return;
    }
    if (method == "server/discover") {
        auto supported = Json::array();
        supported.append(Json::string(modernVersion));
        auto meta = Json::object();
        meta.set(serverInfoKey, serverInfo());
        auto result = Json::object();
        result.set("supportedVersions", supported);
        result.set("capabilities", capabilities());
        result.set("_meta", meta);
        // What a process serves does not change while it runs.
        result.setNumber("ttlMs", 3600000);
        result.setString("cacheScope", "public");
        sendResult(id, result, true);
        return;
    }
    if (method == "ping") {
        auto result = Json::object();
        sendResult(id, result, modern);
        return;
    }
    if (method == "tools/list") {
        auto tools = Json::array();
        tools.append(tool());
        auto result = Json::object();
        result.set("tools", tools);
        if (modern) {
            result.setNumber("ttlMs", 3600000);
            result.setString("cacheScope", "public");
        }
        sendResult(id, result, modern);
        return;
    }
    if (method == "tools/call") {
        callTool(id, params, modern);
        return;
    }
    sendError(id, methodNotFound, "Method not found: " + method);
}

void MCPServer::callTool(const std::string& id, const Json& params, bool modern)
{
    auto name = params ? params.stringMember("name") : std::nullopt;
    if (!name || *name != toolName) {
        sendError(id, invalidParams, "Unknown tool: " + (name ? *name : std::string("(none)")));
        return;
    }
    // Arguments the schema refuses are the tool's error, which the model reads and can correct.
    auto arguments = params.get("arguments");
    auto refuse = [&](std::string_view message) {
        auto text = Json::object();
        text.setString("type", "text");
        text.setString("text", message);
        auto content = Json::array();
        content.append(text);
        auto result = Json::object();
        result.set("content", content);
        result.setBoolean("isError", true);
        sendResult(id, result, modern);
    };
    if (arguments && !arguments.isObject()) {
        refuse("browser: `arguments` is an object, {code, timeout?}");
        return;
    }
    for (auto& key : arguments.keys()) {
        if (key != "code" && key != "timeout") {
            refuse("browser: unknown argument `" + key + "`; the tool takes `code` and `timeout`");
            return;
        }
    }
    auto code = arguments.isObject() ? arguments.stringMember("code") : std::nullopt;
    if (!code) {
        refuse("browser: `code` is the JavaScript to run, a string");
        return;
    }
    unsigned timeout = defaultTimeout;
    if (auto member = arguments.get("timeout")) {
        if (!member.isNumber() || !std::isfinite(member.toNumber())) {
            refuse("browser: `timeout` is a number of seconds");
            return;
        }
        timeout = static_cast<unsigned>(std::clamp(std::round(member.toNumber()), static_cast<double>(minTimeout), static_cast<double>(maxTimeout)));
    }
    m_queue.push_back({ id, std::move(*code), timeout, modern });
    runNext();
}

void MCPServer::runNext()
{
    if (m_running || m_queue.empty())
        return;
    m_running = std::move(m_queue.front());
    m_queue.pop_front();
    uint64_t run = ++m_lastRun;
    m_runtime->run(m_running->code, m_running->timeout, [this, run](CellOutput&& output) {
        // Answered after the call that finished it returns, since the runtime may be inside the cell still.
        runOnMainLoop([this, run, output = std::move(output)]() mutable {
            if (m_running && run == m_lastRun)
                cellFinished(std::move(output));
        });
    });
}

void MCPServer::cellFinished(CellOutput&& output)
{
    if (m_stopped)
        return;
    auto call = std::move(*m_running);
    m_running.reset();
    auto content = Json::array();
    for (auto& item : output.items) {
        auto entry = Json::object();
        if (item.mime.empty()) {
            entry.setString("type", "text");
            entry.setString("text", item.data);
        } else {
            entry.setString("type", "image");
            entry.setString("data", item.data);
            entry.setString("mimeType", item.mime);
        }
        content.append(entry);
    }
    auto result = Json::object();
    result.set("content", content);
    result.setBoolean("isError", output.isError);
    sendResult(call.id, result, call.modern);
    runNext();
}

void MCPServer::handleCancelled(const Json& params)
{
    auto requestId = params ? params.get("requestId") : Json();
    if (!requestId)
        return;
    auto id = requestId.serialize();
    // A cancelled request is answered no more.
    if (m_running && m_running->id == id) {
        m_running.reset();
        m_runtime->cancel();
        runNext();
        return;
    }
    std::erase_if(m_queue, [&](const Call& call) {
        return call.id == id;
    });
}

void MCPServer::sendResult(const std::string& id, Json& result, bool modern)
{
    if (modern)
        result.setString("resultType", "complete");
    auto message = "{\"jsonrpc\":\"2.0\",\"id\":" + id + ",\"result\":" + result.serialize() + "}";
    // One too large for the stream (a cell's images, mostly) is answered all the same.
    if (message.size() > Transport::maxFrameSize) {
        sendError(id, internalError, "the result is " + std::to_string(message.size()) + " bytes, more than the "
            + std::to_string(Transport::maxFrameSize) + " a message may have: attach fewer or smaller images");
        return;
    }
    m_transport->send(message);
}

void MCPServer::sendError(const std::string& id, int code, std::string_view message, const Json& data)
{
    auto error = Json::object();
    error.setNumber("code", code);
    error.setString("message", message);
    if (data)
        error.set("data", data);
    m_transport->send("{\"jsonrpc\":\"2.0\",\"id\":" + id + ",\"error\":" + error.serialize() + "}");
}

} // namespace AgentHost
