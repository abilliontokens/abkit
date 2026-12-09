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

// MCP mode's JavaScript: a JavaScriptCore context of its own (not Json's), the
// natives the prelude builds the `browser` API on (`globalThis.__abhost`), the
// prelude itself and the cells an MCP client runs in it, one at a time.

#include "Utilities.h"
#include <cstdio>
#include <cstdint>
#include <deque>
#include <functional>
#include <initializer_list>
#include <jsc/jsc.h>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

// JavaScriptCore's C API context, which the time limit is set on.
struct OpaqueJSContext;

namespace AgentHost {

class Host;

// The `browser` tool's description (MCP/browser.md) and the prelude (MCP/prelude/*.js in name order, one script),
// embedded in the executable by EmbedMCP.cmake.
std::string_view mcpToolDescription();
std::string_view mcpPrelude();

// What a cell printed and attached, in order, and whether it failed.
struct CellOutput {
    struct Item {
        // Text, or an image's base64 data when `mime` is set.
        std::string data;
        std::string mime;
    };
    std::vector<Item> items;
    bool isError { false };
};

class ScriptRuntime {
public:
    explicit ScriptRuntime(Host&);
    ~ScriptRuntime();

    // Makes the context and evaluates the prelude: the embedded one, or the `*.js` files of `preludeDirectory`
    // (in name order) when it is not empty. Returns false and says why when the prelude cannot run.
    bool start(const std::string& preludeDirectory, std::string& error);

    using Completion = std::function<void(CellOutput&&)>;
    // Runs a cell, which may take `timeoutSeconds` before it is cancelled and answered with what it printed
    // so far. `completion` is called once, unless the cell is cancelled first.
    void run(std::string_view code, unsigned timeoutSeconds, Completion&&);
    // Cancels the running cell, whose completion is not called.
    void cancel();

private:
    struct Promise {
        GRef<JSCValue> resolve;
        GRef<JSCValue> reject;
    };
    using Native = std::function<JSCValue*(GPtrArray* arguments)>;

    void installNatives();
    // A function of the context running `native`, and one defined on `__abhost`.
    GRef<JSCValue> function(const char* name, Native&&);
    void define(const char* name, Native&&);
    GRef<JSCValue> newPromise(Promise&);
    // An Error, with a `kind` member when `kind` is given.
    GRef<JSCValue> newError(std::string_view message, const char* kind = nullptr);
    void settle(const Promise&, bool fulfilled, JSCValue*);
    // Calls a function; an exception it throws is taken off the context and rendered into `error`.
    GRef<JSCValue> call(JSCValue* function, std::initializer_list<JSCValue*>, std::string* error);
    // A thrown value as the client reads it: `String(value)`, then its stack.
    std::string render(JSCValue* thrown);
    std::string takeException();

    struct Output {
        void print(std::string_view, Host&, uint64_t cell);
        CellOutput finish(std::optional<std::string_view> diagnostic);
        void discardSpill();

        CellOutput result;
        bool needsNewline { false };

        // The text prefix stays in the result. If it overflows, the full text is streamed to a file.
        size_t textSize { 0 };
        std::unique_ptr<FILE, decltype(&fclose)> spill { nullptr, fclose };
        std::string spillPath;
        std::string spillError;

        void openSpill(Host&, uint64_t cell);
        void writeSpill(std::string_view);
    };

    void print(std::string_view);
    void attachImage(std::string&& data, std::string&& mime);
    void cellSettled(uint64_t cell, bool fulfilled, JSCValue*);
    void timedOut(uint64_t cell, unsigned timeoutSeconds);
    std::string cancelCell();
    void endCell();
    void finish(std::optional<std::string_view> diagnostic = std::nullopt);
    void complete(Output&&, std::optional<std::string_view> diagnostic);

    JSCValue* op(GPtrArray*);
    void answered(const Promise&, std::string_view answer);
    JSCValue* setTimer(GPtrArray*);
    JSCValue* spawn(GPtrArray*);
    struct Child;
    JSCValue* launch(GPtrArray*);
    void readChild(const std::shared_ptr<Child>&);
    void childLine(Child&, std::string&& line);
    void childEnded(const std::shared_ptr<Child>&);
    void writeChild(const std::shared_ptr<Child>&);
    JSCValue* parseUrl(GPtrArray*);

    Host& m_host;
    GRef<JSCContext> m_context;
    // `__abhost`, kept here so that the prelude may take it off the global object.
    GRef<JSCValue> m_natives;
    // The language the natives use, as it was before any script ran (`helpersSource`).
    GRef<JSCValue> m_helpers;
    // Whether the runtime still lives, for answers and processes that outlast it.
    std::shared_ptr<ScriptRuntime*> m_self;

    // The running cell: counted from 1, 0 when none runs.
    uint64_t m_cell { 0 };
    uint64_t m_lastCell { 0 };
    unsigned m_cellTimeout { 0 };
    // When the running cell times out, in g_get_monotonic_time()'s microseconds.
    int64_t m_cellDeadline { 0 };

    // A call into the scripts from the main loop, which a script running past its deadline is stopped in.
    struct Entry;
    static bool shouldTerminate(const struct OpaqueJSContext*, void* runtime);
    void terminated(uint64_t cell);
    unsigned m_entryDepth { 0 };
    int64_t m_entryDeadline { 0 };
    // Whether a script was stopped in the current entry, and the cell that ran then.
    bool m_terminated { false };
    uint64_t m_terminatedCell { 0 };
    guint m_timeoutSource { 0 };
    Completion m_completion;
    // What the running cell printed and attached; output between cells goes to the next one.
    Output m_output;

    // The script timers, by identifier: their main loop sources.
    std::map<uint64_t, guint> m_timers;
    uint64_t m_lastTimer { 0 };

    // The processes `launch` started that have not ended, by identifier.
    std::map<uint64_t, std::shared_ptr<Child>> m_children;
    uint64_t m_lastChild { 0 };
};

} // namespace AgentHost
