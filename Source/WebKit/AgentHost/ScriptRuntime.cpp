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


#include "ScriptRuntime.h"

#include "Host.h"
#include "Image.h"
#include "Json.h"
#include "Platform.h"
#include <algorithm>
#include <cerrno>
#include <cstdio>
#include <cstring>
#include <glib/gstdio.h>
#include <optional>

#if defined(__APPLE__) || defined(_WIN32)
// JavaScriptCore's execution time limit, which its GLib API does not offer: the C API's, set on the group of the
// GLib context's C API context. The engine library exports these on macOS and Windows; on Linux it exports its GLib
// API alone, and scripts run without a limit.
#define HAVE_SCRIPT_TIME_LIMIT 1
extern "C" {
typedef const struct OpaqueJSContextGroup* JSContextGroupRef;
typedef bool (*JSShouldTerminateCallback)(const struct OpaqueJSContext*, void* context);
JSContextGroupRef JSContextGetGroup(const struct OpaqueJSContext*);
void JSContextGroupSetExecutionTimeLimit(JSContextGroupRef, double limit, JSShouldTerminateCallback, void* context);
void JSContextGroupClearExecutionTimeLimit(JSContextGroupRef);
}
struct OpaqueJSContext* jscContextGetJSContext(JSCContext*);
#endif

namespace AgentHost {

// Where the prelude's frames say they are.
static const char preludeURI[] = "abhost:prelude.js";

// The text prefix kept in the MCP result, not counting the cell's diagnostics or the truncation notice.
static constexpr size_t maxCellText = 1u << 20;

// How long a script may run without returning to the main loop outside a cell (a timer, the prelude) before it is
// stopped; in a cell it is until the cell's deadline. And how often (in seconds of the script's CPU time) the
// engine asks whether to stop it.
static constexpr int64_t maxEntrySeconds = 30;
static constexpr double timeLimitPeriod = 0.1;

// What the natives need of the language that a cell could change: taken before any script runs, and never
// reachable from one.
static const char helpersSource[] = R"JS((() => {
    const ErrorConstructor = Error, PromiseConstructor = Promise, StringConstructor = String;
    const toString = Object.prototype.toString, then = Promise.prototype.then, apply = Reflect.apply;
    return {
        error(message, kind) {
            const error = new ErrorConstructor(message);
            if (kind !== undefined)
                error.kind = kind;
            // The stack starts where the native was called, not here.
            const stack = error.stack;
            const newline = stack.indexOf("\n");
            error.stack = newline < 0 ? "" : stack.slice(newline + 1);
            return error;
        },
        render(value) {
            let text;
            try {
                text = StringConstructor(value);
            } catch {
                text = apply(toString, value, []);
            }
            try {
                const stack = value !== null && typeof value === "object" ? value.stack : undefined;
                if (typeof stack === "string" && stack)
                    text += "\n" + stack;
            } catch { }
            return text;
        },
        settle(value, fulfilled, rejected) {
            apply(then, PromiseConstructor.resolve(value), [fulfilled, rejected]);
        },
    };
})())JS";

static JSCValue* argument(GPtrArray* arguments, unsigned index)
{
    return arguments && index < arguments->len ? static_cast<JSCValue*>(g_ptr_array_index(arguments, index)) : nullptr;
}

static bool isString(JSCValue* value)
{
    return value && jsc_value_is_string(value);
}

// The UTF-8 text of a string value (which may hold NULs).
static std::string text(JSCValue* value)
{
    GBytes* bytes = jsc_value_to_string_as_bytes(value);
    if (!bytes)
        return { };
    gsize size = 0;
    auto* data = static_cast<const char*>(g_bytes_get_data(bytes, &size));
    std::string result(data ? data : "", size);
    g_bytes_unref(bytes);
    return result;
}

// Whether text holds a NUL, which a C string (a path, an argument) would end at.
static bool holdsNul(const std::string& text)
{
    return text.find('\0') != std::string::npos;
}

static JSCValue* newString(JSCContext* context, std::string_view value)
{
    GChars valid;
    if (!g_utf8_validate(value.data(), static_cast<gssize>(value.size()), nullptr)) {
        valid.reset(g_utf8_make_valid(value.data(), static_cast<gssize>(value.size())));
        value = valid.get();
    }
    GBytes* bytes = g_bytes_new(value.data(), value.size());
    auto* result = jsc_value_new_string_from_bytes(context, bytes);
    g_bytes_unref(bytes);
    return result;
}

static void setProperty(JSCValue* object, const char* name, JSCValue* value)
{
    jsc_value_object_set_property(object, name, value);
    g_object_unref(value);
}

static std::string base64(const void* data, size_t size)
{
    return takeString(g_base64_encode(static_cast<const guchar*>(data), size));
}

// Base64 text as bytes; false when it is not base64.
static bool decodeBase64(const std::string& encoded, std::vector<uint8_t>& decoded)
{
    for (char character : encoded) {
        if (!g_ascii_isalnum(character) && !strchr("+/=\r\n", character))
            return false;
    }
    gsize size = 0;
    guchar* data = g_base64_decode(encoded.c_str(), &size);
    decoded.assign(data, data + size);
    g_free(data);
    return true;
}

// A process `launch` started, kept until it ended and its output was read to the end.
struct ScriptRuntime::Child {
    uint64_t identifier;
    GRef<GSubprocess> process;
    GRef<JSCValue> onLine;
    GRef<JSCValue> onExit;
    // Output short of a newline.
    std::string partialLine;
    // Text to write, in order; one write is under way at a time.
    std::deque<std::string> writes;
    bool writing { false };
    bool closeAsked { false };
    bool inputClosed { false };
    bool outputEnded { false };
    std::optional<int> status;
};

struct ScriptRuntime::Entry {
    explicit Entry(ScriptRuntime& runtime)
        : runtime(runtime)
    {
        // Calls a script makes back into the host belong to the entry it runs in.
        if (!runtime.m_entryDepth++)
            runtime.m_entryDeadline = runtime.m_cell ? runtime.m_cellDeadline : g_get_monotonic_time() + maxEntrySeconds * G_USEC_PER_SEC;
    }

    ~Entry()
    {
        if (--runtime.m_entryDepth || !std::exchange(runtime.m_terminated, false))
            return;
        runtime.terminated(std::exchange(runtime.m_terminatedCell, 0));
    }

    ScriptRuntime& runtime;
};

// Asked by the engine every `timeLimitPeriod` while a script runs: whether its entry is past its deadline. A script
// stopped there unwinds, whatever it catches, and so does the rest of its microtask checkpoint; the context lives on.
bool ScriptRuntime::shouldTerminate(const struct OpaqueJSContext* context, void* data)
{
    auto& runtime = *static_cast<ScriptRuntime*>(data);
    if (g_get_monotonic_time() < runtime.m_entryDeadline) {
#if HAVE_SCRIPT_TIME_LIMIT
        // The engine asks once a limit, unless the limit is set again.
        JSContextGroupSetExecutionTimeLimit(JSContextGetGroup(context), timeLimitPeriod, shouldTerminate, data);
#else
        (void)context;
#endif
        return false;
    }
    runtime.m_terminated = true;
    runtime.m_terminatedCell = runtime.m_cell;
    return true;
}

void ScriptRuntime::terminated(uint64_t cell)
{
    if (cell && cell == m_cell) {
        timedOut(cell, m_cellTimeout);
        return;
    }
    print("A script ran for " + std::to_string(maxEntrySeconds) + "s without letting the host run and was stopped\n");
}

