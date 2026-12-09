/*
 * Copyright (c) 2026 Stencil Labs, Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

// The runtime of the `browser` tool's cells: the internal library every later prelude file shares
// (`__abhost.lib`), cancellation and the running cell's budget, a Node-like `inspect` that renders values
// as omp's JavaScript eval prints them, the user globals that are not about the browser (`print`,
// `console`, timers, `sleep`, `URL`, `atob`/`btoa`), and the cell compiler: top-level `await`, top-level
// declarations that persist into later cells, and the cell's last expression as its result. The compiler
// is a port of omp's eval rewriter (eval/js/shared/rewrite-imports.ts) onto acorn's ESTree.

(function () {
"use strict";

const host = globalThis.__abhost;

// Every prelude file reaches the others through `lib`; it is not on the user's globals.
const lib = {};
Object.defineProperty(host, "lib", { value: lib });

// 00-acorn.js is acorn's UMD build, which publishes itself as `globalThis.acorn`.
lib.acorn = globalThis.acorn;
delete globalThis.acorn;

// ─── Errors and cancellation ─────────────────────────────────────────────

/**
 * An agent-facing failure: its message says what went wrong and what to do, so it prints without a stack.
 */
class ToolError extends Error {
    constructor(message, options) {
        super(message, options);
        this.name = "ToolError";
        this.stack = "";
    }
}
lib.ToolError = ToolError;

/** A TypeError for a helper called the wrong way: its message says the right way, so it prints without a stack. */
lib.usageError = message => {
    const error = new TypeError(message);
    error.stack = "";
    return error;
};

/** A cancellation token: what `AbortSignal` is to the web, which JavaScriptCore alone does not have. */
class Cancel {
    constructor() {
        this.aborted = false;
        this.reason = undefined;
        this.listeners = new Set();
    }

    abort(reason) {
        if (this.aborted)
            return;
        this.aborted = true;
        this.reason = reason;
        for (const listener of [...this.listeners])
            listener(reason);
        this.listeners.clear();
    }

    /** Call `listener` once this aborts (at once when it has); returns the unsubscribe function. */
    onAbort(listener) {
        if (this.aborted) {
            listener(this.reason);
            return () => {};
        }
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    throwIfAborted() {
        if (this.aborted)
            throw this.reason;
    }
}
lib.Cancel = Cancel;

/** A token that never aborts, for work outside any cell. */
const NEVER = new Cancel();

/**
 * The running cell: `{ cancel, deadline, timeoutMs, calls? }`, `deadline` on `host.monotonic()`'s clock. Undefined
 * between cells; work a cell left running then gets no budget and no cancellation.
 */
lib.cell = undefined;

/** The running cell's cancellation token. */
lib.cancelToken = () => lib.cell?.cancel ?? NEVER;

/** Milliseconds the running cell has left (30 s outside a cell). */
lib.cellMs = () => (lib.cell ? Math.max(1, lib.cell.deadline - host.monotonic()) : 30_000);

/** Track a public browser call until it settles. `note` can describe its state if it is still pending at timeout. */
lib.trackCall = (label, note) => {
    const cell = lib.cell;
    if (!cell)
        return () => {};
    const calls = cell.calls ??= new Set();
    const call = { label, note, start: host.monotonic() };
    calls.add(call);
    return () => { calls.delete(call); };
};

/** `promise`, rejected with the cell's cancellation reason once the cell is cancelled. */
lib.untilCancelled = (promise, cancel = lib.cancelToken()) => {
    if (cancel === NEVER)
        return promise;
    cancel.throwIfAborted();
    return new Promise((resolve, reject) => {
        const off = cancel.onAbort(reject);
        promise.then(value => { off(); resolve(value); }, error => { off(); reject(error); });
    });
};

/** Wait `ms`, rejecting when the cell is cancelled first. */
lib.sleep = (ms, cancel = lib.cancelToken()) => new Promise((resolve, reject) => {
    cancel.throwIfAborted();
    let off = () => {};
    const id = host.setTimer(() => { off(); resolve(); }, Math.max(0, Number(ms) || 0), false);
    off = cancel.onAbort(reason => { host.clearTimer(id); reject(reason); });
});

lib.now = () => host.monotonic();

/** A random identifier (JavaScriptCore alone has no `crypto`). */
lib.randomId = () => {
    let id = "";
    for (let index = 0; index < 4; index++)
        id += Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, "0");
    return id;
};

lib.isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);

// ─── inspect ─────────────────────────────────────────────────────────────

// A port of the parts of Node's `util.inspect` omp's eval output relies on: the same quoting, line breaking
// (`breakLength`, `compact: 3` grouping), depth cut-offs, circular references and the custom inspect hook,
// so values print as an agent used to omp expects.

const inspectCustom = Symbol.for("nodejs.util.inspect.custom");
lib.inspectCustom = inspectCustom;

const IDENTIFIER = /^[a-zA-Z_][a-zA-Z_0-9]*$/;
const MIN_LINE_WIDTH = 16;

function strEscape(value) {
    let quote = "'";
    if (value.includes("'")) {
        if (!value.includes("\""))
            quote = "\"";
        else if (!value.includes("`") && !value.includes("${"))
            quote = "`";
    }
    let out = "";
    for (const char of value) {
        const code = char.codePointAt(0);
        if (char === quote || char === "\\")
            out += "\\" + char;
        else if (char === "\n")
            out += "\\n";
        else if (char === "\t")
            out += "\\t";
        else if (char === "\r")
            out += "\\r";
        else if (char === "\b")
            out += "\\b";
        else if (char === "\f")
            out += "\\f";
        else if (char === "\v")
            out += "\\v";
        else if (code < 0x20 || code === 0x7f)
            out += "\\x" + code.toString(16).toUpperCase().padStart(2, "0");
        else
            out += char;
    }
    return quote + out + quote;
}

function constructorName(value) {
    for (let object = value; object; object = Object.getPrototypeOf(object)) {
        const descriptor = Object.getOwnPropertyDescriptor(object, "constructor");
        if (descriptor && typeof descriptor.value === "function" && descriptor.value.name)
            return descriptor.value.name;
    }
    return null;
}

function functionBase(value) {
    const source = Function.prototype.toString.call(value);
    if (source.startsWith("class") && /^class\b/.test(source)) {
        let base = `[class ${value.name || "(anonymous)"}`;
        const parent = Object.getPrototypeOf(value);
        if (parent && parent.name)
            base += ` extends ${parent.name}`;
        return base + "]";
    }
    const name = constructorName(value);
    let type = "Function";
    if (name === "AsyncFunction" || name === "GeneratorFunction" || name === "AsyncGeneratorFunction")
        type = name;
    return value.name ? `[${type}: ${value.name}]` : `[${type} (anonymous)]`;
}

