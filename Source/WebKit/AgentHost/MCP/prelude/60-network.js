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

// The tab's network helpers, ported from omp's WebKit backend: the request log (tools/browser/tern/network-log.ts on
// a server that reports loads itself), its record shapes, filters, HAR and route options (tools/browser/network.ts),
// the page-world capture that routes fetch/XHR and carries the JS-visible emulation (tools/browser/tern/
// page-capture.ts), and the request/response helpers of TernTab (tern-tab.ts).
//
// The engine reports every resource load (`request`, `response`, `requestFinished`, `requestFailed` events) without
// script in the page, and keeps no bodies. Routes need code in the page: the capture script wraps `fetch` and
// `XMLHttpRequest` in the page world; of its reports only the requests it answered itself (an aborting or fulfilling
// route, offline emulation) enter the log, with their bodies kept in the page.
//
// For other extension files: `tab._pageEmulation` ({ geolocation?, locale?, offline? }) is the capture's emulation;
// after changing it, `await tab._applyCapture()` installs or updates the capture in the current document's frames
// and sets the document-start script future documents run (first in the list, before init scripts).

(function () {
"use strict";

const host = globalThis.__abhost;
const lib = host.lib;
const { ToolError } = lib;

const PRODUCT = "WebKit";
/** Maximum number of request records retained per tab; the oldest are evicted first. */
const REQUEST_LOG_LIMIT = 200;
/** Capture-script requests remembered until their answer says whether the engine saw them, at most this many. */
const HELD_PAGE_REQUESTS = 512;
/** Resource types the page-world capture can route. */
const ROUTABLE_TYPES = { fetch: true, xhr: true };
/** Name of the page-world global holding the capture state. */
const CAPTURE_GLOBAL = "__ompTernCapture";
/** The capture's key in the tab's document-start scripts. */
const CAPTURE_SCRIPT_KEY = "network:capture";

// ─── Page-world capture (page-capture.ts) ────────────────────────────────

/**
 * Page function `(config) => true` that installs the capture in the current document (first call) or swaps its
 * configuration (later calls). Reports go to `webkit.messageHandlers.stencil` as JSON (`omp: "tern"`); response
 * bodies of the requests it saw stay in the page (the last 200) until asked for.
 */
function pageCaptureInstaller(config) {
    const KEY = "__ompTernCapture";
    const existing = globalThis[KEY];
    if (existing) {
        const wasOffline = !!existing.config.emulation.offline;
        existing.config = config;
        const offline = !!config.emulation.offline;
        if (wasOffline !== offline) dispatchEvent(new Event(offline ? "offline" : "online"));
        return true;
    }
    // Looked up per message: the host takes the page world's handler away while no page-world script is set (after
    // the last unroute) and gives a new one when one is set again.
    const post = body => {
        const handler = globalThis.webkit && webkit.messageHandlers && webkit.messageHandlers.stencil;
        if (handler) handler.postMessage(body);
    };
    const doc = Math.random().toString(36).slice(2, 10);
    // This frame's index path from the top ("0", "1.0"; null for the main frame), as the page kit names frames.
    const framePath = (() => {
        const parts = [];
        try {
            for (let w = window; w !== w.parent; w = w.parent) {
                let index = -1;
                for (let i = 0; i < w.parent.length; i++) if (w.parent[i] === w) { index = i; break; }
                if (index < 0) return null;
                parts.unshift(index);
            }
        } catch { return null; }
        return parts.length ? parts.join(".") : null;
    })();
    const state = { config, doc, nextId: 1, inflight: 0, bodies: new Map(), reading: new Map(), budget: 0, window: 0, dropped: 0 };
    Object.defineProperty(globalThis, KEY, { value: state, configurable: true, enumerable: false });
    const send = message => {
        const now = Date.now();
        if (now - state.window > 1000) { state.window = now; state.budget = 0; }
        if (++state.budget > 400) { state.dropped++; return; }
        if (state.dropped) { message.dropped = state.dropped; state.dropped = 0; }
        message.omp = "tern";
        message.doc = doc;
        message.frame = framePath;
        message.ts = now;
        try { post(JSON.stringify(message)); } catch {}
    };
    const text = value => {
        try { return String(value); } catch {
            try { const json = JSON.stringify(value); if (json !== undefined) return json; } catch {}
            return Object.prototype.toString.call(value);
        }
    };
    const safe = value => {
        try {
            const json = JSON.stringify(value);
            if (json === undefined) return text(value);
            return json.length > 8192 ? json.slice(0, 8192) + "…" : JSON.parse(json);
        } catch { return text(value); }
    };
    for (const level of ["log", "info", "warn", "error", "debug"]) {
        const original = console[level];
        console[level] = function (...args) {
            send({ kind: "console", level, text: args.map(text).join(" ").slice(0, 16384), args: args.map(safe) });
            return original.apply(this, args);
        };
    }
    addEventListener("error", event => {
        if (event.target !== window && event.target && event.target.tagName) {
            const target = event.target;
            send({ kind: "requestfailed", url: String(target.src || target.href || ""), error: "resource failed to load", resourceType: String(target.tagName).toLowerCase() });
            return;
        }
        send({
            kind: "pageerror",
            text: String(event.message || event.error || "Uncaught error").slice(0, 16384),
            location: event.filename ? event.filename + ":" + event.lineno + ":" + event.colno : undefined,
            stack: event.error && event.error.stack ? String(event.error.stack).slice(0, 32768) : undefined,
        });
    }, true);
    addEventListener("unhandledrejection", event => {
        const reason = event.reason;
        send({
            kind: "pageerror",
            text: String((reason && reason.message) || reason).slice(0, 16384),
            stack: reason && reason.stack ? String(reason.stack).slice(0, 32768) : undefined,
        });
    });

    // Network: fetch and XHR observer with routes.
    const LIMIT = 1024 * 1024;
    const textual = type => {
        const base = String(type || "").split(";")[0].trim().toLowerCase();
        return base.startsWith("text/") || base.endsWith("+json") || base.endsWith("+xml") ||
            ["application/json", "application/x-ndjson", "application/graphql", "application/javascript", "application/xml", "application/x-www-form-urlencoded", "image/svg+xml"].includes(base);
    };
    const headerRecord = headers => {
        const out = {};
        if (headers && typeof headers.forEach === "function") headers.forEach((value, name) => { out[String(name).toLowerCase()] = String(value); });
        else if (headers && typeof headers === "object") for (const name of Object.keys(headers)) out[name.toLowerCase()] = String(headers[name]);
        return out;
    };
    const remember = (id, bytes, contentType, knownSize) => {
        const size = Math.max(bytes.byteLength, knownSize || 0);
        const capped = bytes.byteLength > LIMIT ? bytes.subarray(0, LIMIT) : bytes;
        let value;
        if (textual(contentType)) value = new TextDecoder().decode(capped);
        else {
            let binary = "";
            for (let index = 0; index < capped.length; index += 0x8000) binary += String.fromCharCode.apply(null, capped.subarray(index, index + 0x8000));
            value = { base64: btoa(binary) };
        }
        state.bodies.set(id, { value, contentType: contentType || "application/octet-stream", truncated: size > LIMIT, bytes: size, isText: textual(contentType) });
        while (state.bodies.size > 200) state.bodies.delete(state.bodies.keys().next().value);
    };
    const rememberText = (id, body, contentType) => remember(id, new TextEncoder().encode(body), contentType);
    // Read a response body incrementally, keeping at most LIMIT (+1 chunk) bytes and cancelling past it.
    const readBounded = async (id, response, contentType) => {
        const stream = response.body;
        if (!stream) { remember(id, new Uint8Array(0), contentType, 0); return; }
        const reader = stream.getReader();
        const chunks = [];
        let total = 0;
        let cut = false;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            total += value.byteLength;
            if (total > LIMIT) { cut = true; reader.cancel().catch(() => {}); break; }
        }
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        const declared = Number(response.headers.get("content-length"));
        remember(id, bytes, contentType, cut && Number.isFinite(declared) ? declared : total);
    };
    const track = (id, reading) => {
        const settled = reading.catch(() => {}).finally(() => state.reading.delete(id));
        state.reading.set(id, settled);
    };
    // A captured body, awaiting a read still in progress.
    state.body = async id => {
        const reading = state.reading.get(id);
        if (reading) await reading;
        return state.bodies.get(id) || null;
    };
    const route = (url, type) => {
        for (const rule of state.config.routes) {
            if (rule.resourceTypes && !rule.resourceTypes.includes(type)) continue;
            try { if (new RegExp(rule.source, rule.flags).test(url)) return rule; } catch {}
        }
        return null;
    };
    const absolute = url => { try { return new URL(String(url), location.href).href; } catch { return String(url); } };
    const bodySize = body => {
        if (body == null) return 0;
        if (typeof body === "string") return new TextEncoder().encode(body).length;
        if (body.byteLength !== undefined) return body.byteLength;
        if (body.size !== undefined) return body.size;
        return 0;
    };
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const originalFetch = globalThis.fetch;
    if (typeof originalFetch === "function") {
        globalThis.fetch = async function (input, init) {
            // The request is built once and forwarded as is: building it consumes a body stream of `input`.
            const request = new Request(input, init);
            const id = doc + ":" + state.nextId++;
            const started = Date.now();
            const url = request.url;
            send({ kind: "request", id, method: request.method.toUpperCase(), url, resourceType: "fetch", headers: headerRecord(request.headers), bodySize: bodySize(init && init.body) });
            state.inflight++;
            // Whether the capture answers this request itself (offline, an aborting or fulfilling route): no load reaches the network.
            let local = true;
            try {
                if (state.config.emulation.offline) throw new TypeError("Load failed");
                const rule = route(url, "fetch");
                if (rule && rule.delay) await sleep(rule.delay);
                let response;
                if (rule && rule.abort) throw new TypeError("Load failed");
                if (rule && rule.fulfill) {
                    const headers = new Headers(rule.fulfill.headers || {});
                    if (rule.fulfill.contentType) headers.set("content-type", rule.fulfill.contentType);
                    response = new Response(rule.fulfill.body == null ? null : rule.fulfill.body, { status: rule.fulfill.status, headers });
                } else {
                    local = false;
                    response = await originalFetch.call(this, request);
                }
                const headers = headerRecord(response.headers);
                track(id, readBounded(id, response.clone(), headers["content-type"]));
                send({ kind: "response", id, url: response.url || url, status: response.status, statusText: response.statusText, headers, durationMs: Date.now() - started, routed: !!rule, local });
                return response;
            } catch (error) {
                send({ kind: "requestfailed", id, url, error: String((error && error.message) || error), durationMs: Date.now() - started, local });
                throw error;
            } finally {
                state.inflight--;
            }
        };
    }
    const OriginalXHR = globalThis.XMLHttpRequest;
    if (typeof OriginalXHR === "function") {
        const open = OriginalXHR.prototype.open;
        const send0 = OriginalXHR.prototype.send;
        const setRequestHeader = OriginalXHR.prototype.setRequestHeader;
        const meta = new WeakMap();
        OriginalXHR.prototype.open = function (method, url, ...rest) {
            // Re-opening abandons the previous send without events: end its record here.
            const previous = meta.get(this);
            if (previous && previous.end) previous.end("aborted by open()");
            meta.set(this, { method: String(method || "GET").toUpperCase(), url: absolute(url), headers: {} });
            return open.call(this, method, url, ...rest);
        };
        OriginalXHR.prototype.setRequestHeader = function (name, value) {
            const info = meta.get(this);
            if (info) info.headers[String(name).toLowerCase()] = String(value);
            return setRequestHeader.call(this, name, value);
        };
        OriginalXHR.prototype.send = function (body) {
            const xhr = this;
            const info = meta.get(xhr) || { method: "GET", url: "", headers: {} };
            const id = doc + ":" + state.nextId++;
            const started = Date.now();
            send({ kind: "request", id, method: info.method, url: info.url, resourceType: "xhr", headers: info.headers, bodySize: bodySize(body) });
            state.inflight++;
            let settled = false;
            const finish = () => { if (!settled) { settled = true; state.inflight--; } };
            const rule = state.config.emulation.offline ? { abort: true } : route(info.url, "xhr");
            if (rule && (rule.abort || rule.fulfill)) {
                const fake = (name, value) => Object.defineProperty(xhr, name, { configurable: true, get: () => value });
                setTimeout(() => {
                    if (rule.abort) {
                        fake("readyState", 4);
                        fake("status", 0);
                        xhr.dispatchEvent(new Event("readystatechange"));
                        xhr.dispatchEvent(new ProgressEvent("error"));
                        xhr.dispatchEvent(new ProgressEvent("loadend"));
                        send({ kind: "requestfailed", id, url: info.url, error: "Load failed", durationMs: Date.now() - started, local: true });
                        finish();
                        return;
                    }
                    const fulfill = rule.fulfill;
                    const headers = headerRecord(fulfill.headers);
                    if (fulfill.contentType) headers["content-type"] = fulfill.contentType;
                    const bodyText = fulfill.body == null ? "" : String(fulfill.body);
                    fake("readyState", 4);
                    fake("status", fulfill.status);
                    fake("statusText", "");
                    fake("responseURL", info.url);
                    fake("responseText", bodyText);
                    fake("response", xhr.responseType === "json" ? (() => { try { return JSON.parse(bodyText); } catch { return null; } })() : bodyText);
                    xhr.getResponseHeader = name => headers[String(name).toLowerCase()] ?? null;
                    xhr.getAllResponseHeaders = () => Object.keys(headers).map(name => name + ": " + headers[name]).join("\r\n");
                    xhr.dispatchEvent(new Event("readystatechange"));
                    xhr.dispatchEvent(new ProgressEvent("load"));
                    xhr.dispatchEvent(new ProgressEvent("loadend"));
                    send({ kind: "response", id, url: info.url, status: fulfill.status, statusText: "", headers, durationMs: Date.now() - started, routed: true, local: true });
                    rememberText(id, bodyText, headers["content-type"]);
                    finish();
                }, rule.delay || 0);
                return;
            }
            const onLoadEnd = () => {
                info.end = undefined;
                if (xhr.status === 0) {
                    send({ kind: "requestfailed", id, url: info.url, error: "Load failed", durationMs: Date.now() - started });
                    finish();
                    return;
                }
                const headers = {};
                for (const line of xhr.getAllResponseHeaders().trim().split(/[\r\n]+/)) {
                    const index = line.indexOf(":");
                    if (index > 0) headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
                }
                send({ kind: "response", id, url: xhr.responseURL || info.url, status: xhr.status, statusText: xhr.statusText, headers, durationMs: Date.now() - started, routed: false });
                try {
                    const type = headers["content-type"];
                    if (xhr.responseType === "" || xhr.responseType === "text") rememberText(id, xhr.responseText, type);
                    else if (xhr.responseType === "arraybuffer" && xhr.response) remember(id, new Uint8Array(xhr.response), type);
                    else if (xhr.responseType === "json") rememberText(id, JSON.stringify(xhr.response), type);
                } catch {}
                finish();
            };
            info.end = reason => {
                info.end = undefined;
                xhr.removeEventListener("loadend", onLoadEnd);
                send({ kind: "requestfailed", id, url: info.url, error: reason, durationMs: Date.now() - started });
                finish();
            };
            xhr.addEventListener("loadend", onLoadEnd, { once: true });
            const run = () => send0.call(xhr, body);
            if (rule && rule.delay) setTimeout(run, rule.delay);
            else return run();
        };
    }

    // Emulation: geolocation, locale, offline.
    const emulation = () => state.config.emulation;
    const onLine = Object.getOwnPropertyDescriptor(Navigator.prototype, "onLine");
    if (onLine && onLine.get) {
        Object.defineProperty(Navigator.prototype, "onLine", { configurable: true, get() { return emulation().offline ? false : onLine.get.call(this); } });
    }
    for (const name of ["language", "languages"]) {
        const descriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, name);
        if (!descriptor || !descriptor.get) continue;
        Object.defineProperty(Navigator.prototype, name, {
            configurable: true,
            get() {
                const locale = emulation().locale;
                if (!locale) return descriptor.get.call(this);
                return name === "language" ? locale : Object.freeze([locale]);
            },
        });
    }
    const localized = locales => (locales === undefined && emulation().locale ? emulation().locale : locales);
    for (const name of ["DateTimeFormat", "NumberFormat", "Collator", "PluralRules", "RelativeTimeFormat", "ListFormat", "DisplayNames", "Segmenter"]) {
        const Original = Intl[name];
        if (typeof Original !== "function") continue;
        const Wrapped = new Proxy(Original, {
            construct(target, args, newTarget) { args[0] = localized(args[0]); return Reflect.construct(target, args, newTarget); },
            apply(target, self, args) { args[0] = localized(args[0]); return Reflect.apply(target, self, args); },
        });
        Object.defineProperty(Intl, name, { configurable: true, writable: true, value: Wrapped });
    }
    for (const [proto, names] of [[Date.prototype, ["toLocaleString", "toLocaleDateString", "toLocaleTimeString"]], [Number.prototype, ["toLocaleString"]], [String.prototype, ["localeCompare"]], [Array.prototype, ["toLocaleString"]]]) {
        for (const name of names) {
            const original = proto[name];
            const localeIndex = name === "localeCompare" ? 1 : 0;
            Object.defineProperty(proto, name, {
                configurable: true,
                writable: true,
                value: function (...args) { args[localeIndex] = localized(args[localeIndex]); return original.apply(this, args); },
            });
        }
    }
    if (globalThis.Geolocation && Geolocation.prototype) {
        const proto = Geolocation.prototype;
        const getCurrentPosition = proto.getCurrentPosition;
        const watchPosition = proto.watchPosition;
        const clearWatch = proto.clearWatch;
        const position = () => {
            const coords = emulation().geolocation;
            return {
                coords: { latitude: coords.latitude, longitude: coords.longitude, accuracy: coords.accuracy ?? 1, altitude: null, altitudeAccuracy: null, heading: null, speed: null },
                timestamp: Date.now(),
            };
        };
        let nextWatch = 1;
        proto.getCurrentPosition = function (success, error, options) {
            if (!emulation().geolocation) return getCurrentPosition.call(this, success, error, options);
            setTimeout(() => success(position()), 0);
        };
        proto.watchPosition = function (success, error, options) {
            if (!emulation().geolocation) return watchPosition.call(this, success, error, options);
            setTimeout(() => success(position()), 0);
            return -(nextWatch++);
        };
        proto.clearWatch = function (id) {
            if (id < 0) return;
            return clearWatch.call(this, id);
        };
    }
    return true;
}