ScriptRuntime::ScriptRuntime(Host& host)
    : m_host(host)
    , m_self(std::make_shared<ScriptRuntime*>(this))
{
}

ScriptRuntime::~ScriptRuntime()
{
    // Answers and processes that come later find the runtime gone.
    m_self.reset();
#if HAVE_SCRIPT_TIME_LIMIT
    if (m_context)
        JSContextGroupClearExecutionTimeLimit(JSContextGetGroup(jscContextGetJSContext(m_context.get())));
#endif
    if (m_timeoutSource)
        g_source_remove(m_timeoutSource);
    for (auto& [identifier, source] : m_timers)
        g_source_remove(source);
    m_timers.clear();
    // The processes still running are not waited for. Their input ends, which ends the ones that read it.
    for (auto& [identifier, child] : m_children) {
        if (!child->inputClosed)
            g_output_stream_close(g_subprocess_get_stdin_pipe(child->process.get()), nullptr, nullptr);
    }
}

bool ScriptRuntime::start(const std::string& preludeDirectory, std::string& error)
{
    m_context = GRef<JSCContext>::adopt(jsc_context_new());
#if HAVE_SCRIPT_TIME_LIMIT
    JSContextGroupSetExecutionTimeLimit(JSContextGetGroup(jscContextGetJSContext(m_context.get())), timeLimitPeriod, shouldTerminate, this);
#endif
    Entry entry(*this);
    m_helpers = GRef<JSCValue>::adopt(jsc_context_evaluate_with_source_uri(m_context.get(), helpersSource, -1, "abhost:natives.js", 1));
    if (auto exception = takeException(); !exception.empty()) {
        error = "the natives' helpers failed: " + exception;
        return false;
    }
    installNatives();

    std::string_view prelude = mcpPrelude();
    std::string loaded;
    if (!preludeDirectory.empty()) {
        GError* failure = nullptr;
        auto* directory = g_dir_open(preludeDirectory.c_str(), 0, &failure);
        if (!directory) {
            error = takeError(failure, "the prelude directory cannot be read");
            return false;
        }
        std::vector<std::string> names;
        while (const char* name = g_dir_read_name(directory)) {
            if (g_str_has_suffix(name, ".js"))
                names.emplace_back(name);
        }
        g_dir_close(directory);
        std::sort(names.begin(), names.end());
        for (auto& name : names) {
            GChars path(g_build_filename(preludeDirectory.c_str(), name.c_str(), nullptr));
            char* contents = nullptr;
            gsize size = 0;
            if (!g_file_get_contents(path.get(), &contents, &size, &failure)) {
                error = takeError(failure, "a prelude file cannot be read");
                return false;
            }
            loaded.append(contents, size).append("\n");
            g_free(contents);
        }
        prelude = loaded;
    }

    // One classic script, whose top level runs with `this` the global object.
    GRef<JSCValue> result = GRef<JSCValue>::adopt(jsc_context_evaluate_with_source_uri(m_context.get(), prelude.data(), static_cast<gssize>(prelude.size()), preludeURI, 1));
    auto exception = takeException();
    if (m_terminated) {
        error = "the prelude timed out after " + std::to_string(maxEntrySeconds) + "s";
        return false;
    }
    if (!exception.empty()) {
        error = "the prelude failed: " + exception;
        return false;
    }
    GRef<JSCValue> runCell = GRef<JSCValue>::adopt(jsc_value_object_get_property(m_natives.get(), "runCell"));
    if (!jsc_value_is_function(runCell.get())) {
        error = "the prelude defines no __abhost.runCell";
        return false;
    }
    return true;
}

// The exception the context holds, rendered and cleared; empty when there is none.
std::string ScriptRuntime::takeException()
{
    auto* exception = jsc_context_get_exception(m_context.get());
    if (!exception)
        return { };
    // A stopped script is answered by terminated(), not with the engine's exception.
    if (m_terminated) {
        jsc_context_clear_exception(m_context.get());
        return { };
    }
    GRef<JSCException> held = GRef<JSCException>::retain(exception);
    jsc_context_clear_exception(m_context.get());
    GRef<JSCValue> rendered = GRef<JSCValue>::adopt(jsc_value_object_invoke_method(m_helpers.get(), "render", JSC_TYPE_EXCEPTION, held.get(), G_TYPE_NONE));
    if (jsc_context_get_exception(m_context.get()) || !isString(rendered.get())) {
        jsc_context_clear_exception(m_context.get());
        return takeString(jsc_exception_to_string(held.get()));
    }
    return text(rendered.get());
}

std::string ScriptRuntime::render(JSCValue* value)
{
    GRef<JSCValue> rendered = GRef<JSCValue>::adopt(jsc_value_object_invoke_method(m_helpers.get(), "render", JSC_TYPE_VALUE, value, G_TYPE_NONE));
    if (jsc_context_get_exception(m_context.get())) {
        jsc_context_clear_exception(m_context.get());
        return "(a value that cannot be shown)";
    }
    return text(rendered.get());
}

GRef<JSCValue> ScriptRuntime::call(JSCValue* function, std::initializer_list<JSCValue*> arguments, std::string* error)
{
    std::vector<JSCValue*> list(arguments);
    Entry entry(*this);
    GRef<JSCValue> result = GRef<JSCValue>::adopt(jsc_value_function_callv(function, static_cast<unsigned>(list.size()), list.data()));
    auto exception = takeException();
    if (!exception.empty() && error)
        *error = std::move(exception);
    return result;
}

GRef<JSCValue> ScriptRuntime::newPromise(Promise& promise)
{
    return GRef<JSCValue>::adopt(jsc_value_new_promise(m_context.get(), [](JSCValue* resolve, JSCValue* reject, gpointer data) {
        auto& promise = *static_cast<Promise*>(data);
        promise.resolve = GRef<JSCValue>::retain(resolve);
        promise.reject = GRef<JSCValue>::retain(reject);
    }, &promise));
}

GRef<JSCValue> ScriptRuntime::newError(std::string_view message, const char* kind)
{
    GRef<JSCValue> messageValue = GRef<JSCValue>::adopt(newString(m_context.get(), message));
    if (!kind)
        return GRef<JSCValue>::adopt(jsc_value_object_invoke_method(m_helpers.get(), "error", JSC_TYPE_VALUE, messageValue.get(), G_TYPE_NONE));
    return GRef<JSCValue>::adopt(jsc_value_object_invoke_method(m_helpers.get(), "error", JSC_TYPE_VALUE, messageValue.get(), G_TYPE_STRING, kind, G_TYPE_NONE));
}

void ScriptRuntime::settle(const Promise& promise, bool fulfilled, JSCValue* value)
{
    std::string error;
    call(fulfilled ? promise.resolve.get() : promise.reject.get(), { value }, &error);
    if (!error.empty())
        g_warning("settling a promise threw: %s", error.c_str());
}

static JSCValue* nativeTrampoline(GPtrArray* arguments, gpointer data)
{
    return (*static_cast<std::function<JSCValue*(GPtrArray*)>*>(data))(arguments);
}

GRef<JSCValue> ScriptRuntime::function(const char* name, Native&& native)
{
    return GRef<JSCValue>::adopt(jsc_value_new_function_variadic(m_context.get(), name, G_CALLBACK(nativeTrampoline), new Native(std::move(native)), [](gpointer data) {
        delete static_cast<Native*>(data);
    }, JSC_TYPE_VALUE));
}