function formatNumber(value) {
    return Object.is(value, -0) ? "-0" : String(value);
}

function formatPrimitive(ctx, value) {
    switch (typeof value) {
    case "string": {
        let trailer = "";
        if (ctx.maxStringLength !== null && value.length > ctx.maxStringLength) {
            const remaining = value.length - ctx.maxStringLength;
            value = value.slice(0, ctx.maxStringLength);
            trailer = `... ${remaining} more character${remaining > 1 ? "s" : ""}`;
        }
        if (ctx.compact !== true && value.length > MIN_LINE_WIDTH && value.length > ctx.breakLength - ctx.indentationLvl - 4) {
            return value.split(/(?<=\n)/).map(line => strEscape(line)).join(` +\n${" ".repeat(ctx.indentationLvl + 2)}`) + trailer;
        }
        return strEscape(value) + trailer;
    }
    case "number":
        return formatNumber(value);
    case "bigint":
        return `${value}n`;
    case "boolean":
        return String(value);
    case "undefined":
        return "undefined";
    case "symbol":
        return value.toString();
    }
    return String(value);
}

function formatKey(key) {
    if (typeof key === "symbol")
        return `[${key.toString()}]`;
    return IDENTIFIER.test(key) ? key : strEscape(key);
}

function formatError(error) {
    let text;
    try {
        text = String(error);
    } catch {
        text = "Error";
    }
    const stack = typeof error.stack === "string" ? error.stack.trim() : "";
    if (!stack)
        return `[${text}]`;
    // JavaScriptCore's `stack` lists frames only (`fn@file:line:col`).
    if (stack.startsWith(text))
        return stack;
    return `${text}\n${stack.split("\n").map(line => `    at ${line}`).join("\n")}`;
}

function isBelowBreakLength(ctx, output, start, base) {
    let totalLength = output.length + start;
    if (totalLength + output.length > ctx.breakLength)
        return false;
    for (const entry of output) {
        totalLength += entry.length;
        if (totalLength > ctx.breakLength)
            return false;
    }
    return base === "" || !base.includes("\n");
}

function groupArrayElements(ctx, output, value) {
    let totalLength = 0;
    let maxLength = 0;
    let outputLength = output.length;
    if (ctx.extraEntries)
        outputLength--;
    const separatorSpace = 2;
    const dataLen = new Array(outputLength);
    for (let index = 0; index < outputLength; index++) {
        const length = output[index].length;
        dataLen[index] = length;
        totalLength += length + separatorSpace;
        if (maxLength < length)
            maxLength = length;
    }
    const actualMax = maxLength + separatorSpace;
    if (actualMax * 3 + ctx.indentationLvl < ctx.breakLength && (totalLength / actualMax > 5 || maxLength <= 6)) {
        const averageBias = Math.sqrt(actualMax - totalLength / output.length);
        const biasedMax = Math.max(actualMax - 3 - averageBias, 1);
        const columns = Math.min(
            Math.round(Math.sqrt(2.5 * biasedMax * outputLength) / biasedMax),
            Math.floor((ctx.breakLength - ctx.indentationLvl) / actualMax),
            ctx.compact * 4,
            15);
        if (columns <= 1)
            return output;
        const grouped = [];
        const maxLineLength = [];
        for (let column = 0; column < columns; column++) {
            let lineLength = 0;
            for (let index = column; index < output.length; index += columns) {
                if (dataLen[index] > lineLength)
                    lineLength = dataLen[index];
            }
            maxLineLength.push(lineLength + separatorSpace);
        }
        let padStart = true;
        if (value !== undefined) {
            for (let index = 0; index < output.length; index++) {
                if (typeof value[index] !== "number" && typeof value[index] !== "bigint") {
                    padStart = false;
                    break;
                }
            }
        }
        for (let index = 0; index < outputLength; index += columns) {
            const max = Math.min(index + columns, outputLength);
            let line = "";
            let column = index;
            for (; column < max - 1; column++) {
                const cell = `${output[column]}, `;
                line += padStart ? cell.padStart(maxLineLength[column - index]) : cell.padEnd(maxLineLength[column - index]);
            }
            line += padStart ? output[column].padStart(maxLineLength[column - index] - separatorSpace) : output[column];
            grouped.push(line);
        }
        if (ctx.extraEntries)
            grouped.push(output[outputLength]);
        return grouped;
    }
    return output;
}

function reduceToSingleString(ctx, output, base, braces, isArrayLike, recurseTimes, value) {
    if (ctx.compact !== true) {
        if (typeof ctx.compact === "number" && ctx.compact >= 1) {
            const entries = output.length;
            if (isArrayLike && entries > 6)
                output = groupArrayElements(ctx, output, value);
            if (ctx.currentDepth - recurseTimes < ctx.compact && entries === output.length) {
                const start = output.length + ctx.indentationLvl + braces[0].length + base.length + 10;
                if (isBelowBreakLength(ctx, output, start, base)) {
                    const joined = output.join(", ");
                    if (!joined.includes("\n"))
                        return `${base ? `${base} ` : ""}${braces[0]} ${joined} ${braces[1]}`;
                }
            }
        }
        const indentation = `\n${" ".repeat(ctx.indentationLvl)}`;
        return `${base ? `${base} ` : ""}${braces[0]}${indentation}  ${output.join(`,${indentation}  `)}${indentation}${braces[1]}`;
    }
    if (isBelowBreakLength(ctx, output, 0, base))
        return `${braces[0]}${base ? ` ${base}` : ""} ${output.join(", ")} ${braces[1]}`;
    const indentation = " ".repeat(ctx.indentationLvl);
    const line = base === "" && braces[0].length === 1 ? " " : `${base ? ` ${base}` : ""}\n${indentation}  `;
    return `${braces[0]}${line}${output.join(`,\n${indentation}  `)} ${braces[1]}`;
}

function formatProperty(ctx, value, recurseTimes, key, arrayEntry) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key) ?? { value: value[key], enumerable: true };
    let shown;
    if (descriptor.value !== undefined || !("get" in descriptor || "set" in descriptor)) {
        ctx.indentationLvl += 2;
        shown = formatValue(ctx, descriptor.value, recurseTimes);
        ctx.indentationLvl -= 2;
    } else if (descriptor.get !== undefined) {
        shown = descriptor.set !== undefined ? "[Getter/Setter]" : "[Getter]";
    } else {
        shown = descriptor.set !== undefined ? "[Setter]" : "undefined";
    }
    if (arrayEntry)
        return shown;
    return `${formatKey(key)}: ${shown}`;
}