const CAPTURE_INSTALLER = String(pageCaptureInstaller);
/** Updates the capture of a document that has it; one without it is left alone. */
const CAPTURE_UPDATER = `function (config) { if (!globalThis[${JSON.stringify(CAPTURE_GLOBAL)}]) return false; return (${CAPTURE_INSTALLER})(config); }`;
const CAPTURE_BODY = `function (id) { const capture = globalThis[${JSON.stringify(CAPTURE_GLOBAL)}]; return capture && capture.body ? capture.body(id) : null; }`;

// ─── Records, filters, routes, HAR (network.ts) ──────────────────────────

const ROUTE_OPTION_KEYS = "{ abort?, status?, headers?, contentType?, body?, delay?, resourceType? }";
const ROUTE_OPTION_NAMES = new Set(["abort", "status", "headers", "contentType", "body", "delay", "resourceType"]);
/** Headers whose values are credentials: `tab.requests()` and `tab.request(id)` both list them as `[redacted]`. */
const CREDENTIAL_HEADERS = new Set(["cookie", "set-cookie", "authorization", "proxy-authorization"]);

function normalizeStringList(value) {
    if (value === undefined)
        return undefined;
    return (Array.isArray(value) ? value : [value]).map(item => String(item));
}

function normalizeRouteOptions(options) {
    if (typeof options === "function") {
        throw new ToolError(`tab.route() takes no handler: its options say what matching requests get (${ROUTE_OPTION_KEYS}). To watch traffic, read tab.requests() and tab.request(id) for bodies; to wait for one response, tab.waitForResponse(pattern).`);
    }
    if (!options || typeof options !== "object" || Array.isArray(options))
        throw new ToolError(`tab.route(pattern, options): options must be an object ${ROUTE_OPTION_KEYS}`);
    // An unread key (`{action: "abort"}`, `method`) would register a route that lets every request through.
    for (const key in options) {
        if (!ROUTE_OPTION_NAMES.has(key))
            throw new ToolError(`tab.route() has no ${JSON.stringify(key)} option; it takes ${ROUTE_OPTION_KEYS}`);
    }
    if (options.delay !== undefined && (!Number.isFinite(options.delay) || options.delay < 0))
        throw new ToolError("tab.route() delay must be a non-negative number");
    if (options.status !== undefined && (!Number.isInteger(options.status) || options.status < 100 || options.status > 599))
        throw new ToolError("tab.route() status must be an integer from 100 through 599");
    const resourceTypes = normalizeStringList(options.resourceType);
    if (resourceTypes?.some(type => !type))
        throw new ToolError("tab.route() resourceType must not be empty");
    return {
        ...options,
        resourceType: resourceTypes ? (Array.isArray(options.resourceType) ? resourceTypes : resourceTypes[0]) : undefined,
        headers: options.headers ? { ...options.headers } : undefined,
    };
}