void ScriptRuntime::define(const char* name, Native&& native)
{
    auto value = function(name, std::move(native));
    jsc_value_object_set_property(m_natives.get(), name, value.get());
}

// Throws an Error from a native, which returns what this returns.
static JSCValue* fail(JSCContext* context, const std::string& message)
{
    jsc_context_throw(context, message.c_str());
    return nullptr;
}

static std::string fileError(const std::string& path, int error)
{
    return path + ": " + g_strerror(error);
}

void ScriptRuntime::installNatives()
{
    auto* context = m_context.get();
    m_natives = GRef<JSCValue>::adopt(jsc_value_new_object(context, nullptr, nullptr));
    jsc_context_set_value(context, "__abhost", m_natives.get());

    define("op", [this](GPtrArray* arguments) {
        return op(arguments);
    });

    define("evaluateCell", [context](GPtrArray* arguments) -> JSCValue* {
        auto* sourceValue = argument(arguments, 0);
        auto* filenameValue = argument(arguments, 1);
        if (!isString(sourceValue) || !isString(filenameValue))
            return fail(context, "evaluateCell: the source and filename must be strings");
        auto source = text(sourceValue);
        auto filename = text(filenameValue);
        if (holdsNul(filename))
            return fail(context, "evaluateCell: the filename holds a NUL character");
        // The URI gives the cell's stack frames a source position. The native callback propagates
        // the exception left on the context as the original thrown JS value.
        return jsc_context_evaluate_with_source_uri(context, source.data(), static_cast<gssize>(source.size()), filename.c_str(), 1);
    });

    define("print", [this, context](GPtrArray* arguments) {
        auto* value = argument(arguments, 0);
        if (value && !jsc_value_is_undefined(value))
            print(text(value));
        return jsc_value_new_undefined(context);
    });

    define("image", [this, context](GPtrArray* arguments) -> JSCValue* {
        auto* data = argument(arguments, 0);
        auto* mime = argument(arguments, 1);
        if (!isString(data) || !isString(mime))
            return fail(context, "image(base64, mime) takes two strings");
        attachImage(text(data), text(mime));
        return jsc_value_new_undefined(context);
    });

    define("setTimer", [this](GPtrArray* arguments) {
        return setTimer(arguments);
    });

    define("clearTimer", [this, context](GPtrArray* arguments) {
        auto* identifier = argument(arguments, 0);
        if (identifier && jsc_value_is_number(identifier)) {
            if (auto found = m_timers.find(static_cast<uint64_t>(jsc_value_to_double(identifier))); found != m_timers.end()) {
                g_source_remove(found->second);
                m_timers.erase(found);
            }
        }
        return jsc_value_new_undefined(context);
    });

    define("monotonic", [context](GPtrArray*) {
        return jsc_value_new_number(context, static_cast<double>(g_get_monotonic_time()) / 1000);
    });

    define("readFile", [context](GPtrArray* arguments) -> JSCValue* {
        auto* pathValue = argument(arguments, 0);
        auto* encodingValue = argument(arguments, 1);
        if (!isString(pathValue))
            return fail(context, "readFile: the path must be a string");
        auto path = text(pathValue);
        if (holdsNul(path))
            return fail(context, "readFile: the path holds a NUL character");
        auto encoding = isString(encodingValue) ? text(encodingValue) : std::string("utf8");
        if (encoding != "utf8" && encoding != "base64")
            return fail(context, "readFile: the encoding is \"utf8\" or \"base64\"");
        FILE* file = g_fopen(path.c_str(), "rb");
        if (!file)
            return fail(context, fileError(path, errno));
        std::string contents;
        char buffer[64 * 1024];
        size_t count;
        while ((count = fread(buffer, 1, sizeof(buffer), file)))
            contents.append(buffer, count);
        int error = ferror(file) ? errno : 0;
        fclose(file);
        if (error)
            return fail(context, fileError(path, error ? error : EIO));
        if (encoding == "base64")
            return jsc_value_new_string(context, base64(contents.data(), contents.size()).c_str());
        return newString(context, contents);
    });

    define("writeFile", [context](GPtrArray* arguments) -> JSCValue* {
        auto* pathValue = argument(arguments, 0);
        auto* dataValue = argument(arguments, 1);
        auto* encodingValue = argument(arguments, 2);
        if (!isString(pathValue) || !isString(dataValue))
            return fail(context, "writeFile: the path and the data must be strings");
        auto path = text(pathValue);
        if (holdsNul(path))
            return fail(context, "writeFile: the path holds a NUL character");
        auto encoding = isString(encodingValue) ? text(encodingValue) : std::string("utf8");
        std::string data = text(dataValue);
        if (encoding == "base64") {
            std::vector<uint8_t> decoded;
            if (!decodeBase64(data, decoded))
                return fail(context, "writeFile: the data is not base64");
            data.assign(decoded.begin(), decoded.end());
        } else if (encoding != "utf8")
            return fail(context, "writeFile: the encoding is \"utf8\" or \"base64\"");
        GChars parent(g_path_get_dirname(path.c_str()));
        if (g_mkdir_with_parents(parent.get(), 0755) < 0)
            return fail(context, fileError(parent.get(), errno));
        FILE* file = g_fopen(path.c_str(), "wb");
        if (!file)
            return fail(context, fileError(path, errno));
        bool written = fwrite(data.data(), 1, data.size(), file) == data.size();
        int error = written ? 0 : errno;
        if (fclose(file) && written) {
            written = false;
            error = errno;
        }
        if (!written)
            return fail(context, fileError(path, error ? error : EIO));
        return jsc_value_new_undefined(context);
    });

    define("stat", [context](GPtrArray* arguments) -> JSCValue* {
        auto* pathValue = argument(arguments, 0);
        if (!isString(pathValue))
            return fail(context, "stat: the path must be a string");
        auto path = text(pathValue);
        if (holdsNul(path))
            return fail(context, "stat: the path holds a NUL character");
        GRef<GFile> file = GRef<GFile>::adopt(g_file_new_for_path(path.c_str()));
        GError* error = nullptr;
        GRef<GFileInfo> info = GRef<GFileInfo>::adopt(g_file_query_info(file.get(), G_FILE_ATTRIBUTE_STANDARD_TYPE "," G_FILE_ATTRIBUTE_STANDARD_SIZE "," G_FILE_ATTRIBUTE_TIME_MODIFIED "," G_FILE_ATTRIBUTE_TIME_MODIFIED_USEC, G_FILE_QUERY_INFO_NONE, nullptr, &error));
        if (!info) {
            if (g_error_matches(error, G_IO_ERROR, G_IO_ERROR_NOT_FOUND)) {
                g_clear_error(&error);
                return jsc_value_new_null(context);
            }
            return fail(context, path + ": " + takeError(error, "cannot be read"));
        }
        auto type = g_file_info_get_file_type(info.get());
        auto* result = jsc_value_new_object(context, nullptr, nullptr);
        setProperty(result, "size", jsc_value_new_number(context, static_cast<double>(g_file_info_get_size(info.get()))));
        setProperty(result, "file", jsc_value_new_boolean(context, type == G_FILE_TYPE_REGULAR));
        setProperty(result, "directory", jsc_value_new_boolean(context, type == G_FILE_TYPE_DIRECTORY));
        double modified = static_cast<double>(g_file_info_get_attribute_uint64(info.get(), G_FILE_ATTRIBUTE_TIME_MODIFIED)) * 1000
            + static_cast<double>(g_file_info_get_attribute_uint32(info.get(), G_FILE_ATTRIBUTE_TIME_MODIFIED_USEC)) / 1000;
        setProperty(result, "mtimeMs", jsc_value_new_number(context, modified));
        return result;
    });

    define("listDir", [context](GPtrArray* arguments) -> JSCValue* {
        auto* pathValue = argument(arguments, 0);
        if (!isString(pathValue))
            return fail(context, "listDir: the path must be a string");
        auto path = text(pathValue);
        if (holdsNul(path))
            return fail(context, "listDir: the path holds a NUL character");
        GError* error = nullptr;
        auto* directory = g_dir_open(path.c_str(), 0, &error);
        if (!directory)
            return fail(context, path + ": " + takeError(error, "cannot be read"));
        std::vector<std::string> names;
        while (const char* name = g_dir_read_name(directory))
            names.emplace_back(name);
        g_dir_close(directory);
        std::sort(names.begin(), names.end());
        GPtrArray* array = g_ptr_array_new_with_free_func(g_object_unref);
        for (auto& name : names)
            g_ptr_array_add(array, newString(context, name));
        auto* result = jsc_value_new_array_from_garray(context, array);
        g_ptr_array_unref(array);
        return result;
    });

    define("removeFile", [context](GPtrArray* arguments) -> JSCValue* {
        auto* pathValue = argument(arguments, 0);
        if (!isString(pathValue))
            return fail(context, "removeFile: the path must be a string");
        auto path = text(pathValue);
        if (holdsNul(path))
            return fail(context, "removeFile: the path holds a NUL character");
        if (g_remove(path.c_str()) < 0)
            return fail(context, fileError(path, errno));
        return jsc_value_new_undefined(context);
    });

    define("cwd", [context](GPtrArray*) {
        GChars directory(g_get_current_dir());
        return newString(context, directory.get());
    });

    define("homeDir", [context](GPtrArray*) {
        return newString(context, g_get_home_dir());
    });

    define("tempDir", [this, context](GPtrArray*) -> JSCValue* {
        auto& directory = m_host.temporaryDirectory();
        if (directory.empty())
            return fail(context, std::string("tempDir: no directory can be made in ") + g_get_tmp_dir());
        return newString(context, directory);
    });

    define("spawn", [this](GPtrArray* arguments) {
        return spawn(arguments);
    });

    define("launch", [this](GPtrArray* arguments) {
        return launch(arguments);
    });

    define("which", [context](GPtrArray* arguments) -> JSCValue* {
        auto* name = argument(arguments, 0);
        if (!isString(name))
            return fail(context, "which: the name must be a string");
        auto program = text(name);
        if (holdsNul(program))
            return fail(context, "which: the name holds a NUL character");
        GChars path(g_find_program_in_path(program.c_str()));
        return path ? newString(context, path.get()) : jsc_value_new_null(context);
    });

    define("parseUrl", [this](GPtrArray* arguments) {
        return parseUrl(arguments);
    });

    define("decodeImage", [context](GPtrArray* arguments) -> JSCValue* {
        auto* data = argument(arguments, 0);
        if (!isString(data))
            return fail(context, "decodeImage: the image must be a base64 string");
        std::vector<uint8_t> bytes;
        if (!decodeBase64(text(data), bytes))
            return fail(context, "decodeImage: the image is not base64");
        std::vector<uint8_t> rgba;
        unsigned width = 0, height = 0;
        std::string error;
        if (!decodeImage(bytes.data(), bytes.size(), rgba, width, height, error))
            return fail(context, "decodeImage: " + error);
        auto* pixels = jsc_value_new_typed_array(context, JSC_TYPED_ARRAY_UINT8, rgba.size());
        gsize length = 0;
        if (auto* target = jsc_value_typed_array_get_data(pixels, &length); target && length == rgba.size())
            memcpy(target, rgba.data(), rgba.size());
        auto* result = jsc_value_new_object(context, nullptr, nullptr);
        setProperty(result, "width", jsc_value_new_number(context, width));
        setProperty(result, "height", jsc_value_new_number(context, height));
        setProperty(result, "data", pixels);
        return result;
    });

    define("encodePng", [context](GPtrArray* arguments) -> JSCValue* {
        auto* image = argument(arguments, 0);
        if (!image || !jsc_value_is_object(image))
            return fail(context, "encodePng: takes {width, height, data}");
        GRef<JSCValue> widthValue = GRef<JSCValue>::adopt(jsc_value_object_get_property(image, "width"));
        GRef<JSCValue> heightValue = GRef<JSCValue>::adopt(jsc_value_object_get_property(image, "height"));
        GRef<JSCValue> data = GRef<JSCValue>::adopt(jsc_value_object_get_property(image, "data"));
        double width = jsc_value_is_number(widthValue.get()) ? jsc_value_to_double(widthValue.get()) : 0;
        double height = jsc_value_is_number(heightValue.get()) ? jsc_value_to_double(heightValue.get()) : 0;
        if (!(width >= 1 && height >= 1 && width == static_cast<unsigned>(width) && height == static_cast<unsigned>(height) && width * height <= maxImagePixels))
            return fail(context, "encodePng: `width` and `height` must be whole numbers of pixels, at most 16384 px square");
        if (!jsc_value_is_typed_array(data.get()))
            return fail(context, "encodePng: `data` must be a Uint8Array or Uint8ClampedArray of RGBA pixels");
        auto type = jsc_value_typed_array_get_type(data.get());
        gsize length = 0;
        auto* pixels = static_cast<const uint8_t*>(jsc_value_typed_array_get_data(data.get(), &length));
        if ((type != JSC_TYPED_ARRAY_UINT8 && type != JSC_TYPED_ARRAY_UINT8_CLAMPED) || length != static_cast<size_t>(width * height * 4))
            return fail(context, "encodePng: `data` must be a Uint8Array or Uint8ClampedArray of width × height × 4 bytes");
        std::vector<uint8_t> encoded;
        std::string error;
        if (!encodePNG(pixels, static_cast<unsigned>(width), static_cast<unsigned>(height), encoded, error))
            return fail(context, "encodePng: " + error);
        return jsc_value_new_string(context, base64(encoded.data(), encoded.size()).c_str());
    });

    auto* version = jsc_value_new_object(context, nullptr, nullptr);
    setProperty(version, "commit", jsc_value_new_string(context, buildCommit));
    setProperty(version, "date", jsc_value_new_string(context, buildDate));
    setProperty(version, "revision", jsc_value_new_number(context, protocolRevision));
    setProperty(m_natives.get(), "version", version);

    define("executableDirectory", [context](GPtrArray*) {
        return newString(context, Platform::executableDirectory());
    });
}

