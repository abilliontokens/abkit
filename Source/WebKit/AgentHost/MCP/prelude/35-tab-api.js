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

// The tab helpers user code calls (`tab.click(…)`, `tab.observe()`, …), as `lib.extendTab` methods over the
// internals of 30-tab.js, and the helpers of omp's tab API the web view cannot provide, which throw saying so.

(function () {
"use strict";

const lib = globalThis.__abhost.lib;
const { ToolError, Tab } = lib;

/** Names of the helpers every user-facing tab handle has, in the order they were added. */
lib.tabMethodNames = new Set();

/**
 * Add tab helpers: each becomes a method of `lib.Tab`, and, unless its name starts with `_`, a method of every
 * user-facing tab handle created afterwards (all of them: handles are made when user code asks for one).
 */
lib.extendTab = methods => {
    for (const name of Object.keys(methods)) {
        Object.defineProperty(Tab.prototype, name, { value: methods[name], writable: true, configurable: true });
        if (!name.startsWith("_"))
            lib.tabMethodNames.add(name);
    }
};

const NO_WEBMCP = "the WebKit web view has no native WebMCP";
const NO_TRACE = "the web view exposes no performance-trace protocol";
const NO_PROFILER = "the web view exposes no CPU-profiler protocol";
const PDF_LAYOUT_OPTIONS = ["format", "landscape", "scale", "printBackground", "margin", "pageRanges"];

// Helpers of omp's tab API the web view cannot provide, refused as omp's WebKit backend refuses them.
lib.extendTab({
    /** Print to PDF: only `path`; the engine answers that it cannot print. */
    async pdf(opts = {}) {
        const ignored = PDF_LAYOUT_OPTIONS.filter(key => opts?.[key] !== undefined);
        if (ignored.length > 0)
            throw this._unsupported("pdf", `options ${ignored.join(", ")} are unavailable (the web view prints the whole document with its own pagination); only path is supported`);
        const answer = await this._op("pdf", {}, { timeoutMs: this._timeouts().budgetBound });
        if (!lib.isRecord(answer) || typeof answer.data !== "string")
            throw new ToolError("WebKit pdf answered without data");
        const dest = opts?.path ? lib.resolvePath(opts.path) : lib.joinPath(globalThis.__abhost.tempDir(), `abkit-browser-${lib.randomId().slice(0, 16)}.pdf`);
        globalThis.__abhost.writeFile(dest, answer.data, "base64");
        return dest;
    },
    traceStart() { throw this._unsupported("traceStart", NO_TRACE); },
    traceStop() { throw this._unsupported("traceStop", NO_TRACE); },
    profileStart() { throw this._unsupported("profileStart", NO_PROFILER); },
    profileStop() { throw this._unsupported("profileStop", NO_PROFILER); },
    webmcpList() { throw this._unsupported("webmcpList", NO_WEBMCP); },
    webmcpInvoke() { throw this._unsupported("webmcpInvoke", NO_WEBMCP); },
    webmcpEvents() { throw this._unsupported("webmcpEvents", NO_WEBMCP); },
});

function describe(selector) {
    return JSON.stringify(selector);
}

function captureResult(tab, kind, options = {}) {
    const since = Number.isFinite(options.since) ? Math.floor(options.since) : 0;
    const limit = Number.isFinite(options.limit) ? Math.max(0, Math.floor(options.limit)) : 500;
    const level = kind === "console" ? options.level : undefined;
    const entries = tab._console
        .filter(entry => entry.seq > since)
        .filter(entry => (kind === "console" ? entry.type === "console" && (!level || entry.level === level) : entry.type !== "console"))
        .slice(0, limit)
        .map(entry => ({ ...entry }));
    const result = { entries, nextSeq: entries.length ? entries[entries.length - 1].seq : tab._consoleSeq - 1, dropped: tab._consoleDropped };
    if (options.clear) {
        tab._console.length = 0;
        tab._consoleDropped = 0;
    }
    return result;
}

lib.extendTab({
    // ─── Navigation ───────────────────────────────────────────────────

    async url() {
        await this._pull().catch(() => {});
        return this._state.url;
    },

    async title() {
        await this._refreshState();
        return this._state.title;
    },

    /** Navigate and wait for `waitUntil` (default `load`); resolves the URL the tab is at. */
    async goto(url, opts = {}, note) {
        await this._goto(url, { waitUntil: opts.waitUntil, timeoutMs: opts.timeout, note });
        return this._state.url;
    },

    back(opts) {
        return this._history("back", opts);
    },

    forward(opts) {
        return this._history("forward", opts);
    },

    reload(opts, note) {
        return this._history("reload", opts, note);
    },

    /** Client-side navigation (Next.js router or `history.pushState`) without a document load. */
    async pushState(url) {
        let result;
        try {
            result = await this._eval(lib.PUSH_STATE_SOURCE, [String(url)], { world: "page" });
        } catch (error) {
            if (error?.kind === "js")
                throw new ToolError(`tab.pushState() threw a JavaScript exception:\n${String(error.message).replace(/^\S+ browser \w+ failed \(js\): /, "")}`);
            throw error;
        }
        if (typeof result === "string")
            this._state.url = result;
        return this._state.url;
    },

    async waitForNavigation(opts) {
        await this._waitForNavigation(opts);
        return this._state.url;
    },

    waitForUrl(pattern, opts) {
        return this._waitForUrl(pattern, opts);
    },

    // ─── Inspection ───────────────────────────────────────────────────

    /** Interactive (or all) elements with ids for `tab.id(n)`; elements that look alike get a `path`. */
    async observe(opts = {}) {
        if (!lib.isPlainOptions(opts))
            throw new ToolError("tab.observe() takes an options object: observe({selector?, compact?, viewportOnly?, includeAll?, filter?})");
        return (await this._observe(opts)).observation;
    },

    text(selector, frame = null) {
        return this._text(selector ?? "body", frame);
    },

    html(selector, frame = null) {
        return this._html(selector ?? "body", frame);
    },

    value(selector, frame = null) {
        return this._value(selector, frame);
    },

    attr(selector, name, frame = null) {
        return this._attr(selector, name, frame);
    },

    count(selector, frame = null) {
        return this._count(selector, frame);
    },

    box(selector, frame = null) {
        return this._box(selector, frame);
    },

    isVisible(selector, frame = null) {
        return this._isVisible(selector, frame);
    },

    isEnabled(selector, frame = null) {
        return this._isEnabled(selector, frame);
    },

    isChecked(selector, frame = null) {
        return this._isChecked(selector, frame);
    },

    /** Computed styles of the element (the page kit's default property list without `props`), or null. */
    async styles(selector, props) {
        return await this._onKit(this._spec(selector), null, (kitSpec, kitFrame) => this._kit("read", [kitSpec, "styles", props], kitFrame));
    },

    /** The form `selector` names or sits in, that element's controls, or every form. */
    async form(selector) {
        if (selector === undefined || selector === null)
            return await this._eval(lib.FORM_SUMMARY_SOURCE, [null], { world: "page" });
        if ((await this._count(selector)) === 0)
            return null;
        return await this._evaluateOnElement(this._spec(selector), lib.FORM_SUMMARY_SOURCE, [], null);
    },

    // ─── Capture ──────────────────────────────────────────────────────

    screenshot(opts = {}) {
        return this._screenshot(opts ?? {}, null);
    },

    // ─── Interaction ──────────────────────────────────────────────────

    async click(selector, options = {}, frame = null) {
        const count = Math.max(1, Math.floor(options?.count ?? 1));
        await this._clickSelector(`tab.click(${describe(selector)})`, selector, frame, count, options?.button, options?.waitUnobscured);
    },

    async dblclick(selector, options = {}) {
        await this._clickSelector(`tab.dblclick(${describe(selector)})`, selector, null, 2, "left", options?.waitUnobscured);
    },

    hover(selector) {
        return this._hover(selector, null);
    },

    focus(selector) {
        return this._focus(selector, null);
    },

    check(selector) {
        return this._setChecked(selector, true, null);
    },

    uncheck(selector) {
        return this._setChecked(selector, false, null);
    },

    /** Type `text` with trusted key events at the caret a trusted click on the element places. */
    type(selector, text) {
        return this._type(selector, text, null);
    },

    /** Replace the element's value: trusted text input for text controls, picked controls set by the kit. */
    fill(selector, value) {
        return this._fill(selector, value, null);
    },

    /** Press a key (or `Mod+Key` combo), optionally after focusing an element. */
    press(key, opts) {
        return this._press(key, opts, null);
    },

    async keyDown(key) {
        const resolved = lib.resolveKey(key);
        await this._input([lib.keyStep("down", resolved, this._mods)]);
        if (resolved.modifier && !this._mods.includes(resolved.modifier))
            this._mods.push(resolved.modifier);
    },

    async keyUp(key) {
        const resolved = lib.resolveKey(key);
        if (resolved.modifier) {
            const index = this._mods.indexOf(resolved.modifier);
            if (index >= 0)
                this._mods.splice(index, 1);
        }
        await this._input([lib.keyStep("up", resolved, this._mods)]);
    },

    async mouseMove(x, y, opts = {}) {
        if (!Number.isFinite(x) || !Number.isFinite(y))
            throw new ToolError("mouseMove coordinates must be finite numbers");
        const to = this._pointerSpace.toViewport({ x, y, css: opts?.css });
        const from = this._pointer ?? to;
        const steps = Math.max(1, Math.floor(opts?.steps ?? 1));
        const held = [...this._buttons][0] ?? "left";
        const events = [];
        for (let step = 1; step <= steps; step++)
            events.push(this._mouseStep("move", { x: from.x + ((to.x - from.x) * step) / steps, y: from.y + ((to.y - from.y) * step) / steps }, held, 0));
        this._pointer = to;
        await this._input(events);
    },

    async mouseDown(opts = {}) {
        const button = this._button(opts?.button);
        const point = this._pointer ?? (await this._viewportCentre());
        this._buttons.add(button);
        await this._input([this._mouseStep("down", point, button, opts?.clickCount ?? 1)]);
    },

    async mouseUp(opts = {}) {
        const button = this._button(opts?.button);
        const point = this._pointer ?? (await this._viewportCentre());
        this._buttons.delete(button);
        await this._input([this._mouseStep("up", point, button, opts?.clickCount ?? 1)]);
    },

    /** Click at a position on the latest screenshot, or at viewport CSS pixels with `css`. */
    async clickAt(x, y, opts = {}) {
        if (!Number.isFinite(x) || !Number.isFinite(y))
            throw new ToolError("clickAt coordinates must be finite numbers");
        await this._clickPoint(this._pointerSpace.toViewport({ x, y, css: opts?.css }), this._button(opts?.button), Math.max(1, Math.floor(opts?.count ?? 1)));
    },

    /** A trusted wheel event at the pointer (the viewport centre before any pointer move). */
    async wheel(dx, dy) {
        const { deltaX, deltaY } = lib.scrollDeltas("tab.wheel()", dx, dy);
        const point = this._pointer ?? (await this._viewportCentre());
        await this._input([{ type: "wheel", x: point.x, y: point.y, dx: deltaX, dy: deltaY, mods: [...this._mods] }]);
    },

    /** Scroll the page (a trusted wheel at the viewport centre) or, with `selector`, over that element. */
    async scroll(dxArg, dyArg, scrollOpts) {
        const { dx, dy, opts } = lib.scrollArgs(dxArg, dyArg, scrollOpts);
        let point;
        if (opts?.selector)
            point = await this._resolve(`tab.scroll(${describe(opts.selector)})`, opts.selector, "point");
        else
            point = await this._viewportCentre();
        await this._input([{ type: "wheel", x: point.x, y: point.y, dx, dy, mods: [...this._mods] }]);
    },

    /** Trusted drag from one selector or `{x, y}` point to another. */
    async drag(from, to) {
        const pointOf = async (target, role) => {
            if (typeof target === "string") {
                const box = await this._resolve(`tab.drag() ${role} ${JSON.stringify(target)}`, target, "drag");
                return { x: box.x, y: box.y };
            }
            if (target && Number.isFinite(target.x) && Number.isFinite(target.y))
                return this._pointerSpace.toViewport(target);
            throw new ToolError("Drag target must be a selector string or { x: number, y: number } point");
        };
        const start = await pointOf(from, "from");
        const end = await pointOf(to, "to");
        const steps = [this._mouseStep("move", start, "left", 0), this._mouseStep("down", start, "left", 1)];
        for (let step = 1; step <= 10; step++)
            steps.push(this._mouseStep("move", { x: start.x + ((end.x - start.x) * step) / 10, y: start.y + ((end.y - start.y) * step) / 10 }, "left", 0));
        steps.push(this._mouseStep("up", end, "left", 1));
        this._pointer = { ...end };
        await this._input(steps);
    },

    highlight(selector, opts) {
        return this._highlight(selector, opts);
    },

    scrollIntoView(selector) {
        return this._scrollIntoView(selector);
    },

    /** Choose `<select>` options by value, label or index; resolves what the page left chosen. */
    select(selector, ...values) {
        return this._select(selector, values);
    },

    // ─── Waiting ──────────────────────────────────────────────────────

    waitFor(selector, opts) {
        return this._waitFor(selector, opts, null);
    },

    waitForSelector(selector, opts) {
        return this._waitForSelector(selector, opts, null);
    },

    waitForText(text, opts) {
        return this._waitForText(text, opts ?? {});
    },

    // ─── Frames ───────────────────────────────────────────────────────

    /** Main and child frames; child ids are frame paths (`0`, `1.0`). */
    async frames() {
        await this._pull();
        const children = await this._kit("frames", []);
        return [{ id: "main", name: "", url: this._state.url, parentId: null }, ...children.map(child => frameInfo(this, child))];
    },

    // ─── Dialogs ──────────────────────────────────────────────────────

    /** The confirm or prompt the page holds for a decision. */
    async dialog() {
        await this._pull();
        return this._dialogState();
    },

    async handleDialog(opts = {}) {
        try {
            await this._op("dialog", { accept: opts.accept === true, ...(opts.text !== undefined ? { text: String(opts.text) } : {}) });
        } catch (error) {
            if (error?.kind === "failed")
                throw new ToolError("tab.handleDialog() found no pending confirm or prompt");
            throw error;
        }
        this._pendingDialog = undefined;
    },

    /** The automatic dialog policy (null: alerts accepted, confirms and prompts held). */
    async setDialogs(policy) {
        lib.assertDialogPolicy(policy);
        await this._op("dialogs", { policy: policy ?? "default" });
        await this._pull();
        if (policy && this._pendingDialog)
            await this.handleDialog({ accept: policy === "accept" });
    },

    /** The in-page dialogs shown now, with their visible text and button labels. */
    async pageDialogs() {
        return await this._eval(lib.PAGE_DIALOGS_SOURCE, [], { world: "isolated" });
    },

    // ─── Clipboard ────────────────────────────────────────────────────

    async clipboardRead() {
        const answer = await lib.untilCancelled(globalThis.__abhost.op({ op: "clipboard" }));
        return { text: typeof answer?.text === "string" ? answer.text : "", source: "page" };
    },

    async clipboardWrite(text) {
        await lib.untilCancelled(globalThis.__abhost.op({ op: "clipboard", text: String(text) }));
        return { source: "page" };
    },

    async clipboardCopy() {
        await this._op("edit", { action: "copy" });
        return { source: "page" };
    },

    async clipboardPaste() {
        await this._op("edit", { action: "paste" });
        return { source: "page" };
    },

    // ─── Diagnostics ──────────────────────────────────────────────────

    /** Console messages: `{ entries, nextSeq, dropped }`. */
    async console(options = {}) {
        await this._pull();
        return captureResult(this, "console", options ?? {});
    },

    /** Uncaught exceptions and failed requests: `{ entries, nextSeq, dropped }`. */
    async errors(options = {}) {
        await this._pull();
        return captureResult(this, "errors", options ?? {});
    },

    async clearConsole() {
        await this._pull();
        this._console.length = 0;
        this._consoleDropped = 0;
    },

    // ─── Execution ────────────────────────────────────────────────────

    /** A function (sent as source, with `args`) or an expression/statement string, in the page world. */
    evaluate(fn, ...args) {
        return this._evalUser("tab.evaluate()", fn, args, null);
    },
});

/** A child frame as `frames()` reports it. */
function frameInfo(tab, child) {
    const parent = child.path.includes(".") ? child.path.slice(0, child.path.lastIndexOf(".")) : "main";
    const info = { id: child.path, name: child.name ?? child.id ?? "", url: child.url ?? tab._frameUrls.get(child.path) ?? child.src ?? "", parentId: parent };
    if (child.id)
        info.selector = `iframe[id=${JSON.stringify(child.id)}]`;
    else if (child.name)
        info.selector = `iframe[name=${JSON.stringify(child.name)}]`;
    return info;
}

/** A child frame by `<iframe>` selector, frame name, frame path, or exact URL. */
Tab.prototype._frame = async function (selectorOrNameOrUrl) {
    let spec;
    try {
        spec = lib.parseSelector(selectorOrNameOrUrl);
    } catch {
        spec = undefined;
    }
    if (spec) {
        const found = await this._kit("frameOf", [spec]).catch(() => null);
        if (found)
            return found;
    }
    await this._pull();
    const children = await this._kit("frames", []);
    const match = children.find(child => {
        const info = frameInfo(this, child);
        return info.id === selectorOrNameOrUrl || info.name === selectorOrNameOrUrl || info.url === selectorOrNameOrUrl;
    });
    if (match)
        return match.path;
    const listed = children.map(child => `${JSON.stringify(child.name ?? child.id ?? "")} ${child.url ?? child.resolvedSrc ?? ""}`.trim());
    throw new ToolError(`No frame matches ${JSON.stringify(selectorOrNameOrUrl)}${listed.length ? `; frames: ${listed.join(", ")}` : "; the page has no child frames"}`);
};

/**
 * A child frame of a tab (`tab.frame(…)`). Each call finds the frame again by its selector, name or URL, as omp's
 * frame handles do, so a frame inserted before it never takes its calls.
 */
class FrameHandle {
    #tab;
    #selector;
    #scope;

    constructor(tab, selector, scope = undefined) {
        this.#tab = tab;
        this.#selector = selector;
        this.#scope = scope;
    }

    toString() {
        return `<frame tab.frame(${JSON.stringify(this.#selector)}) on ${this.#tab.name}>`;
    }

    [lib.inspectCustom]() {
        return this.toString();
    }

    #call(method, run) {
        return lib.publicCall(`frame on tab ${JSON.stringify(this.#tab.name)}.${method}()`,
            () => this.#tab._call(async () => run(await this.#tab._frame(this.#selector)), this.#scope));
    }

    click(selector, options) { return this.#call("click", path => this.#tab.click(selector, options, path)); }
    fill(selector, value) { return this.#call("fill", path => this.#tab._fill(selector, value, path)); }
    type(selector, text) { return this.#call("type", path => this.#tab._type(selector, text, path)); }
    press(key, options) { return this.#call("press", path => this.#tab._press(key, options, path)); }
    async text(selector = "body") { return (await this.#call("text", path => this.#tab._text(selector, path))) ?? ""; }
    async html(selector = "body") { return (await this.#call("html", path => this.#tab._html(selector, path))) ?? ""; }
    async value(selector) { return (await this.#call("value", path => this.#tab._value(selector, path))) ?? ""; }
    attr(selector, name) { return this.#call("attr", path => this.#tab._attr(selector, name, path)); }
    count(selector) { return this.#call("count", path => this.#tab._count(selector, path)); }
    isVisible(selector) { return this.#call("isVisible", path => this.#tab._isVisible(selector, path)); }
    ariaSnapshot(selector, options) { return this.#call("ariaSnapshot", path => this.#tab.ariaSnapshot(selector, options, path)); }
    evaluate(fn, ...args) { return this.#call("evaluate", path => this.#tab._evalUser("frame.evaluate()", fn, args, path)); }
    async waitFor(selector, options) { await this.#call("waitFor", path => this.#tab._waitFor(selector, options, path)); return true; }
    async waitForSelector(selector, options) { return (await this.#call("waitForSelector", path => this.#tab._waitForSelector(selector, options, path))) !== null; }
    screenshot(selector) {
        return this.#call("screenshot", async path => {
            const result = await this.#tab._screenshot({ selector }, path);
            return typeof result === "string" ? result : (result.path ?? "");
        });
    }
}
lib.FrameHandle = FrameHandle;
})();