function cloneRouteOptions(options) {
    return {
        ...options,
        headers: options.headers ? { ...options.headers } : undefined,
        body: options.body && typeof options.body === "object" ? JSON.parse(JSON.stringify(options.body)) : options.body,
    };
}

function routeFulfills(options) {
    return options.status !== undefined || options.headers !== undefined || options.contentType !== undefined || options.body !== undefined;
}

/** The fulfilled response for a route: status defaults to 200, object bodies become JSON with a JSON content type. */
function routeResponse(options) {
    let body;
    let contentType = options.contentType;
    if (typeof options.body === "string") {
        body = options.body;
    } else if (options.body !== undefined) {
        body = JSON.stringify(options.body);
        contentType ??= "application/json";
    }
    return { status: options.status ?? 200, headers: options.headers ? { ...options.headers } : undefined, contentType, body };
}

function describeRoute(route) {
    return {
        pattern: typeof route.pattern === "string" ? route.pattern : { source: route.pattern.source, flags: route.pattern.flags },
        options: cloneRouteOptions(route.options),
    };
}

function assertHarStartable(content, active) {
    if (content !== "none" && content !== "text" && content !== "all")
        throw new ToolError('tab.harStart() content must be "text", "all", or "none"');
    if (active)
        throw new ToolError("A HAR recording is already active on this tab");
}