JSCValue* ScriptRuntime::op(GPtrArray* arguments)
{
    auto* context = m_context.get();
    auto* request = argument(arguments, 0);
    if (!request || !jsc_value_is_object(request))
        return fail(context, "op(request) takes a browser op object");
    GChars json(jsc_value_to_json(request, 0));
    if (!json)
        return nullptr;

    auto promise = std::make_shared<Promise>();
    auto value = newPromise(*promise);
    // The op runs from the main loop, never inside the script that asked for it. While a script runs, this
    // thread's atom string table is the script's virtual machine's, and the engine's strings made or freed
    // then (by a closing web view, say) would go to the wrong table, which WTF crashes on.
    runOnMainLoop([self = std::weak_ptr(m_self), promise, request = std::string(json.get())] {
        auto runtime = self.lock();
        if (!runtime)
            return;
        (*runtime)->m_host.request(Json::parse(request), [self, promise](std::string_view answer) {
            if (auto runtime = self.lock())
                (*runtime)->answered(*promise, answer);
        });
    });
    return static_cast<JSCValue*>(g_object_ref(value.get()));
}

void ScriptRuntime::answered(const Promise& promise, std::string_view answer)
{
    Entry entry(*this);
    std::string terminated(answer);
    GRef<JSCValue> body = GRef<JSCValue>::adopt(jsc_value_new_from_json(m_context.get(), terminated.c_str()));
    takeException();
    if (body && jsc_value_object_has_property(body.get(), "ok")) {
        GRef<JSCValue> value = GRef<JSCValue>::adopt(jsc_value_object_get_property(body.get(), "ok"));
        settle(promise, true, value.get());
        return;
    }
    std::string kind = "failed";
    std::string message = "the host's answer cannot be read";
    if (body) {
        GRef<JSCValue> error = GRef<JSCValue>::adopt(jsc_value_object_get_property(body.get(), "error"));
        if (error && jsc_value_is_object(error.get())) {
            GRef<JSCValue> kindValue = GRef<JSCValue>::adopt(jsc_value_object_get_property(error.get(), "kind"));
            GRef<JSCValue> messageValue = GRef<JSCValue>::adopt(jsc_value_object_get_property(error.get(), "message"));
            if (isString(kindValue.get()))
                kind = text(kindValue.get());
            if (isString(messageValue.get()))
                message = text(messageValue.get());
        }
    }
    auto error = newError(message, kind.c_str());
    settle(promise, false, error.get());
}