function ownKeys(value, skipIndices) {
    const keys = [];
    for (const key of Object.keys(value)) {
        if (skipIndices && /^(?:0|[1-9]\d*)$/.test(key) && Number(key) < 2 ** 32 - 1)
            continue;
        keys.push(key);
    }
    for (const symbol of Object.getOwnPropertySymbols(value)) {
        if (Object.getOwnPropertyDescriptor(value, symbol)?.enumerable)
            keys.push(symbol);
    }
    return keys;
}

const TYPED_ARRAY = Object.getPrototypeOf(Uint8Array);

function formatRaw(ctx, value, recurseTimes) {
    let keys;
    let base = "";
    let braces;
    let isArrayLike = false;
    let entries = [];
    const name = constructorName(value);
    const prefix = (fallback, size) => {
        const shown = name ?? `[${fallback}: null prototype]`;
        return size === undefined ? `${shown} ` : `${shown}(${size}) `;
    };
    ctx.extraEntries = false;

    if (Array.isArray(value)) {
        keys = ownKeys(value, true);
        braces = [`${name === "Array" ? "" : prefix("Array", value.length)}[`, "]"];
        if (value.length === 0 && keys.length === 0)
            return `${braces[0]}]`;
        isArrayLike = true;
        const limit = Math.min(value.length, ctx.maxArrayLength ?? Infinity);
        let holes = 0;
        const flushHoles = () => {
            if (holes) {
                entries.push(`<${holes} empty item${holes > 1 ? "s" : ""}>`);
                holes = 0;
            }
        };
        for (let index = 0; index < limit; index++) {
            if (!Object.hasOwn(value, index)) {
                holes++;
                continue;
            }
            flushHoles();
            entries.push(formatProperty(ctx, value, recurseTimes, String(index), true));
        }
        flushHoles();
        if (value.length > limit) {
            const remaining = value.length - limit;
            entries.push(`... ${remaining} more item${remaining > 1 ? "s" : ""}`);
            ctx.extraEntries = true;
        }
    } else if (value instanceof TYPED_ARRAY) {
        keys = ownKeys(value, true);
        braces = [`${prefix("TypedArray", value.length)}[`, "]"];
        if (value.length === 0 && keys.length === 0)
            return `${braces[0]}]`;
        isArrayLike = true;
        const limit = Math.min(value.length, ctx.maxArrayLength ?? Infinity);
        for (let index = 0; index < limit; index++)
            entries.push(typeof value[index] === "bigint" ? `${value[index]}n` : formatNumber(value[index]));
        if (value.length > limit) {
            entries.push(`... ${value.length - limit} more item${value.length - limit > 1 ? "s" : ""}`);
            ctx.extraEntries = true;
        }
    } else if (value instanceof Set) {
        keys = ownKeys(value);
        braces = [`${prefix("Set", value.size)}{`, "}"];
        if (value.size === 0 && keys.length === 0)
            return `${braces[0]}}`;
        ctx.indentationLvl += 2;
        for (const item of value)
            entries.push(formatValue(ctx, item, recurseTimes));
        ctx.indentationLvl -= 2;
    } else if (value instanceof Map) {
        keys = ownKeys(value);
        braces = [`${prefix("Map", value.size)}{`, "}"];
        if (value.size === 0 && keys.length === 0)
            return `${braces[0]}}`;
        ctx.indentationLvl += 2;
        for (const [key, item] of value)
            entries.push(`${formatValue(ctx, key, recurseTimes)} => ${formatValue(ctx, item, recurseTimes)}`);
        ctx.indentationLvl -= 2;
    } else {
        keys = ownKeys(value);
        braces = ["{", "}"];
        if (typeof value === "function") {
            base = functionBase(value);
            if (keys.length === 0)
                return base;
        } else if (value instanceof RegExp) {
            base = RegExp.prototype.toString.call(value);
            if (keys.length === 0)
                return base;
        } else if (value instanceof Date) {
            base = Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
            if (keys.length === 0)
                return base;
        } else if (value instanceof Error) {
            base = formatError(value);
            keys = keys.filter(key => key !== "stack" && key !== "message");
            if (keys.length === 0)
                return base;
        } else if (value instanceof Promise) {
            braces[0] = `${prefix("Promise")}{`;
            entries.push("<pending>");
        } else if (value instanceof WeakMap || value instanceof WeakSet) {
            return `${prefix("Weak")}{ <items unknown> }`;
        } else if (value instanceof ArrayBuffer) {
            braces[0] = `${prefix("ArrayBuffer")}{`;
            entries.push(`byteLength: ${value.byteLength}`);
        } else if (value instanceof Number || value instanceof String || value instanceof Boolean) {
            const kind = value instanceof Number ? "Number" : value instanceof String ? "String" : "Boolean";
            base = `[${kind}: ${formatPrimitive(ctx, value.valueOf())}]`;
            if (value instanceof String)
                keys = keys.filter(key => !/^\d+$/.test(key));
            if (keys.length === 0)
                return base;
        } else {
            if (name === null)
                braces[0] = `[Object: null prototype] {`;
            else if (name !== "Object")
                braces[0] = `${name} {`;
            if (keys.length === 0 && entries.length === 0)
                return `${braces[0]}}`;
        }
    }

    if (recurseTimes > ctx.depth && ctx.depth !== null)
        return `[${name ?? (Array.isArray(value) ? "Array" : "Object")}]`;

    recurseTimes++;
    ctx.seen.push(value);
    ctx.currentDepth = recurseTimes;
    const extraEntries = ctx.extraEntries;
    for (const key of keys)
        entries.push(formatProperty(ctx, value, recurseTimes, key, false));
    ctx.seen.pop();

    const circular = ctx.circular.get(value);
    if (circular !== undefined) {
        const reference = `<ref *${circular}>`;
        base = base ? `${reference} ${base}` : reference;
    }
    ctx.extraEntries = extraEntries;
    return reduceToSingleString(ctx, entries, base, braces, isArrayLike, recurseTimes, value);
}