function validatePattern(pattern, label) {
    if (typeof pattern === "string") {
        if (!pattern)
            throw new ToolError(`${label}() pattern must not be empty`);
        return;
    }
    if (!(pattern instanceof RegExp))
        throw new ToolError(`${label}() takes a URL glob string ("**/api/*") or RegExp as its first argument`);
}

function samePattern(left, right) {
    if (typeof left === "string" || typeof right === "string")
        return left === right;
    return left.source === right.source && left.flags === right.flags;
}

function statusMatches(status, filter) {
    if (status === undefined)
        return false;
    if (typeof filter === "number")
        return status === filter;
    const classMatch = /^(\d)xx$/i.exec(filter);
    if (classMatch)
        return Math.floor(status / 100) === Number(classMatch[1]);
    const rangeMatch = /^(\d{3})-(\d{3})$/.exec(filter);
    if (rangeMatch)
        return status >= Number(rangeMatch[1]) && status <= Number(rangeMatch[2]);
    if (/^\d{3}$/.test(filter))
        return status === Number(filter);
    throw new ToolError(`Invalid tab.requests() status filter ${JSON.stringify(filter)}`);
}

function matchesRequest(record, options) {
    if (options.filter !== undefined && !lib.urlMatcher(options.filter)(record.url))
        return false;
    const types = normalizeStringList(options.type);
    if (types && !types.includes(record.resourceType))
        return false;
    const methods = normalizeStringList(options.method)?.map(method => method.toUpperCase());
    if (methods && !methods.includes(record.method))
        return false;
    if (options.status !== undefined && !statusMatches(record.status, options.status))
        return false;
    if (options.since !== undefined && record.ts < options.since)
        return false;
    return true;
}

function normalizeLimit(limit) {
    if (limit === undefined)
        return undefined;
    if (!Number.isInteger(limit) || limit < 0)
        throw new ToolError("tab.requests() limit must be a non-negative integer");
    return limit;
}

function redactCredentialHeaders(headers) {
    const redacted = {};
    for (const name in headers)
        redacted[name] = CREDENTIAL_HEADERS.has(name.toLowerCase()) ? "[redacted]" : headers[name];
    return redacted;
}

