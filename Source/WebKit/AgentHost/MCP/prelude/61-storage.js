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

// Cookies, Web Storage and saved browser state, ported from omp's TernTab (tools/browser/tern/tern-tab.ts, cookies
// and storage) with tools/browser/storage-state.ts: cookie input parsing, the page functions and the state file.

(function () {
"use strict";

const host = globalThis.__abhost;
const lib = host.lib;
const { ToolError } = lib;

const COOKIE_PARSE_ERROR = "tab.setCookies() received malformed cookie input";
const STORAGE_STATE_ERROR = "tab.loadState() received an invalid browser state file";
const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const COOKIE_SHAPES =
    "Pass cookie objects ({ name, value, domain?, path?, url?, expires?, httpOnly?, secure?, sameSite? }), an array of them as tab.cookies() returns, a Cookie header, a cURL dump, or a JSON array string.";
const SAME_SITE = ["Strict", "Lax", "None"];

/** Each cookie field's check, in the order a malformed object names the bad ones. */
const COOKIE_FIELDS = {
    name: value => typeof value === "string" && COOKIE_NAME_RE.test(value),
    value: value => typeof value === "string",
    domain: value => value === undefined || typeof value === "string",
    path: value => value === undefined || typeof value === "string",
    url: value => value === undefined || typeof value === "string",
    httpOnly: value => value === undefined || typeof value === "boolean",
    secure: value => value === undefined || typeof value === "boolean",
    expires: value => value === undefined || (typeof value === "number" && !Number.isNaN(value)),
    sameSite: value => value === undefined || SAME_SITE.includes(value),
};

/** A Tern cookie as the tab API reports it (`expires` -1: a session cookie). */
function cookieFromHost(value) {
    if (!lib.isRecord(value) || typeof value.name !== "string" || typeof value.value !== "string")
        return null;
    return {
        name: value.name,
        value: value.value,
        domain: typeof value.domain === "string" ? value.domain : "",
        path: typeof value.path === "string" ? value.path : "/",
        expires: typeof value.expires === "number" && Number.isFinite(value.expires) ? value.expires : -1,
        httpOnly: value.httpOnly === true,
        secure: value.secure === true,
        sameSite: value.sameSite === "Strict" || value.sameSite === "None" ? value.sameSite : "Lax",
    };
}

/** Whether a cookie applies to `url` (domain, path and scheme). */
function cookieMatchesUrl(cookie, url) {
    const hostname = url.hostname.toLowerCase();
    const domain = cookie.domain.toLowerCase().replace(/^\./, "");
    const domainMatch = cookie.domain.startsWith(".") ? hostname === domain || hostname.endsWith(`.${domain}`) : hostname === domain;
    if (!domainMatch)
        return false;
    if (cookie.secure && url.protocol !== "https:")
        return false;
    const cookiePath = cookie.path || "/";
    return url.pathname === cookiePath || url.pathname.startsWith(cookiePath.endsWith("/") ? cookiePath : `${cookiePath}/`);
}

function isScope(value) {
    if (!lib.isRecord(value) || "name" in value || "value" in value)
        return false;
    return Object.keys(value).every(key => key === "domain" || key === "url");
}

/** One cookie object: its known fields without absent ones; `index` names it in the error, which never echoes values. */
function parseCookieObject(value, index) {
    if (value === null || (typeof value !== "object" && typeof value !== "function"))
        throw new ToolError(`${COOKIE_PARSE_ERROR}: item ${index} is not a cookie object. ${COOKIE_SHAPES}`);
    const bad = Object.keys(COOKIE_FIELDS).filter(field => !COOKIE_FIELDS[field](value[field]));
    if (bad.length > 0)
        throw new ToolError(`${COOKIE_PARSE_ERROR}: item ${index} has an invalid or missing ${bad.join(", ")}. ${COOKIE_SHAPES}`);
    const cookie = {};
    for (const key of Object.keys(value)) {
        if (Object.hasOwn(COOKIE_FIELDS, key) && value[key] !== undefined)
            cookie[key] = value[key];
    }
    return cookie;
}

function parseCookieHeader(header) {
    const cookies = [];
    for (const part of header.split(";")) {
        const separator = part.indexOf("=");
        if (separator <= 0)
            throw new ToolError(COOKIE_PARSE_ERROR);
        const name = part.slice(0, separator).trim();
        const value = part.slice(separator + 1).trim();
        if (!COOKIE_NAME_RE.test(name))
            throw new ToolError(COOKIE_PARSE_ERROR);
        cookies.push({ name, value });
    }
    return cookies;
}

function extractCurlCookieHeaders(source) {
    const headers = [];
    const pattern = /(?:^|\s)(?:-H|--header)\s+(?:'([^']*)'|"([^"]*)"|([^\s]+))/gi;
    for (const match of source.matchAll(pattern)) {
        const header = match[1] ?? match[2] ?? match[3] ?? "";
        const separator = header.indexOf(":");
        if (separator < 0 || header.slice(0, separator).trim().toLowerCase() !== "cookie")
            continue;
        headers.push(header.slice(separator + 1).trim());
    }
    return headers;
}

function parseCookieString(source) {
    const trimmed = source.trim();
    if (!trimmed)
        throw new ToolError(COOKIE_PARSE_ERROR);
    if (trimmed.startsWith("[")) {
        let parsed;
        try {
            parsed = JSON.parse(trimmed);
        } catch {
            throw new ToolError(COOKIE_PARSE_ERROR);
        }
        if (!Array.isArray(parsed) || parsed.length === 0)
            throw new ToolError(COOKIE_PARSE_ERROR);
        return parsed.map((cookie, index) => parseCookieObject(cookie, index));
    }
    const curlHeaders = extractCurlCookieHeaders(trimmed);
    if (curlHeaders.length > 0)
        return curlHeaders.flatMap(parseCookieHeader);
    return parseCookieHeader(trimmed.replace(/^cookie\s*:\s*/i, ""));
}

/** `tab.setCookies()` arguments (objects, Cookie headers, cURL dumps, JSON arrays, a trailing scope) as cookies. */
function normalizeCookieArguments(args) {
    // `tab.cookies()` returns an array, so `setCookies(await other.cookies())` passes every cookie as one argument.
    const items = args.flat();
    const scope = isScope(items.at(-1)) ? items.pop() : undefined;
    if (items.length === 0) {
        // Usually `setCookies(await other.cookies())` where the other tab had none for its page.
        throw new ToolError(
            "tab.setCookies() received no cookies (an empty list: a tab.cookies() read returns only the cookies for its page's URL, or for the urls passed to it). " +
                COOKIE_SHAPES,
        );
    }
    const parsed = items.flatMap((item, index) => (typeof item === "string" ? parseCookieString(item) : [parseCookieObject(item, index)]));
    return parsed.map(cookie => ({ ...scope, ...cookie }));
}

/** A Web Storage value as stored: strings verbatim, anything else JSON. */
function storageValue(value) {
    if (typeof value === "string")
        return value;
    let serialized;
    try {
        serialized = JSON.stringify(value);
    } catch {}
    if (serialized === undefined)
        throw new ToolError("tab.setStorage() could not serialize a supplied value");
    return serialized;
}

/** The key/value pairs of a `tab.setStorage()` entries object. */
function storageEntries(value) {
    if (!lib.isRecord(value))
        throw new ToolError("tab.setStorage() expects a key/value object");
    const entries = [];
    for (const key in value) {
        if (Object.hasOwn(value, key))
            entries.push([key, storageValue(value[key])]);
    }
    return entries;
}

function assertStorageKind(kind) {
    if (kind !== "local" && kind !== "session") {
        throw new ToolError(
            `Storage kind must be "local" or "session"; got ${kind === undefined ? "none" : JSON.stringify(kind)}. Pass it first: tab.storage("local"), tab.setStorage("session", key, value), tab.clearStorage("local").`,
        );
    }
}

// ─── Page functions (sent as source; run in the page world) ─────────────

/** The current origin's Web Storage, or null for an opaque origin. */
function readOriginStorageInPage() {
    if (globalThis.location.origin === "null")
        return null;
    const entries = store => {
        const result = [];
        for (let index = 0; index < store.length; index++) {
            const name = store.key(index);
            if (name !== null)
                result.push({ name, value: store.getItem(name) ?? "" });
        }
        return result;
    };
    return { origin: globalThis.location.origin, localStorage: entries(globalThis.localStorage), sessionStorage: entries(globalThis.sessionStorage) };
}

/** Replace the current origin's Web Storage with `state`. */
function restoreOriginStorageInPage(state) {
    globalThis.localStorage.clear();
    for (const entry of state.localStorage)
        globalThis.localStorage.setItem(entry.name, entry.value);
    globalThis.sessionStorage.clear();
    for (const entry of state.sessionStorage ?? [])
        globalThis.sessionStorage.setItem(entry.name, entry.value);
}

/** Every pair of one storage area, or one key's value. */
function readStorageInPage(area, key) {
    const store = area === "local" ? globalThis.localStorage : globalThis.sessionStorage;
    if (key != null)
        return store.getItem(String(key));
    const result = {};
    for (let index = 0; index < store.length; index++) {
        const name = store.key(index);
        if (name !== null)
            result[name] = store.getItem(name) ?? "";
    }
    return result;
}

/** Store `pairs` in one storage area. */
function writeStorageInPage(area, pairs) {
    const store = area === "local" ? globalThis.localStorage : globalThis.sessionStorage;
    for (const [key, entry] of pairs)
        store.setItem(key, entry);
}

/** Clear one storage area. */
function clearStorageInPage(area) {
    (area === "local" ? globalThis.localStorage : globalThis.sessionStorage).clear();
}

// ─── State files ─────────────────────────────────────────────────────────

/** Where `tab.saveState()` writes: the requested path, else `~/.omp/browser-state/<tab>.json`. */
function storageStatePath(tabName, requestedPath) {
    const safeName = tabName.replace(/[^A-Za-z0-9._-]/g, "_");
    const fileName = safeName === "." || safeName === ".." ? "_" : safeName || "main";
    return requestedPath ? lib.resolvePath(requestedPath) : lib.resolvePath(`~/.omp/browser-state/${fileName}.json`);
}

function parseStorageEntries(value) {
    if (!Array.isArray(value))
        throw new ToolError(STORAGE_STATE_ERROR);
    return value.map(entry => {
        if (!lib.isRecord(entry) || typeof entry.name !== "string" || typeof entry.value !== "string")
            throw new ToolError(STORAGE_STATE_ERROR);
        return { name: entry.name, value: entry.value };
    });
}

function parseStorageState(value) {
    if (!lib.isRecord(value) || !Array.isArray(value.cookies) || !Array.isArray(value.origins))
        throw new ToolError(STORAGE_STATE_ERROR);
    const cookies = value.cookies.map((cookie, index) => {
        const parsed = parseCookieObject(cookie, index);
        if (!parsed.domain || !parsed.path || parsed.expires === undefined)
            throw new ToolError(STORAGE_STATE_ERROR);
        return { ...parsed, httpOnly: parsed.httpOnly ?? false, secure: parsed.secure ?? false, sameSite: parsed.sameSite ?? "Lax" };
    });
    const origins = value.origins.map(entry => {
        if (!lib.isRecord(entry) || typeof entry.origin !== "string")
            throw new ToolError(STORAGE_STATE_ERROR);
        let origin;
        try {
            origin = new URL(entry.origin).origin;
        } catch {
            throw new ToolError(STORAGE_STATE_ERROR);
        }
        if (origin !== entry.origin)
            throw new ToolError(STORAGE_STATE_ERROR);
        return {
            origin: entry.origin,
            localStorage: parseStorageEntries(entry.localStorage),
            ...(entry.sessionStorage === undefined ? {} : { sessionStorage: parseStorageEntries(entry.sessionStorage) }),
        };
    });
    return { cookies, origins };
}

function readStorageStateFile(requestedPath) {
    if (typeof requestedPath !== "string" || requestedPath.length === 0)
        throw new ToolError(STORAGE_STATE_ERROR);
    try {
        return parseStorageState(JSON.parse(host.readFile(lib.resolvePath(requestedPath))));
    } catch (error) {
        if (error instanceof ToolError)
            throw error;
        throw new ToolError(STORAGE_STATE_ERROR);
    }
}

lib.extendTab({
    /** Every cookie of the block's store. */
    async _allCookies() {
        const answer = await this._op("cookies");
        if (!lib.isRecord(answer) || !Array.isArray(answer.cookies))
            return [];
        return answer.cookies.map(cookieFromHost).filter(cookie => cookie !== null);
    },

    /** Cookies visible to the current page (or `urls`). */
    async cookies(options = {}) {
        if (!Array.isArray(options.urls) && options.urls !== undefined)
            throw new ToolError("tab.cookies() expects urls to be an array");
        const urls = [];
        for (const raw of options.urls?.length ? options.urls : [this._state.url]) {
            try {
                urls.push(new URL(raw));
            } catch {
                throw new ToolError(`tab.cookies() received an invalid URL ${JSON.stringify(raw)}`);
            }
        }
        return (await this._allCookies()).filter(cookie => urls.some(url => cookieMatchesUrl(cookie, url)));
    },

    /** Store cookies (objects, Cookie headers, cURL dumps, JSON arrays). */
    async setCookies(...args) {
        for (const cookie of normalizeCookieArguments(args)) {
            let domain = cookie.domain;
            let cookiePath = cookie.path;
            let secure = cookie.secure;
            const base = cookie.url ?? (domain ? undefined : this._state.url);
            if (base) {
                let parsed;
                try {
                    parsed = new URL(base);
                } catch {
                    throw new ToolError(`tab.setCookies() needs a domain or url for cookie ${JSON.stringify(cookie.name)}`);
                }
                domain ??= parsed.hostname;
                cookiePath ??= "/";
                secure ??= parsed.protocol === "https:";
            }
            if (!domain)
                throw new ToolError(`tab.setCookies() needs a domain or url for cookie ${JSON.stringify(cookie.name)}`);
            await this._op("setCookie", {
                cookie: {
                    name: cookie.name,
                    value: cookie.value,
                    domain,
                    path: cookiePath ?? "/",
                    expires: cookie.expires === undefined || cookie.expires < 0 ? null : cookie.expires,
                    httpOnly: cookie.httpOnly ?? false,
                    secure: secure ?? false,
                    sameSite: cookie.sameSite ?? null,
                },
            });
        }
    },

    /** Delete the current page's cookies (or only `names`). */
    async clearCookies(options = {}) {
        if (!Array.isArray(options.names) && options.names !== undefined)
            throw new ToolError("tab.clearCookies() expects names to be an array");
        const wanted = options.names ? new Set(options.names) : undefined;
        for (const cookie of await this.cookies()) {
            if (wanted && !wanted.has(cookie.name))
                continue;
            await this._op("deleteCookie", { name: cookie.name, domain: cookie.domain, path: cookie.path });
        }
    },

    /** One Web Storage area of the current origin, or one key. */
    async storage(kind, options = {}) {
        assertStorageKind(kind);
        if (options.key !== undefined && typeof options.key !== "string")
            throw new ToolError("tab.storage() expects key to be a string");
        const value = await this._evalUser("tab.storage()", readStorageInPage, [kind, options.key]);
        return typeof value === "string" || lib.isRecord(value) ? value : null;
    },

    /** Set one key or several. */
    async setStorage(kind, keyOrEntries, value) {
        assertStorageKind(kind);
        const entries = typeof keyOrEntries === "string" ? [[keyOrEntries, storageValue(value)]] : storageEntries(keyOrEntries);
        await this._evalUser("tab.setStorage()", writeStorageInPage, [kind, entries]);
    },

    /** Clear one Web Storage area. */
    async clearStorage(kind) {
        assertStorageKind(kind);
        await this._evalUser("tab.clearStorage()", clearStorageInPage, [kind]);
    },

    /** Save every cookie of the block's store plus the current origin's storage; resolves the file's path. */
    async saveState(requestedPath) {
        const destination = storageStatePath(this.name, requestedPath);
        const [cookies, origin] = await Promise.all([this._allCookies(), this._evalUser("tab.saveState()", readOriginStorageInPage, [])]);
        const origins = lib.isRecord(origin) ? [origin] : [];
        host.writeFile(destination, `${JSON.stringify({ cookies, origins }, null, 2)}\n`);
        return destination;
    },

    /** Restore cookies and the current origin's storage; other origins are reported as skipped. */
    async loadState(requestedPath) {
        const state = readStorageStateFile(requestedPath);
        if (state.cookies.length > 0)
            await this.setCookies(...state.cookies);
        let currentOrigin = "null";
        try {
            currentOrigin = new URL(this._state.url).origin;
        } catch {}
        const loadedOrigins = [];
        const skippedOrigins = [];
        for (const origin of state.origins) {
            if (origin.origin === currentOrigin) {
                await this._evalUser("tab.loadState()", restoreOriginStorageInPage, [origin]);
                loadedOrigins.push(origin.origin);
            } else {
                skippedOrigins.push(origin.origin);
            }
        }
        return { loadedOrigins, skippedOrigins };
    },
});
})();