JSCValue* ScriptRuntime::setTimer(GPtrArray* arguments)
{
    auto* context = m_context.get();
    auto* callback = argument(arguments, 0);
    auto* delayValue = argument(arguments, 1);
    auto* repeatValue = argument(arguments, 2);
    if (!callback || !jsc_value_is_function(callback))
        return fail(context, "setTimer(fn, ms, repeat): fn must be a function");
    double delay = delayValue && jsc_value_is_number(delayValue) ? jsc_value_to_double(delayValue) : 0;
    if (!(delay >= 0))
        delay = 0;
    delay = std::min(delay, 2147483647.0);

    struct Timer {
        std::weak_ptr<ScriptRuntime*> runtime;
        uint64_t identifier;
        GRef<JSCValue> callback;
        bool repeat;
    };
    uint64_t identifier = ++m_lastTimer;
    auto* timer = new Timer { m_self, identifier, GRef<JSCValue>::retain(callback), repeatValue && jsc_value_to_boolean(repeatValue) };
    auto source = g_timeout_add_full(G_PRIORITY_DEFAULT, static_cast<guint>(delay), [](gpointer data) -> gboolean {
        auto& timer = *static_cast<Timer*>(data);
        auto self = timer.runtime.lock();
        if (!self)
            return G_SOURCE_REMOVE;
        auto& runtime = **self;
        if (!timer.repeat)
            runtime.m_timers.erase(timer.identifier);
        std::string error;
        runtime.call(timer.callback.get(), { }, &error);
        if (!error.empty())
            runtime.print("Uncaught " + error + "\n");
        // A repeating timer cleared by its own callback is gone from the list.
        return timer.repeat && runtime.m_timers.count(timer.identifier) ? G_SOURCE_CONTINUE : G_SOURCE_REMOVE;
    }, timer, [](gpointer data) {
        delete static_cast<Timer*>(data);
    });
    m_timers.emplace(identifier, source);
    return jsc_value_new_number(context, static_cast<double>(identifier));
}

// The program and arguments of `spawn` and `launch`. Returns false and says why when they are none.
static bool readArgv(JSCValue* value, const char* native, std::vector<std::string>& argv, std::string& error)
{
    if (!value || !jsc_value_is_array(value)) {
        error = std::string(native) + ": argv must be an array of strings";
        return false;
    }
    GRef<JSCValue> lengthValue = GRef<JSCValue>::adopt(jsc_value_object_get_property(value, "length"));
    unsigned length = static_cast<unsigned>(jsc_value_to_double(lengthValue.get()));
    if (!length) {
        error = std::string(native) + ": argv names no program";
        return false;
    }
    for (unsigned i = 0; i < length; i++) {
        GRef<JSCValue> item = GRef<JSCValue>::adopt(jsc_value_object_get_property_at_index(value, i));
        if (!isString(item.get())) {
            error = std::string(native) + ": argv must be an array of strings";
            return false;
        }
        argv.push_back(text(item.get()));
        if (holdsNul(argv.back())) {
            error = std::string(native) + ": argv[" + std::to_string(i) + "] holds a NUL character";
            return false;
        }
    }
    return true;
}

static GRef<GSubprocess> startProcess(const std::vector<std::string>& argv, GSubprocessFlags flags, std::string& error)
{
    std::vector<const char*> pointers;
    for (auto& item : argv)
        pointers.push_back(item.c_str());
    pointers.push_back(nullptr);
    GError* failure = nullptr;
    GRef<GSubprocess> process = GRef<GSubprocess>::adopt(g_subprocess_newv(pointers.data(), flags, &failure));
    if (!process)
        error = argv[0] + ": " + takeError(failure, "cannot be started");
    return process;
}

// An ended process's status: its exit code, or 128 and the signal that ended it.
static int exitStatus(GSubprocess* process)
{
    if (g_subprocess_get_if_exited(process))
        return g_subprocess_get_exit_status(process);
    if (g_subprocess_get_if_signaled(process))
        return 128 + g_subprocess_get_term_sig(process);
    return -1;
}

JSCValue* ScriptRuntime::spawn(GPtrArray* arguments)
{
    auto* context = m_context.get();
    auto* options = argument(arguments, 1);
    std::vector<std::string> argv;
    std::string argvError;
    if (!readArgv(argument(arguments, 0), "spawn", argv, argvError))
        return fail(context, argvError);
    std::vector<uint8_t> input;
    if (options && jsc_value_is_object(options)) {
        GRef<JSCValue> stdinValue = GRef<JSCValue>::adopt(jsc_value_object_get_property(options, "stdin"));
        if (isString(stdinValue.get()) && !decodeBase64(text(stdinValue.get()), input))
            return fail(context, "spawn: `stdin` must be base64");
    }

    auto promise = std::make_shared<Promise>();
    auto value = newPromise(*promise);
    std::string startError;
    auto process = startProcess(argv, static_cast<GSubprocessFlags>(G_SUBPROCESS_FLAGS_STDIN_PIPE | G_SUBPROCESS_FLAGS_STDOUT_PIPE | G_SUBPROCESS_FLAGS_STDERR_PIPE), startError);
    if (!process) {
        auto rejection = newError(startError);
        settle(*promise, false, rejection.get());
        return static_cast<JSCValue*>(g_object_ref(value.get()));
    }
    GBytes* bytes = g_bytes_new(input.data(), input.size());
    g_subprocess_communicate_async(process.get(), bytes, nullptr, asyncReady, asyncData([self = std::weak_ptr(m_self), promise, process, program = argv[0]](GObject*, GAsyncResult* result) {
        GBytes* output = nullptr;
        GBytes* errors = nullptr;
        GError* error = nullptr;
        bool communicated = g_subprocess_communicate_finish(process.get(), result, &output, &errors, &error);
        auto runtime = self.lock();
        std::optional<Entry> entry;
        if (runtime)
            entry.emplace(**runtime);
        if (!runtime) {
            g_clear_error(&error);
        } else if (!communicated) {
            auto rejection = (*runtime)->newError(program + ": " + takeError(error, "failed"));
            (*runtime)->settle(*promise, false, rejection.get());
        } else {
            auto* context = (*runtime)->m_context.get();
            int status = exitStatus(process.get());
            gsize outputSize = 0, errorsSize = 0;
            auto* outputData = output ? g_bytes_get_data(output, &outputSize) : nullptr;
            auto* errorsData = errors ? static_cast<const char*>(g_bytes_get_data(errors, &errorsSize)) : nullptr;
            GRef<JSCValue> answer = GRef<JSCValue>::adopt(jsc_value_new_object(context, nullptr, nullptr));
            setProperty(answer.get(), "status", jsc_value_new_number(context, status));
            setProperty(answer.get(), "stdout", jsc_value_new_string(context, base64(outputData, outputSize).c_str()));
            setProperty(answer.get(), "stderr", newString(context, std::string_view(errorsData ? errorsData : "", errorsSize)));
            (*runtime)->settle(*promise, true, answer.get());
        }
        if (output)
            g_bytes_unref(output);
        if (errors)
            g_bytes_unref(errors);
    }));
    g_bytes_unref(bytes);
    return static_cast<JSCValue*>(g_object_ref(value.get()));
}