/** A detached copy of the public fields of `record`, credential header values replaced by `[redacted]`. */
function toPublicRecord(record) {
    return {
        id: record.id,
        seq: record.seq,
        ts: record.ts,
        method: record.method,
        url: record.url,
        resourceType: record.resourceType,
        status: record.status,
        ok: record.ok,
        failureText: record.failureText,
        durationMs: record.durationMs,
        requestHeaders: redactCredentialHeaders(record.requestHeaders),
        responseHeaders: record.responseHeaders ? redactCredentialHeaders(record.responseHeaders) : undefined,
        sizes: { ...record.sizes },
    };
}

function listRequests(records, options) {
    const limit = normalizeLimit(options.limit);
    let matched = records.filter(record => matchesRequest(record, options));
    if (limit !== undefined)
        matched = matched.slice(-limit);
    return matched.map(record => toPublicRecord(record));
}

function headerValue(headers, name) {
    if (!headers)
        return undefined;
    const wanted = name.toLowerCase();
    for (const key in headers) {
        if (key.toLowerCase() === wanted)
            return headers[key];
    }
    return undefined;
}

function headersToHar(headers) {
    const result = [];
    for (const name in headers)
        result.push({ name, value: headers[name] });
    return result;
}

function queryStringToHar(url) {
    try {
        return [...new URL(url).searchParams].map(([name, value]) => ({ name, value }));
    } catch {
        return [];
    }
}

/** One HAR 1.2 entry; `body` is embedded only under `"all"`, or `"text"` for a textual body. */
function buildHarEntry(record, body, policy, statusText) {
    const loaded = policy === "none" ? undefined : body;
    const content = {
        size: record.sizes.responseBody ?? loaded?.bytes ?? 0,
        mimeType: loaded?.contentType ?? headerValue(record.responseHeaders, "content-type") ?? "",
    };
    if (loaded && (policy === "all" || loaded.isText)) {
        if (typeof loaded.value === "string") {
            content.text = loaded.value;
        } else {
            content.text = loaded.value.base64;
            content.encoding = "base64";
        }
    }
    return {
        startedDateTime: new Date(record.ts).toISOString(),
        time: record.durationMs ?? 0,
        request: {
            method: record.method,
            url: record.url,
            httpVersion: "HTTP/1.1",
            headers: headersToHar(record.requestHeaders),
            queryString: queryStringToHar(record.url),
            cookies: [],
            headersSize: -1,
            bodySize: record.sizes.requestBody ?? -1,
        },
        response: {
            status: record.status ?? 0,
            statusText,
            httpVersion: "HTTP/1.1",
            headers: headersToHar(record.responseHeaders ?? {}),
            cookies: [],
            content,
            redirectURL: headerValue(record.responseHeaders, "location") ?? "",
            headersSize: -1,
            bodySize: record.sizes.responseBody ?? loaded?.bytes ?? -1,
        },
        cache: {},
        timings: { blocked: 0, dns: -1, connect: -1, send: 0, wait: record.durationMs ?? 0, receive: 0, ssl: -1 },
    };
}

function buildHarLog(entries) {
    return { log: { version: "1.2", creator: { name: "omp-browser", version: "1" }, pages: [], entries } };
}

// ─── The request log (network-log.ts, on a server that reports loads) ────

/** Header names lower-cased (values of names differing only in case are joined). */
function headerRecord(value) {
    const out = {};
    if (!value || typeof value !== "object")
        return out;
    for (const [key, raw] of Object.entries(value)) {
        const name = key.toLowerCase();
        out[name] = out[name] === undefined ? String(raw) : `${out[name]}, ${String(raw)}`;
    }
    return out;
}

/** An event's response headers, with its `mime` standing in for a missing Content-Type. */
function responseHeaderRecord(event, mime) {
    const headers = headerRecord(event.headers);
    if (mime && !headers["content-type"])
        headers["content-type"] = mime;
    return headers;
}

/** Puppeteer resource types by the request's `Sec-Fetch-Dest`. */
const TYPE_BY_FETCH_DEST = {
    document: "document",
    iframe: "subdocument",
    frame: "subdocument",
    style: "stylesheet",
    script: "script",
    image: "image",
    font: "font",
    audio: "media",
    video: "media",
    track: "texttrack",
    manifest: "manifest",
    empty: "fetch",
};

/**
 * The Puppeteer resource type of a load the engine reported, which it does not name: the main document is known,
 * the rest is read off `Sec-Fetch-Dest`, else the response's MIME type. WebKit sends `Sec-Fetch-Dest` to potentially
 * trustworthy origins only; to others it marks a frame's document request `Upgrade-Insecure-Requests`, so only such a
 * request is a `subdocument` and any other HTML answer is `fetch` (which also stands for XHR).
 */
function nativeResourceType(main, requestHeaders, mime) {
    if (main)
        return "document";
    const byDest = Object.hasOwn(TYPE_BY_FETCH_DEST, requestHeaders["sec-fetch-dest"] ?? "") ? TYPE_BY_FETCH_DEST[requestHeaders["sec-fetch-dest"]] : undefined;
    if (byDest)
        return byDest;
    if (requestHeaders["upgrade-insecure-requests"] === "1")
        return "subdocument";
    const type = mime?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    if (type === "text/html" || type === "application/xhtml+xml")
        return "fetch";
    if (type === "text/css")
        return "stylesheet";
    if (type.endsWith("javascript") || type.endsWith("ecmascript"))
        return "script";
    if (type.startsWith("image/"))
        return "image";
    if (type.startsWith("font/") || type.includes("font-"))
        return "font";
    if (type.startsWith("audio/") || type.startsWith("video/"))
        return "media";
    if (type === "application/json" || type.endsWith("+json"))
        return "fetch";
    return "other";
}

