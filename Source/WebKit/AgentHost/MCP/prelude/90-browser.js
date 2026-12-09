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

// The `browser` global and the tab handles user code holds, shaped as omp's eval prelude makes them
// (tools/browser/prelude.js, actions.ts): handles go by tab name, so one taken before a reopen still works;
// every helper is awaited; an observation prints one element per line.

(function () {
"use strict";

const host = globalThis.__abhost;
const lib = host.lib;
const { ToolError } = lib;

const DEFAULT_TAB_NAME = "main";
const OPEN_OPTIONS = ["name", "url", "viewport", "wait_until", "dialogs", "allowed_domains", "init_scripts", "downloads", "user_agent", "insecure", "headed", "timeout", "persist"];
/** Options of omp's open that pick or show another browser, which this server does not have. */
const FOREIGN_OPEN_OPTIONS = {
    app: "ABKit's browser has one engine, its own headless WebKit; there is no app to choose",
    argv: "ABKit's browser launches no browser process",
    target: "ABKit's browser adopts no existing page; open a tab with a url",
};

/** `options` as a plain object, or a TypeError naming `label`. */
lib.validateOptions = (label, options) => {
    if (options === undefined || options === null)
        return {};
    if (!lib.isPlainOptions(options))
        throw lib.usageError(`${label}() expects an options object`);
    return options;
};

function requireTab(name) {
    const tab = lib.tabs.get(name);
    if (!tab || tab.closed)
        throw lib.closedTab(name);
    return tab;
}

/** Seconds of an `open`/`close` timeout: default 30, clamped to 1–300. */
function timeoutMs(seconds) {
    if (seconds === undefined)
        return 30_000;
    if (typeof seconds !== "number" || !Number.isFinite(seconds))
        throw new ToolError("timeout must be a number of seconds");
    return Math.min(300, Math.max(1, seconds)) * 1000;
}

// ─── Observation print form (prelude.js) ─────────────────────────────────

// A printed `tab.observe()` result, or one left as a cell's last value, shows every element, one line each,
// through inspect's custom hook; the object, `.elements` and every field stay as they are for code. Nested in
// another value, the same lines sit inside brackets. Anything code changed in the observation prints plainly.
const knownElementKeys = new Set(["id", "role", "name", "value", "description", "keyshortcuts", "states"]);
const snapshot = root => {
    const records = [];
    const seen = new Set();
    const visit = (value, inherited = false) => {
        if (value === null || typeof value !== "object" || seen.has(value))
            return;
        seen.add(value);
        const keys = Reflect.ownKeys(value);
        const properties = keys.map(key => Object.getOwnPropertyDescriptor(value, key));
        const prototype = Object.getPrototypeOf(value);
        records.push({ object: value, prototype, keys, properties, inherited });
        visit(prototype, true);
        if (!inherited) {
            for (const property of properties)
                visit(property.value);
        }
    };
    visit(root);
    return records;
};
const untouched = records => {
    for (const { object, prototype, keys, properties, inherited } of records) {
        const now = Reflect.ownKeys(object);
        if (Object.getPrototypeOf(object) !== prototype || now.length !== keys.length)
            return false;
        for (let at = 0; at < keys.length; at++) {
            const was = properties[at];
            const is = now[at] === keys[at] && Object.getOwnPropertyDescriptor(object, keys[at]);
            if (!is)
                return false;
            if (inherited) {
                if (is.get !== was.get || is.set !== was.set || is.writable !== was.writable || is.configurable !== was.configurable)
                    return false;
            } else if (!("value" in is)) {
                return false;
            }
            if (!Object.is(is.value, was.value) || is.enumerable !== was.enumerable)
                return false;
        }
    }
    return true;
};
const plain = { depth: null, compact: true, breakLength: Infinity, maxArrayLength: null, maxStringLength: null };
const showField = (value, inspect) => (typeof value === "string" ? JSON.stringify(value) : inspect(value, { ...plain, customInspect: false }));
const elementLine = (entry, inspect) => {
    if (entry === null || typeof entry !== "object")
        return showField(entry, inspect);
    const element = Object.assign(Object.create(null), entry);
    const role = element.role;
    let line = `[${showField(element.id, inspect)}] ${typeof role === "string" && /^\S+$/.test(role) ? role : showField(role, inspect)}`;
    for (const key of ["name", "value", "description", "keyshortcuts"]) {
        if (element[key] !== undefined)
            line += ` ${key === "name" ? "" : `${key}=`}${showField(element[key], inspect)}`;
    }
    for (const [key, value] of Object.entries(element)) {
        if (!knownElementKeys.has(key) && value !== undefined)
            line += ` ${key}=${showField(value, inspect)}`;
    }
    if (Array.isArray(element.states) && element.states.length > 0)
        line += ` ${element.states.join(" ")}`;
    return line;
};
const withPrintForm = observation => {
    if (observation === null || typeof observation !== "object" || !Array.isArray(observation.elements)
        || Object.hasOwn(observation, lib.inspectCustom))
        return observation;
    const elements = observation.elements;
    const filter = lib.observationFilters.get(observation);
    const filterNote = filter ? ` (filter ${filter.label}: ${elements.length} of ${filter.total} elements)` : "";
    let records = [];
    const printAs = (target, open, close, rows) => Object.defineProperty(target, lib.inspectCustom, {
        value(depth, options, inspect) {
            if (this !== target)
                return this;
            if (!untouched(records))
                return inspect(target, { ...options, depth, customInspect: false, maxArrayLength: null });
            const lines = rows(inspect);
            if (lines.length === 0)
                return `${open}${close}`;
            return Number.isFinite(depth) && depth === options.depth
                ? `${lines.join("\n")}\n`
                : [open, ...lines.map(line => `  ${line}`), close].join("\n");
        },
    });
    if (!Object.hasOwn(elements, lib.inspectCustom))
        printAs(elements, "[", "]", inspect => elements.map(element => elementLine(element, inspect)));
    printAs(observation, "Observation {", "}", inspect => {
        const lines = [];
        for (const [key, value] of Object.entries(observation)) {
            if (key !== "elements" && value !== undefined)
                lines.push(`${key}: ${showField(value, inspect)}`);
        }
        lines.push(`elements (${elements.length}; tab.id(n) acts on [n])${filterNote}:`);
        for (const element of elements)
            lines.push(elementLine(element, inspect));
        return lines;
    });
    records = snapshot(observation);
    return observation;
};
lib.withPrintForm = withPrintForm;

const isObservation = value =>
    typeof value?.url === "string" &&
    ["width", "height"].every(key => typeof value.viewport?.[key] === "number") &&
    ["x", "y", "width", "height", "scrollWidth", "scrollHeight"].every(key => typeof value.scroll?.[key] === "number") &&
    Array.isArray(value.elements) &&
    value.elements.every(element => typeof element?.id === "number" && typeof element.role === "string" && Array.isArray(element.states) && element.states.every(state => typeof state === "string"));

// ─── console()/errors() results ──────────────────────────────────────────

const arrayMembers = ["slice", "filter", "map", "forEach", "find", "findLast", "some", "every", "reduce", "at", "includes", "join", "flatMap", "sort", "toSorted", "reverse", "concat", "indexOf", "findIndex", "copyWithin", "fill", "findLastIndex", "flat", "keys", "lastIndexOf", "pop", "push", "reduceRight", "shift", "splice", "toReversed", "toSpliced", "unshift", "values", "with"];
const captureResult = (method, result) => {
    if (result === null || typeof result !== "object" || !Array.isArray(result.entries))
        return result;
    const readEntries = member => lib.usageError(`tab.${method}() returns { entries, nextSeq, dropped }, not an array, so it has no ${member}; read its entries: (await tab.${method}()).entries${member.startsWith(".") ? member : ""}`);
    for (const member of arrayMembers)
        Object.defineProperty(result, member, { value: () => { throw readEntries(`.${member}()`); } });
    Object.defineProperty(result, "length", { get: () => { throw readEntries(".length"); } });
    Object.defineProperty(result, Symbol.iterator, { value: () => { throw readEntries("iterator"); } });
    return result;
};

// ─── Tab handles ─────────────────────────────────────────────────────────

const waitInstead = 'pause with await sleep(ms); wait for the page with tab.waitFor(selector), tab.waitForText(text) or tab.waitForUrl(pattern); for network idle pass { waitUntil: "networkidle0" } to tab.goto(url, …) or wait_until to browser.open';
const missingTabMembers = {
    wait: waitInstead,
    waitForTimeout: waitInstead,
    waitForLoadState: waitInstead,
    waitForURL: "did you mean tab.waitForUrl(pattern)?",
    navigate: "did you mean tab.goto(url)?",
    $: "act on a selector directly (tab.click(selector), tab.text(selector), tab.count(selector)), or use page.$(selector) inside tab.run",
    $$: "act on a selector directly (tab.click(selector), tab.text(selector), tab.count(selector)), or use page.$$(selector) inside tab.run",
    on: "a tab emits no events; read what the page did with tab.console() and tab.errors(), or wait with tab.waitForText(text) or tab.waitForUrl(pattern)",
    setExtraHTTPHeaders: "did you mean tab.emulate({ headers })?",
    act: "it needs inference, which ABKit's browser does not have; observe() and act on an id instead",
    expect: "it needs inference, which ABKit's browser does not have; check the page with tab.text(), tab.waitForText() or tab.screenshot()",
};

/**
 * The handle user code holds for tab `name`: every helper looks the tab up by name when called. A `tab.run`'s
 * handle carries the run's cancel scope (`scope`), which stops its calls when the run times out.
 */
function makeTab(name, scope = undefined) {
    const tab = {};
    Object.defineProperty(tab, "name", { value: name, enumerable: true });
    tab.toString = () => `<tab ${name}>`;
    Object.defineProperty(tab, lib.inspectCustom, { value: tab.toString });
    const label = method => `tab ${JSON.stringify(name)}.${method}()`;
    const call = (method, args) => {
        const note = method === "goto" || method === "reload" ? {} : undefined;
        return lib.publicCall(label(method), () => {
            const internal = requireTab(name);
            const run = method === "goto" ? () => internal.goto(args[0], args[1], note)
                : method === "reload" ? () => internal.reload(args[0], note)
                : () => internal[method](...args);
            return internal._call(run, scope);
        }, note && (() => note.get?.()));
    };
    for (const method of lib.tabMethodNames)
        tab[method] = (...args) => call(method, args);
    for (const method of ["console", "errors"])
        tab[method] = async (...args) => captureResult(method, await call(method, args));
    for (const member in missingTabMembers) {
        Object.defineProperty(tab, member, {
            value: () => {
                throw lib.usageError(`tab.${member}() does not exist; ${missingTabMembers[member]}`);
            },
        });
    }
    tab.observe = async (...args) => withPrintForm(await call("observe", args));
    tab.id = id => {
        const label = `tab.id(${JSON.stringify(id)})`;
        return lib.pendingElement(lib.publicCall(`tab ${JSON.stringify(name)}.id()`, () => {
            const internal = requireTab(name);
            return internal._call(() => internal._id(id), scope);
        }).then(handle => handle._scoped(scope)), `${label} on ${name}`);
    };
    tab.ref = id => {
        const label = `tab.ref(${JSON.stringify(id)})`;
        return lib.pendingElement(lib.publicCall(`tab ${JSON.stringify(name)}.ref()`, () => {
            const internal = requireTab(name);
            return internal._call(() => internal._ref(id), scope);
        }).then(handle => handle._scoped(scope)), `${label} on ${name}`);
    };
    tab.frame = selector => {
        if (typeof selector !== "string" || !selector)
            throw lib.usageError("tab.frame() expects an <iframe> selector, a frame name, a frame id or a frame URL");
        return new lib.FrameHandle(requireTab(name), selector, scope);
    };
    tab.run = (fnOrCode, options) => lib.publicCall(label("run"), async () => {
        const internal = requireTab(name);
        const value = await lib.runInTab(internal, name, fnOrCode, options, scope);
        return isObservation(value) ? withPrintForm(value) : value;
    });
    tab.close = options => lib.publicCall(label("close"), async () => {
        lib.validateOptions("tab.close", options);
        await closeTab(name);
    });
    return Object.freeze(tab);
}
lib.makeTab = makeTab;

async function closeTab(name) {
    const tab = lib.tabs.get(name);
    if (!tab) {
        lib.printLine(`No tab named ${JSON.stringify(name)}`);
        return;
    }
    await tab._close();
    lib.printLine(`Released managed tab ${JSON.stringify(name)}`);
}

/** The open line's address: without query, fragment and credentials, which carry tokens. */
function displayUrl(url) {
    const parts = host.parseUrl(url);
    if (!parts || parts.origin === "null")
        return url.length > 200 ? `${url.slice(0, 199)}…` : url;
    return `${parts.protocol}//${parts.host}${parts.pathname}`;
}

function openOptions(opts) {
    for (const key of Object.keys(opts)) {
        if (Object.hasOwn(FOREIGN_OPEN_OPTIONS, key)) {
            throw new ToolError(`browser.open() option "${key}" is not available: ${FOREIGN_OPEN_OPTIONS[key]}`);
        }
        if (!OPEN_OPTIONS.includes(key))
            throw new ToolError(`browser.open() has no "${key}" option; it takes ${OPEN_OPTIONS.join(", ")}`);
    }
    if (opts.name !== undefined && (typeof opts.name !== "string" || !opts.name))
        throw new ToolError("browser.open() name must be a non-empty string");
    if (opts.url !== undefined && typeof opts.url !== "string")
        throw new ToolError("browser.open() url must be a string");
    let viewport;
    if (opts.viewport !== undefined) {
        const given = opts.viewport;
        if (!lib.isPlainOptions(given) || !Number.isFinite(given.width) || !Number.isFinite(given.height))
            throw new ToolError("browser.open() viewport must be { width, height, scale? }");
        if (given.isMobile || given.hasTouch)
            throw new ToolError("browser.open() viewport: the web view has no mobile or touch viewport emulation");
        viewport = { width: given.width, height: given.height, deviceScaleFactor: given.scale ?? given.deviceScaleFactor ?? 1 };
    }
    if (opts.dialogs !== undefined && opts.dialogs !== "accept" && opts.dialogs !== "dismiss")
        throw new ToolError(`browser.open() dialogs takes "accept" or "dismiss"; got ${JSON.stringify(opts.dialogs)}`);
    if (opts.init_scripts !== undefined && (!Array.isArray(opts.init_scripts) || opts.init_scripts.some(source => typeof source !== "string")))
        throw new ToolError("browser.open() init_scripts must be an array of script sources");
    if (opts.downloads !== undefined && typeof opts.downloads !== "string")
        throw new ToolError("browser.open() downloads must be a folder path");
    if (opts.headed !== undefined && typeof opts.headed !== "boolean")
        throw new ToolError("browser.open() headed must be a boolean");
    return {
        url: opts.url,
        viewport,
        waitUntil: opts.wait_until === undefined ? undefined : lib.normalizeWaitUntil(opts.wait_until),
        dialogs: opts.dialogs,
        allowedDomains: opts.allowed_domains === undefined ? undefined : lib.normalizeAllowedDomains(opts.allowed_domains),
        initScripts: opts.init_scripts,
        downloadsPath: opts.downloads === undefined ? undefined : lib.resolvePath(opts.downloads),
        userAgent: opts.user_agent,
        insecure: opts.insecure === true,
        headed: opts.headed,
        timeoutMs: timeoutMs(opts.timeout),
    };
}

/** Options that need a fresh block when a tab of that name is open already. */
const REOPEN_OPTIONS = ["viewport", "dialogs", "allowed_domains", "init_scripts", "downloads", "user_agent", "insecure"];

/** Tabs being opened, by name. */
const openings = new Map();

/** Open tab `name`, or reuse (or reopen) the open one; prints the open line and resolves its handle. */
async function openTab(name, opts, parsed) {
    let tab = lib.tabs.get(name);
    let created = false;
    if (tab && !tab.closed && REOPEN_OPTIONS.some(key => opts[key] !== undefined)) {
        await tab._close();
        tab = undefined;
    }
    if (tab && !tab.closed) {
        if (parsed.url && !lib.sameAddress(parsed.url, tab._state.url))
            await tab._call(() => tab._goto(parsed.url, { waitUntil: parsed.waitUntil, timeoutMs: parsed.timeoutMs, note: parsed.note }));
        else
            await tab._refreshState();
    } else {
        tab = await lib.Tab.open(name, parsed);
        lib.tabs.set(name, tab);
        created = true;
    }
    // A window shows or hides at once, on a new tab or a live one (the viewer's hook, when a file provides it).
    if (opts.headed !== undefined)
        await lib.headedHook?.(tab, parsed.headed);
    const url = tab._state.url;
    const where = lib.isShown?.(tab) ? "ABKit's WebKit browser (in a window)" : "ABKit's headless WebKit browser";
    let line = `${created ? "Opened" : "Reused"} tab ${JSON.stringify(name)} on ${where}`;
    if (!parsed.url || !lib.sameAddress(parsed.url, url))
        line += `, at ${displayUrl(url)}`;
    if (tab._state.title)
        line += `, titled ${JSON.stringify(tab._state.title)}`;
    lib.printLine(line);
    return makeTab(name);
}

const browserMethods = {
    async open(options, note) {
        if (typeof options === "string")
            throw lib.usageError("browser.open() expects an options object; pass the URL inside it: browser.open({ url, name })");
        const opts = lib.validateOptions("browser.open", options);
        const name = opts.name ?? DEFAULT_TAB_NAME;
        const parsed = { ...openOptions(opts), note };
        // Opens of one name run one after another: the second reuses (or reopens) what the first made.
        const previous = openings.get(name);
        const work = (async () => {
            if (previous)
                await previous.catch(() => {});
            return await openTab(name, opts, parsed);
        })();
        openings.set(name, work);
        try {
            return await work;
        } finally {
            if (openings.get(name) === work)
                openings.delete(name);
        }
    },

    tab(name = DEFAULT_TAB_NAME) {
        if (typeof name !== "string" || name.length === 0)
            throw lib.usageError("browser.tab() expects a tab name");
        return makeTab(name);
    },

    async tabs() {
        return [...lib.tabs.values()].filter(tab => !tab.closed).map(tab => ({
            name: tab.name,
            url: tab._state.url,
            title: tab._state.title,
            targetId: String(tab.block),
            kind: "webkit",
        }));
    },

    async close(options) {
        const opts = lib.validateOptions("browser.close", options);
        for (const key of Object.keys(opts)) {
            if (!["name", "all", "timeout", "kill"].includes(key))
                throw new ToolError(`browser.close() has no "${key}" option; it takes name, all, timeout`);
        }
        if (opts.all) {
            const open = [...lib.tabs.values()];
            for (const tab of open)
                await tab._close();
            lib.printLine(`Released ${open.length} managed tab${open.length === 1 ? "" : "s"}`);
            return;
        }
        await closeTab(opts.name ?? DEFAULT_TAB_NAME);
    },
};
const browser = Object.freeze({
    open(options) {
        const note = {};
        return lib.publicCall("browser.open()", () => browserMethods.open(options, note), () => note.get?.());
    },
    tab: browserMethods.tab,
    tabs: () => lib.publicCall("browser.tabs()", browserMethods.tabs),
    close: options => lib.publicCall("browser.close()", () => browserMethods.close(options)),
});
Object.defineProperty(globalThis, "browser", { value: browser, writable: true, configurable: true, enumerable: false });
})();