JSCValue* ScriptRuntime::launch(GPtrArray* arguments)
{
    auto* context = m_context.get();
    std::vector<std::string> argv;
    std::string error;
    if (!readArgv(argument(arguments, 0), "launch", argv, error))
        return fail(context, error);
    auto* options = argument(arguments, 1);
    GRef<JSCValue> onLine, onExit;
    if (options && jsc_value_is_object(options)) {
        onLine = GRef<JSCValue>::adopt(jsc_value_object_get_property(options, "onLine"));
        onExit = GRef<JSCValue>::adopt(jsc_value_object_get_property(options, "onExit"));
    }
    if ((onLine && !jsc_value_is_undefined(onLine.get()) && !jsc_value_is_function(onLine.get()))
        || (onExit && !jsc_value_is_undefined(onExit.get()) && !jsc_value_is_function(onExit.get())))
        return fail(context, "launch: `onLine` and `onExit` must be functions");
    // Its errors go where this process's go.
    auto process = startProcess(argv, static_cast<GSubprocessFlags>(G_SUBPROCESS_FLAGS_STDIN_PIPE | G_SUBPROCESS_FLAGS_STDOUT_PIPE), error);
    if (!process)
        return fail(context, error);

    auto child = std::make_shared<Child>();
    child->identifier = ++m_lastChild;
    child->process = process;
    if (onLine && jsc_value_is_function(onLine.get()))
        child->onLine = onLine;
    if (onExit && jsc_value_is_function(onExit.get()))
        child->onExit = onExit;
    m_children.emplace(child->identifier, child);
    readChild(child);
    g_subprocess_wait_async(process.get(), nullptr, asyncReady, asyncData([self = std::weak_ptr(m_self), child](GObject*, GAsyncResult* result) {
        g_subprocess_wait_finish(child->process.get(), result, nullptr);
        child->status = exitStatus(child->process.get());
        if (auto runtime = self.lock())
            (*runtime)->childEnded(child);
    }));

    std::weak_ptr<Child> weakChild = child;
    auto* handle = jsc_value_new_object(context, nullptr, nullptr);
    setProperty(handle, "pid", jsc_value_new_number(context, static_cast<double>(g_ascii_strtoull(stringOrEmpty(g_subprocess_get_identifier(process.get())).c_str(), nullptr, 10))));
    auto write = function("write", [this, context, weakChild](GPtrArray* arguments) -> JSCValue* {
        auto* value = argument(arguments, 0);
        if (!isString(value))
            return fail(context, "write(text): the text must be a string");
        auto child = weakChild.lock();
        if (child && !child->closeAsked && !child->status) {
            child->writes.push_back(text(value));
            writeChild(child);
        }
        return jsc_value_new_undefined(context);
    });
    jsc_value_object_set_property(handle, "write", write.get());
    auto close = function("close", [this, context, weakChild](GPtrArray*) {
        if (auto child = weakChild.lock(); child && !child->closeAsked) {
            child->closeAsked = true;
            writeChild(child);
        }
        return jsc_value_new_undefined(context);
    });
    jsc_value_object_set_property(handle, "close", close.get());
    auto kill = function("kill", [context, weakChild](GPtrArray*) {
        if (auto child = weakChild.lock(); child && !child->status)
            g_subprocess_force_exit(child->process.get());
        return jsc_value_new_undefined(context);
    });
    jsc_value_object_set_property(handle, "kill", kill.get());
    return handle;
}

void ScriptRuntime::readChild(const std::shared_ptr<Child>& child)
{
    auto* output = g_subprocess_get_stdout_pipe(child->process.get());
    g_input_stream_read_bytes_async(output, 64 * 1024, G_PRIORITY_DEFAULT, nullptr, asyncReady, asyncData([self = std::weak_ptr(m_self), child](GObject* source, GAsyncResult* result) {
        GBytes* bytes = g_input_stream_read_bytes_finish(G_INPUT_STREAM(source), result, nullptr);
        auto runtime = self.lock();
        if (!runtime) {
            if (bytes)
                g_bytes_unref(bytes);
            return;
        }
        gsize size = 0;
        auto* data = bytes ? static_cast<const char*>(g_bytes_get_data(bytes, &size)) : nullptr;
        if (!size) {
            // The end, or a failed read, which ends the output too.
            if (bytes)
                g_bytes_unref(bytes);
            if (!child->partialLine.empty())
                (*runtime)->childLine(*child, std::exchange(child->partialLine, { }));
            child->outputEnded = true;
            (*runtime)->childEnded(child);
            return;
        }
        std::string_view chunk(data, size);
        for (size_t newline; (newline = chunk.find('\n')) != std::string_view::npos; chunk.remove_prefix(newline + 1)) {
            child->partialLine.append(chunk.substr(0, newline));
            (*runtime)->childLine(*child, std::exchange(child->partialLine, { }));
        }
        child->partialLine.append(chunk);
        g_bytes_unref(bytes);
        (*runtime)->readChild(child);
    }));
}

void ScriptRuntime::childLine(Child& child, std::string&& line)
{
    if (!child.onLine)
        return;
    GRef<JSCValue> value = GRef<JSCValue>::adopt(newString(m_context.get(), line));
    std::string error;
    call(child.onLine.get(), { value.get() }, &error);
    if (!error.empty())
        print("Uncaught " + error + "\n");
}

// Calls `onExit` once the process ended and its output was read to the end.
void ScriptRuntime::childEnded(const std::shared_ptr<Child>& child)
{
    if (!child->status || !child->outputEnded || !m_children.erase(child->identifier))
        return;
    child->writes.clear();
    if (!child->onExit)
        return;
    GRef<JSCValue> status = GRef<JSCValue>::adopt(jsc_value_new_number(m_context.get(), *child->status));
    std::string error;
    call(child->onExit.get(), { status.get() }, &error);
    if (!error.empty())
        print("Uncaught " + error + "\n");
}

