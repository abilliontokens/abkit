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

// `tab.run(fnOrCode, {args?, timeout?})`: user code with `{ tab, page, browser, wait, assert }`, run in this same
// runtime (not in the page). `page` and `browser` are the Puppeteer-like subset omp's WebKit backend offers
// (TernPageFacade, TernBrowserFacade of tern-tab.ts) over the tab's helpers.

(function () {
"use strict";

const host = globalThis.__abhost;
const lib = host.lib;
const { ToolError } = lib;

/** A response the tab saw: the main document's, from the engine's `response` event (no body). */
class Response {
    #record;

    constructor(record) {
        this.#record = record;
    }

    url() { return this.#record.url ?? ""; }
    status() { return this.#record.status ?? 0; }
    ok() { return this.status() === 0 || (this.status() >= 200 && this.status() <= 299); }
    headers() { return { ...(this.#record.headers ?? {}) }; }
    request() { return { url: () => this.url(), method: () => "GET", resourceType: () => "document" }; }
    async text() { throw new ToolError("response.text() is not available on the WebKit browser backend: the engine keeps no response bodies; read the body in the page with tab.evaluate(() => fetch(url).then(r => r.text()))"); }
    async json() { return JSON.parse(await this.text()); }
    toString() { return `<response ${this.status()} ${this.url()}>`; }
    [lib.inspectCustom]() { return this.toString(); }
}

const noEvents = (method, event) => new ToolError(`page.${method}(${typeof event === "string" ? JSON.stringify(event) : ""}) is not supported on the WebKit browser backend: its page emits no events. Read console messages and page errors with tab.console(); see a held dialog with tab.dialog(); wait for navigations with tab.waitForNavigation() or tab.waitForUrl(pattern).`);

/** `page.locator()`. */
class Locator {
    #tab;
    #selector;
    #scope;
    #timeout;

    constructor(tab, selector, scope) {
        this.#tab = tab;
        this.#selector = selector;
        this.#scope = scope;
    }

    setTimeout(timeoutMs) {
        this.#timeout = timeoutMs;
        return this;
    }

    #call(run) {
        return this.#tab._call(async () => {
            await this.#tab._waitFor(this.#selector, { timeout: this.#timeout }, null);
            return await run();
        }, this.#scope);
    }

    click() { return this.#call(() => this.#tab.click(this.#selector)); }
    fill(value) { return this.#call(() => this.#tab._fill(this.#selector, value, null)); }
    hover() { return this.#call(() => this.#tab._hover(this.#selector, null)); }
    async waitHandle() { return (await this.#tab._call(() => this.#tab._waitFor(this.#selector, { timeout: this.#timeout }, null), this.#scope))._scoped(this.#scope); }
}

/** The `page` object `tab.run` code sees: a Puppeteer-like subset over the tab's helpers. */
function pageFacade(tab, scope) {
    // Element handles the calls resolve carry the run's scope too.
    const scoped = value => (value instanceof lib.ElementHandle ? value._scoped(scope) : Array.isArray(value) ? value.map(scoped) : value);
    const call = async run => scoped(await tab._call(run, scope));
    const page = {
        keyboard: {
            press: key => call(() => tab._press(key, undefined, null)),
            type: text => call(() => tab._input(lib.typeSteps(String(text), tab._mods))),
            down: key => call(() => tab.keyDown(key)),
            up: key => call(() => tab.keyUp(key)),
        },
        // Raw page input takes viewport CSS pixels, as Puppeteer's does: no screenshot frame applies.
        mouse: {
            move: (x, y, options) => call(() => tab.mouseMove(x, y, { steps: options?.steps, css: true })),
            down: options => call(() => tab.mouseDown(options)),
            up: options => call(() => tab.mouseUp(options)),
            click: (x, y, options) => call(() => tab.clickAt(x, y, { button: options?.button, count: options?.count ?? options?.clickCount, css: true })),
            wheel: delta => call(() => tab.wheel(delta?.deltaX ?? 0, delta?.deltaY ?? 0)),
        },
        url: () => tab._state.url,
        title: () => call(() => tab.title()),
        viewport: () => ({ ...tab._state.viewport }),
        goto: (url, opts) => call(async () => {
            const record = await tab._goto(url, { waitUntil: opts?.waitUntil, timeoutMs: opts?.timeout || undefined });
            return record ? new Response(record) : null;
        }),
        reload: opts => call(async () => { await tab.reload(opts); return null; }),
        goBack: opts => call(async () => { await tab.back(opts); return null; }),
        goForward: opts => call(async () => { await tab.forward(opts); return null; }),
        evaluate: (fn, ...args) => call(() => tab._evalUser("page.evaluate()", fn, args, null)),
        content: () => call(async () => (await tab._eval("function () { return document.documentElement.outerHTML; }", [], { world: "isolated" })) ?? ""),
        locator: selector => new Locator(tab, selector, scope),
        $: selector => call(() => tab._firstHandle(selector)),
        $$: selector => call(() => tab._handlesFor(selector)),
        click: (selector, options) => call(() => tab.click(selector, options)),
        type: (selector, text) => call(() => tab._type(selector, text, null)),
        waitForSelector: (selector, opts) => call(() => tab._waitForSelector(selector, opts, null)),
        waitForFunction: (fn, opts, ...args) => call(() => tab._waitForFunction(fn, opts, args)),
        waitForNavigation: opts => call(async () => {
            const record = await tab._waitForNavigation(opts);
            return record ? new Response(record) : null;
        }),
        waitForResponse: (pattern, opts) => call(() => tab.waitForResponse(pattern, opts)),
        screenshot: (opts = {}) => call(async () => {
            const capture = await tab._capture({ fullPage: opts.fullPage, format: opts.type ?? "png", quality: opts.quality, scale: tab._state.viewport.deviceScaleFactor ?? 1 });
            if (opts.path)
                host.writeFile(lib.resolvePath(opts.path), capture.data, "base64");
            return opts.encoding === "base64" ? capture.data : lib.base64ToBytes(capture.data);
        }),
        cookies: (...urls) => call(() => tab.cookies(urls.length ? { urls } : {})),
        setCookie: (...cookies) => call(() => tab.setCookies(...cookies)),
        setViewport: viewport => call(() => tab.emulate({ viewport: { width: viewport.width, height: viewport.height, ...(viewport.deviceScaleFactor === undefined ? {} : { scale: viewport.deviceScaleFactor }) } })),
        setUserAgent: userAgent => call(() => tab.emulate({ userAgent })),
        setExtraHTTPHeaders: async headers => {
            if (headers !== null && typeof headers === "object" && Object.keys(headers).length === 0)
                return;
            throw new ToolError("page.setExtraHTTPHeaders() is not supported on the WebKit browser backend: extra HTTP headers cannot be added to the web view's navigations and subresources. For HTTP basic auth, use tab.emulate({ credentials: { username, password } }).");
        },
        toString: () => `<page of tab ${tab.name}>`,
    };
    for (const method of ["on", "once", "off", "addListener", "removeListener", "prependListener", "prependOnceListener", "removeAllListeners"])
        page[method] = event => { throw noEvents(method, event); };
    page[lib.inspectCustom] = page.toString;
    return Object.freeze(page);
}

/** The `browser` object `tab.run` code sees. */
function browserFacade(page) {
    const facade = {
        connected: true,
        pages: async () => [page],
        version: async () => "WebKit web view",
        wsEndpoint: () => "webkit://abhost",
        disconnect: () => { facade.connected = false; },
        close: async () => { facade.connected = false; },
    };
    return facade;
}

/** The statements of a code string as an async function body whose last expression statement is returned. */
function codeBody(code) {
    let program;
    try {
        program = lib.acorn.parse(code, { ecmaVersion: "latest", allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true });
    } catch (error) {
        throw new SyntaxError(`tab.run() code does not parse: ${error.message}`);
    }
    const last = program.body.at(-1);
    if (last?.type !== "ExpressionStatement" || last.expression.type === "AssignmentExpression")
        return code;
    const expression = code.slice(last.expression.start, last.expression.end);
    return `${code.slice(0, last.start)}return (${expression});${code.slice(last.end)}`;
}

/** `wait(ms)` sleeps; `wait(predicate, {timeout?, interval?})` polls until it returns a truthy value. */
async function waitFor(tab, scope, msOrPredicate, opts) {
    if (typeof msOrPredicate === "number")
        return await lib.sleep(msOrPredicate, scope);
    if (typeof msOrPredicate !== "function")
        throw new ToolError("wait() takes milliseconds or a predicate function");
    // Match omp's resolvePredicateTimeout: invalid options default to 30 s, always within the wait budget.
    const budgetBound = tab._waitTimeout();
    const explicit = opts?.timeout;
    const timeoutMs = explicit === 0 || explicit === Infinity ? budgetBound
        : Math.min(budgetBound, Number.isFinite(explicit) && explicit > 0 ? explicit : 30_000);
    const interval = Math.max(opts?.interval ?? 100, 10);
    scope.throwIfAborted();
    const deadline = lib.now() + timeoutMs;
    const timedOut = () => new ToolError(`wait(predicate) timed out after ${Math.round(timeoutMs)}ms — predicate never returned truthy`);
    // Share one deadline across all polls, including a predicate that never settles.
    const wait = new lib.Cancel();
    const timer = host.setTimer(() => wait.abort(timedOut()), Math.ceil(timeoutMs), false);
    const unlink = scope.onAbort(reason => wait.abort(reason));
    try {
        for (;;) {
            wait.throwIfAborted();
            if (lib.now() >= deadline)
                throw timedOut();
            const value = await lib.untilCancelled(Promise.resolve(msOrPredicate()), wait);
            const now = lib.now();
            // The host timer cannot interrupt synchronous JavaScript or a queued promise continuation.
            if (now >= deadline)
                throw timedOut();
            if (value)
                return value;
            if (now + interval >= deadline)
                throw timedOut();
            await lib.sleep(interval, wait);
        }
    } finally {
        host.clearTimer(timer);
        unlink();
    }
}

/** Run `fnOrCode` for the tab named `name`, its handle `handle`. */
/**
 * Run `fnOrCode` for tab `tab` (named `name`). The run has a cancel scope of its own, aborted by its timeout and by
 * the cancellation of the cell (or the run, `outerScope`) it runs in: its `wait`s, and the ops of the calls it
 * made through its `tab`, `page` and their handles, stop with it.
 */
lib.runInTab = async (tab, name, fnOrCode, options, outerScope) => {
    if (typeof fnOrCode !== "function" && typeof fnOrCode !== "string")
        throw lib.usageError("tab.run() expects a function or code string");
    if (typeof fnOrCode === "function" && Array.isArray(options))
        throw lib.usageError("tab.run() expects an options object; pass the function's arguments as { args: [...] }: tab.run(async ({ page }, url) => …, { args: [url] })");
    const opts = lib.validateOptions("tab.run", options);
    const args = opts.args ?? [];
    if (typeof fnOrCode === "string" && (!Array.isArray(args) || args.length > 0))
        throw lib.usageError("tab.run() passes args only to a function; a code string receives none");
    if (!Array.isArray(args))
        throw lib.usageError("tab.run() args must be an array of the function's arguments after its scope: tab.run(async ({ page }, url) => …, { args: [url] })");
    const timeoutS = opts.timeout === undefined ? undefined : Math.min(300, Math.max(1, Number(opts.timeout) || 30));
    const cancel = new lib.Cancel();
    const unlink = [lib.cancelToken(), outerScope].filter(Boolean).map(token => token.onAbort(reason => cancel.abort(reason)));
    const page = pageFacade(tab, cancel);
    const scope = {
        tab: lib.makeTab(name, cancel),
        page,
        browser: browserFacade(page),
        wait: (msOrPredicate, waitOpts) => waitFor(tab, cancel, msOrPredicate, waitOpts),
        assert: (condition, text) => {
            if (!condition)
                throw new ToolError(text ?? "Assertion failed");
        },
    };
    const run = typeof fnOrCode === "function"
        ? () => fnOrCode(scope, ...args)
        : () => new Function("scope", `return (async ({ tab, page, browser, wait, assert }) => {\n${codeBody(fnOrCode)}\n})(scope);`)(scope);
    const timer = timeoutS === undefined ? undefined : host.setTimer(() => cancel.abort(new ToolError(`tab.run() timed out after ${timeoutS}s`)), timeoutS * 1000, false);
    try {
        return await lib.untilCancelled(Promise.resolve().then(run), cancel);
    } finally {
        if (timer !== undefined)
            host.clearTimer(timer);
        for (const off of unlink)
            off();
    }
};
lib.Response = Response;
})();