function num(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function str(value, fallback) {
    return typeof value === "string" ? value : fallback;
}

function text(value) {
    return typeof value === "string" && value ? value : undefined;
}

/** Request log, routes and HAR recording of one tab. */
class NetworkLog {
    #records = [];
    #byPageId = new Map();
    #byNativeId = new Map();
    /** Capture-script `request` messages whose answer has not arrived, by page id. */
    #heldPageRequests = new Map();
    #routes = [];
    #nextSeq = 1;
    #settled = 0;
    #har = undefined;

    /** How many responses/failures arrived so far (a cursor for "responses after now"). */
    get settleCursor() {
        return this.#settled;
    }

    /** Record a capture-script network message; only a request the capture answered itself (`local`) enters the log. */
    ingestPageMessage(message) {
        const id = typeof message.id === "string" ? message.id : undefined;
        if (!id)
            return false;
        if (message.kind === "request") {
            this.#heldPageRequests.set(id, message);
            if (this.#heldPageRequests.size > HELD_PAGE_REQUESTS)
                this.#heldPageRequests.delete(this.#heldPageRequests.keys().next().value);
            return false;
        }
        const request = this.#heldPageRequests.get(id);
        this.#heldPageRequests.delete(id);
        if (!request || message.local !== true)
            return false;
        this.#recordPageMessage(request);
        this.#recordPageMessage(message);
        return true;
    }

    /** Record one engine network event. */
    ingestNative(event) {
        const id = num(event.id);
        if (id === undefined)
            return;
        const ts = num(event.ts) ?? Date.now();
        const main = event.main === true;
        const url = str(event.url, "");
        // The engine reports no request bodies: their sizes stay unknown.
        const pushNative = (method, requestHeaders) => this.#push({ nativeId: id, ts, method, url, resourceType: nativeResourceType(main, requestHeaders, undefined), requestHeaders, sizes: {} });
        // A load whose `request` event was lost to the host's event ring still gets a record.
        const entryFor = () => this.#byNativeId.get(id) ?? pushNative("GET", {});
        switch (event.type) {
        case "request": {
            const headers = headerRecord(event.headers);
            const method = typeof event.method === "string" ? event.method.toUpperCase() : "GET";
            const known = this.#byNativeId.get(id);
            if (known) {
                // The same load asking again: a redirect.
                known.url = url;
                known.method = method;
                known.requestHeaders = headers;
            } else {
                pushNative(method, headers);
            }
            return;
        }
        case "response": {
            const entry = entryFor();
            const mime = text(event.mime);
            entry.status = num(event.status) ?? 0;
            entry.ok = entry.status >= 200 && entry.status < 300;
            entry.responseHeaders = responseHeaderRecord(event, mime);
            if (url)
                entry.url = url;
            if (entry.resourceType === "other" || main)
                entry.resourceType = nativeResourceType(main, entry.requestHeaders, mime);
            entry.settledSeq ??= ++this.#settled;
            return;
        }
        case "requestFinished": {
            const entry = this.#byNativeId.get(id);
            if (!entry)
                return;
            // The declared Content-Length, which the engine gives as 0 for one that declared none (size unknown).
            const length = num(event.length);
            if (length !== undefined && (length > 0 || entry.responseHeaders?.["content-length"] !== undefined))
                entry.sizes.responseBody = length;
            if (num(event.ts) !== undefined)
                entry.durationMs = Math.max(0, ts - entry.ts);
            return;
        }
        case "requestFailed": {
            const entry = entryFor();
            entry.failureText = text(event.error) ?? "request failed";
            entry.settledSeq ??= ++this.#settled;
            return;
        }
        }
    }

    #recordPageMessage(message) {
        const id = typeof message.id === "string" ? message.id : undefined;
        const ts = num(message.ts) ?? Date.now();
        switch (message.kind) {
        case "request":
            if (!id)
                return;
            this.#push({
                pageId: id,
                frame: typeof message.frame === "string" ? message.frame : null,
                ts,
                method: str(message.method, "GET"),
                url: str(message.url, ""),
                resourceType: str(message.resourceType, "fetch"),
                requestHeaders: headerRecord(message.headers),
                sizes: { requestBody: num(message.bodySize) ?? 0 },
            });
            return;
        case "response": {
            const entry = id ? this.#byPageId.get(id) : undefined;
            if (!entry)
                return;
            entry.status = num(message.status);
            entry.ok = entry.status !== undefined && entry.status >= 200 && entry.status < 300;
            entry.statusText = str(message.statusText, "");
            entry.responseHeaders = headerRecord(message.headers);
            entry.durationMs = num(message.durationMs);
            entry.routed = message.routed === true;
            entry.settledSeq = ++this.#settled;
            entry.url = text(message.url) ?? entry.url;
            const length = Number(entry.responseHeaders["content-length"]);
            if (Number.isFinite(length) && length >= 0)
                entry.sizes.responseBody = length;
            return;
        }
        case "requestfailed": {
            const entry = id ? this.#byPageId.get(id) : undefined;
            const failureText = str(message.error, "request failed");
            if (entry) {
                entry.failureText = failureText;
                entry.durationMs = num(message.durationMs);
                entry.settledSeq = ++this.#settled;
                return;
            }
            this.#pushSettled(str(message.url, ""), str(message.resourceType, "other"), { failureText }, ts);
            return;
        }
        }
    }

    /** Record a navigation response without an engine load id. */
    ingestNavigationResponse(event) {
        const status = num(event.status) ?? 0;
        const responseHeaders = responseHeaderRecord(event, typeof event.mime === "string" ? event.mime : undefined);
        const ok = status >= 200 && status < 300;
        this.#pushSettled(str(event.url, ""), event.main === false ? "subdocument" : "document", { status, ok, responseHeaders });
    }

    /** Record a navigation the allowlist blocked. */
    ingestBlocked(url) {
        this.#pushSettled(url, "document", { failureText: "blocked by allowed_domains" });
    }

    #pushSettled(url, resourceType, fields, ts = Date.now()) {
        return this.#push({ ts, method: "GET", url, resourceType, requestHeaders: {}, sizes: { requestBody: 0 }, ...fields, settledSeq: ++this.#settled });
    }

    /** Records whose response (or failure) arrived after `settleCursor`, in arrival order. */
    settledAfter(settleCursor) {
        return this.#records.filter(record => record.settledSeq !== undefined && record.settledSeq > settleCursor).sort((left, right) => left.settledSeq - right.settledSeq);
    }

    requests(options = {}) {
        const result = listRequests(this.#records, options);
        if (options.clear)
            this.clear();
        return result;
    }

    async request(id, loadBody) {
        const key = typeof id === "number" ? `request-${id}` : String(id);
        const record = this.#records.find(candidate => candidate.id === key);
        if (!record)
            throw new ToolError(`Unknown browser request id ${JSON.stringify(id)}`);
        const detail = toPublicRecord(record);
        const body = await loadBody(record);
        if (body) {
            detail.body = body.value;
            detail.contentType = body.contentType;
            detail.bodyTruncated = body.truncated || undefined;
            if (record.sizes.responseBody === undefined)
                record.sizes.responseBody = body.bytes;
        }
        return detail;
    }

    clear() {
        this.#records.length = 0;
        this.#byPageId.clear();
        this.#byNativeId.clear();
    }

    harStart(content = "none") {
        assertHarStartable(content, this.#har !== undefined);
        this.#har = { content, startSeq: this.#nextSeq };
    }

    async harStop(loadBody) {
        const session = this.#har;
        if (!session)
            throw new ToolError("No HAR recording is active on this tab");
        this.#har = undefined;
        const entries = [];
        for (const record of this.#records) {
            if (record.seq < session.startSeq)
                continue;
            const body = session.content === "none" ? undefined : ((await loadBody(record)) ?? undefined);
            entries.push(buildHarEntry(record, body, session.content, record.statusText ?? record.failureText ?? ""));
        }
        return buildHarLog(entries);
    }

    route(pattern, options = {}) {
        validatePattern(pattern, "tab.route");
        const normalized = normalizeRouteOptions(options);
        const regex = typeof pattern === "string" ? lib.globToRegExp(pattern) : pattern;
        const types = normalized.resourceType === undefined ? undefined : [normalized.resourceType].flat();
        const unroutable = types?.filter(type => !Object.hasOwn(ROUTABLE_TYPES, type)) ?? [];
        if (unroutable.length > 0)
            throw new ToolError(`tab.route() is not supported on the ${PRODUCT} browser backend for resourceType ${unroutable.join(", ")}: only the page's fetch and xhr requests can be routed`);
        const rule = {
            source: regex.source,
            flags: regex.flags.replace(/[gy]/g, ""),
            ...(types ? { resourceTypes: types } : {}),
            ...(normalized.abort ? { abort: true } : {}),
            ...(normalized.delay ? { delay: normalized.delay } : {}),
            ...(routeFulfills(normalized) ? { fulfill: routeResponse(normalized) } : {}),
        };
        this.#routes.push({ pattern, rule, options: normalized });
    }

    unroute(pattern) {
        if (pattern === undefined) {
            this.#routes.length = 0;
            return;
        }
        validatePattern(pattern, "tab.unroute");
        for (let index = this.#routes.length - 1; index >= 0; index--) {
            if (samePattern(this.#routes[index].pattern, pattern))
                this.#routes.splice(index, 1);
        }
    }

    routes() {
        return this.#routes.map(describeRoute);
    }

    /** Routes as the capture script applies them. */
    rules() {
        return this.#routes.map(route => route.rule);
    }

    #push(entry) {
        const seq = this.#nextSeq++;
        const record = { ...entry, id: `request-${seq}`, seq };
        this.#records.push(record);
        if (record.pageId)
            this.#byPageId.set(record.pageId, record);
        if (record.nativeId !== undefined)
            this.#byNativeId.set(record.nativeId, record);
        while (this.#records.length > REQUEST_LOG_LIMIT) {
            const removed = this.#records.shift();
            if (removed?.pageId)
                this.#byPageId.delete(removed.pageId);
            if (removed?.nativeId !== undefined)
                this.#byNativeId.delete(removed.nativeId);
        }
        return record;
    }
}

// ─── Responses (TernResponse) ────────────────────────────────────────────

/** UTF-8 text of `bytes`, malformed sequences as U+FFFD (JavaScriptCore alone has no `TextDecoder`). */
function utf8Decode(bytes) {
    let out = "";
    let index = 0;
    while (index < bytes.length) {
        const lead = bytes[index];
        if (lead < 0x80) {
            out += String.fromCharCode(lead);
            index++;
            continue;
        }
        let need;
        let code;
        let min;
        if (lead >= 0xc2 && lead < 0xe0) {
            need = 1;
            code = lead & 0x1f;
            min = 0x80;
        } else if (lead >= 0xe0 && lead < 0xf0) {
            need = 2;
            code = lead & 0x0f;
            min = 0x800;
        } else if (lead >= 0xf0 && lead < 0xf5) {
            need = 3;
            code = lead & 0x07;
            min = 0x10000;
        } else {
            out += "\uFFFD";
            index++;
            continue;
        }
        let read = 1;
        for (; read <= need; read++) {
            const next = bytes[index + read];
            if (next === undefined || (next & 0xc0) !== 0x80)
                break;
            code = (code << 6) | (next & 0x3f);
        }
        if (read <= need || code < min || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
            out += "\uFFFD";
            index += Math.max(1, read);
            continue;
        }
        out += String.fromCodePoint(code);
        index += read;
    }
    return out;
}

/** A response the tab saw: a routed fetch/XHR (body from the page) or a load the engine reported (no body). */
class NetworkResponse {
    #record;
    #tab;

    constructor(record, tab) {
        this.#record = record;
        this.#tab = tab;
    }

    url() { return this.#record.url; }
    status() { return this.#record.status ?? 0; }
    statusText() { return this.#record.statusText ?? ""; }
    ok() { return this.#record.ok === true; }
    headers() { return { ...this.#record.responseHeaders }; }

    request() {
        const record = this.#record;
        return { url: () => record.url, method: () => record.method, resourceType: () => record.resourceType };
    }

    async text() {
        const body = await this.#tab._loadBody(this.#record);
        if (!body)
            throw new ToolError(`The body of ${this.#record.url} is not available on the ${PRODUCT} backend (it observes requests in the engine and keeps no response bodies; read it in the page with tab.evaluate and fetch)`);
        return typeof body.value === "string" ? body.value : utf8Decode(lib.base64ToBytes(body.value.base64));
    }

    async json() {
        return JSON.parse(await this.text());
    }

    toString() { return `<response ${this.status()} ${this.url()}>`; }
    [lib.inspectCustom]() { return this.toString(); }
}

// ─── Tab helpers ─────────────────────────────────────────────────────────

/** A `message` event of the page-world capture, or undefined. */
function captureMessage(event) {
    if (event.world !== "page" || typeof event.body !== "string")
        return undefined;
    let message;
    try {
        message = JSON.parse(event.body);
    } catch {
        return undefined;
    }
    return lib.isRecord(message) && message.omp === "tern" ? message : undefined;
}

lib.tabOpenHooks.push(async (tab, opts) => {
    tab._network = new NetworkLog();
    tab._allowedDomains = opts.allowedDomains ?? [];
    tab._pageEmulation = {};
    tab._captureInDocument = false;
    tab._on("*", event => tab._ingestNetwork(event));
});

lib.extendTab({
    _ingestNetwork(event) {
        switch (event.type) {
        case "committed":
            // The new document runs the script list as it is now.
            this._captureInDocument = this._captureNeeded();
            return;
        case "response":
            if (typeof event.id === "number")
                this._network.ingestNative(event);
            else
                this._network.ingestNavigationResponse(event);
            return;
        case "request":
        case "requestFinished":
        case "requestFailed":
            this._network.ingestNative(event);
            return;
        case "blocked":
            if (typeof event.url === "string")
                this._network.ingestBlocked(event.url);
            return;
        case "message": {
            const message = captureMessage(event);
            if (!message)
                return;
            // The engine reports console messages itself; the capture's network reports are news only for the
            // requests it answered itself.
            if (message.kind === "request" || message.kind === "response") {
                this._network.ingestPageMessage(message);
            } else if (message.kind === "requestfailed" && this._network.ingestPageMessage(message)) {
                this._pushConsole({ seq: 0, ts: num(message.ts) ?? Date.now(), type: "requestfailed", level: "error", text: `${str(message.error, "request failed")}: ${str(message.url, "")}`, location: typeof message.url === "string" ? message.url : undefined });
            }
            return;
        }
        }
    },

    /** Whether the page-world capture must run: for a route, or an emulation it implements. */
    _captureNeeded() {
        const { geolocation, locale, offline } = this._pageEmulation;
        return this._network.rules().length > 0 || geolocation !== undefined || locale !== undefined || offline === true;
    },

    /**
     * Re-apply the capture configuration: future documents (the capture first among their scripts) and every frame
     * of the current one. A document that never had the capture is left without it when none is needed, and one
     * that has it keeps it (the page's wrapped built-ins cannot be unwrapped) with the new configuration until the
     * next navigation.
     */
    async _applyCapture() {
        const needed = this._captureNeeded();
        const config = { routes: this._network.rules(), emulation: this._pageEmulation };
        if (!needed) {
            this._setScript(CAPTURE_SCRIPT_KEY, null);
        } else {
            const script = { source: `(${CAPTURE_INSTALLER})(${JSON.stringify(config)});`, world: "page", frames: "all", at: "start" };
            this._scripts = new Map([[CAPTURE_SCRIPT_KEY, script], ...[...this._scripts].filter(([key]) => key !== CAPTURE_SCRIPT_KEY)]);
        }
        await this._syncScripts();
        if (needed)
            this._captureInDocument = true;
        if (!this._captureInDocument)
            return;
        const installer = needed ? CAPTURE_INSTALLER : CAPTURE_UPDATER;
        const children = await this._kit("frames", []).catch(() => []);
        for (const frame of [null, ...children.map(child => child.path)])
            await this._eval(installer, [config], { world: "page", frame }).catch(() => {});
    },

    /** A captured response body from the frame that made the request (null when the page no longer has it). */
    async _loadBody(entry) {
        if (!entry.pageId)
            return null;
        const body = await this._eval(CAPTURE_BODY, [entry.pageId], { world: "page", frame: entry.frame ?? null }).catch(error => {
            if (lib.cancelToken().aborted)
                throw error;
            return null;
        });
        if (!lib.isRecord(body) || typeof body.contentType !== "string")
            return null;
        const value = typeof body.value === "string" ? body.value : lib.isRecord(body.value) && typeof body.value.base64 === "string" ? { base64: body.value.base64 } : null;
        if (value === null)
            return null;
        return { value, contentType: body.contentType, truncated: body.truncated === true, bytes: num(body.bytes) ?? 0, isText: body.isText === true };
    },

    /** Register a persistent fetch/XHR route. */
    async route(pattern, options = {}) {
        this._network.route(pattern, options);
        await this._applyCapture();
    },

    /** Remove matching routes, or all. */
    async unroute(pattern) {
        this._network.unroute(pattern);
        await this._applyCapture();
    },

    async routes() {
        return this._network.routes();
    },

    async requests(options = {}) {
        await this._pull();
        return this._network.requests(options);
    },

    async request(id) {
        await this._pull();
        return await this._network.request(id, entry => this._loadBody(entry));
    },

    async clearRequests() {
        await this._pull();
        this._network.clear();
    },

    async harStart(options = {}) {
        await this._pull();
        this._network.harStart(options.content ?? "none");
    },

    /** Stop the HAR recording and write it (`path`, cwd-relative; a temporary file without one); resolves its path. */
    async harStop(options = {}) {
        await this._pull();
        const har = await this._network.harStop(entry => this._loadBody(entry));
        const destination = options.path ? lib.resolvePath(options.path) : lib.joinPath(host.tempDir(), `abkit-browser-${lib.randomId().slice(0, 16)}.har`);
        host.writeFile(destination, `${JSON.stringify(har, null, 2)}\n`);
        return destination;
    },

    async allowedDomains() {
        return [...this._allowedDomains];
    },

    /** Wait for a matching response (or a test of it) arriving after now. */
    async waitForResponse(pattern, opts) {
        await this._pull();
        // Responses arriving from now on, in arrival order (requests already in flight included).
        let cursor = this._network.settleCursor;
        let test;
        if (typeof pattern === "function") {
            test = pattern;
        } else {
            const matches = lib.urlMatcher(pattern);
            test = response => matches(response.url());
        }
        return await this._poll("tab.waitForResponse()", this._waitTimeout(opts?.timeout), async () => {
            for (const record of this._network.settledAfter(cursor)) {
                cursor = record.settledSeq ?? cursor;
                if (record.status === undefined)
                    continue;
                const response = new NetworkResponse(record, this);
                if (await test(response))
                    return response;
            }
            return undefined;
        }, { pull: true });
    },

    /** Navigation timing of the current document. */
    async metrics() {
        const value = await this._eval(`function () {
            const nav = performance.getEntriesByType("navigation")[0];
            const round = value => Math.round((Number(value) || 0) * 100) / 100;
            return {
                domContentLoaded: round(nav && nav.domContentLoadedEventEnd),
                load: round(nav && nav.loadEventEnd),
                Nodes: document.getElementsByTagName("*").length,
                Timestamp: round(performance.now()),
            };
        }`, [], { world: "isolated", frame: null });
        if (!lib.isRecord(value))
            throw new ToolError("tab.metrics() could not read navigation timing");
        const result = {};
        for (const key in value)
            result[key] = num(value[key]) ?? 0;
        return { ...result, domContentLoaded: result.domContentLoaded ?? 0, load: result.load ?? 0 };
    },
});
})();