// Writes what is queued for the process's input, one write at a time, then closes it when asked to.
void ScriptRuntime::writeChild(const std::shared_ptr<Child>& child)
{
    if (child->writing || child->inputClosed)
        return;
    auto* input = g_subprocess_get_stdin_pipe(child->process.get());
    if (child->writes.empty()) {
        if (child->closeAsked) {
            child->inputClosed = true;
            g_output_stream_close_async(input, G_PRIORITY_DEFAULT, nullptr, nullptr, nullptr);
        }
        return;
    }
    auto text = std::make_shared<std::string>(std::move(child->writes.front()));
    child->writes.pop_front();
    child->writing = true;
    g_output_stream_write_all_async(input, text->data(), text->size(), G_PRIORITY_DEFAULT, nullptr, asyncReady, asyncData([self = std::weak_ptr(m_self), child, text](GObject* source, GAsyncResult* result) {
        // A process that stopped reading (a broken pipe) gets nothing more.
        if (!g_output_stream_write_all_finish(G_OUTPUT_STREAM(source), result, nullptr, nullptr))
            child->writes.clear();
        child->writing = false;
        if (auto runtime = self.lock())
            (*runtime)->writeChild(child);
    }));
}

static bool isSpecialScheme(const std::string& scheme)
{
    return scheme == "http" || scheme == "https" || scheme == "ws" || scheme == "wss" || scheme == "ftp" || scheme == "file";
}

static int defaultPort(const std::string& scheme)
{
    if (scheme == "http" || scheme == "ws")
        return 80;
    if (scheme == "https" || scheme == "wss")
        return 443;
    if (scheme == "ftp")
        return 21;
    return -1;
}

// Input as GUri takes it: without the surrounding blanks and the tabs and newlines inside, which WHATWG URL
// parsing drops, and with the spaces, controls and non-ASCII bytes it would percent-encode encoded.
static std::string prepareURL(std::string_view input)
{
    while (!input.empty() && static_cast<unsigned char>(input.front()) <= 0x20)
        input.remove_prefix(1);
    while (!input.empty() && static_cast<unsigned char>(input.back()) <= 0x20)
        input.remove_suffix(1);
    std::string prepared;
    prepared.reserve(input.size());
    for (char character : input) {
        auto byte = static_cast<unsigned char>(character);
        if (byte == '\t' || byte == '\n' || byte == '\r')
            continue;
        if (byte <= 0x20 || byte >= 0x7f) {
            char escape[4];
            g_snprintf(escape, sizeof(escape), "%%%02X", byte);
            prepared.append(escape);
        } else
            prepared.push_back(character);
    }
    return prepared;
}

JSCValue* ScriptRuntime::parseUrl(GPtrArray* arguments)
{
    auto* context = m_context.get();
    auto* inputValue = argument(arguments, 0);
    auto* baseValue = argument(arguments, 1);
    if (!isString(inputValue))
        return jsc_value_new_null(context);
    auto flags = static_cast<GUriFlags>(G_URI_FLAGS_HAS_PASSWORD | G_URI_FLAGS_ENCODED | G_URI_FLAGS_SCHEME_NORMALIZE | G_URI_FLAGS_PARSE_RELAXED);
    auto input = prepareURL(text(inputValue));
    GUri* uri = nullptr;
    if (isString(baseValue)) {
        auto base = prepareURL(text(baseValue));
        if (GUri* parsedBase = g_uri_parse(base.c_str(), flags, nullptr)) {
            uri = g_uri_parse_relative(parsedBase, input.c_str(), flags, nullptr);
            g_uri_unref(parsedBase);
        }
    } else
        uri = g_uri_parse(input.c_str(), flags, nullptr);
    if (!uri)
        return jsc_value_new_null(context);

    std::string scheme = stringOrEmpty(g_uri_get_scheme(uri));
    bool special = isSpecialScheme(scheme);
    const char* rawHost = g_uri_get_host(uri);
    std::string hostname = stringOrEmpty(rawHost);
    if (special)
        hostname = takeString(g_ascii_strdown(hostname.c_str(), -1));
    if (hostname.find(':') != std::string::npos)
        hostname = "[" + hostname + "]";
    int portNumber = g_uri_get_port(uri);
    if (portNumber == defaultPort(scheme))
        portNumber = -1;
    std::string port = portNumber >= 0 ? std::to_string(portNumber) : std::string();
    std::string host = port.empty() ? hostname : hostname + ":" + port;
    std::string username = stringOrEmpty(g_uri_get_user(uri));
    std::string password = stringOrEmpty(g_uri_get_password(uri));
    std::string pathname = stringOrEmpty(g_uri_get_path(uri));
    if (special && pathname.empty())
        pathname = "/";
    auto* queryText = g_uri_get_query(uri);
    auto* fragmentText = g_uri_get_fragment(uri);
    std::optional<std::string> query = queryText ? std::optional<std::string>(queryText) : std::nullopt;
    std::optional<std::string> fragment = fragmentText ? std::optional<std::string>(fragmentText) : std::nullopt;
    g_uri_unref(uri);
    std::string protocol = scheme + ":";

    std::string href = protocol;
    if (rawHost || special) {
        href += "//";
        if (!username.empty() || !password.empty())
            href += username + (password.empty() ? "" : ":" + password) + "@";
        href += host;
    }
    href += pathname;
    if (query)
        href.append("?").append(*query);
    if (fragment)
        href.append("#").append(*fragment);
    bool tuple = special && scheme != "file";
    std::string origin = tuple ? protocol + "//" + host : "null";

    auto* result = jsc_value_new_object(context, nullptr, nullptr);
    auto set = [&](const char* name, const std::string& value) {
        setProperty(result, name, newString(context, value));
    };
    set("href", href);
    set("origin", origin);
    set("protocol", protocol);
    set("username", username);
    set("password", password);
    set("host", host);
    set("hostname", hostname);
    set("port", port);
    set("pathname", pathname);
    set("search", query && !query->empty() ? "?" + *query : std::string());
    set("hash", fragment && !fragment->empty() ? "#" + *fragment : std::string());
    return result;
}

static void appendText(CellOutput& output, std::string_view value, bool ownLine = false)
{
    if (value.empty())
        return;
    if (output.items.empty() || !output.items.back().mime.empty())
        output.items.push_back({ });
    auto& data = output.items.back().data;
    if (ownLine && !data.empty() && data.back() != '\n')
        data.push_back('\n');
    data.append(value);
}

void ScriptRuntime::Output::openSpill(Host& host, uint64_t cell)
{
    auto& directory = host.temporaryDirectory();
    if (directory.empty()) {
        spillError = std::string("could not create a temporary directory in ") + g_get_tmp_dir();
        return;
    }
    auto name = "cell-" + std::to_string(cell);
    auto base = takeString(g_build_filename(directory.c_str(), name.c_str(), nullptr));
    auto path = base + ".txt";
    // The directory also holds caller-owned artifacts; never open an existing file for spilling.
    spill.reset(g_fopen(path.c_str(), "wbx"));
    for (uint64_t suffix = 1; !spill && errno == EEXIST; ++suffix) {
        path = base + "-" + std::to_string(suffix) + ".txt";
        spill.reset(g_fopen(path.c_str(), "wbx"));
    }
    if (!spill) {
        spillError = fileError(path, errno);
        return;
    }
    spillPath = std::move(path);
    for (const auto& item : result.items) {
        if (item.mime.empty())
            writeSpill(item.data);
    }
}

void ScriptRuntime::Output::writeSpill(std::string_view value)
{
    if (spill && spillError.empty() && fwrite(value.data(), 1, value.size(), spill.get()) != value.size())
        spillError = fileError(spillPath, errno ? errno : EIO);
}