function formatValue(ctx, value, recurseTimes) {
    if (value === null)
        return "null";
    if (typeof value !== "object" && typeof value !== "function")
        return formatPrimitive(ctx, value);
    if (ctx.customInspect) {
        let custom;
        try {
            custom = value[inspectCustom];
        } catch {
            custom = undefined;
        }
        if (typeof custom === "function" && custom !== lib.inspect) {
            const depth = ctx.depth === null ? null : ctx.depth - recurseTimes;
            const options = { depth: ctx.depth, breakLength: ctx.breakLength, compact: ctx.compact, customInspect: true, maxArrayLength: ctx.maxArrayLength, maxStringLength: ctx.maxStringLength };
            const shown = custom.call(value, depth, options, lib.inspect);
            if (shown !== value) {
                if (typeof shown !== "string")
                    return formatValue(ctx, shown, recurseTimes);
                return shown.replaceAll("\n", `\n${" ".repeat(ctx.indentationLvl)}`);
            }
        }
    }
    if (ctx.seen.includes(value)) {
        let index = ctx.circular.get(value);
        if (index === undefined) {
            index = ctx.circular.size + 1;
            ctx.circular.set(value, index);
        }
        return `[Circular *${index}]`;
    }
    return formatRaw(ctx, value, recurseTimes);
}

/** Node's `util.inspect(value, options)` for what omp's eval output shows. */
lib.inspect = function inspect(value, options = {}) {
    const ctx = {
        depth: options.depth === undefined ? 2 : options.depth === Infinity ? null : options.depth,
        breakLength: options.breakLength ?? 128,
        compact: options.compact ?? 3,
        customInspect: options.customInspect ?? true,
        maxArrayLength: options.maxArrayLength === undefined ? 100 : options.maxArrayLength,
        maxStringLength: options.maxStringLength === undefined ? 10000 : options.maxStringLength,
        indentationLvl: 0,
        currentDepth: 0,
        seen: [],
        circular: new Map(),
        extraEntries: false,
    };
    return formatValue(ctx, value, 0);
};

/** How omp's eval prints one `console.log` argument: strings as they are, anything else inspected. */
lib.show = value => (typeof value === "string" ? value : lib.inspect(value, { depth: 6, breakLength: 120 }));

/** `util.format`'s placeholders (`%s`, `%d`, `%i`, `%f`, `%j`, `%o`, `%O`, `%c`, `%%`), then the rest space-joined. */
lib.format = (...args) => {
    if (typeof args[0] !== "string" || !args[0].includes("%"))
        return args.map(lib.show).join(" ");
    let index = 1;
    const head = args[0].replace(/%([sdifjoOc%])/g, (match, kind) => {
        if (kind === "%")
            return "%";
        if (index >= args.length)
            return match;
        const value = args[index++];
        switch (kind) {
        case "s":
            return typeof value === "string" ? value : typeof value === "bigint" ? `${value}n` : (value !== null && typeof value === "object") ? lib.inspect(value, { depth: 0 }) : String(value);
        case "d":
        case "i": {
            if (typeof value === "bigint")
                return `${value}n`;
            const number = Number(value);
            return formatNumber(kind === "i" ? Math.trunc(number) : number);
        }
        case "f":
            return formatNumber(Number.parseFloat(value));
        case "j":
            try {
                return JSON.stringify(value);
            } catch {
                return "[Circular]";
            }
        case "o":
            return lib.inspect(value, { depth: 4 });
        case "O":
            return lib.inspect(value);
        case "c":
            return "";
        }
        return match;
    });
    return [head, ...args.slice(index).map(lib.show)].join(" ");
};

// ─── Output ──────────────────────────────────────────────────────────────

/** Append `text` to the running cell's output. */
lib.print = text => host.print(String(text));

/** Attach an image to the running cell's output. */
lib.image = (base64, mime) => host.image(base64, mime);

/** A line of the cell's output: notices and helper reports end with a newline, as omp prints them. */
lib.printLine = text => lib.print(text.endsWith("\n") ? text : `${text}\n`);

function printArgs(prefix, args) {
    // An `{type: "image", mimeType, data}` argument (base64 data) is attached as an image, as omp's eval does.
    const images = [];
    const shown = args.map(arg => {
        if (lib.isRecord(arg) && arg.type === "image" && typeof arg.mimeType === "string" && typeof arg.data === "string") {
            images.push(arg);
            return `<image ${arg.mimeType}>`;
        }
        return arg;
    });
    lib.printLine(prefix + lib.format(...shown));
    for (const image of images)
        lib.image(image.data, image.mimeType);
}

const counts = new Map();
const timers = new Map();
const consoleObject = {
    log: (...args) => printArgs("", args),
    info: (...args) => printArgs("", args),
    debug: (...args) => printArgs("", args),
    warn: (...args) => printArgs("[warn] ", args),
    error: (...args) => printArgs("[error] ", args),
    trace: (...args) => printArgs("[error] Trace: ", args),
    dir: (value, options) => lib.printLine(lib.inspect(value, { depth: 6, breakLength: 120, ...options })),
    assert: (condition, ...args) => {
        if (!condition)
            lib.printLine(`[error] Assertion failed${args.length ? `: ${lib.format(...args)}` : ""}`);
    },
    table: (data) => lib.printLine(lib.show(data)),
    count: (label = "default") => {
        const count = (counts.get(label) ?? 0) + 1;
        counts.set(label, count);
        lib.printLine(`${label}: ${count}`);
    },
    countReset: (label = "default") => counts.delete(label),
    time: (label = "default") => timers.set(label, host.monotonic()),
    timeLog: (label = "default", ...args) => {
        const start = timers.get(label);
        if (start !== undefined)
            printArgs(`${label}: ${(host.monotonic() - start).toFixed(3)}ms `, args);
    },
    timeEnd: (label = "default") => {
        const start = timers.get(label);
        if (start === undefined)
            return;
        timers.delete(label);
        lib.printLine(`${label}: ${(host.monotonic() - start).toFixed(3)}ms`);
    },
};

// ─── Timers ──────────────────────────────────────────────────────────────

/** Report an exception thrown where no caller can catch it (a timer callback), in the running cell's output. */
lib.reportUncaught = error => {
    lib.printLine(`[error] Uncaught ${error instanceof Error ? formatCellError(error) : lib.show(error)}`);
};

const liveTimers = new Map();
function startTimer(callback, ms, args, repeat) {
    if (typeof callback !== "function")
        throw new TypeError(`The "callback" argument must be of type function. Received ${lib.inspect(callback)}`);
    const delay = Math.max(1, Number(ms) || 0);
    let id;
    id = host.setTimer(() => {
        if (!repeat)
            liveTimers.delete(id);
        try {
            callback(...args);
        } catch (error) {
            lib.reportUncaught(error);
        }
    }, delay, repeat);
    liveTimers.set(id, true);
    return id;
}
function stopTimer(id) {
    if (liveTimers.delete(id))
        host.clearTimer(id);
}