void ScriptRuntime::Output::print(std::string_view value, Host& host, uint64_t cell)
{
    if (value.empty())
        return;
    size_t room = maxCellText - std::min(textSize, maxCellText);
    if (value.size() > room && !spill && spillError.empty())
        openSpill(host, cell);
    writeSpill(value);
    textSize += value.size();
    needsNewline = value.back() != '\n';

    // Do not cut a UTF-8 character in half in the MCP result.
    size_t kept = std::min(room, value.size());
    if (kept < value.size()) {
        while (kept && (static_cast<unsigned char>(value[kept]) & 0xC0) == 0x80)
            --kept;
    }
    appendText(result, value.substr(0, kept));
}

CellOutput ScriptRuntime::Output::finish(std::optional<std::string_view> diagnostic)
{
    if (diagnostic) {
        result.isError = true;
        if (!diagnostic->empty()) {
            if (needsNewline) {
                writeSpill("\n");
                ++textSize;
            }
            writeSpill(*diagnostic);
            textSize += diagnostic->size();
            appendText(result, *diagnostic, true);
        }
    }

    if (spill && fclose(spill.release()) && spillError.empty())
        spillError = fileError(spillPath, errno ? errno : EIO);
    if (!spillError.empty()) {
        discardSpill();
        appendText(result, "[output truncated at 1 MiB: could not save all " + std::to_string(textSize) + " bytes: " + spillError + "]", true);
        result.isError = true;
    } else if (!spillPath.empty()) {
        appendText(result, "[output truncated at 1 MiB: all " + std::to_string(textSize) + " bytes are in " + spillPath
            + "; the file is removed when this server exits]", true);
    }
    return std::move(result);
}

void ScriptRuntime::Output::discardSpill()
{
    spill.reset();
    if (!spillPath.empty())
        g_unlink(spillPath.c_str());
}

void ScriptRuntime::print(std::string_view value)
{
    m_output.print(value, m_host, m_cell ? m_cell : m_lastCell + 1);
}

void ScriptRuntime::attachImage(std::string&& data, std::string&& mime)
{
    m_output.result.items.push_back({ std::move(data), std::move(mime) });
    m_output.needsNewline = false;
}

void ScriptRuntime::run(std::string_view code, unsigned timeoutSeconds, Completion&& completion)
{
    auto* context = m_context.get();
    uint64_t cell = ++m_lastCell;
    m_cell = cell;
    m_cellTimeout = timeoutSeconds;
    m_cellDeadline = g_get_monotonic_time() + static_cast<int64_t>(timeoutSeconds) * G_USEC_PER_SEC;
    m_completion = std::move(completion);
    Entry entry(*this);
    m_timeoutSource = runAfter(timeoutSeconds * 1000, [this, cell, timeoutSeconds] {
        m_timeoutSource = 0;
        timedOut(cell, timeoutSeconds);
    });

    GRef<JSCValue> runCell = GRef<JSCValue>::adopt(jsc_value_object_get_property(m_natives.get(), "runCell"));
    GRef<JSCValue> codeValue = GRef<JSCValue>::adopt(newString(context, code));
    GRef<JSCValue> options = GRef<JSCValue>::adopt(jsc_value_new_object(context, nullptr, nullptr));
    setProperty(options.get(), "timeoutMs", jsc_value_new_number(context, timeoutSeconds * 1000.0));
    std::string error;
    GRef<JSCValue> promise;
    if (jsc_value_is_function(runCell.get()))
        promise = call(runCell.get(), { codeValue.get(), options.get() }, &error);
    else
        error = "TypeError: __abhost.runCell is not a function";
    // A cell stopped at its deadline is answered when this entry ends.
    if (m_terminated)
        return;
    if (!error.empty()) {
        if (cell == m_cell)
            finish(error);
        return;
    }
    if (cell != m_cell)
        return;
    auto fulfilled = function("fulfilled", [this, cell, context](GPtrArray* arguments) {
        cellSettled(cell, true, argument(arguments, 0));
        return jsc_value_new_undefined(context);
    });
    auto rejected = function("rejected", [this, cell, context](GPtrArray* arguments) {
        cellSettled(cell, false, argument(arguments, 0));
        return jsc_value_new_undefined(context);
    });
    GRef<JSCValue> settled = GRef<JSCValue>::adopt(jsc_value_object_invoke_method(m_helpers.get(), "settle", JSC_TYPE_VALUE, promise.get(), JSC_TYPE_VALUE, fulfilled.get(), JSC_TYPE_VALUE, rejected.get(), G_TYPE_NONE));
    if (auto exception = takeException(); !exception.empty() && cell == m_cell)
        finish(exception);
}

void ScriptRuntime::cellSettled(uint64_t cell, bool fulfilled, JSCValue* value)
{
    if (cell != m_cell || m_terminated)
        return;
    if (!fulfilled) {
        finish(value ? render(value) : std::string("undefined"));
        return;
    }
    if (value && jsc_value_is_object(value)) {
        GRef<JSCValue> result = GRef<JSCValue>::adopt(jsc_value_object_get_property(value, "result"));
        if (isString(result.get())) {
            auto line = text(result.get());
            if (!line.empty() && m_output.needsNewline)
                print("\n");
            print(line);
        }
    }
    finish();
}

void ScriptRuntime::timedOut(uint64_t cell, unsigned timeoutSeconds)
{
    if (cell != m_cell)
        return;
    // Cancelling can run promise handlers. The timed-out cell cannot settle and its output is already fixed.
    endCell();
    auto output = std::exchange(m_output, { });
    auto pending = cancelCell();
    auto diagnostic = "cell timed out after " + std::to_string(timeoutSeconds) + "s";
    if (!pending.empty()) {
        diagnostic.push_back('\n');
        diagnostic.append(pending);
    }
    complete(std::move(output), diagnostic);
}

void ScriptRuntime::cancel()
{
    if (!m_cell)
        return;
    endCell();
    m_completion = nullptr;
    m_output.discardSpill();
    m_output = { };
    cancelCell();
}

// Tells the prelude that the cell is cancelled, and gets the browser calls that were still pending.
std::string ScriptRuntime::cancelCell()
{
    GRef<JSCValue> cancelCell = GRef<JSCValue>::adopt(jsc_value_object_get_property(m_natives.get(), "cancelCell"));
    if (!jsc_value_is_function(cancelCell.get()))
        return { };
    std::string error;
    auto pending = call(cancelCell.get(), { }, &error);
    if (!error.empty())
        print("Uncaught " + error + "\n");
    return isString(pending.get()) ? text(pending.get()) : std::string();
}

void ScriptRuntime::endCell()
{
    if (m_timeoutSource)
        g_source_remove(std::exchange(m_timeoutSource, 0));
    m_cell = 0;
    // The rest of this checkpoint is background work, even if the entry began in the cell.
    if (m_entryDepth)
        m_entryDeadline = g_get_monotonic_time() + maxEntrySeconds * G_USEC_PER_SEC;
}

void ScriptRuntime::finish(std::optional<std::string_view> diagnostic)
{
    // Rendering a result can itself run script. A stopped script is answered by terminated().
    if (m_terminated)
        return;
    endCell();
    complete(std::exchange(m_output, { }), diagnostic);
}

void ScriptRuntime::complete(Output&& output, std::optional<std::string_view> diagnostic)
{
    if (auto completion = std::exchange(m_completion, nullptr))
        completion(output.finish(diagnostic));
}

} // namespace AgentHost