// ─── Base64 ──────────────────────────────────────────────────────────────

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_INDEX = new Map([...BASE64].map((char, index) => [char, index]));

/** `bytes` (a Uint8Array or byte array) as base64. */
lib.bytesToBase64 = bytes => {
    let out = "";
    let index = 0;
    for (; index + 2 < bytes.length; index += 3) {
        const chunk = (bytes[index] << 16) | (bytes[index + 1] << 8) | bytes[index + 2];
        out += BASE64[chunk >> 18] + BASE64[(chunk >> 12) & 63] + BASE64[(chunk >> 6) & 63] + BASE64[chunk & 63];
    }
    if (index < bytes.length) {
        const chunk = (bytes[index] << 16) | ((bytes[index + 1] ?? 0) << 8);
        out += BASE64[chunk >> 18] + BASE64[(chunk >> 12) & 63];
        out += index + 1 < bytes.length ? BASE64[(chunk >> 6) & 63] + "=" : "==";
    }
    return out;
};

/** The bytes of base64 `text`; throws on a character outside the alphabet. */
lib.base64ToBytes = text => {
    const clean = String(text).replace(/[\t\n\f\r ]+/g, "").replace(/={1,2}$/, "");
    const bytes = new Uint8Array(Math.floor(clean.length * 3 / 4));
    let buffer = 0;
    let bits = 0;
    let at = 0;
    for (const char of clean) {
        const value = BASE64_INDEX.get(char);
        if (value === undefined)
            throw new Error("The string to be decoded is not correctly encoded.");
        buffer = (buffer << 6) | value;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            bytes[at++] = (buffer >> bits) & 0xff;
        }
    }
    return bytes.subarray(0, at);
};

/** UTF-8 bytes of `text` (JavaScriptCore alone has no `TextEncoder`). */
lib.utf8Encode = text => {
    const bytes = [];
    for (const char of String(text)) {
        const code = char.codePointAt(0);
        if (code < 0x80)
            bytes.push(code);
        else if (code < 0x800)
            bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
        else if (code < 0x10000)
            bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
        else
            bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    }
    return Uint8Array.from(bytes);
};

// ─── URL ─────────────────────────────────────────────────────────────────

class URLSearchParams {
    #list = [];
    #url;

    constructor(init = "", url = undefined) {
        this.#url = url;
        if (typeof init === "string") {
            this.#parse(init);
        } else if (init instanceof URLSearchParams) {
            this.#list = [...init];
        } else if (init && typeof init === "object") {
            const pairs = Symbol.iterator in init ? [...init] : Object.entries(init);
            for (const pair of pairs)
                this.#list.push([String(pair[0]), String(pair[1])]);
        }
    }

    #parse(text) {
        this.#list = [];
        for (const part of text.replace(/^\?/, "").split("&")) {
            if (!part)
                continue;
            const at = part.indexOf("=");
            const decode = value => {
                try {
                    return decodeURIComponent(value.replaceAll("+", " "));
                } catch {
                    return value;
                }
            };
            this.#list.push(at < 0 ? [decode(part), ""] : [decode(part.slice(0, at)), decode(part.slice(at + 1))]);
        }
    }

    /** Called by the owning URL when its search changes. */
    _reset(text) {
        this.#parse(text);
    }

    #update() {
        if (this.#url)
            this.#url._setSearch(this.toString());
    }

    get size() { return this.#list.length; }
    append(name, value) { this.#list.push([String(name), String(value)]); this.#update(); }
    delete(name, value) {
        this.#list = this.#list.filter(([key, item]) => key !== String(name) || (value !== undefined && item !== String(value)));
        this.#update();
    }
    get(name) { return this.#list.find(([key]) => key === String(name))?.[1] ?? null; }
    getAll(name) { return this.#list.filter(([key]) => key === String(name)).map(([, value]) => value); }
    has(name, value) { return this.#list.some(([key, item]) => key === String(name) && (value === undefined || item === String(value))); }
    set(name, value) {
        const at = this.#list.findIndex(([key]) => key === String(name));
        if (at < 0) {
            this.#list.push([String(name), String(value)]);
        } else {
            this.#list[at] = [String(name), String(value)];
            this.#list = this.#list.filter(([key], index) => index <= at || key !== String(name));
        }
        this.#update();
    }
    sort() { this.#list.sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0)); this.#update(); }
    forEach(callback, thisArg) { for (const [key, value] of this.#list) callback.call(thisArg, value, key, this); }
    keys() { return this.#list.map(([key]) => key)[Symbol.iterator](); }
    values() { return this.#list.map(([, value]) => value)[Symbol.iterator](); }
    entries() { return this.#list.map(pair => [...pair])[Symbol.iterator](); }
    [Symbol.iterator]() { return this.entries(); }
    toString() {
        const encode = value => encodeURIComponent(value).replace(/%20/g, "+").replace(/[!'()~]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
        return this.#list.map(([key, value]) => `${encode(key)}=${encode(value)}`).join("&");
    }
    [inspectCustom]() {
        return `URLSearchParams { ${this.#list.map(([key, value]) => `${strEscape(key)} => ${strEscape(value)}`).join(", ")} }`;
    }
}

const URL_PARTS = ["href", "origin", "protocol", "username", "password", "host", "hostname", "port", "pathname", "search", "hash"];

/** WHATWG `URL`, parsed by the host (`__abhost.parseUrl`, GUri underneath). */
class URL {
    #parts;
    #searchParams;

    constructor(input, base) {
        const parts = host.parseUrl(String(input), base === undefined ? undefined : String(base));
        if (!parts)
            throw new TypeError(`Invalid URL: ${String(input)}`);
        this.#parts = parts;
    }

    static canParse(input, base) {
        return host.parseUrl(String(input), base === undefined ? undefined : String(base)) !== null;
    }

    static parse(input, base) {
        try {
            return new URL(input, base);
        } catch {
            return null;
        }
    }

    #rebuild(changes) {
        const parts = { ...this.#parts, ...changes };
        const auth = parts.username || parts.password ? `${parts.username}${parts.password ? `:${parts.password}` : ""}@` : "";
        const special = /^(?:https?|wss?|ftp|file):$/.test(parts.protocol);
        const authority = special || parts.host ? `//${auth}${parts.host}` : "";
        const next = host.parseUrl(`${parts.protocol}${authority}${parts.pathname}${parts.search}${parts.hash}`);
        if (next) {
            this.#parts = next;
            this.#searchParams?._reset(next.search);
        }
    }

    _setSearch(search) {
        this.#rebuild({ search: search ? `?${search}` : "" });
    }

    get href() { return this.#parts.href; }
    set href(value) {
        const next = host.parseUrl(String(value));
        if (!next)
            throw new TypeError(`Invalid URL: ${String(value)}`);
        this.#parts = next;
        this.#searchParams?._reset(next.search);
    }
    get origin() { return this.#parts.origin; }
    get protocol() { return this.#parts.protocol; }
    set protocol(value) { this.#rebuild({ protocol: String(value).replace(/:?$/, ":") }); }
    get username() { return this.#parts.username; }
    set username(value) { this.#rebuild({ username: encodeURIComponent(String(value)) }); }
    get password() { return this.#parts.password; }
    set password(value) { this.#rebuild({ password: encodeURIComponent(String(value)) }); }
    get host() { return this.#parts.host; }
    set host(value) { this.#rebuild({ host: String(value) }); }
    get hostname() { return this.#parts.hostname; }
    set hostname(value) { this.#rebuild({ host: this.#parts.port ? `${value}:${this.#parts.port}` : String(value) }); }
    get port() { return this.#parts.port; }
    set port(value) { this.#rebuild({ host: value === "" ? this.#parts.hostname : `${this.#parts.hostname}:${value}` }); }
    get pathname() { return this.#parts.pathname; }
    set pathname(value) { this.#rebuild({ pathname: String(value).startsWith("/") ? String(value) : `/${value}` }); }
    get search() { return this.#parts.search; }
    set search(value) { const text = String(value).replace(/^\?/, ""); this.#rebuild({ search: text ? `?${text}` : "" }); }
    get hash() { return this.#parts.hash; }
    set hash(value) { const text = String(value).replace(/^#/, ""); this.#rebuild({ hash: text ? `#${text}` : "" }); }
    get searchParams() {
        this.#searchParams ??= new URLSearchParams(this.#parts.search, this);
        return this.#searchParams;
    }
    toString() { return this.#parts.href; }
    toJSON() { return this.#parts.href; }
    [inspectCustom](depth, options, inspect) {
        const fields = {};
        for (const key of URL_PARTS)
            fields[key] = this.#parts[key];
        return `URL ${inspect(fields, options).replace(/^\{/, "{")}`;
    }
}

// ─── Cell compiler ───────────────────────────────────────────────────────

const ACORN_OPTIONS = {
    ecmaVersion: "latest",
    sourceType: "script",
    allowAwaitOutsideFunction: true,
    allowReturnOutsideFunction: true,
    allowHashBang: true,
    preserveParens: true,
};

/** A SyntaxError for an unparseable cell, with the offending line and a caret, as omp's eval shows one. */
function cellSyntaxError(code, filename, error) {
    const loc = error.loc;
    const reason = String(error.message).replace(/ \(\d+:\d+\)$/, "");
    if (!loc)
        return new SyntaxError(reason);
    const lines = code.split(/\r\n|[\n\r\u2028\u2029]/);
    const width = String(Math.min(lines.length, loc.line + 2)).length;
    const frame = [];
    for (let line = Math.max(1, loc.line - 2); line <= Math.min(lines.length, loc.line + 2); line++) {
        const text = lines[line - 1].length > 120 ? `${lines[line - 1].slice(0, 119)}…` : lines[line - 1];
        frame.push(`${line === loc.line ? ">" : " "} ${String(line).padStart(width)} | ${text}`);
        if (line === loc.line)
            frame.push(`  ${" ".repeat(width)} | ${" ".repeat(Math.min(loc.column, 120))}^`);
    }
    const syntaxError = new SyntaxError(`${reason} (${filename}:${loc.line}:${loc.column + 1})\n${frame.join("\n")}`);
    syntaxError.stack = "";
    return syntaxError;
}

function walk(value, visit) {
    if (!value || typeof value !== "object")
        return;
    if (Array.isArray(value)) {
        for (const item of value)
            walk(item, visit);
        return;
    }
    if (typeof value.type !== "string")
        return;
    if (visit(value) === false)
        return;
    for (const key in value) {
        if (key !== "loc" && key !== "range")
            walk(value[key], visit);
    }
}

function isExecutionBoundary(type) {
    return type === "FunctionDeclaration" || type === "FunctionExpression" || type === "ArrowFunctionExpression";
}

/** Offsets of line starts, in the UTF-16 code units Acorn and JavaScriptCore use for columns. */
function lineStarts(source) {
    const starts = [0];
    const breaks = /\r\n|[\n\r\u2028\u2029]/g;
    while (breaks.exec(source))
        starts.push(breaks.lastIndex);
    return starts;
}

/**
 * Edits can insert text or copy ranges of the original source, even out of order (hoisted functions). Record
 * the copied ranges so a generated position can be mapped to the original code without keeping either text.
 */
function rewriteCell(code, edits, asyncWrapped) {
    if (!edits.length && !asyncWrapped)
        return { source: code };
    const pieces = [];
    const spans = [];
    let length = 0;
    const append = part => {
        if (typeof part === "string") {
            pieces.push(part);
            length += part.length;
        } else if (part.start < part.end) {
            const end = length + part.end - part.start;
            spans.push({ start: length, end, original: part.start });
            pieces.push(code.slice(part.start, part.end));
            length = end;
        }
    };
    if (asyncWrapped)
        append("(async () => {\n");
    let start = 0;
    // At a shared start, insert before replacing: the globals' initialization precedes the first statement.
    for (const edit of edits.sort((a, b) => a.start - b.start || a.end - b.end)) {
        append({ start, end: edit.start });
        for (const part of edit.parts)
            append(part);
        start = edit.end;
    }
    append({ start, end: code.length });
    if (asyncWrapped)
        append("\n})()");
    const source = pieces.join("");
    return { source, positions: { spans, original: lineStarts(code), generated: lineStarts(source) } };
}


/**
 * The last expression (or top-level `return` argument) to hand to the runtime. An assignment as the last
 * statement (`x = value`) is evaluated but not shown.
 */
function finalExpression(body) {
    const node = body.findLast(statement => statement.type !== "EmptyStatement");
    if (node?.type === "ExpressionStatement") {
        let assigned = node.expression;
        while (assigned?.type === "SequenceExpression")
            assigned = assigned.expressions.at(-1);
        const suppressed = assigned?.type === "AssignmentExpression"
            || (assigned?.type === "ParenthesizedExpression" && assigned.expression.type === "AssignmentExpression" && assigned.expression.left.type === "ObjectPattern");
        return { node, expression: node.expression, suppressed };
    }
    if (node?.type === "ReturnStatement" && node.argument)
        return { node, expression: node.argument, suppressed: false };
    return null;
}

function containsAsyncWrapperSyntax(value) {
    let found = false;
    walk(value, node => {
        if (found)
            return false;
        if (node.type === "ReturnStatement" || node.type === "AwaitExpression" || (node.type === "ForOfStatement" && node.await)) {
            found = true;
            return false;
        }
        if (isExecutionBoundary(node.type))
            return false;
        return true;
    });
    return found;
}

function collectBindingNames(pattern, names) {
    if (!pattern)
        return;
    switch (pattern.type) {
    case "Identifier":
        names.push(pattern.name);
        return;
    case "ObjectPattern":
        for (const property of pattern.properties)
            collectBindingNames(property.type === "RestElement" ? property.argument : property.value, names);
        return;
    case "ArrayPattern":
        for (const element of pattern.elements)
            collectBindingNames(element, names);
        return;
    case "AssignmentPattern":
        collectBindingNames(pattern.left, names);
        return;
    case "RestElement":
        collectBindingNames(pattern.argument, names);
        return;
    case "ParenthesizedExpression":
        collectBindingNames(pattern.expression, names);
        return;
    }
}

/** `var` declarations nested in top-level control flow, with the simple catch parameters around them. */
function collectNestedVars(value, targets, parentType = "Program", catchParams = new Set()) {
    if (!value || typeof value !== "object")
        return;
    if (Array.isArray(value)) {
        for (const item of value)
            collectNestedVars(item, targets, parentType, catchParams);
        return;
    }
    const type = value.type;
    if (typeof type !== "string" || isExecutionBoundary(type) || type.startsWith("Class") || type === "StaticBlock")
        return;
    if (type === "VariableDeclaration") {
        if (value.kind === "var")
            targets.push({ node: value, parentType, catchParams });
        return;
    }
    if (type === "CatchClause") {
        const names = value.param?.type === "Identifier" ? new Set([...catchParams, value.param.name]) : catchParams;
        collectNestedVars(value.body, targets, type, names);
        return;
    }
    for (const key in value) {
        if (key !== "loc" && key !== "range")
            collectNestedVars(value[key], targets, type, catchParams);
    }
}

/** A `var` declaration as assignments publishing its bindings on the global object. */
function renderGlobalVariable(node, inForInit = false, catchParams) {
    const parts = [];
    let count = 0;
    for (const declaration of node.declarations) {
        if (!declaration.init)
            continue;
        if (inForInit && count > 0)
            parts.push(", ");
        if (declaration.id.type === "Identifier" && !catchParams?.has(declaration.id.name))
            parts.push(`globalThis[${JSON.stringify(declaration.id.name)}] = (`, declaration.init, ")");
        else
            parts.push("(", declaration.id, " = (", declaration.init, "))");
        if (!inForInit)
            parts.push(";");
        count++;
    }
    return { parts, count };
}

function renderNestedVar({ node, parentType, catchParams }) {
    if (parentType === "ForInStatement" || parentType === "ForOfStatement")
        return [node.declarations[0].id];
    const inForInit = parentType === "ForStatement";
    const { parts, count } = renderGlobalVariable(node, inForInit, catchParams);
    if (inForInit)
        return parts;
    if (!count)
        return [";"];
    if (count > 1) {
        parts.unshift("{ ");
        parts.push(" }");
    }
    return parts;
}

/**
 * Make the cell's top-level declarations outlive it, as omp's eval does. A plain script's `const`/`let`/`class`
 * declarations become `var` so later cells can declare the same name again. An async wrapper gets assignments
 * on the global object instead, with functions installed at entry, so later cells see the same bindings.
 */
function persistDeclarations(body, publishGlobals, finalNode, edits) {
    if (!publishGlobals) {
        for (const node of body) {
            if (node.type === "VariableDeclaration" && node.kind !== "var") {
                edits.push({ start: node.start, end: node.start + node.kind.length, parts: [node.kind === "const" ? "var  " : "var"] });
            } else if (node.type === "ClassDeclaration" && node.id) {
                edits.push({ start: node.start, end: node.id.end, parts: ["var ", node.id, " = class"] });
                edits.push({ start: node.end, end: node.end, parts: [";"] });
            }
        }
        return;
    }

    const names = [];
    const functions = [];
    const nested = [];
    for (const node of body) {
        if (node.type === "VariableDeclaration") {
            for (const declaration of node.declarations)
                collectBindingNames(declaration.id, names);
            edits.push({ start: node.start, end: node.end, parts: renderGlobalVariable(node).parts });
        } else if (node.type === "FunctionDeclaration" && node.id) {
            names.push(node.id.name);
            functions.push(
                `globalThis[${JSON.stringify(node.id.name)}] = (`,
                { start: node.start, end: node.id.start },
                { start: node.id.end, end: node.end },
                ");\n",
            );
            edits.push({ start: node.start, end: node.end, parts: [] });
        } else if (node.type === "ClassDeclaration" && node.id) {
            names.push(node.id.name);
            edits.push({ start: node.start, end: node.end, parts: [`globalThis[${JSON.stringify(node.id.name)}] = (`, node, ");"] });
        } else {
            collectNestedVars(node, nested);
        }
    }
    for (const entry of nested) {
        for (const declaration of entry.node.declarations)
            collectBindingNames(declaration.id, names);
        edits.push({ start: entry.node.start, end: entry.node.end, parts: renderNestedVar(entry) });
    }
    if (!names.length)
        return;
    // Directives stay first. The final expression stops being a directive when it is handed to the runtime.
    let insertAt = 0;
    for (const node of body) {
        if (node === finalNode || node.type !== "ExpressionStatement" || typeof node.directive !== "string")
            break;
        insertAt = node.end;
    }
    const parts = [...new Set(names)].map(name => `if (!(${JSON.stringify(name)} in globalThis)) globalThis[${JSON.stringify(name)}] = undefined;\n`);
    edits.push({ start: insertAt, end: insertAt, parts: ["\n", ...parts, ...functions] });
}

/** Maps for earlier cells are kept too: a function defined in one cell can throw in another. */
const cellPositions = new Map();

function compileCell(code, cellId, filename) {
    let program;
    try {
        program = lib.acorn.parse(code, ACORN_OPTIONS);
    } catch (error) {
        throw cellSyntaxError(code, filename, error);
    }
    const final = finalExpression(program.body);
    const asyncWrapped = program.body.some(node => containsAsyncWrapperSyntax(node === final?.node ? final.expression : node));
    const edits = [];
    if (final) {
        // Each cell writes its own result slot, even if it resumes after another cell has started.
        const { node, expression } = final;
        edits.push({
            start: node.start, end: node.end,
            parts: [`__abhost.lib.setFinal(${cellId}, (`, expression, "));"],
        });
    }
    persistDeclarations(program.body, asyncWrapped, final?.node, edits);
    const { source, positions } = rewriteCell(code, edits, asyncWrapped);
    if (positions)
        cellPositions.set(filename, positions);
    // Standalone JavaScriptCore needs an actual source URI for stack positions; the pragma names the script
    // for the debugger as well.
    return { source: `${source}\n//# sourceURL=${filename}`, asyncWrapped, final };
}

function originalLocation(filename, line, column) {
    const positions = cellPositions.get(filename);
    if (!positions)
        return `${filename}:${line}:${column}`;
    const offset = positions.generated[line - 1] + column - 1;
    const span = positions.spans.findLast(span => span.start <= offset);
    if (!span || offset > span.end)
        return null; // A frame in generated code (for example the invocation of the async wrapper).
    const originalOffset = span.original + offset - span.start;
    const lines = positions.original;
    let first = 0;
    let last = lines.length;
    while (last - first > 1) {
        const middle = Math.floor((first + last) / 2);
        if (lines[middle] <= originalOffset)
            first = middle;
        else
            last = middle;
    }
    return `${filename}:${first + 1}:${originalOffset - lines[first] + 1}`;
}

/** Like omp's eval, report only the useful frames; a caught error keeps its own stack. */
function formatCellError(error) {
    let text;
    try {
        text = String(error);
    } catch {
        text = Object.prototype.toString.call(error);
    }
    if (!(error instanceof Error))
        return text;
    const stack = error.stack;
    if (typeof stack !== "string" || !stack)
        return text;
    if (stack === text || stack.startsWith(`${text}\n`))
        return stack;
    const lines = [text];
    let hidden = 0;
    for (const frame of stack.split("\n")) {
        const match = /^(.*?)@(.*?)(?::(\d+):(\d+))?$/.exec(frame);
        if (!match) {
            lines.push(frame);
            continue;
        }
        const [, name, filename, line, column] = match;
        const location = line ? originalLocation(filename, Number(line), Number(column)) : filename;
        if (!location || filename === "[native code]" || filename.startsWith("abhost:")) {
            hidden++;
            continue;
        }
        const fn = !name || name === "global code" || name === "eval code" ? "<anonymous>" : name;
        lines.push(`    at ${fn} (${location})`);
    }
    if (hidden)
        lines.push(`    (${hidden} frame${hidden === 1 ? "" : "s"} of ABKit's browser hidden)`);
    return lines.join("\n");
}

// ─── Cells ───────────────────────────────────────────────────────────────

/** Result slots of the cells still running, by cell id; a cell's slot goes when it ends. */
const finalSlots = new Map();
let nextCellId = 1;
lib.setFinal = (cellId, value) => {
    const slot = finalSlots.get(cellId);
    if (!slot)
        return;
    slot.set = true;
    slot.value = value;
};

/**
 * How a cell's result reads: strings as they are, anything else as `console.log` shows it; `undefined` is no
 * result. Values that render themselves (an observation) end in a newline for `print`, which a result drops.
 */
lib.renderResult = value => {
    if (value === undefined)
        return undefined;
    const text = lib.show(value);
    return text.endsWith("\n") ? text.slice(0, -1) : text;
};

/** Hooks later prelude files run around each cell: `{ start?(cell), end?(cell) }`. */
lib.cellHooks = [];

function endCell(cell) {
    // Watchdog termination can skip the cell's finally block. Cancellation may also run it later.
    if (!finalSlots.delete(cell.id))
        return;
    if (lib.cell === cell)
        lib.cell = undefined;
    for (const hook of lib.cellHooks)
        hook.end?.(cell);
}

host.runCell = async (code, options = {}) => {
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 30_000;
    const cellId = nextCellId++;
    const cell = { id: cellId, cancel: new Cancel(), deadline: host.monotonic() + timeoutMs, timeoutMs };
    lib.cell = cell;
    const filename = `cell-${cellId}.js`;
    const slot = { set: false, value: undefined };
    finalSlots.set(cellId, slot);
    for (const hook of lib.cellHooks)
        hook.start?.(cell);
    try {
        const compiled = compileCell(String(code), cellId, filename);
        const value = host.evaluateCell(compiled.source, filename);
        let result;
        if (compiled.final) {
            const settled = await value;
            if (slot.set) {
                const final = await slot.value;
                result = compiled.final.suppressed ? undefined : final;
            } else {
                result = settled;
            }
        } else if (compiled.asyncWrapped) {
            result = await value;
        } else {
            await value;
        }
        const rendered = lib.renderResult(result);
        return rendered === undefined ? {} : { result: rendered };
    } catch (error) {
        throw formatCellError(error);
    } finally {
        endCell(cell);
    }
};

host.cancelCell = () => {
    const cell = lib.cell;
    if (!cell)
        return "";
    // Take the snapshot before aborting: cancellation can settle some of these calls.
    let pending = "";
    if (cell.calls?.size) {
        const now = host.monotonic();
        for (const { label, note, start } of cell.calls) {
            const detail = note?.();
            pending += `${pending ? "\n" : ""}pending: ${label} (running ${((now - start) / 1000).toFixed(1)}s)${detail ? `; ${detail}` : ""}`;
        }
    }
    const seconds = Math.round(cell.timeoutMs / 1000);
    try {
        endCell(cell);
    } finally {
        cell.cancel.abort(new ToolError(`cell cancelled (timeout ${seconds}s)`));
    }
    return pending;
};

// ─── Globals ─────────────────────────────────────────────────────────────

const define = (name, value) => Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: false });

define("print", (...args) => printArgs("", args));
define("console", consoleObject);
define("setTimeout", (callback, ms, ...args) => startTimer(callback, ms, args, false));
define("setInterval", (callback, ms, ...args) => startTimer(callback, ms, args, true));
define("clearTimeout", id => stopTimer(id));
define("clearInterval", id => stopTimer(id));
define("queueMicrotask", callback => { Promise.resolve().then(callback).catch(lib.reportUncaught); });
define("sleep", ms => lib.sleep(ms));
define("URL", URL);
define("URLSearchParams", URLSearchParams);
define("btoa", text => {
    const value = String(text);
    for (const char of value) {
        if (char.charCodeAt(0) > 0xff)
            throw new Error("Invalid character");
    }
    return lib.bytesToBase64([...value].map(char => char.charCodeAt(0)));
});
define("atob", text => {
    let out = "";
    for (const byte of lib.base64ToBytes(text))
        out += String.fromCharCode(byte);
    return out;
});
})();
