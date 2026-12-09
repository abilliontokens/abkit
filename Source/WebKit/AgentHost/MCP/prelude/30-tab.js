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

// The tab: one ABHost block driven through the in-process protocol (`__abhost.op`), ported from omp's TernTab on
// its native-read path (tools/browser/tern/tern-tab.ts with dom.ts, keys.ts, selectors.ts, op-timeouts.ts,
// navigation.ts, select-options.ts, tab-arguments.ts). The engine reads the page (`dom` op: snapshot, resolve,
// query, wait) without any script in it; every action is trusted `input` at the point the engine resolved; the
// page kit (20-page-kit.js) runs in the isolated world only for what no read or input provides.
//
// ─── Internal contract for extension files ───────────────────────────────────────────────────────────────────
//
// A later prelude file adds tab helpers with `lib.extendTab({ name(...args) { … } })`: each becomes a method of
// `lib.Tab` and, unless its name starts with `_`, a method of every user-facing tab handle (`tab.name(...)`),
// replacing a helper of that name defined before it. A helper runs with `this` the internal Tab, inside the
// call wrapper (in-page dialog notices; held notices printed first). Its failures should be `lib.ToolError`s
// whose message names the helper (`tab.cookies() …`). What a helper may use:
//
//   tab.name, tab.block                     the tab's name and its ABHost block id
//   tab._state                              { url, title, viewport: {width, height, deviceScaleFactor} } as last known
//   await tab._refreshState()               reads `state` into `_state`; resolves the raw state
//   await tab._op(op, fields?, opts?)       one protocol op on the block (`opts.timeoutMs`); fails fast while a
//                                           confirm/prompt is held; host errors become ToolErrors whose `kind` is
//                                           the protocol error kind
//   await tab._eval(fnSource, args, opts?)  `eval` of a function source; `opts.world` "page" | "isolated" (default
//                                           "isolated"), `opts.frame` a frame path or null; resolves its JSON value
//   await tab._evalUser(label, fnOrString, args, frame)
//                                           user code in the page world (a string is an expression or statements);
//                                           a page exception throws `<label> threw a JavaScript exception: …`
//   await tab._kit(method, args, frame)     a page-kit method in the isolated world (installs the kit on demand)
//   await tab._dom(request)                 a native read (`snapshot`, `resolve`, `query`, `wait`)
//   tab._spec(selector)                     a parsed selector (CSS, aria/, text/, …, ids, refs)
//   await tab._query(spec, frame, extra)    `{nodes, total}` matching `spec` (extra: limit, include, visibleOnly)
//   await tab._first(spec, frame, include)  the first match or undefined
//   await tab._resolve(label, selector, action, opts?)
//                                           waits until the element is actionable for `action` (click, hover, type,
//                                           fill, check, focus, press, drag, upload, point) and resolves
//                                           `{ x, y, width, height, ref, node }` (`x`,`y`: the point to act on);
//                                           opts: frame, timeout (ms), waitUnobscured (ms), enabled
//   await tab._onKit(spec, frame, run)      runs `run(kitSpec, kitFrame)` with a selector the kit can resolve, marking
//                                           an engine-only element (ref, observe id) for it first
//   await tab._input(steps)                 trusted input steps (`mouse`, `wheel`, `key`, `text`)
//   await tab._pull()                       reads the events the host has now into the tab's state
//   tab._on(type, listener) → unsubscribe   every event of `type` ("*" for all) as it is read, in order
//   tab._setScript(key, script | null)      a document-start script (`{ source, world, frames, at }`) kept under
//                                           `key`; `await tab._syncScripts()` sends the list (future documents)
//   tab._notice(text)                       a line in the cell's output now, or with the tab's next call
//   tab._timeouts()                         `{ budgetBound, quickOpMs, actionOpMs }` for the running cell
//   tab._waitTimeout(explicit)              a `waitFor*` timeout in ms from the user's `{ timeout }`
//   await tab._poll(label, timeoutMs, check, { pull, timeoutNote })
//                                           polls `check` until it yields a value other than undefined
//   tab._unsupported(name, reason)          the ToolError of a helper this engine cannot provide
//   tab._cancel()                           the running cell's cancellation token (`lib.Cancel`)
//
// Elsewhere in `lib`: `ToolError`, `sleep`, `untilCancelled`, `cellMs`, `print`/`printLine`/`image`, `inspect`,
// `bytesToBase64`/`base64ToBytes`, `parseSelector`, `urlMatcher`, `ElementHandle`, `tabs` (name → Tab) and the
// page sources of 20-page-kit.js. Native helpers are `globalThis.__abhost` (readFile, writeFile, stat, spawn, …).

(function () {
"use strict";

const host = globalThis.__abhost;
const lib = host.lib;
const { ToolError } = lib;

const PRODUCT = "WebKit";
const BLANK_URL = "about:blank";
const EVENT_LOG_LIMIT = 4_000;
const CONSOLE_LIMIT = 500;
const NAVIGATION_IDLE_MS = 500;
/** Rendering updates an element's rect must hold still for before an action aims at it. */
const RESOLVE_STABLE_UPDATES = 2;
/** How long one `resolve` waits for a stable rect before asking again. */
const RESOLVE_SETTLE_MS = 1_000;
/** Wheels one target may spend bringing its element into view. */
const SCROLL_WHEEL_LIMIT = 8;
/** How long past its own timeout a native `wait` may take to answer. */
const WAIT_REPLY_GRACE_MS = 5_000;
/** Matches `handlesFor` asks for (reads stop at 100 by default). */
const HANDLE_LIMIT = 10_000;
/** Observed elements that get a menu `path` at most. */
const OBSERVE_PATH_LIMIT = 100;
const MENU_SEPARATOR = " › ";
const COVER_BUTTONS = 'button, [role="button" i], input[type="button"], input[type="submit"]';
const QUICK_OP_TIMEOUT_MS = 20_000;
const ACTION_OP_TIMEOUT_MS = 8_000;
// For non-wait ops, let native cancellation own the deadline rather than a helper timer.
const CELL_CANCEL_GRACE_MS = 1_000;
// Leave time for the cell to catch and recover from a wait timing out (omp's op-timeouts.ts).
const CELL_BUDGET_SLACK_MS = 1_000;
/** A selector matching nothing for this long fails fast, unless the call gave an explicit timeout. */
const ZERO_MATCH_FAIL_FAST_MS = 2_000;
/** How often the page is looked at for in-page dialogs while a call runs. */
const DIALOG_LOOK_MS = 500;
/** How long a look may hold up the end of a call. */
const DIALOG_LOOK_WAIT_MS = 1_000;
/** A dialog shown again this soon after it was reported is the same appearance flickering, not a new one. */
const DIALOG_REPORT_AGAIN_MS = 5_000;
/** Longest edge of a screenshot shown to the model. */
const SCREENSHOT_MAX_EDGE = 2000;
const DEFAULT_VIEWPORT = { width: 1365, height: 768, deviceScaleFactor: 1.25 };

// Filter counts are print metadata, not fields of the structured observation.
lib.observationFilters = new WeakMap();

/**
 * Ops the page's script runs, which a held confirm or prompt stops until it is answered, and how one meets a dialog
 * that opens while it runs: `blocks` fails, `answers` (input: the click or key press opened it) ends as done.
 */
const PAGE_OP_DIALOG = { eval: "blocks", dom: "blocks", edit: "blocks", capture: "blocks", input: "answers" };

/** The `resolve` action checking what each tab action needs. */
const RESOLVE_ACTIONS = {
    click: "click",
    dblclick: "click",
    check: "click",
    upload: "click",
    hover: "hover",
    drag: "hover",
    type: "type",
    fill: "type",
    press: "none",
    focus: "none",
    point: "none",
};

/** Input types whose value `fill` sets through the kit: it is picked, not typed. */
const PICKED_INPUT_TYPES = { date: true, "datetime-local": true, month: true, week: true, time: true, color: true, range: true };
/** Tags whose form value reads as an empty string, not null, when the engine reports none. */
const FORM_VALUE_TAGS = { input: true, textarea: true, select: true };

// ─── Timeouts ────────────────────────────────────────────────────────────

/** Per-op deadlines for the running cell's budget (op-timeouts.ts). */
function opTimeouts() {
    const budgetBound = lib.cellMs() + (lib.cell ? CELL_CANCEL_GRACE_MS : 0);
    return { budgetBound, quickOpMs: Math.min(budgetBound, QUICK_OP_TIMEOUT_MS), actionOpMs: Math.min(budgetBound, ACTION_OP_TIMEOUT_MS) };
}

function waitBudgetBound() {
    return Math.max(1, lib.cellMs() - CELL_BUDGET_SLACK_MS);
}

/** A `waitFor*` timeout: an explicit positive one clamped to the wait budget, or the budget itself for none (or 0/Infinity). */
function waitTimeout(explicit) {
    const budgetBound = waitBudgetBound();
    if (explicit === undefined || explicit === 0 || explicit === Number.POSITIVE_INFINITY)
        return budgetBound;
    if (Number.isFinite(explicit) && explicit > 0)
        return Math.min(explicit, budgetBound);
    return Math.min(ACTION_OP_TIMEOUT_MS, budgetBound);
}

/** The deadline of a click that may wait `waitUnobscured` ms for a cover to clear. */
function clickTimeout(waitUnobscured) {
    const { actionOpMs } = opTimeouts();
    if (waitUnobscured === undefined)
        return actionOpMs;
    if (!Number.isFinite(waitUnobscured) || waitUnobscured < 0)
        throw new ToolError("waitUnobscured must be a non-negative number of milliseconds");
    return actionOpMs + waitUnobscured;
}

// ─── Selectors (selectors.ts, aria-snapshot.ts, query-handlers.ts) ───────

const PLAYWRIGHT_ONLY_SELECTOR_RE = /:has-text\(|:text\(|:text-is\(|:text-matches\(|:visible\b|:hidden\b|:nth-match\(|:near\(|:above\(|:below\(|:right-of\(|:left-of\(/;
const SELECTOR_ENGINE_PREFIXES = ["aria/", "text/", "xpath/", "pierce/", "label/", "placeholder/", "testid/", "alt/", "title/", "role/", "aria-ref=", "aria-ref/", "ariaref/", "p-"];
const LEGACY_SELECTOR_PREFIXES = ["p-aria/", "p-text/", "p-xpath/", "p-pierce/"];
const SEMANTIC_ENGINES = ["label", "placeholder", "testid", "alt", "title", "role"];
const PREFIXED_ENGINES = ["text", "xpath", "pierce", ...SEMANTIC_ENGINES];
const ARIA_REF_PREFIXES = ["aria-ref=", "aria-ref/", "ariaref/"];
const ARIA_ATTRIBUTE_RE = /\[\s*(?<attribute>\w+)\s*=\s*(?<quote>"|')(?<value>\\.|.*?(?=\k<quote>))\k<quote>\s*\]/g;

function describeNonString(selector) {
    if (selector === null || selector === undefined)
        return "no selector (null/undefined passed)";
    if (typeof selector === "number")
        return "a number (an observe() id goes through tab.id(n); to pause for milliseconds, await sleep(ms) in the cell or call wait(ms) inside tab.run)";
    if (typeof selector === "function")
        return "a function (to wait for a page condition, call page.waitForFunction(fn) inside tab.run, or use tab.waitForText/tab.waitForUrl)";
    if (typeof selector !== "object")
        return `a ${typeof selector}`;
    if ("then" in selector && typeof selector.then === "function")
        return "a Promise (missing await?)";
    const proto = Object.getPrototypeOf(selector);
    const plain = proto === Object.prototype || proto === null;
    return plain && !Object.values(selector).some(value => typeof value === "function")
        ? "an options object (the selector comes first; to wait for time or a condition, use wait(ms | predicate) inside tab.run)"
        : "an element handle";
}

function assertSelectorString(selector) {
    if (typeof selector === "string")
        return;
    throw new ToolError(`Browser selector must be a string; got ${describeNonString(selector)}. tab.click/type/fill/waitFor take string selectors only — call the element's own method instead (tab.id(n).click()) or pass a string like "aria-ref=eN".`);
}

function parseAriaRefSelector(selector) {
    assertSelectorString(selector);
    return /^(?:(?:aria-ref=|aria-ref\/|ariaref\/)\s*|@?)(e\d+)$/.exec(selector.trim())?.[1] ?? null;
}
lib.parseAriaRefSelector = parseAriaRefSelector;

function parseRoleSelector(selector) {
    const parsed = /^\s*([a-z][a-z0-9-]*)\s*(?:\[\s*name\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+))(?:\s+(exact))?\s*\])?\s*$/i.exec(selector);
    if (!parsed)
        throw new ToolError(`role/ selector ${JSON.stringify(selector)} is not one role with an optional [name="…"] or [name="…" exact] filter. role/ selectors do not chain; to act inside a section, pass the section's selector to observe({ selector }) or ariaSnapshot(selector) and use the id or ref it returns.`);
    const quoted = parsed[2] ?? parsed[3] ?? parsed[4];
    const flagInQuotes = quoted !== undefined && /\s+exact$/i.test(quoted);
    const name = flagInQuotes ? quoted.replace(/\s+exact$/i, "") : quoted;
    return {
        role: parsed[1].toLowerCase(),
        name: name === undefined ? undefined : name.replace(/\s+/g, " ").trim().toLowerCase(),
        exact: flagInQuotes || parsed[5] !== undefined,
    };
}

function parseAriaQuery(query) {
    if (query.length > 10_000)
        throw new ToolError(`Selector ${query} is too long`);
    const options = {};
    const defaultName = query.replace(ARIA_ATTRIBUTE_RE, (_match, attribute, _quote, value) => {
        if (attribute !== "name" && attribute !== "role")
            throw new ToolError(`Unknown aria attribute "${attribute}" in selector`);
        options[attribute] = value;
        return "";
    });
    if (defaultName && !options.name)
        options.name = defaultName;
    return { engine: "aria", ...options };
}

/** A browser-tool selector string as `{ engine, … }`; throws a ToolError on unsupported syntax. */
function parseSelector(selector) {
    assertSelectorString(selector);
    if (!SELECTOR_ENGINE_PREFIXES.some(prefix => selector.startsWith(prefix)) && PLAYWRIGHT_ONLY_SELECTOR_RE.test(selector))
        throw new ToolError(`Playwright-only selector ${JSON.stringify(selector)} is not supported by the browser tool. Use a puppeteer text selector ("text/Allow all"), an aria selector ("aria/Name"), CSS, or "xpath/...".`);
    if (/^p-[a-z]+\//.test(selector)) {
        if (!LEGACY_SELECTOR_PREFIXES.some(prefix => selector.startsWith(prefix)))
            throw new ToolError(`Unsupported selector prefix. Use CSS or puppeteer query handlers (aria/, text/, xpath/, pierce/). Got: ${selector}`);
        if (selector.startsWith("p-aria/")) {
            const rest = selector.slice("p-aria/".length);
            const nameMatch = rest.match(/\[\s*name\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\]]+))\s*\]/);
            const name = nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3];
            return parseSelector(`aria/${name ? name.trim() : rest}`);
        }
        return parseSelector(selector.slice("p-".length));
    }
    const ref = parseAriaRefSelector(selector);
    if (ref !== null)
        return { engine: "ariaRef", ref };
    if (ARIA_REF_PREFIXES.some(prefix => selector.trim().startsWith(prefix)))
        throw new ToolError(`Invalid ARIA ref selector ${JSON.stringify(selector)}; expected e.g. "aria-ref=e5".`);
    if (selector.startsWith("aria/"))
        return parseAriaQuery(selector.slice("aria/".length));
    for (const engine of PREFIXED_ENGINES) {
        if (selector.startsWith(`${engine}/`))
            return { engine, query: selector.slice(engine.length + 1) };
    }
    return { engine: "css", query: selector };
}
lib.parseSelector = parseSelector;

/** The `dom` query matching what a selector selects (dom.ts `domQueryFor`). */
function domQueryFor(spec) {
    switch (spec.engine) {
    case "css":
    case "pierce":
        return { by: "css", value: spec.query };
    case "text":
        return { by: "text", value: spec.query };
    case "xpath":
        return { by: "xpath", value: spec.query };
    case "aria":
        return {
            by: "role",
            ...(spec.role === undefined ? {} : { value: spec.role }),
            ...(spec.name === undefined ? {} : { name: spec.name.replace(/\s+/g, " ").trim(), exact: true }),
        };
    case "role": {
        const role = parseRoleSelector(spec.query);
        return { by: "role", value: role.role, ...(role.name === undefined ? {} : { name: role.name, ...(role.exact ? { exact: true } : {}) }) };
    }
    case "label":
        return { by: "label", value: spec.query.trim() };
    case "placeholder":
    case "alt":
    case "title":
        return { by: "attribute", attribute: spec.engine, value: spec.query.trim() };
    case "testid":
        return { by: "attribute", attribute: "data-testid", value: spec.query.trim(), exact: true };
    case "handle":
        return { by: "attribute", attribute: lib.HANDLE_ATTRIBUTE, value: spec.token };
    case "ref":
        return { by: "ref", value: spec.ref };
    }
    throw new ToolError(`Unsupported selector engine ${JSON.stringify(spec.engine)}`);
}

/** Selector text for helper labels. */
function describe(selector) {
    if (selector && typeof selector === "object") {
        if (selector.engine === "ref" || selector.engine === "handle")
            return "<element>";
        if (selector.engine === "id")
            return `id ${selector.id}`;
    }
    return JSON.stringify(selector);
}

// ─── URL patterns (network.ts, navigation.ts) ────────────────────────────

function globToRegExp(glob) {
    let source = "^";
    for (let index = 0; index < glob.length; index++) {
        const character = glob[index];
        if (character === "*") {
            if (glob[index + 1] === "*") {
                source += ".*";
                index++;
            } else {
                source += "[^/]*";
            }
        } else {
            source += /[\\^$.*+?()[\]{}|]/.test(character) ? `\\${character}` : character;
        }
    }
    return new RegExp(`${source}$`);
}
lib.globToRegExp = globToRegExp;

/** A URL pattern as waits read it: a `*` glob, a substring, or a RegExp. */
function urlPattern(pattern) {
    if (typeof pattern !== "string" || !pattern.includes("*"))
        return pattern;
    return globToRegExp(pattern.replace(/^\*(?!\*)/, "**").replace(/(?<!\*)\*$/, "**"));
}

/** A test of URLs against `pattern` as `urlPattern` reads it. */
lib.urlMatcher = pattern => {
    const resolved = urlPattern(pattern);
    if (typeof resolved === "string")
        return url => url.includes(resolved);
    return url => {
        resolved.lastIndex = 0;
        return resolved.test(url);
    };
};

function parseUrlPattern(pattern) {
    if (typeof pattern === "string" || pattern instanceof RegExp)
        return pattern;
    const given = pattern === null ? "null" : typeof pattern === "function" ? "a function" : typeof pattern;
    throw new ToolError(`tab.waitForUrl() takes a string the URL contains, a glob with * (**/path), or a RegExp it matches, not ${given}`);
}

/** Whether `requested` is the address `current` already shows. */
function sameAddress(requested, current) {
    if (requested === current)
        return true;
    const left = host.parseUrl(String(requested));
    const right = host.parseUrl(String(current));
    return !!left && !!right && left.href === right.href;
}
lib.sameAddress = sameAddress;

function normalizeAllowedDomains(domains) {
    if (!Array.isArray(domains))
        throw new ToolError("browser.open allowed_domains must be an array of host patterns");
    const normalized = [];
    for (const value of domains) {
        if (typeof value !== "string")
            throw new ToolError("browser.open allowed_domains must contain strings");
        const domain = value.trim().toLowerCase().replace(/\.$/, "");
        if (!domain || domain.includes("://") || domain.includes("/") || (domain.includes("*") && !domain.startsWith("*.")))
            throw new ToolError(`Invalid allowed_domains pattern ${JSON.stringify(value)}`);
        const suffix = domain.startsWith("*.") ? domain.slice(2) : domain;
        if (!suffix || suffix.includes("*"))
            throw new ToolError(`Invalid allowed_domains pattern ${JSON.stringify(value)}`);
        if (!normalized.includes(domain))
            normalized.push(domain);
    }
    return normalized;
}
lib.normalizeAllowedDomains = normalizeAllowedDomains;

// ─── Keys (keys.ts) ──────────────────────────────────────────────────────

const MODIFIERS = { Shift: "shift", ShiftLeft: "shift", ShiftRight: "shift", Control: "ctrl", ControlLeft: "ctrl", ControlRight: "ctrl", Alt: "alt", AltLeft: "alt", AltRight: "alt", Meta: "meta", MetaLeft: "meta", MetaRight: "meta" };
const NAMED_KEYS = {
    "\r": { key: "Enter", code: "Enter" },
    "\n": { key: "Enter", code: "Enter" },
    "\t": { key: "Tab", code: "Tab" },
    " ": { key: " ", code: "Space" },
    Space: { key: " ", code: "Space" },
    NumpadEnter: { key: "Enter", code: "NumpadEnter" },
    NumpadAdd: { key: "+", code: "NumpadAdd" },
    NumpadSubtract: { key: "-", code: "NumpadSubtract" },
    NumpadMultiply: { key: "*", code: "NumpadMultiply" },
    NumpadDivide: { key: "/", code: "NumpadDivide" },
    NumpadDecimal: { key: ".", code: "NumpadDecimal" },
};
const PASS_THROUGH_KEYS = /^(?:Enter|Tab|Backspace|Delete|Escape|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|Insert|CapsLock|ContextMenu|F(?:[1-9]|1\d|2[0-4]))$/;

/** One Puppeteer key name as `{ key, code?, modifier? }`. */
function resolveKey(name) {
    if (typeof name !== "string" || name.length === 0)
        throw new ToolError("Key name must be a non-empty string");
    const modifier = MODIFIERS[name];
    if (modifier) {
        const base = name.replace(/(?:Left|Right)$/, "");
        return { key: base, code: name === base ? `${base}Left` : name, modifier };
    }
    const named = NAMED_KEYS[name];
    if (named)
        return named;
    if (PASS_THROUGH_KEYS.test(name))
        return { key: name, code: name };
    const letter = /^Key([A-Z])$/.exec(name);
    if (letter)
        return { key: letter[1].toLowerCase(), code: name };
    const digit = /^(Digit|Numpad)(\d)$/.exec(name);
    if (digit)
        return { key: digit[2], code: name };
    if ([...name].length === 1) {
        const code = /^[a-z]$/i.test(name) ? `Key${name.toUpperCase()}` : /^\d$/.test(name) ? `Digit${name}` : undefined;
        return code ? { key: name, code } : { key: name };
    }
    throw new ToolError(`Unknown key ${JSON.stringify(name)} for this browser backend`);
}

function splitKeyCombo(combo) {
    if (combo.length <= 1 || !combo.includes("+"))
        return [combo];
    const parts = combo.split("+");
    if (parts.at(-1) === "") {
        parts.pop();
        parts[parts.length - 1] = "+";
    }
    return parts.filter(part => part.length > 0);
}

function keyStep(action, key, mods) {
    const value = mods.includes("shift") && /^[a-z]$/.test(key.key) ? key.key.toUpperCase() : key.key;
    return { type: "key", action, key: value, ...(key.code ? { code: key.code } : {}), mods: [...mods] };
}

/** Steps pressing `combo` (`Enter`, `a`, `Control+a`) with `held` modifiers already down. */
function pressSteps(combo, held) {
    const keys = splitKeyCombo(String(combo)).map(resolveKey);
    const mods = [...held];
    const steps = [];
    for (const key of keys) {
        steps.push(keyStep("down", key, mods));
        if (key.modifier && !mods.includes(key.modifier))
            mods.push(key.modifier);
    }
    for (let index = keys.length - 1; index >= 0; index--) {
        const key = keys[index];
        if (key.modifier) {
            const at = mods.indexOf(key.modifier);
            if (at >= 0 && !held.includes(key.modifier))
                mods.splice(at, 1);
        }
        steps.push(keyStep("up", key, mods));
    }
    return steps;
}

/** Steps typing `text` like a keyboard: printable ASCII and Enter/Tab as key presses, anything else as text. */
function typeSteps(text, held) {
    const steps = [];
    for (const character of text) {
        if (character === "\n" || character === "\r" || character === "\t" || /^[\x20-\x7e]$/.test(character))
            steps.push(...pressSteps(character, held));
        else
            steps.push({ type: "text", text: character });
    }
    return steps;
}

// ─── Arguments (tab-arguments.ts, select-options.ts, dialogs.ts) ─────────

function isPlainOptions(value) {
    if (value === null || typeof value !== "object")
        return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}
lib.isPlainOptions = isPlainOptions;

function pressArgs(key, options) {
    if (typeof options === "string")
        return { key: options, opts: { selector: key } };
    return { key, opts: options };
}

/** A plain object in a helper's optional-selector position is its options. */
function optionalSelectorArgs(selector, opts) {
    if (opts === undefined && isPlainOptions(selector))
        return { selector: undefined, opts: selector };
    return { selector: selector ?? undefined, opts };
}
lib.optionalSelectorArgs = optionalSelectorArgs;

function extractArgs(formatArg, optsArg) {
    const { selector, opts } = optionalSelectorArgs(formatArg, optsArg);
    const { format: optionsFormat, ...readable } = opts ?? {};
    const format = selector ?? optionsFormat ?? "markdown";
    if (format !== "markdown" && format !== "text") {
        const got = typeof format === "string" ? JSON.stringify(format) : typeof format;
        throw new ToolError(`tab.extract() format must be "markdown" or "text", got ${got}; selector, outline and filter are options: extract(format?, {selector?, outline?, filter?})`);
    }
    return { format, opts: readable };
}
lib.extractArgs = extractArgs;

const SCROLL_DELTA_KEYS = ["deltaX", "deltaY", "x", "y"];
const SCROLL_DIRECTIONS = { down: amount => [0, amount], up: amount => [0, -amount], right: amount => [amount, 0], left: amount => [-amount, 0] };

function scrollDeltas(label, deltaX, deltaY) {
    if (isPlainOptions(deltaX)) {
        if (!SCROLL_DELTA_KEYS.some(key => deltaX[key] !== undefined)) {
            const key = typeof deltaX.direction === "string" ? deltaX.direction.toLowerCase() : undefined;
            const direction = key !== undefined && Object.hasOwn(SCROLL_DIRECTIONS, key) ? SCROLL_DIRECTIONS[key] : undefined;
            let hint = "";
            if (direction && typeof deltaX.amount === "number" && Number.isFinite(deltaX.amount)) {
                const [dx, dy] = direction(deltaX.amount);
                hint = ` Did you mean ${label.replace(/\(\)$/, "")}(${dx}, ${dy})?`;
            }
            throw new ToolError(`${label} takes pixel deltas as numbers: (dx, dy) or ({x, y}); got ${JSON.stringify(deltaX)}.${hint}`);
        }
        return scrollDeltas(label, deltaX.deltaX ?? deltaX.x ?? 0, deltaX.deltaY ?? deltaX.y ?? 0);
    }
    const x = deltaX ?? 0;
    const y = deltaY ?? 0;
    if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y))
        throw new ToolError(`${label} takes pixel deltas as numbers: (dx, dy) or ({x, y}); got (${String(deltaX)}, ${String(deltaY)})`);
    return { deltaX: x, deltaY: y };
}

function scrollArgs(dxArg, dyArg, scrollOpts) {
    const objectForm = typeof dxArg === "object" && dxArg !== null;
    const { deltaX: dx, deltaY: dy } = scrollDeltas("tab.scroll()", dxArg, objectForm ? undefined : dyArg);
    return { dx, dy, opts: objectForm ? dyArg : scrollOpts };
}

function normalizeSelectOptions(values) {
    return values.map(value => {
        if (typeof value === "string")
            return { kind: "string", value };
        if (value === null || typeof value !== "object")
            return { kind: "string", value: String(value) };
        const keys = Object.keys(value);
        const key = keys.length === 1 ? keys[0] : undefined;
        if (key === "label" && typeof value.label === "string")
            return { kind: "label", value: value.label };
        if (key === "value" && typeof value.value === "string")
            return { kind: "value", value: value.value };
        if (key === "index" && Number.isInteger(value.index) && value.index >= 0)
            return { kind: "index", value: value.index };
        throw new ToolError("select() expects strings, {label: string}, {value: string}, or {index: non-negative integer}");
    });
}

function assertDialogPolicy(policy) {
    if (policy === "accept" || policy === "dismiss" || policy === null || policy === undefined)
        return;
    throw new ToolError(`tab.setDialogs() takes "accept", "dismiss" or null (back to the default); got ${JSON.stringify(policy)}`);
}

lib.resolveKey = resolveKey;
lib.keyStep = keyStep;
lib.pressSteps = pressSteps;
lib.typeSteps = typeSteps;
lib.scrollDeltas = scrollDeltas;
lib.scrollArgs = scrollArgs;
lib.assertDialogPolicy = assertDialogPolicy;

function dialogBlocksPageError(label, state, when) {
    const dialog = `${state.type ?? "JavaScript"}(${JSON.stringify(state.message?.slice(0, 80) ?? "")})`;
    return new ToolError(`${label}: a ${dialog} dialog ${when === "is open" ? "is open" : "opened while it ran"} and blocks the page until it is answered; call tab.handleDialog({ accept: true }) or tab.handleDialog({ accept: false }), or tab.setDialogs("accept" | "dismiss") to answer every dialog`);
}

// ─── Native reads (dom.ts) ───────────────────────────────────────────────

const CHECKABLE_ROLES = { checkbox: true, radio: true, switch: true, menuitemcheckbox: true, menuitemradio: true };
const NUMERIC_VALUE_ROLES = { slider: true, spinbutton: true, progressbar: true, meter: true };
const STRUCTURAL_ROLES = { generic: true, none: true, group: true };
const INTERACTIVE_ROLES = new Set(["button", "checkbox", "combobox", "link", "listbox", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "radio", "searchbox", "slider", "spinbutton", "switch", "tab", "textbox", "treeitem"]);
const PLAIN_STATES = ["required", "readonly", "multiselectable", "multiline", "modal", "focused", "invalid", "haspopup", "busy"];

function observationStates(node) {
    const has = new Set(node.states ?? []);
    const states = [];
    if (has.has("disabled"))
        states.push("disabled");
    if (has.has("mixed"))
        states.push("checked=mixed");
    else if (has.has("checked"))
        states.push("checked=true");
    else if (CHECKABLE_ROLES[node.role])
        states.push("checked=false");
    if (has.has("pressed"))
        states.push("pressed=true");
    if (has.has("selected"))
        states.push("selected=true");
    else if (node.role === "option")
        states.push("selected=false");
    if (has.has("expanded"))
        states.push("expanded=true");
    else if (has.has("collapsed"))
        states.push("expanded=false");
    for (const state of PLAIN_STATES) {
        if (has.has(state))
            states.push(state);
    }
    return states;
}

function isInteractive(node) {
    return INTERACTIVE_ROLES.has(node.role) || (node.states ?? []).some(state => state === "clickable" || state === "editable" || state === "focused");
}

/**
 * A snapshot as the tab API's observation, depth-first, ids from 1, text leaves skipped; `compact` drops unnamed
 * structural wrappers with nothing interactive in them. `refs`/`rects` say what each id stands for; `inMenu` the
 * ids inside a menu or menubar. Path enrichment also needs the tag of each element.
 */
function observationFrom(snapshot, compact, withPaths) {
    const collected = [];
    const visit = (node, underMenu) => {
        if (node.ref === undefined)
            return false;
        const item = { node, ref: node.ref, drop: false, underMenu };
        collected.push(item);
        const childrenUnderMenu = underMenu || node.role === "menu" || node.role === "menubar";
        let below = false;
        for (const child of node.children ?? [])
            below = visit(child, childrenUnderMenu) || below;
        const interactive = isInteractive(node);
        item.drop = compact && !node.name && !interactive && !below && STRUCTURAL_ROLES[node.role] === true;
        return interactive || below;
    };
    for (const node of snapshot.nodes)
        visit(node, false);
    const refs = new Map();
    const rects = new Map();
    const inMenu = new Set();
    const tags = withPaths ? [] : undefined;
    const elements = [];
    for (const { node, ref, drop, underMenu } of collected) {
        if (drop)
            continue;
        const id = elements.length + 1;
        refs.set(id, ref);
        rects.set(id, node.rect);
        tags?.push(node.tag);
        if (underMenu)
            inMenu.add(id);
        const entry = { id, role: node.role };
        if (node.name)
            entry.name = node.name;
        if (node.value !== undefined && node.value !== "") {
            const number = NUMERIC_VALUE_ROLES[node.role] ? Number(node.value) : Number.NaN;
            entry.value = Number.isFinite(number) ? number : node.value;
        }
        if (node.description)
            entry.description = node.description;
        if (node.keyshortcuts)
            entry.keyshortcuts = node.keyshortcuts;
        entry.states = observationStates(node);
        elements.push(entry);
    }
    return {
        observation: {
            url: snapshot.url,
            title: snapshot.title,
            viewport: { width: snapshot.viewport.width, height: snapshot.viewport.height, deviceScaleFactor: snapshot.viewport.scale },
            scroll: { ...snapshot.scroll },
            elements,
        },
        refs,
        rects,
        inMenu,
        tags,
    };
}

/** A node for failure messages: `div[role=dialog] "Cookie settings"`. */
function describeDomNode(node) {
    const tag = node.tag ?? node.role;
    const role = node.role !== tag && node.role !== "generic" ? `[role=${node.role}]` : "";
    return `${tag}${role}${node.name ? ` ${JSON.stringify(node.name)}` : ""}`;
}

/** The inner HTML of a node whose outer HTML is `outer`; empty for a void element. */
function innerHtmlOf(outer, tag) {
    let quoted = false;
    let open = -1;
    for (let index = 0; index < outer.length; index++) {
        const char = outer[index];
        if (char === "\"") {
            quoted = !quoted;
        } else if (char === ">" && !quoted) {
            open = index;
            break;
        }
    }
    if (open < 0)
        return "";
    const close = `</${tag}>`;
    const end = outer.length - close.length;
    if (end <= open || outer.slice(end).toLowerCase() !== close.toLowerCase())
        return "";
    return outer.slice(open + 1, end);
}

const SIMPLE_NAME = /^[A-Za-z_][\w-]*$/;
function cssStringContent(value) {
    let out = "";
    for (const char of value) {
        const code = char.charCodeAt(0);
        if (char === "\"" || char === "\\")
            out += `\\${char}`;
        else if (code < 0x20 || code === 0x7f)
            out += `\\${code.toString(16)} `;
        else
            out += char;
    }
    return out;
}

/** A CSS selector matching `node` by tag and attributes: the candidates the kit marks for an engine-named node. */
function domCandidateSelector(node) {
    let selector = node.tag && SIMPLE_NAME.test(node.tag) ? node.tag : "*";
    const attributes = node.attributes ?? {};
    for (const name in attributes) {
        const value = attributes[name];
        if (name === lib.HANDLE_ATTRIBUTE || !SIMPLE_NAME.test(name) || value.length > 200)
            continue;
        selector += `[${name}="${cssStringContent(value)}"]`;
    }
    return selector;
}

// ─── Errors ──────────────────────────────────────────────────────────────

/** The host's failure of `op` as a ToolError carrying the protocol `kind`. */
function opFailure(op, error) {
    if (error instanceof ToolError)
        return error;
    const kind = typeof error?.kind === "string" ? error.kind : "failed";
    const failure = new ToolError(`${PRODUCT} browser ${op} failed (${kind}): ${error?.message ?? String(error)}`);
    failure.kind = kind;
    return failure;
}

function opTimeout(op, timeoutMs) {
    const failure = new ToolError(`${PRODUCT} browser ${op} timed out after ${Math.round(timeoutMs)}ms`);
    failure.kind = "timeout";
    failure.timeoutMs = timeoutMs;
    return failure;
}

/** Wrap an asynchronous public boundary, independent of concurrent calls on the same tab. */
lib.publicCall = async (label, run, note) => {
    const release = lib.trackCall(label, note);
    try {
        return await run();
    } catch (error) {
        if (typeof error?.timeoutMs === "number") {
            const publicName = label.replace(/^tab ".+"\./, "tab.");
            const message = error.message.replace(/^.*? timed out after \d+ms/, () => `${publicName} timed out after ${Math.round(error.timeoutMs)}ms`);
            const failure = new ToolError(message, { cause: error });
            failure.kind = error.kind;
            throw failure;
        }
        throw error;
    } finally {
        release();
    }
};

/** The message of a page-side exception, without the `WebKit browser eval failed (js): ` prefix. */
function pageErrorText(error) {
    return String(error.message).replace(/^\S+ browser \w+ failed \(js\): /, "");
}

function kitErrorText(error) {
    return (pageErrorText(error).split("\n", 1)[0] ?? "").replace(/^Error: /, "");
}

function coverButtonNote(labels) {
    return labels.length ? `; its buttons: ${labels.map(label => JSON.stringify(label)).join(", ")}` : "";
}

function targetTimeout(label, elapsedMs, failure) {
    const message = `${label} timed out after ${elapsedMs}ms`;
    if (!failure)
        return new ToolError(message);
    const why = failure.reason === "missing" ? "no element matches (wrong page or selector?)"
        : failure.reason === "covered" ? `the element is covered by ${failure.detail ?? "another element"}`
        : failure.reason === "hidden" ? "the element is not visible"
        : failure.reason === "disabled" ? "the element is disabled"
        : failure.reason === "notEditable" ? "the element is not editable"
        : failure.reason === "offViewport" ? "the element is outside the viewport"
        : "the element keeps moving";
    return new ToolError(`${message}: ${why} (${failure.count} match(es))`);
}

function staleId(id) {
    return new ToolError(`Element id ${id} is stale. Run tab.observe() again.`);
}

/**
 * The page function running a user source string: an expression's value, or — when it is a statement list —
 * the statements as a function body. Decided by parsing, so the code runs exactly once in the page.
 */
function userSourceFunction(source) {
    const expression = `return (\n${source}\n);`;
    const parses = body => {
        try {
            lib.acorn.parse(`(async function () {\n${body}\n})`, { ecmaVersion: "latest" });
            return true;
        } catch {
            return false;
        }
    };
    if (parses(expression))
        return `function () {\n${expression}\n}`;
    if (parses(source))
        return `function () {\n${source}\n}`;
    return `function () {\n${expression}\n}`;
}
lib.userSourceFunction = userSourceFunction;

/** A function's source as a page function; a method shorthand (`fn() {}`) becomes a function expression. */
function functionSource(fn) {
    const source = Function.prototype.toString.call(fn);
    if (/^(?:async\s+)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>|class\b)/.test(source))
        return source;
    if (/^async\s+[A-Za-z_$]/.test(source))
        return `async function ${source.slice(6).trimStart()}`;
    return `function ${source}`;
}
lib.functionSource = functionSource;

/** `args` without trailing `undefined`s (JSON would turn them into `null`). */
function withoutTrailingUndefined(args) {
    let end = args.length;
    while (end > 0 && args[end - 1] === undefined)
        end--;
    return end === args.length ? args : args.slice(0, end);
}

// ─── Pointer space (pointer-space.ts) ────────────────────────────────────

/** What `clickAt`, `mouseMove` and `drag` points mean: CSS pixels, or positions on the last scaled screenshot. */
class PointerSpace {
    constructor() {
        this.frame = undefined;
        this.resizedTo = undefined;
    }

    use(frame) {
        this.frame = frame;
        this.resizedTo = undefined;
    }

    resized(viewport) {
        this.resizedTo = viewport;
    }

    toViewport(point) {
        const frame = this.frame;
        if (!frame || point.css)
            return { x: point.x, y: point.y };
        const viewport = this.resizedTo;
        if (viewport && (Math.abs(viewport.width - frame.viewport.width) > 1 || Math.abs(viewport.height - frame.viewport.height) > 1)) {
            throw new ToolError(`The viewport is ${viewport.width}x${viewport.height} now, and the last screenshot shows it at ${frame.viewport.width}x${frame.viewport.height}: pointer positions are read on that image. Take a new screenshot, or pass {css: true} with a position measured on the page.`);
        }
        return {
            x: ((point.x - frame.left) / frame.width) * frame.viewport.width,
            y: ((point.y - frame.top) / frame.height) * frame.viewport.height,
        };
    }
}

// ─── The tab ─────────────────────────────────────────────────────────────

/** Open tabs by name. */
lib.tabs = new Map();

/** Seed of the engine's fingerprinting noise: one per server process, so every tab looks like one device. */
const IDENTITY_SEED = lib.randomId().slice(0, 16);

class Tab {
    constructor(name, block, viewport) {
        this.name = name;
        this.block = block;
        this.product = PRODUCT;
        this._state = { url: BLANK_URL, title: "", viewport: { ...viewport } };
        this.closed = false;
        this.gone = undefined;
        this._cursor = 0;
        this._events = [];
        this._listeners = new Map();
        this._pulling = undefined;
        this._pendingDialog = undefined;
        this._dialogWaiters = new Set();
        this._frameUrls = new Map();
        this._console = [];
        this._consoleSeq = 1;
        this._consoleDropped = 0;
        this._inflight = new Set();
        this._documentResponse = undefined;
        this._scripts = new Map();
        this._observed = new Map();
        this._pointer = undefined;
        this._pointerSpace = new PointerSpace();
        this._buttons = new Set();
        this._mods = [];
        this._screenshotHistory = new Map();
        this._heldNotices = [];
        this._calls = 0;
        /** Cancel scopes of `tab.run` calls with work in flight on this tab, and how many calls each has. */
        this._runScopes = new Map();
        this._dialogShown = new Set();
        this._dialogReportedAt = new Map();
        this._dialogLook = undefined;
        this._pumping = false;
    }

    // ─── Plumbing ─────────────────────────────────────────────────────

    /** A token aborted with the first of `_tokens()` to abort. */
    _cancel() {
        const tokens = this._tokens();
        if (tokens.length === 1)
            return tokens[0];
        const joined = new lib.Cancel();
        for (const token of tokens)
            token.onAbort(reason => joined.abort(reason));
        return joined;
    }

    _timeouts() {
        return opTimeouts();
    }

    _waitTimeout(explicit) {
        return waitTimeout(explicit);
    }

    _unsupported(name, reason) {
        return new ToolError(`tab.${name}() is not supported on the ${PRODUCT} browser backend: ${reason}`);
    }

    _spec(selector) {
        if (typeof selector === "object" && selector !== null && typeof selector.engine === "string")
            return selector;
        return parseSelector(selector);
    }

    /** A line in the cell's output now while a call of this tab runs in a cell, else with the tab's next call. */
    _notice(text) {
        if (this._calls > 0 && lib.cell)
            lib.printLine(text);
        else
            this._heldNotices.push(text);
    }

    /** Every event of `type` ("*": all) as it is read; returns the unsubscribe function. */
    _on(type, listener) {
        let set = this._listeners.get(type);
        if (!set) {
            set = new Set();
            this._listeners.set(type, set);
        }
        set.add(listener);
        return () => set.delete(listener);
    }

    /**
     * The tokens that cancel this tab's work now: the running cell's, and those of `tab.run` calls with work in
     * flight here (a run that timed out stops its waits and ops, also those its helpers are still in).
     */
    _tokens() {
        return [lib.cancelToken(), ...this._runScopes.keys()];
    }

    /** One request to the host for this block, bounded by `timeoutMs` and the cancellation of its cell and runs. */
    async _send(op, fields, timeoutMs) {
        const request = { op, block: this.block, ...fields };
        const tokens = this._tokens();
        for (const token of tokens)
            token.throwIfAborted();
        // Only arm a helper timer if it can expire before the cell's native timer.
        const cellDeadline = lib.cell?.deadline ?? Infinity;
        const bound = timeoutMs ?? (lib.cell ? Infinity : opTimeouts().budgetBound);
        let timer;
        let offCancel = [];
        try {
            return await new Promise((resolve, reject) => {
                host.op(request).then(resolve, error => reject(opFailure(op, error)));
                if (lib.now() + bound < cellDeadline)
                    timer = host.setTimer(() => {
                        if (lib.now() < cellDeadline)
                            reject(opTimeout(op, bound));
                    }, bound, false);
                offCancel = tokens.map(token => token.onAbort(reject));
            });
        } finally {
            if (timer !== undefined)
                host.clearTimer(timer);
            for (const off of offCancel)
                off();
        }
    }

    /**
     * One op on this tab's block. An op the page's script runs fails at once while a confirm or prompt is held;
     * one opening while it runs fails it too, except input, which ends as done (the dialog is what it did). A
     * page that stops answering fails with the way out.
     */
    async _op(op, fields = {}, opts = {}) {
        if (this.gone)
            throw this.gone;
        try {
            return await this._blockOp(op, fields, opts.timeoutMs);
        } catch (error) {
            throw await this._failure(error);
        }
    }

    async _blockOp(op, fields, timeoutMs) {
        const mode = PAGE_OP_DIALOG[op];
        if (!mode)
            return await this._send(op, fields, timeoutMs);
        const label = `${PRODUCT} ${op}`;
        const held = this._dialogState();
        if (held.open)
            throw dialogBlocksPageError(label, held, "is open");
        const done = new lib.Cancel();
        try {
            const answer = await Promise.race([
                this._send(op, fields, timeoutMs),
                this._whenDialog(done).then(dialog => {
                    if (mode === "blocks")
                        throw dialogBlocksPageError(label, dialog, "opened");
                    return undefined;
                }),
            ]);
            // Read what the input caused, so a dialog it opened stops the next page call before it is sent.
            if (mode === "answers" && !this._pendingDialog)
                await this._pull();
            return answer;
        } finally {
            done.abort();
        }
    }

    /** `error`, or what it means for this tab: the block gone, or a page whose web process does not answer. */
    async _failure(error) {
        if (!(error instanceof ToolError) || !error.kind)
            return error;
        if (error.kind === "not_found" && !this.closed) {
            let listed = true;
            try {
                const blocks = await host.op({ op: "blocks" });
                listed = (blocks?.blocks ?? []).some(entry => entry.block === this.block);
            } catch {}
            if (listed)
                return error;
            this._markGone();
            return this.gone;
        }
        let cause = error.message;
        if (error.kind === "timeout") {
            try {
                const state = await lib.untilCancelled(host.op({ op: "state", block: this.block }));
                if (state?.responsive !== false)
                    return error;
            } catch {
                return error;
            }
            cause += ": the page is unresponsive, a script keeps its web process busy";
        } else if (error.kind !== "unresponsive") {
            return error;
        }
        const failure = new ToolError(`${cause}. In tab ${JSON.stringify(this.name)}, tab.reload() or tab.goto() ends that web process and loads the page in a new one; closing the tab ends it too.`);
        failure.kind = "unresponsive";
        failure.timeoutMs = error.timeoutMs;
        return failure;
    }

    _markGone() {
        if (this.gone)
            return;
        const quoted = JSON.stringify(this.name);
        this.gone = new ToolError(`Tab ${quoted} is gone: its ${PRODUCT} browser block ${this.block} is no longer in ABHost. Reopen it with browser.open({ name: ${quoted}, url }).`);
        this.closed = true;
        if (lib.tabs.get(this.name) === this)
            lib.tabs.delete(this.name);
    }

    /** `eval` of a function source; resolves its JSON value. */
    async _eval(source, args = [], opts = {}) {
        const answer = await this._op("eval", {
            function: source,
            args: withoutTrailingUndefined(args),
            world: opts.world ?? "isolated",
            ...(opts.frame ? { frame: opts.frame } : {}),
            ...(opts.failUnresponsive ? { failUnresponsive: true } : {}),
        }, { timeoutMs: opts.timeoutMs });
        return lib.isRecord(answer) ? answer.value : undefined;
    }

    /** One native read; an engine `{ error }` reply throws. */
    async _dom(request, timeoutMs) {
        const answer = await this._op("dom", { ...request, failUnresponsive: true }, { timeoutMs });
        if (!lib.isRecord(answer))
            throw new ToolError(`${PRODUCT} answered dom ${request.read} without a reply object`);
        if (lib.isRecord(answer.error)) {
            const failure = new ToolError(typeof answer.error.message === "string" ? answer.error.message : `dom ${request.read} failed`);
            failure.kind = answer.error.kind === "invalid" ? "invalid" : "failed";
            throw failure;
        }
        return answer;
    }

    /** A kit method in `frame`'s isolated world, installing the kit when the document lacks it. */
    async _kit(method, args, frame = null) {
        for (let attempt = 0; attempt < 2; attempt++) {
            let result;
            try {
                result = await this._eval(lib.KIT_CALL, [method, args], { frame });
            } catch (error) {
                if (error?.kind === "js")
                    throw new ToolError(kitErrorText(error));
                throw error;
            }
            if (lib.isRecord(result) && result.missing === true) {
                await this._eval(lib.KIT_SOURCE, [], { frame });
                continue;
            }
            return lib.isRecord(result) ? result.value : undefined;
        }
        throw new ToolError(`The ${PRODUCT} page kit could not be installed in this document`);
    }

    /** User code in the page world; a page exception throws `<label> threw a JavaScript exception: …`. */
    async _evalUser(label, fn, args, frame = null) {
        try {
            if (typeof fn === "function")
                return await this._eval(functionSource(fn), args, { world: "page", frame });
            if (typeof fn !== "string")
                throw new ToolError(`${label} expects a function or a source string`);
            return await this._eval(userSourceFunction(fn), [], { world: "page", frame });
        } catch (error) {
            if (error?.kind === "js")
                throw new ToolError(`${label} threw a JavaScript exception:\n${pageErrorText(error)}`);
            throw error;
        }
    }

    /** Trusted input steps. */
    async _input(steps) {
        if (steps.length === 0)
            return;
        await this._op("input", { events: steps });
    }

    // ─── Events ───────────────────────────────────────────────────────

    /**
     * Keep one waiting `events` call on the block for the tab's life: what the page reports (loads, dialogs,
     * console, requests) is read as it happens. A `_pull` answers the waiting call early; it is sent again.
     */
    _startPump() {
        if (this._pumping)
            return;
        this._pumping = true;
        (async () => {
            while (!this.closed) {
                try {
                    this._ingestEvents(await host.op({ op: "events", block: this.block, after: this._cursor, wait: true }));
                } catch (error) {
                    if (error?.kind === "not_found") {
                        if (!this.closed)
                            this._markGone();
                        break;
                    }
                    await lib.sleep(250, new lib.Cancel());
                }
            }
            this._pumping = false;
        })();
    }

    /** Read the events the host has now (single-flight). */
    async _pull() {
        if (this._pulling)
            return await this._pulling;
        const pulling = (async () => {
            this._ingestEvents(await this._op("events", { after: this._cursor }, { timeoutMs: 10_000 }));
        })();
        this._pulling = pulling;
        try {
            await pulling;
        } finally {
            this._pulling = undefined;
        }
    }

    _ingestEvents(answer) {
        if (!lib.isRecord(answer) || !Array.isArray(answer.events))
            return;
        for (const event of answer.events) {
            if (!lib.isRecord(event) || typeof event.seq !== "number" || typeof event.type !== "string" || event.seq <= this._cursor)
                continue;
            this._cursor = event.seq;
            this._events.push(event);
            this._ingest(event);
            for (const key of [event.type, "*"]) {
                for (const listener of this._listeners.get(key) ?? []) {
                    try {
                        listener(event);
                    } catch (error) {
                        lib.reportUncaught(error);
                    }
                }
            }
        }
        if (this._events.length > EVENT_LOG_LIMIT)
            this._events.splice(0, this._events.length - EVENT_LOG_LIMIT);
        if (typeof answer.dropped === "number" && answer.dropped > 0)
            this._inflight.clear();
    }

    _ingest(event) {
        switch (event.type) {
        case "url":
        case "committed":
            if (typeof event.url === "string")
                this._state.url = event.url;
            if (event.type === "committed") {
                this._pendingDialog = undefined;
                this._frameUrls.clear();
                this._inflight.clear();
            }
            return;
        case "title":
            if (typeof event.title === "string")
                this._state.title = event.title;
            return;
        case "frame":
            if (typeof event.name === "string" && typeof event.url === "string")
                this._frameUrls.set(event.name, event.url);
            return;
        case "dialog":
            if (event.handled === null || event.handled === undefined) {
                this._pendingDialog = {
                    type: typeof event.kind === "string" ? event.kind : "alert",
                    message: typeof event.message === "string" ? event.message : "",
                    ...(event.kind === "prompt" ? { defaultValue: typeof event.default === "string" ? event.default : "" } : {}),
                };
                const held = this._dialogState();
                for (const notify of [...this._dialogWaiters])
                    notify(held);
            }
            return;
        case "request":
            if (typeof event.id === "number")
                this._inflight.add(event.id);
            return;
        case "response":
            if (event.main === true)
                this._documentResponse = { seq: event.seq, url: event.url, status: event.status, mime: event.mime, headers: event.headers ?? {} };
            return;
        case "requestFinished":
            this._inflight.delete(event.id);
            return;
        case "requestFailed":
            this._inflight.delete(event.id);
            this._pushConsole({ seq: 0, ts: Date.now(), type: "requestfailed", level: "error", text: `${typeof event.error === "string" ? event.error : "request failed"}: ${event.url ?? ""}`, location: event.url || undefined });
            return;
        case "console":
            this._ingestConsole(event);
            return;
        }
    }

    _ingestConsole(event) {
        const text = typeof event.text === "string" ? event.text : "";
        const location = typeof event.url === "string" && event.url ? `${event.url}${typeof event.line === "number" ? `:${event.line}` : ""}` : undefined;
        const ts = typeof event.ts === "number" ? event.ts : Date.now();
        if (event.source === "javascript" && event.level === "error") {
            this._pushConsole({ seq: 0, ts, type: "pageerror", level: "error", text, location });
            return;
        }
        const level = event.level === "warning" ? "warn" : ["info", "error", "debug"].includes(event.level) ? event.level : "log";
        this._pushConsole({ seq: 0, ts, type: "console", level, text, location, args: [text] });
    }

    _pushConsole(entry) {
        entry.seq = this._consoleSeq++;
        if (entry.location === undefined)
            delete entry.location;
        this._console.push(entry);
        while (this._console.length > CONSOLE_LIMIT) {
            this._console.shift();
            this._consoleDropped++;
        }
    }

    _eventsSince(since) {
        return this._events.filter(event => event.seq > since);
    }

    /** Poll until `check` yields a value, at `opts.interval` or with 25→100 ms backoff. */
    async _poll(label, timeoutMs, check, opts = {}) {
        const deadline = lib.now() + timeoutMs;
        const cellDeadline = lib.cell?.deadline ?? Infinity;
        let timer;
        const timeout = () => {
            const note = opts.timeoutNote ? `: ${opts.timeoutNote()}` : "";
            return new ToolError(`${label} timed out after ${Math.round(timeoutMs)}ms${note}`);
        };
        const end = deadline < cellDeadline ? new Promise((_, reject) => {
            timer = host.setTimer(() => {
                if (lib.now() < cellDeadline)
                    reject(timeout());
            }, timeoutMs, false);
        }) : null;
        let delay = opts.interval ?? 25;
        try {
            for (;;) {
                if (lib.now() >= cellDeadline)
                    await lib.untilCancelled(new Promise(() => {}));
                if (lib.now() >= deadline)
                    throw timeout();
                if (opts.pull) {
                    const pull = this._pull();
                    await (end ? Promise.race([pull, end]) : pull);
                }
                const reading = check();
                const value = await (end ? Promise.race([reading, end]) : reading);
                if (value !== undefined)
                    return value;
                await lib.sleep(Math.min(delay, deadline - lib.now()));
                if (opts.interval === undefined)
                    delay = Math.min(100, Math.round(delay * 1.5));
            }
        } finally {
            if (timer !== undefined)
                host.clearTimer(timer);
        }
    }

    async _refreshState() {
        const state = await this._op("state", {}, { timeoutMs: opTimeouts().quickOpMs });
        if (!lib.isRecord(state))
            return {};
        if (typeof state.url === "string")
            this._state.url = state.url;
        if (typeof state.title === "string")
            this._state.title = state.title;
        if (typeof state.width === "number" && typeof state.height === "number")
            this._state.viewport = { ...this._state.viewport, width: state.width, height: state.height };
        return state;
    }

    // ─── JavaScript dialogs ───────────────────────────────────────────

    _dialogState() {
        const pending = this._pendingDialog;
        if (!pending)
            return { open: false };
        return { open: true, type: pending.type, message: pending.message, ...(pending.defaultValue !== undefined ? { defaultValue: pending.defaultValue } : {}) };
    }

    /** Resolves with the held dialog once one is, while `done` is not aborted (the pump reads it). */
    _whenDialog(done) {
        const held = this._dialogState();
        if (held.open)
            return Promise.resolve(held);
        return new Promise(resolve => {
            if (done.aborted)
                return;
            const notify = dialog => {
                this._dialogWaiters.delete(notify);
                resolve(dialog);
            };
            this._dialogWaiters.add(notify);
            done.onAbort(() => this._dialogWaiters.delete(notify));
        });
    }

    // ─── Scripts ──────────────────────────────────────────────────────

    /** A document-start script under `key` (null removes it); `_syncScripts()` sends the list. */
    _setScript(key, script) {
        if (script)
            this._scripts.set(key, script);
        else
            this._scripts.delete(key);
    }

    async _syncScripts() {
        const frameAnnounce = { source: `(${lib.FRAME_ANNOUNCE_SOURCE})();`, world: "isolated", frames: "all", at: "start" };
        await this._op("scripts", { scripts: [...this._scripts.values(), frameAnnounce] });
    }

    // ─── Calls ────────────────────────────────────────────────────────

    /**
     * Run one user call of this tab: notices held since the last call print first, and the page is watched for
     * in-page dialogs while it runs (and once after), each newly shown one printed at once.
     */
    async _call(run, scope) {
        if (this.closed)
            throw this.gone ?? closedTab(this.name);
        if (scope)
            return await this._scopedCall(run, scope);
        this._calls++;
        for (const text of this._heldNotices.splice(0))
            lib.printLine(text);
        void this._lookForDialogs();
        const timer = host.setTimer(() => void this._lookForDialogs(), DIALOG_LOOK_MS, true);
        try {
            return await run();
        } finally {
            host.clearTimer(timer);
            if (!this.closed)
                await Promise.race([this._lookForDialogs(), lib.sleep(DIALOG_LOOK_WAIT_MS, new lib.Cancel())]).catch(() => {});
            this._calls--;
        }
    }

    /**
     * A call made by a `tab.run` with cancel scope `scope`: while its work is in flight the scope cancels this
     * tab's ops too, so a run that timed out acts on the page no more, and its caller stops waiting at once.
     */
    async _scopedCall(run, scope) {
        scope.throwIfAborted();
        this._runScopes.set(scope, (this._runScopes.get(scope) ?? 0) + 1);
        const work = this._call(run);
        const settled = () => {
            const left = (this._runScopes.get(scope) ?? 1) - 1;
            if (left > 0)
                this._runScopes.set(scope, left);
            else
                this._runScopes.delete(scope);
        };
        work.then(settled, settled);
        return await lib.untilCancelled(work, scope);
    }

    /** Look at the page once for newly shown in-page dialogs (single-flight). */
    _lookForDialogs() {
        if (this._dialogLook)
            return this._dialogLook;
        if (this._pendingDialog || this.closed)
            return Promise.resolve();
        this._dialogLook = (async () => {
            let dialogs;
            try {
                dialogs = await this._send("eval", { function: lib.SHOWN_DIALOGS_SOURCE, args: [], world: "isolated" }, 2_000);
                dialogs = dialogs?.value;
            } catch {
                return;
            }
            if (!Array.isArray(dialogs))
                return;
            const now = lib.now();
            const shown = new Set();
            for (const { id, ...dialog } of dialogs) {
                shown.add(id);
                if (this._dialogShown.has(id))
                    continue;
                const reported = this._dialogReportedAt.get(id);
                if (reported !== undefined && now - reported < DIALOG_REPORT_AGAIN_MS)
                    continue;
                this._dialogReportedAt.set(id, now);
                this._notice(lib.pageDialogNotice(dialog));
            }
            this._dialogShown = shown;
            for (const [id, at] of this._dialogReportedAt) {
                if (!shown.has(id) && now - at >= DIALOG_REPORT_AGAIN_MS)
                    this._dialogReportedAt.delete(id);
            }
        })().finally(() => {
            this._dialogLook = undefined;
        });
        return this._dialogLook;
    }

    // ─── Open and close ───────────────────────────────────────────────

    /**
     * Open a block at about:blank, wait for that load to report, configure it (identity, dialog policy, file
     * access, allowlist, agent, TLS, downloads, scripts) and only then make the first real navigation.
     */
    static async open(name, opts) {
        const startedAt = lib.now();
        const remaining = () => waitTimeout(Math.max(1, opts.timeoutMs - (lib.now() - startedAt)));
        const viewport = opts.viewport ?? DEFAULT_VIEWPORT;
        const fields = { url: BLANK_URL, width: Math.round(viewport.width), height: Math.round(viewport.height) };
        if (viewport.deviceScaleFactor !== undefined)
            fields.scale = viewport.deviceScaleFactor;
        let opened;
        try {
            const opening = host.op({ op: "open", ...fields });
            // A cell cancelled before the block exists still gets it: close it when it arrives.
            opening.catch(() => {});
            opened = await lib.untilCancelled(opening).catch(error => {
                opening.then(late => (typeof late?.block === "number" ? host.op({ op: "close", block: late.block }) : undefined)).catch(() => {});
                throw error;
            });
        } catch (error) {
            throw opFailure("open", error);
        }
        if (!lib.isRecord(opened) || typeof opened.block !== "number")
            throw new ToolError(`${PRODUCT} answered the browser open without a block id`);
        const tab = new Tab(name, opened.block, { width: fields.width, height: fields.height, deviceScaleFactor: viewport.deviceScaleFactor ?? 1 });
        tab._startPump();
        try {
            await tab._op("identity", { seed: IDENTITY_SEED });
            await tab._poll(`The ${PRODUCT} page's initial about:blank load`, remaining(), () => (tab._events.some(event => event.type === "loaded" || event.type === "failed") ? true : undefined), { pull: true });
            await tab._op("dialogs", { policy: opts.dialogs ?? "default" });
            await tab._op("fileAccess", { value: true });
            // An empty list is a list: it lets no other host through.
            if (opts.allowedDomains !== undefined)
                await tab._op("allow", { hosts: opts.allowedDomains });
            if (opts.userAgent !== undefined)
                await tab._op("agent", { value: opts.userAgent });
            if (opts.insecure)
                await tab._op("insecure", { value: true });
            if (opts.downloadsPath !== undefined)
                await tab._op("downloads", { dir: opts.downloadsPath });
            for (const [index, source] of (opts.initScripts ?? []).entries())
                tab._setScript(`init:open:${index}`, { source, world: "page", frames: "all", at: "start" });
            for (const hook of lib.tabOpenHooks)
                await hook(tab, opts);
            await tab._syncScripts();
            if (opts.url && opts.url !== BLANK_URL)
                await tab._goto(opts.url, { waitUntil: opts.waitUntil ?? "load", timeoutMs: remaining(), note: opts.note });
        } catch (error) {
            await tab._close().catch(() => {});
            throw error;
        }
        return tab;
    }

    /** Close the block; one already gone is no error. */
    async _close() {
        if (this.closed && !this.gone)
            return;
        for (const hook of lib.tabCloseHooks)
            await Promise.resolve(hook(this)).catch(() => {});
        this.closed = true;
        if (lib.tabs.get(this.name) === this)
            lib.tabs.delete(this.name);
        if (this.gone)
            return;
        try {
            await host.op({ op: "close", block: this.block });
        } catch (error) {
            if (error?.kind !== "not_found")
                throw opFailure("close", error);
        }
    }

    // ─── Navigation ───────────────────────────────────────────────────

    /**
     * Wait for a navigation started after event `since`: `load` = the `loaded` event, `domcontentloaded` =
     * committed and parsed, `networkidle*` = loaded and at most 0/2 loads in flight for 500 ms. A load failure or
     * allowlist block throws. With `leavesBlank` the page's about:blank reports are not this navigation's.
     */
    async _awaitNavigation(label, since, waitUntil, timeoutMs, opts) {
        let requestId;
        const addresses = opts.url === undefined ? undefined : [opts.url];
        let mime;
        let iteration = 0;
        let idleSince;
        let settledByState = false;
        let sawBlank = false;
        let readinessPending = false;
        let ready = false;
        const deadline = lib.now() + timeoutMs;
        const download = await this._poll(label, timeoutMs, async () => {
            iteration++;
            const events = this._eventsSince(since).filter(event => {
                const blank = opts.leavesBlank && event.url === BLANK_URL && (event.type === "committed" || event.type === "loaded" || event.type === "url");
                if (blank)
                    sawBlank = true;
                return !blank;
            });
            if (addresses) {
                for (const event of events) {
                    if (event.main !== true || typeof event.url !== "string")
                        continue;
                    if (requestId === undefined && event.type === "request" && sameAddress(event.url, opts.url))
                        requestId = event.id;
                    if ((requestId !== undefined && event.id === requestId) || sameAddress(event.url, opts.url)) {
                        if (!addresses.includes(event.url))
                            addresses.push(event.url);
                        if (event.type === "response")
                            mime = event.mime;
                    }
                }
                // WebKit ends the load without a loaded event when its response policy hands it to a download.
                const download = events.find(event => event.type === "download" && typeof event.url === "string"
                    && addresses.some(url => sameAddress(url, event.url)));
                if (download)
                    return { id: download.id, mime };
            }
            const failed = events.find(event => event.type === "failed");
            if (failed)
                throw new ToolError(`${label} failed: ${typeof failed.message === "string" ? failed.message : "load failed"}`);
            const blocked = events.find(event => event.type === "blocked");
            if (blocked)
                throw new ToolError(`${label} was blocked by allowed_domains: ${blocked.url ?? ""}`);
            const committed = events.some(event => event.type === "committed");
            const changed = committed || events.some(event => event.type === "url");
            let loaded = events.some(event => event.type === "loaded");
            if (!loaded && iteration % 4 === 0) {
                const state = await this._refreshState();
                const arrived = !(opts.leavesBlank && (this._state.url === BLANK_URL || (opts.startUrl === BLANK_URL && !changed)));
                // A provisional URL followed by a return to the old page is not a completed goto.
                const changedPage = this._state.url !== opts.startUrl;
                const navigated = opts.url === undefined ? changed || (!opts.requireChange && changedPage) : committed || changedPage;
                if (state.loading === false && arrived && navigated) {
                    loaded = true;
                    settledByState = true;
                }
            }
            if (opts.requireChange && !changed && !settledByState)
                return undefined;
            if (waitUntil === "domcontentloaded") {
                if (loaded)
                    return true;
                if (!committed)
                    return undefined;
                if (ready)
                    return true;
                if (!readinessPending) {
                    // A busy renderer must not hold up the native load events this poll is waiting for.
                    readinessPending = true;
                    void this._eval("function () { return document.readyState; }", [], { world: "isolated", failUnresponsive: true })
                        .then(state => { ready = state === "interactive" || state === "complete"; },
                            error => { ready = error?.kind === "unresponsive"; })
                        .finally(() => { readinessPending = false; });
                }
                return undefined;
            }
            if (!loaded)
                return undefined;
            if (waitUntil === "load")
                return true;
            if (this._inflight.size > (waitUntil === "networkidle0" ? 0 : 2)) {
                idleSince = undefined;
                return undefined;
            }
            idleSince ??= lib.now();
            return lib.now() - idleSince >= NAVIGATION_IDLE_MS ? true : undefined;
        }, {
            pull: true,
            timeoutNote: () => opts.commitHint?.() || (sawBlank ? `${PRODUCT} reported an about:blank load since the goto, not the requested page` : `the page is at ${this._state.url}`),
        });
        if (download !== true)
            await this._reportNavigationDownload(download.id, download.mime, Math.min(deadline - lib.now(), waitBudgetBound()));
        await this._refreshState().catch(() => {});
    }

    async _navigate(label, start, waitUntil, timeoutMs, options = {}) {
        const deadline = lib.now() + timeoutMs;
        await this._pull();
        const since = this._cursor;
        const startUrl = this._state.url;
        const mode = normalizeWaitUntil(waitUntil);
        const commitHint = options.retryHint && mode !== "domcontentloaded" ? () => {
            if (!this._events.some(event => event.seq > since && event.type === "committed" && event.url !== BLANK_URL))
                return "";
            return `the page committed at ${this._state.url} but did not reach the requested load state; read it now or retry with wait_until: "domcontentloaded" (waitUntil on the tab)`;
        } : undefined;
        if (options.note)
            options.note.get = commitHint;
        try {
            await start();
            await this._awaitNavigation(label, since, mode, waitTimeout(Math.max(1, deadline - lib.now())), { requireChange: false, startUrl, url: options.url, leavesBlank: options.leavesBlank, commitHint });
        } finally {
            if (options.note)
                options.note.get = undefined;
        }
        const response = this._documentResponse;
        return response && response.seq > since ? response : null;
    }

    /** Navigate and wait for `waitUntil`; resolves the main document's response (null when none was reported). */
    async _goto(address, opts = {}) {
        if (typeof address !== "string" || !address)
            throw new ToolError("tab.goto() expects a URL string");
        const url = URL.canParse(address) || !URL.canParse(address, this._state.url) ? address : new URL(address, this._state.url).href;
        const timeoutMs = waitTimeout(opts.timeoutMs);
        return await this._navigate(`tab.goto(${JSON.stringify(address)})`, () => (sameAddress(url, this._state.url) ? this._op("nav", { go: "reload" }) : this._op("goto", { url })), opts.waitUntil, timeoutMs, { url, leavesBlank: url !== BLANK_URL, retryHint: true, note: opts.note });
    }

    async _history(go, opts = {}, note) {
        const timeoutMs = waitTimeout(opts.timeout);
        if (go !== "reload") {
            const state = await this._refreshState();
            if (state[go] === false)
                return this._state.url;
        }
        await this._navigate(`tab.${go}()`, () => this._op("nav", { go }), opts.waitUntil, timeoutMs, { retryHint: go === "reload", note });
        return this._state.url;
    }

    // ─── Targets ──────────────────────────────────────────────────────

    _observedRef(id) {
        const ref = this._observed.get(id);
        if (ref === undefined)
            throw new ToolError(`Unknown element id ${id}. Run tab.observe() to refresh the element list.`);
        return ref;
    }

    async _refOfToken(token) {
        const { nodes } = await this._dom({ read: "query", ...domQueryFor({ engine: "handle", token }), limit: 1 });
        return nodes[0]?.ref ?? null;
    }

    /** The ref of the element the kit resolves `spec` to (ARIA snapshot refs live in the kit), or null. */
    async _refThroughKit(spec, frame) {
        const token = await this._kit("mark", [spec], frame);
        if (!token)
            return null;
        try {
            return await this._refOfToken(token);
        } finally {
            await this._kit("unmark", [token], frame).catch(() => {});
        }
    }

    /**
     * The owner element of frame path `frame`, which scopes a native read to the frame's document. Looked up on
     * every read: a path is a position, which another frame inserted before it takes over.
     */
    async _frameRoot(frame) {
        const cut = frame.lastIndexOf(".");
        const parent = cut < 0 ? null : frame.slice(0, cut);
        const index = frame.slice(cut + 1);
        const tokens = await this._kit("markAll", [{ engine: "pierce", query: "iframe,frame" }], parent);
        let owner = null;
        try {
            for (const token of tokens) {
                const hosted = await this._kit("frameOf", [{ engine: "handle", token }], parent);
                if (hosted !== index)
                    continue;
                owner = await this._refOfToken(token);
                break;
            }
        } finally {
            if (tokens.length > 0)
                await this._kit("unmark", [tokens], parent).catch(() => {});
        }
        if (owner === null)
            throw new ToolError(`Frame ${frame} is no longer in the page`);
        return owner;
    }

    async _queryFor(spec, frame) {
        if (spec.engine === "id")
            return { by: "ref", value: this._observedRef(spec.id) };
        if (spec.engine === "ariaRef") {
            const ref = await this._refThroughKit(spec, frame);
            return ref === null ? null : { by: "ref", value: ref };
        }
        const query = domQueryFor(spec);
        return frame && query.by !== "ref" ? { ...query, root: await this._frameRoot(frame) } : query;
    }

    async _query(spec, frame = null, extra = {}) {
        const query = await this._queryFor(spec, frame);
        if (!query)
            return { nodes: [], total: 0 };
        const matches = await this._dom({ read: "query", ...query, ...extra });
        if (spec.engine === "id" && matches.nodes.length === 0)
            throw staleId(spec.id);
        return matches;
    }

    async _first(spec, frame = null, include) {
        return (await this._query(spec, frame, { limit: 1, ...(include ? { include } : {}) })).nodes[0];
    }

    async _locate(spec, frame) {
        if (spec.engine === "ref")
            return { ref: spec.ref, count: 1 };
        if (spec.engine === "id")
            return { ref: this._observedRef(spec.id), count: 1 };
        const query = await this._queryFor(spec, frame);
        if (!query)
            return null;
        const visible = await this._dom({ read: "query", ...query, limit: 1, visibleOnly: true });
        if (visible.nodes[0]?.ref !== undefined)
            return { ref: visible.nodes[0].ref, count: visible.total };
        const { nodes, total } = await this._dom({ read: "query", ...query, limit: 1 });
        const ref = nodes[0]?.ref;
        return ref === undefined ? null : { ref, count: total };
    }

    async _hitsAncestor(spec, resolved, frame) {
        // The native point is in main-frame coordinates; the covering node's ref works in any frame.
        const coverRef = resolved.coveredBy?.ref;
        if (coverRef === undefined)
            return false;
        return await this._onKit({ engine: "ref", ref: coverRef }, frame, (cover, coverFrame) =>
            this._evaluateOnElement(spec, `(el, token) => {
                for (let ancestor = el; ancestor; ancestor = ancestor.parentElement ?? ancestor.getRootNode().host) {
                    if (ancestor.getAttribute("${lib.HANDLE_ATTRIBUTE}")?.split(/\\s+/).includes(token))
                        return true;
                }
                return false;
            }`, [cover.token], coverFrame)).catch(() => false) === true;
    }

    async _visibleLabel(spec, frame) {
        const index = await this._evaluateOnElement(spec, `el => {
            if (!(el instanceof HTMLInputElement) || !/^(radio|checkbox)$/.test(el.type))
                return -1;
            const label = Array.from(el.labels ?? []).find(candidate => candidate.getClientRects().length > 0);
            return label ? Array.from(el.getRootNode().querySelectorAll('label')).indexOf(label) : -1;
        }`, [], frame).catch(() => -1);
        if (typeof index !== "number" || index < 0)
            return undefined;
        return (await this._query(this._spec("label"), frame, { limit: index + 1 })).nodes[index]?.ref;
    }

    /** What covers a click target at `point`, as a refusal names it (`<div.backdrop>; nearby dialog says "…"`). */
    async _coverDetail(point, node) {
        const described = point && await this._eval(lib.DESCRIBE_COVER_SOURCE, [...point, COVER_BUTTONS], { world: "isolated" }).catch(() => null);
        // The page-side hit test stops at a frame's owner; the engine's ref can describe the hit inside it.
        const frameOwner = described?.tag === "iframe" || described?.tag === "frame";
        if (lib.isRecord(described) && !(frameOwner && node?.tag && node.tag !== described.tag)) {
            const { coveredBy, detail, dialog, labels } = described;
            return {
                coveredBy: coveredBy.length > 200 ? `${coveredBy.slice(0, 198)}…>` : coveredBy,
                detail: detail + coverButtonNote(labels),
                dialog,
            };
        }
        const queried = node?.ref !== undefined
            ? await this._dom({ read: "query", by: "ref", value: node.ref, limit: 1, include: ["attributes", "text", "value"] }).catch(() => null)
            : null;
        const full = queried?.nodes[0];
        if (!full) {
            const name = node ? describeDomNode(node) : "another element";
            return { coveredBy: name.length > 200 ? `${name.slice(0, 199)}…` : name, detail: "", dialog: false };
        }
        const id = full.attributes?.id ? `#${full.attributes.id}` : "";
        const classes = (full.attributes?.class ?? "").trim().split(/\s+/, 2).filter(Boolean).map(name => `.${name}`).join("");
        const name = `${full.tag}${id}${classes}`;
        const text = (full.text ?? "").replace(/\s+/g, " ").trim();
        const labels = [];
        const addLabel = button => {
            const label = String(button.name || button.value || "").replace(/\s+/g, " ").trim();
            if (label && !labels.includes(label))
                labels.push(label);
        };
        if (full.tag === "button" || full.attributes?.role?.toLowerCase() === "button"
            || (full.tag === "input" && /^(?:button|submit)$/i.test(full.attributes?.type ?? "")))
            addLabel(full);
        const buttons = await this._dom({
            read: "query", by: "css", value: COVER_BUTTONS, root: node.ref,
            visibleOnly: true, limit: HANDLE_LIMIT, include: ["value"],
        }).catch(() => null);
        for (const button of buttons?.nodes ?? []) {
            addLabel(button);
            if (labels.length >= 5)
                break;
        }
        return {
            coveredBy: `<${name.length > 198 ? `${name.slice(0, 197)}…` : name}>`,
            detail: (text ? ` saying ${JSON.stringify(text.length > 200 ? `${text.slice(0, 199)}…` : text)}` : "") + coverButtonNote(labels),
            dialog: false,
        };
    }

    /**
     * Find the element, then `resolve` it until it is actionable for `action`. An element out of view is brought
     * in with the wheel the engine names (a bounded number of times), a covered one gets the one re-centring
     * wheel the engine offers; a cover that stays once `waitUnobscured` is over refuses the action at once.
     */
    async _resolve(label, selector, action, opts = {}) {
        const spec = this._spec(selector);
        const frame = opts.frame ?? null;
        const explicitTimeout = opts.timeout;
        const started = lib.now();
        const timeoutMs = explicitTimeout === undefined ? opTimeouts().actionOpMs : waitTimeout(explicitTimeout);
        const deadline = started + timeoutMs;
        const coverDeadline = started + (opts.waitUnobscured ?? 0);
        let target = spec;
        let labeledControlRef;
        let cover;
        let scrollRef;
        const resolveAction = RESOLVE_ACTIONS[action];
        const pointerAction = resolveAction === "click" || resolveAction === "hover";
        let delay = 30;
        let wheels = 0;
        let recentred = false;
        let last;
        while (lib.now() < deadline) {
            let found;
            let resolved;
            try {
                found = await this._locate(target, frame);
                if (found) {
                    const remaining = deadline - lib.now();
                    if (remaining <= 0)
                        break;
                    resolved = await this._dom({
                        read: "resolve",
                        ref: found.ref,
                        action: resolveAction,
                        stable: resolveAction !== "none" || wheels > 0 ? RESOLVE_STABLE_UPDATES : 0,
                        timeout: Math.min(RESOLVE_SETTLE_MS, remaining),
                    }, remaining + WAIT_REPLY_GRACE_MS);
                }
            } catch (error) {
                if (last && error?.kind === "timeout" && lib.now() >= deadline)
                    break;
                throw error;
            }
            if (!found || !resolved) {
                last = { reason: "missing", count: 0 };
            } else if (resolved.state === "ok") {
                if (!resolved.point || !resolved.node)
                    throw new ToolError(`${PRODUCT} answered dom resolve \`ok\` without a point and node`);
                if (!opts.enabled || !resolved.node.states?.includes("disabled")) {
                    return { x: resolved.point[0], y: resolved.point[1], width: resolved.node.rect[2], height: resolved.node.rect[3], ref: found.ref, node: resolved.node, labeledControlRef };
                }
                last = { reason: "disabled", count: found.count };
            } else if (resolved.state === "detached") {
                if (spec.engine === "id")
                    throw staleId(spec.id);
                last = { reason: "missing", count: 0 };
                if (spec.engine === "ref")
                    break;
            } else {
                const ref = { engine: "ref", ref: found.ref };
                // A pointer-events:none icon or label can legitimately be clicked through its containing control.
                if (resolved.state === "covered" && resolved.point && resolved.node && pointerAction && await this._hitsAncestor(ref, resolved, frame))
                    return { x: resolved.point[0], y: resolved.point[1], width: resolved.node.rect[2], height: resolved.node.rect[3], ref: found.ref, node: resolved.node, labeledControlRef };
                // A hidden radio or checkbox is often drawn by its associated label.
                if (resolved.state === "hidden" && (action === "click" || action === "dblclick" || action === "check") && target === spec) {
                    const labelRef = await this._visibleLabel(ref, frame);
                    if (labelRef !== undefined) {
                        labeledControlRef = found.ref;
                        target = { engine: "ref", ref: labelRef };
                        continue;
                    }
                }
                last = { reason: resolved.state, count: found.count };
                if (resolved.state === "covered")
                    cover = resolved;
                if (resolved.scroll && (resolved.state === "offViewport" ? wheels < SCROLL_WHEEL_LIMIT : resolved.state === "covered" && !recentred)) {
                    if (opts.domScroll && resolved.state === "offViewport")
                        scrollRef = found.ref;
                    if (resolved.state === "covered")
                        recentred = true;
                    wheels++;
                    const { at, dx, dy } = resolved.scroll;
                    await this._input([{ type: "wheel", x: at[0], y: at[1], dx, dy, mods: [] }]);
                    continue;
                }
                // A pointer action on a target that holds still under a cover is refused, as Chromium's is.
                if (resolved.state === "covered" && pointerAction && lib.now() >= coverDeadline) {
                    const cover = await this._coverDetail(resolved.point, resolved.coveredBy);
                    const refusal = `covered by ${cover.coveredBy}${cover.detail}`;
                    const waited = opts.waitUnobscured ?? 0;
                    const next = waited > 0
                        ? `; still covered after waiting ${waited}ms${cover.dialog ? "; close the dialog first" : ""}`
                        : `; pass { waitUnobscured: ms } to wait for it to clear${cover.dialog ? ", or close the dialog first" : ""}`;
                    throw new ToolError(`${label} blocked: ${refusal}${next}`);
                }
            }
            if (opts.domScroll && resolved?.state === "offViewport") {
                scrollRef = found.ref;
                break;
            }
            const now = lib.now();
            if (now >= deadline)
                break;
            if (last.reason === "missing" && explicitTimeout === undefined && now - started >= ZERO_MATCH_FAIL_FAST_MS)
                break;
            await lib.sleep(Math.min(delay, deadline - now));
            delay = Math.min(250, Math.round(delay * 1.5));
        }
        if (last?.reason === "offViewport" && scrollRef !== undefined) {
            await this._evaluateOnElement({ engine: "ref", ref: scrollRef }, "el => el.scrollIntoView({ block: 'center', inline: 'nearest' })", [], frame);
            return;
        }
        if (last?.reason === "covered" && cover) {
            const described = await this._coverDetail(cover.point, cover.coveredBy);
            last.detail = `${described.coveredBy}${described.detail}`;
        }
        throw targetTimeout(label, Math.round(lib.now() - started), last);
    }

    /** Wait natively until the matches of `spec` reach `state`; resolves the matches of an attached/visible wait. */
    async _waitNative(label, spec, frame, state, timeoutMs, failFast = false) {
        const started = lib.now();
        const query = await this._queryFor(spec, frame) ?? (state === "hidden" || state === "detached"
            ? null : await this._poll(label, timeoutMs, async () => (await this._queryFor(spec, frame)) ?? undefined));
        if (!query)
            return [];
        const remaining = () => timeoutMs - (lib.now() - started);
        if (failFast && (state === "attached" || state === "visible") && remaining() > ZERO_MATCH_FAIL_FAST_MS) {
            const first = await this._waitRead(label, timeoutMs, query, state, ZERO_MATCH_FAIL_FAST_MS);
            if (first.matched)
                return first.nodes ?? [];
            const { nodes } = await this._dom({ read: "query", ...query, limit: 1 });
            if (nodes.length === 0)
                throw new ToolError(`${label} failed fast after ${Math.round(lib.now() - started)}ms; selector currently matches no elements — run tab.observe() or tab.ariaSnapshot() to inspect the page`);
        }
        const waited = await this._waitRead(label, timeoutMs, query, state, remaining());
        if (!waited.matched)
            throw new ToolError(`${label} timed out after ${Math.round(timeoutMs)}ms`);
        return waited.nodes ?? [];
    }

    /** Give a native wait's reply a grace period, without spending the cell's recovery slack. */
    async _waitRead(label, timeoutMs, query, state, left) {
        const message = `${label} timed out after ${Math.round(timeoutMs)}ms`;
        if (left <= 0)
            throw new ToolError(message);
        const budgetBound = waitBudgetBound();
        const engineMs = Math.ceil(Math.min(left, budgetBound));
        try {
            return await this._dom({ read: "wait", for: query, state, timeout: engineMs }, Math.min(engineMs + WAIT_REPLY_GRACE_MS, budgetBound));
        } catch (error) {
            if (error?.kind === "timeout")
                throw new ToolError(message, { cause: error });
            throw error;
        }
    }

    async _waitedSpec(spec, frame, nodes, visible) {
        let ref = nodes[0]?.ref;
        if (visible && nodes.length > 1)
            ref = (await this._query(spec, frame, { limit: 1, visibleOnly: true })).nodes[0]?.ref ?? ref;
        return ref === undefined ? spec : { engine: "ref", ref };
    }

    /**
     * Stamp a kit handle token on the node `ref`: the kit marks the elements with the node's tag and attributes,
     * the engine says which mark the node carries, and the other marks go again.
     */
    async _markRef(ref, frame) {
        const describeRef = async () => (await this._dom({ read: "query", by: "ref", value: ref, include: ["attributes"] })).nodes[0];
        const node = await describeRef();
        if (!node)
            throw new ToolError("Element handle selector no longer resolves");
        const candidates = { engine: "pierce", query: domCandidateSelector(node) };
        const markIn = async path => {
            const tokens = await this._kit("markAll", [candidates], path);
            if (tokens.length === 0)
                return undefined;
            let own;
            try {
                const carried = ((await describeRef())?.attributes?.[lib.HANDLE_ATTRIBUTE] ?? "").split(/\s+/);
                own = tokens.find(token => carried.includes(token));
            } finally {
                const rest = tokens.filter(token => token !== own);
                if (rest.length > 0)
                    await this._kit("unmark", [rest], path).catch(() => {});
            }
            return own;
        };
        const own = await markIn(frame);
        if (own)
            return { token: own, frame };
        if (frame === null) {
            for (const child of await this._kit("frames", [])) {
                const token = await markIn(child.path).catch(() => undefined);
                if (token)
                    return { token, frame: child.path };
            }
        }
        const failure = new ToolError("This helper runs in the page, and page script cannot reach the element (it sits in a closed shadow root or in a frame of another site)");
        failure.kind = "inaccessible";
        throw failure;
    }

    /** Run a kit helper on the element `spec` names, marking an engine-only element (ref, observe id) first. */
    async _onKit(spec, frame, run) {
        if (spec.engine !== "ref" && spec.engine !== "id")
            return await run(spec, frame);
        const marked = await this._markRef(spec.engine === "ref" ? spec.ref : this._observedRef(spec.id), frame);
        try {
            return await run({ engine: "handle", token: marked.token }, marked.frame);
        } finally {
            await this._kit("unmark", [marked.token], marked.frame).catch(() => {});
        }
    }

    async _viewportSize() {
        const { viewport } = await this._dom({ read: "snapshot", limit: 1 });
        return { width: viewport.width, height: viewport.height };
    }

    async _viewportCentre() {
        const viewport = await this._viewportSize();
        return { x: viewport.width / 2, y: viewport.height / 2 };
    }

    // ─── Observation ──────────────────────────────────────────────────

    async _observe(opts = {}) {
        const { filter } = opts;
        if (filter !== undefined && typeof filter !== "string" && !(filter instanceof RegExp))
            throw new ToolError("tab.observe() filter must be a string or RegExp");
        let root;
        if (opts.selector) {
            const spec = this._spec(opts.selector);
            root = (await this._locate(spec, null))?.ref;
            if (root === undefined)
                throw new ToolError(`tab.observe: selector ${JSON.stringify(opts.selector)} matched no element`);
        }
        const snapshot = await this._dom({
            read: "snapshot",
            ...(root === undefined ? {} : { root }),
            ...(opts.includeAll ? { includeAll: true } : {}),
            ...(opts.viewportOnly ? { viewportOnly: true } : {}),
        }, opTimeouts().quickOpMs);
        const mapped = observationFrom(snapshot, opts.compact === true, opts.paths !== false);
        this._observed = mapped.refs;
        this._state.url = mapped.observation.url;
        this._state.title = snapshot.title;
        if (opts.paths !== false)
            await this._addObservationPaths(mapped);
        if (filter !== undefined) {
            // Filter only the displayed elements, after assigning ids and resolving look-alike paths.
            const { observation } = mapped;
            const elements = observation.elements;
            if (typeof filter === "string") {
                const needle = filter.toLowerCase();
                observation.elements = elements.filter(({ role, name, path, value }) =>
                    role.toLowerCase().includes(needle) || name?.toLowerCase().includes(needle)
                    || path?.toLowerCase().includes(needle) || (value !== undefined && String(value).toLowerCase().includes(needle)));
            } else {
                const pattern = new RegExp(filter);
                observation.elements = elements.filter(({ role, name, path }) => {
                    pattern.lastIndex = 0;
                    return pattern.test(`${role} ${name} ${path ?? ""}`);
                });
            }
            lib.observationFilters.set(observation, {
                label: typeof filter === "string" ? JSON.stringify(filter) : String(filter),
                total: elements.length,
            });
        }
        return mapped;
    }

    /**
     * Give each observed element whose role and name another shares, or that sits in a menu, a `path`: the menu
     * items, headings and named regions above it, then its name. Only these are resolved, so a page of distinct
     * controls costs nothing.
     */
    async _addObservationPaths(mapped) {
        const entries = mapped.observation.elements;
        const counts = new Map();
        for (const entry of entries) {
            if (entry.name)
                counts.set(`${entry.role}\n${entry.name}`, (counts.get(`${entry.role}\n${entry.name}`) ?? 0) + 1);
        }
        const wanted = new Map();
        const tags = new Set();
        for (const entry of entries) {
            if (!entry.name || ((counts.get(`${entry.role}\n${entry.name}`) ?? 0) < 2 && !mapped.inMenu.has(entry.id)))
                continue;
            wanted.set(mapped.refs.get(entry.id), entry);
            const tag = mapped.tags[entry.id - 1];
            tags.add(tag && SIMPLE_NAME.test(tag) ? tag : "*");
            if (wanted.size === OBSERVE_PATH_LIMIT)
                break;
        }
        if (!wanted.size)
            return;

        // Only the main document's light DOM could yield paths. Join its page elements with native refs in
        // one read, rather than describing and marking each ref and probing frames that cannot yield a path.
        const attribute = lib.HANDLE_ATTRIBUTE;
        const prefix = `observe-${Math.random().toString(36).slice(2)}-`;
        try {
            const count = await this._eval(lib.MARK_MENU_PATHS_SOURCE, [attribute, prefix, tags.has("*") ? "*" : [...tags].join(",")]);
            if (!count)
                return;
            const { nodes } = await this._dom({ read: "query", by: "attribute", attribute, value: prefix, limit: count, include: ["attributes"] }, opTimeouts().quickOpMs);
            const targets = [];
            const matched = [];
            for (const node of nodes) {
                const entry = wanted.get(node.ref);
                if (!entry)
                    continue;
                const token = node.attributes?.[attribute]?.split(/\s+/).find(token => token.startsWith(prefix));
                if (!token)
                    continue;
                matched.push(entry);
                targets.push([token, domCandidateSelector(node)]);
            }
            const paths = await this._eval(lib.MENU_PATHS_SOURCE, [attribute, prefix, targets]);
            matched.forEach((entry, index) => {
                const path = paths[index];
                if (!path.length)
                    return;
                entry.path = [...path, entry.name].join(MENU_SEPARATOR);
                // `path` sits before `states`, as omp lists an element's fields.
                const states = entry.states;
                delete entry.states;
                entry.states = states;
            });
        } catch (error) {
            await this._eval(lib.MENU_PATHS_SOURCE, [attribute, prefix, []]).catch(() => {});
            throw error;
        }
    }

    // ─── Input helpers ────────────────────────────────────────────────

    _mouseStep(action, point, button, clicks) {
        return { type: "mouse", action, x: point.x, y: point.y, button, ...(clicks === undefined ? {} : { clicks }), mods: [...this._mods] };
    }

    async _clickPoint(point, button, count) {
        const steps = [this._mouseStep("move", point, button, 0)];
        for (let click = 1; click <= count; click++)
            steps.push(this._mouseStep("down", point, button, click), this._mouseStep("up", point, button, click));
        this._pointer = { x: point.x, y: point.y };
        await this._input(steps);
    }

    _button(name) {
        const button = name ?? "left";
        if (button === "back" || button === "forward")
            throw this._unsupported("mouseDown", `the ${button} mouse button cannot be synthesised (left, right, middle only)`);
        if (button !== "left" && button !== "right" && button !== "middle")
            throw new ToolError(`Unknown mouse button ${JSON.stringify(name)}; use "left", "right" or "middle"`);
        return button;
    }

    async _clickSelector(label, selector, frame, count, button, waitUnobscured) {
        const pressed = this._button(button);
        const timeout = waitUnobscured === undefined ? undefined : clickTimeout(waitUnobscured);
        const box = await this._resolve(label, selector, count === 2 ? "dblclick" : "click", { frame, timeout, waitUnobscured });
        await this._clickPoint(box, pressed, count);
    }

    async _checkedState(spec, frame) {
        const node = await this._first(spec, frame, ["checked"]);
        if (!node)
            throw new ToolError(`No element matches ${JSON.stringify(spec)}`);
        if (node.checked === undefined)
            throw new ToolError("tab.check() requires a checkbox, radio, or ARIA switch");
        return node.checked === true;
    }

    async _setChecked(selector, desired, frame) {
        const label = `tab.${desired ? "check" : "uncheck"}(${describe(selector)})`;
        const spec = this._spec(selector);
        const box = await this._resolve(label, spec, "check", { frame });
        const control = { engine: "ref", ref: box.labeledControlRef ?? box.ref };
        if ((await this._checkedState(control, frame)) === desired)
            return;
        await this._clickPoint(box, "left", 1);
        const latest = await this._locate(spec, frame);
        if (!latest || (await this._checkedState({ engine: "ref", ref: latest.ref }, frame)) !== desired)
            throw new ToolError(`${label} clicked the element but it is still ${desired ? "unchecked" : "checked"}`);
    }

    async _focus(selector, frame) {
        const label = `tab.focus(${describe(selector)})`;
        const spec = this._spec(selector);
        const target = await this._resolve(label, spec, "focus", { frame });
        const states = target.node.states ?? [];
        if (states.includes("editable") && !states.includes("disabled")) {
            const editable = await this._resolve(label, { engine: "ref", ref: target.ref }, "type", { frame });
            await this._clickPoint(editable, "left", 1);
            return;
        }
        await this._onKit(spec, frame, (kitSpec, kitFrame) => this._kit("focus", [kitSpec], kitFrame));
    }

    async _fill(selector, value, frame) {
        const spec = this._spec(selector);
        const text = String(value);
        const label = `tab.fill(${describe(selector)})`;
        const found = await this._locate(spec, frame);
        const first = found && await this._first({ engine: "ref", ref: found.ref }, frame, ["attributes"]);
        if (first && (first.tag === "select" || (first.tag === "input" && PICKED_INPUT_TYPES[(first.attributes?.type ?? "").toLowerCase()] === true))) {
            const picked = await this._resolve(label, spec, "point", { frame, enabled: true });
            await this._onKit({ engine: "ref", ref: picked.ref }, frame, (kitSpec, kitFrame) => this._kit("prepareFill", [kitSpec, text], kitFrame));
            return;
        }
        await this._clickPoint(await this._resolve(label, spec, "fill", { frame }), "left", 1);
        await this._op("edit", { action: "selectAll" });
        await this._input(text.length > 0 ? [{ type: "text", text }] : pressSteps("Backspace", this._mods));
    }

    async _type(selector, text, frame) {
        const spec = this._spec(selector);
        const box = await this._resolve(`tab.type(${describe(selector)})`, spec, "type", { frame });
        await this._clickPoint(box, "left", 1);
        await this._input(typeSteps(String(text), this._mods));
    }

    async _press(keyArg, optsArg, frame) {
        const { key, opts } = pressArgs(keyArg, optsArg);
        if (opts?.selector)
            await this._focus(opts.selector, frame);
        await this._input(pressSteps(key, this._mods));
    }

    async _hover(selector, frame) {
        const box = await this._resolve(`tab.hover(${describe(selector)})`, selector, "hover", { frame });
        this._pointer = { x: box.x, y: box.y };
        await this._input([this._mouseStep("move", box, "left", 0)]);
    }

    async _select(selector, values) {
        const choices = normalizeSelectOptions(values);
        const spec = this._spec(selector);
        await this._resolve(`tab.select(${describe(selector)})`, spec, "point");
        return await this._onKit(spec, null, (kitSpec, kitFrame) => this._kit("select", [kitSpec, choices], kitFrame));
    }

    async _scrollIntoView(selector, frame = null) {
        await this._resolve(`tab.scrollIntoView(${describe(selector)})`, selector, "point", { frame, domScroll: true });
    }

    async _highlight(selector, opts = {}) {
        const duration = opts.duration ?? 2_000;
        if (!Number.isFinite(duration) || duration < 0)
            throw new ToolError("highlight duration must be a non-negative number");
        const spec = this._spec(selector);
        await this._resolve(`tab.highlight(${describe(selector)})`, spec, "point");
        const id = `omp-highlight-${lib.randomId()}`;
        const overlayFrame = await this._onKit(spec, null, async (kitSpec, kitFrame) => {
            await this._kit("highlight", [kitSpec, id], kitFrame);
            return kitFrame;
        });
        try {
            await lib.sleep(duration);
        } finally {
            await this._kit("removeOverlay", [id], overlayFrame).catch(() => {});
        }
    }

    // ─── Reads ────────────────────────────────────────────────────────

    async _text(selector = "body", frame = null) {
        const node = await this._first(this._spec(selector), frame, ["text"]);
        return node ? (node.text ?? "").trim() : null;
    }

    async _html(selector = "body", frame = null) {
        const node = await this._first(this._spec(selector), frame, ["html"]);
        return node ? innerHtmlOf(node.html ?? "", node.tag ?? "") : null;
    }

    async _value(selector, frame = null) {
        const node = await this._first(this._spec(selector), frame, ["value"]);
        if (!node)
            return null;
        return node.value ?? (FORM_VALUE_TAGS[node.tag ?? ""] ? "" : null);
    }

    async _attr(selector, name, frame = null) {
        const node = await this._first(this._spec(selector), frame, ["attributes"]);
        return node?.attributes?.[name] ?? null;
    }

    async _count(selector, frame = null) {
        return (await this._query(this._spec(selector), frame, { limit: 1 })).total;
    }

    async _box(selector, frame = null) {
        const rect = (await this._first(this._spec(selector), frame))?.rect;
        return rect && rect[2] > 0 && rect[3] > 0 ? { x: rect[0], y: rect[1], width: rect[2], height: rect[3] } : null;
    }

    async _isVisible(selector, frame = null) {
        const found = await this._locate(this._spec(selector), frame);
        if (!found)
            return false;
        const { state } = await this._dom({ read: "resolve", ref: found.ref, action: "none", stable: 0 });
        return state !== "detached" && state !== "hidden";
    }

    async _isEnabled(selector, frame = null) {
        const node = await this._first(this._spec(selector), frame);
        return node !== undefined && !node.states?.includes("disabled");
    }

    async _isChecked(selector, frame = null) {
        return (await this._first(this._spec(selector), frame, ["checked"]))?.checked === true;
    }

    // ─── Waits ────────────────────────────────────────────────────────

    async _waitFor(selector, opts, frame) {
        const spec = this._spec(selector);
        const label = `tab.waitFor(${describe(selector)})`;
        const nodes = await this._waitNative(label, spec, frame, "visible", waitTimeout(opts?.timeout), opts?.timeout === undefined);
        return new ElementHandle(this, await this._waitedSpec(spec, frame, nodes, true), frame, label);
    }

    async _waitForSelector(selector, opts, frame) {
        const spec = this._spec(selector);
        const state = opts?.hidden ? "hidden" : opts?.visible ? "visible" : "attached";
        const label = `tab.waitForSelector(${describe(selector)})`;
        const nodes = await this._waitNative(label, spec, frame, state, waitTimeout(opts?.timeout), opts?.timeout === undefined);
        if (state === "hidden")
            return null;
        return new ElementHandle(this, await this._waitedSpec(spec, frame, nodes, state === "visible"), frame, label);
    }

    async _waitForText(text, opts = {}) {
        const regex = text instanceof RegExp;
        if (!regex && (typeof text !== "string" || !text))
            throw new ToolError("tab.waitForText() expects a string or RegExp");
        const label = `tab.waitForText(${regex ? String(text) : JSON.stringify(text)})`;
        const timeoutMs = waitTimeout(opts.timeout);
        const root = opts.selector ? this._spec(opts.selector) : null;
        if (regex) {
            const matches = String.raw`(el, source, flags) => new RegExp(source, flags).test((el.innerText ?? '').replace(/\p{White_Space}+/gu, ' ').replace(/^ | $/g, ''))`;
            const args = [text.source, text.flags.replace("g", "")];
            await this._poll(label, timeoutMs, async () => {
                if (root) {
                    const found = await this._locate(root, null);
                    if (!found)
                        return undefined;
                    return await this._evaluateOnElement({ engine: "ref", ref: found.ref }, matches, args, null) ? true : undefined;
                }
                return await this._eval(`(source, flags) => document.body && (${matches})(document.body, source, flags)`, args) ? true : undefined;
            });
            return;
        }
        const started = lib.now();
        const within = root ? (await this._waitNative(label, root, null, "attached", timeoutMs))[0]?.ref : undefined;
        const query = { by: "text", value: text, ...(opts.exact ? { exact: true } : {}), ...(within === undefined ? {} : { root: within }) };
        const waited = await this._waitRead(label, timeoutMs, query, "attached", timeoutMs - (lib.now() - started));
        if (!waited.matched)
            throw new ToolError(`${label} timed out after ${Math.round(timeoutMs)}ms`);
    }

    async _waitForUrl(pattern, opts = {}) {
        const matches = lib.urlMatcher(parseUrlPattern(pattern));
        let iteration = 0;
        return await this._poll(`tab.waitForUrl(${String(pattern)})`, waitTimeout(opts.timeout), async () => {
            if (++iteration % 4 === 0)
                await this._refreshState();
            return matches(this._state.url) ? this._state.url : undefined;
        }, { pull: true, timeoutNote: () => `the URL is ${this._state.url}` });
    }

    async _waitForNavigation(opts = {}) {
        const timeoutMs = waitTimeout(opts.timeout ?? undefined);
        await this._pull();
        const since = this._cursor;
        await this._awaitNavigation("tab.waitForNavigation()", since, normalizeWaitUntil(opts.waitUntil), timeoutMs, { requireChange: true, startUrl: this._state.url, leavesBlank: false });
        const response = this._documentResponse;
        return response && response.seq > since ? response : null;
    }

    async _waitForFunction(fn, opts, args) {
        const interval = typeof opts?.polling === "number" && opts.polling > 0 ? opts.polling : 100;
        const label = "page.waitForFunction()";
        return await this._poll(label, waitTimeout(opts?.timeout), async () => {
            const value = await this._evalUser(label, fn, args, null);
            return value || undefined;
        }, { interval });
    }

    // ─── Element handles ──────────────────────────────────────────────

    async _id(id) {
        if (!Number.isInteger(id))
            throw new ToolError(`tab.id() expects an element id from the last tab.observe(), got ${lib.inspect(id)}`);
        const spec = { engine: "id", id };
        await this._query(spec, null, { limit: 1 });
        return new ElementHandle(this, { engine: "ref", ref: this._observedRef(id) }, null, `tab.id(${id})`);
    }

    async _ref(id) {
        const ref = parseAriaRefSelector(String(id)) ?? String(id).trim();
        const held = await this._refThroughKit({ engine: "ariaRef", ref }, null);
        if (held === null)
            throw new ToolError(`Unknown ARIA ref ${JSON.stringify(ref)}. Run tab.ariaSnapshot() to refresh refs (they renumber each snapshot).`);
        return new ElementHandle(this, { engine: "ref", ref: held }, null, `tab.ref(${JSON.stringify(ref)})`);
    }

    async _firstHandle(selector) {
        const ref = (await this._first(this._spec(selector), null))?.ref;
        return ref === undefined ? null : new ElementHandle(this, { engine: "ref", ref }, null, `page.$(${JSON.stringify(selector)})`);
    }

    async _handlesFor(selector) {
        const { nodes } = await this._query(this._spec(selector), null, { limit: HANDLE_LIMIT });
        return nodes.flatMap(node => (node.ref === undefined ? [] : [new ElementHandle(this, { engine: "ref", ref: node.ref }, null, `page.$$(${JSON.stringify(selector)})`)]));
    }

    async _evaluateOnElement(spec, fn, args, frame, world = "page") {
        return await this._onKit(spec, frame, async (kitSpec, kitFrame) => {
            const source = typeof fn === "function" ? functionSource(fn) : String(fn);
            const token = await this._kit("mark", [kitSpec], kitFrame);
            if (!token)
                throw new ToolError("Element handle selector no longer resolves");
            const wrapper = `async function (token, args) {
                const find = root => {
                    const direct = root.querySelector('[${lib.HANDLE_ATTRIBUTE}~="' + CSS.escape(token) + '"]');
                    if (direct) return direct;
                    for (const node of root.querySelectorAll("*")) {
                        if (node.shadowRoot) {
                            const found = find(node.shadowRoot);
                            if (found) return found;
                        }
                    }
                    return null;
                };
                const element = find(document);
                if (!element) throw new Error("Element handle selector no longer resolves");
                return await (${source})(element, ...args);
            }`;
            try {
                return await this._eval(wrapper, [token, withoutTrailingUndefined(args)], { world, frame: kitFrame });
            } catch (error) {
                if (error?.kind === "js")
                    throw new ToolError(`elementHandle.evaluate() threw a JavaScript exception:\n${pageErrorText(error)}`);
                throw error;
            } finally {
                await this._kit("unmark", [token], kitFrame).catch(() => {});
            }
        });
    }

    // ─── Screenshots ──────────────────────────────────────────────────

    /**
     * Capture image bytes (base64): viewport, full page or an element, at `scale` image pixels per CSS pixel.
     * Resolves `{ data, mime, width, height }`.
     */
    async _capture(opts, frame = null) {
        const fields = { scale: opts.scale ?? 1, format: opts.format ?? "png" };
        if (fields.format === "jpeg")
            fields.quality = opts.quality ?? 80;
        if (opts.selector !== undefined) {
            const { ref, node } = await this._resolve(`tab.screenshot(${describe(opts.selector)})`, opts.selector, "point", { frame });
            const [x, y, elementWidth, elementHeight] = node.rect;
            const rect = { x, y, width: elementWidth, height: elementHeight };
            const { width, height } = this._state.viewport;
            if (x < 0 || y < 0 || x + elementWidth > width || y + elementHeight > height) {
                // Full capture enlarges the viewport. Keep the viewport's crop if that could move a fixed or sticky
                // ancestor, or if script cannot inspect the whole ancestor chain.
                const scroll = await this._evaluateOnElement({ engine: "ref", ref }, element => {
                    for (let ancestor = element; ancestor;) {
                        const view = ancestor.ownerDocument.defaultView;
                        const { position } = view.getComputedStyle(ancestor);
                        if (position === "fixed" || position === "sticky")
                            return null;
                        const parent = ancestor.assignedSlot || ancestor.parentElement || ancestor.getRootNode().host;
                        if (!parent && view === view.top)
                            return [view.scrollX, view.scrollY];
                        ancestor = parent || view.frameElement;
                    }
                    return null;
                }, [], frame, "isolated").catch(error => {
                    if (error?.kind !== "inaccessible")
                        throw error;
                    return null;
                });
                if (scroll) {
                    // A full capture crops in document coordinates, not viewport coordinates.
                    rect.x += scroll[0];
                    rect.y += scroll[1];
                    fields.full = true;
                } else {
                    rect.x = Math.max(0, x);
                    rect.y = Math.max(0, y);
                    rect.width = Math.min(width, x + elementWidth) - rect.x;
                    rect.height = Math.min(height, y + elementHeight) - rect.y;
                }
            }
            if (rect.width <= 0 || rect.height <= 0)
                throw new ToolError("Screenshot selector did not resolve to a visible element");
            fields.rect = rect;
        } else if (opts.fullPage) {
            fields.full = true;
        }
        const capture = () => this._op("capture", { ...fields, failUnresponsive: true }, { timeoutMs: opTimeouts().quickOpMs });
        const answer = await capture().catch(async error => {
            // A navigation, scroll or resize may not have drawn its next frame yet.
            if (error?.kind !== "failed" || !error.message.includes("drew no frame"))
                throw error;
            await lib.sleep(250);
            return await capture();
        });
        if (!lib.isRecord(answer) || typeof answer.data !== "string")
            throw new ToolError(`${PRODUCT} capture answered without image data`);
        return answer;
    }

    /** The CSS size a capture of `opts` covers, to size it for the model. */
    async _captureArea(opts, frame) {
        if (opts.selector !== undefined)
            return null;
        const snapshot = await this._dom({ read: "snapshot", limit: 1 });
        if (opts.fullPage)
            return { width: Math.max(snapshot.scroll.scrollWidth, snapshot.viewport.width), height: Math.max(snapshot.scroll.scrollHeight, snapshot.viewport.height) };
        return { width: snapshot.viewport.width, height: snapshot.viewport.height };
    }
}

lib.Tab = Tab;
/** Functions run as a tab opens, before its first navigation: `(tab, openOptions) => Promise`. */
lib.tabOpenHooks = [];
/** Functions run as a tab closes: `(tab) => Promise`. */
lib.tabCloseHooks = [];

function normalizeWaitUntil(waitUntil) {
    if (waitUntil === undefined || waitUntil === null)
        return "load";
    if (waitUntil === "networkidle")
        return "networkidle0";
    if (waitUntil === "load" || waitUntil === "domcontentloaded" || waitUntil === "networkidle0" || waitUntil === "networkidle2")
        return waitUntil;
    throw new ToolError(`waitUntil must be "load", "domcontentloaded", "networkidle0" or "networkidle2", got ${JSON.stringify(waitUntil)}`);
}
lib.normalizeWaitUntil = normalizeWaitUntil;

function closedTab(name) {
    const quoted = JSON.stringify(name);
    return new ToolError(`Tab ${quoted} is not open (never opened, or closed since). Open it with await browser.open({ name: ${quoted} }), passing the url it was opened with.`);
}
lib.closedTab = closedTab;

// ─── Element handles ─────────────────────────────────────────────────────

/** An element the tab resolved (`tab.id(n)`, `tab.ref(…)`, `waitFor`, `page.$`): its methods act on it. */
class ElementHandle {
    #tab;
    #spec;
    #frame;
    #label;
    #scope;

    constructor(tab, spec, frame, label, scope = undefined) {
        this.#tab = tab;
        this.#spec = spec;
        this.#frame = frame;
        this.#label = label;
        this.#scope = scope;
    }

    /** This element for a `tab.run` with cancel scope `scope`: its calls stop when the run does. */
    _scoped(scope) {
        return scope ? new ElementHandle(this.#tab, this.#spec, this.#frame, this.#label, scope) : this;
    }

    /** The spec and frame for helpers of extension files. */
    get _target() {
        return { tab: this.#tab, spec: this.#spec, frame: this.#frame };
    }

    #call(method, run) {
        return lib.publicCall(`element on tab ${JSON.stringify(this.#tab.name)}.${method}()`, () => this.#tab._call(run, this.#scope));
    }

    toString() {
        return `<element ${this.#label} on ${this.#tab.name}>`;
    }

    [lib.inspectCustom]() {
        return this.toString();
    }

    click(options) { return this.#call("click", () => this.#tab.click(this.#spec, options, this.#frame)); }
    dblclick(options) { return this.#call("dblclick", () => this.#tab._clickSelector(`tab.dblclick(${describe(this.#spec)})`, this.#spec, this.#frame, 2, "left", options?.waitUnobscured)); }
    check() { return this.#call("check", () => this.#tab._setChecked(this.#spec, true, this.#frame)); }
    uncheck() { return this.#call("uncheck", () => this.#tab._setChecked(this.#spec, false, this.#frame)); }
    highlight(options) { return this.#call("highlight", () => this.#tab._highlight(this.#spec, options)); }
    type(text) { return this.#call("type", () => this.#tab._type(this.#spec, text, this.#frame)); }
    fill(value) { return this.#call("fill", () => this.#tab._fill(this.#spec, value, this.#frame)); }
    press(key) { return this.#call("press", () => this.#tab._press(key, { selector: this.#spec }, this.#frame)); }
    hover() { return this.#call("hover", () => this.#tab._hover(this.#spec, this.#frame)); }
    focus() { return this.#call("focus", () => this.#tab._focus(this.#spec, this.#frame)); }
    select(...values) { return this.#call("select", () => this.#tab._select(this.#spec, values)); }
    uploadFile(...paths) { return this.#call("uploadFile", () => this.#tab.uploadFile(this.#spec, ...paths)); }
    scrollIntoView() { return this.#call("scrollIntoView", () => this.#tab._scrollIntoView(this.#spec, this.#frame)); }
    boundingBox() { return this.#call("boundingBox", () => this.#tab._box(this.#spec, this.#frame)); }
    isVisible() { return this.#call("isVisible", () => this.#tab._isVisible(this.#spec, this.#frame)); }
    isHidden() { return this.#call("isHidden", async () => !(await this.#tab._isVisible(this.#spec, this.#frame))); }
    async text() { return (await this.#call("text", () => this.#tab._text(this.#spec, this.#frame))) ?? ""; }
    async html() { return (await this.#call("html", () => this.#tab._html(this.#spec, this.#frame))) ?? ""; }
    value() { return this.#call("value", () => this.#tab._value(this.#spec, this.#frame)); }
    attr(name) { return this.#call("attr", () => this.#tab._attr(this.#spec, name, this.#frame)); }
    async styles(props) { return (await this.#call("styles", () => this.#tab.styles(this.#spec, props))) ?? {}; }
    isEnabled() { return this.#call("isEnabled", () => this.#tab._isEnabled(this.#spec, this.#frame)); }
    isChecked() { return this.#call("isChecked", () => this.#tab._isChecked(this.#spec, this.#frame)); }
    evaluate(fn, ...args) { return this.#call("evaluate", () => this.#tab._evaluateOnElement(this.#spec, fn, args, this.#frame)); }
    async dispose() {}
}
lib.ElementHandle = ElementHandle;

/**
 * An element lookup usable before it settles: every method call waits for the handle, then calls it, so
 * `tab.id(n).click()` works, and `(await tab.id(n)).click()` still does. A thenable, not a Promise.
 */
lib.pendingElement = (pending, label) => {
    pending.catch(() => {});
    const settlement = {
        then: pending.then.bind(pending),
        catch: pending.catch.bind(pending),
        finally: pending.finally.bind(pending),
        toString: () => `<element ${label}>`,
        [lib.inspectCustom]: () => `<element ${label}>`,
    };
    return new Proxy(settlement, {
        get(target, property) {
            if (typeof property === "symbol" || Object.hasOwn(target, property))
                return target[property];
            return async (...args) => {
                const handle = await pending;
                const method = handle[property];
                if (typeof method !== "function")
                    throw new ToolError(`element.${property} is not a function`);
                return await method.apply(handle, args);
            };
        },
    });
};

// ─── Screenshot output (screenshot.ts) ───────────────────────────────────

const SCREENSHOT_OPTION_KEYS = ["selector", "fullPage", "silent", "annotate", "format", "quality", "ifChanged", "threshold", "path"];

function validateScreenshotOptions(opts) {
    if (!isPlainOptions(opts))
        throw new ToolError("tab.screenshot() takes an options object: screenshot({selector?, fullPage?, silent?, annotate?, format?, quality?, ifChanged?, threshold?, path?})");
    for (const key in opts) {
        if (!SCREENSHOT_OPTION_KEYS.includes(key))
            throw new ToolError(`tab.screenshot() has no ${JSON.stringify(key)} option; it takes ${SCREENSHOT_OPTION_KEYS.join(", ")}`);
    }
    if (opts.format !== undefined && !["png", "jpeg", "webp"].includes(opts.format))
        throw new ToolError("tab.screenshot() format must be one of png, jpeg, webp");
    if (opts.format === "webp")
        throw new ToolError('tab.screenshot() format "webp" is Chromium-only; use "png" or "jpeg" here');
    if (opts.path !== undefined && (typeof opts.path !== "string" || !opts.path))
        throw new ToolError("tab.screenshot() path must be a non-empty file path");
    if (opts.quality !== undefined) {
        if (opts.format !== "jpeg")
            throw new ToolError('Screenshot quality is only valid with format: "jpeg" or "webp"');
        if (!Number.isInteger(opts.quality) || opts.quality < 0 || opts.quality > 100)
            throw new ToolError("Screenshot quality must be an integer from 0 to 100");
    }
    if (opts.threshold !== undefined && (!Number.isFinite(opts.threshold) || opts.threshold < 0 || opts.threshold > 1))
        throw new ToolError("Screenshot threshold must be a finite number from 0 to 1");
}

/** Whether `path` is absolute: `/…`, or on Windows a drive (`C:\\…`, `C:/…`) or UNC (`\\\\server\\share`) path. */
lib.isAbsolutePath = path => /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(String(path));

/** The separator of the system's paths, as the host's working directory spells them. */
const pathSeparator = () => (/^[A-Za-z]:\\|^\\\\/.test(host.cwd()) ? "\\" : "/");

/** `parts` joined onto directory `dir` with the system's separator (no doubled separators). */
lib.joinPath = (dir, ...parts) => {
    const separator = pathSeparator();
    return [String(dir).replace(/[\\/]+$/, ""), ...parts.map(part => String(part).replace(/^[\\/]+|[\\/]+$/g, ""))].join(separator);
};

/** The last component of `path`, whichever separator it uses. */
lib.baseName = path => String(path).replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";

/** `path` against the process's working directory; `~` and `~/…` against the home directory. */
lib.resolvePath = path => {
    const text = String(path);
    if (lib.isAbsolutePath(text))
        return text;
    if (text === "~")
        return host.homeDir();
    if (/^~[\\/]/.test(text))
        return lib.joinPath(host.homeDir(), text.slice(2));
    return lib.joinPath(host.cwd(), text.replace(/^\.[\\/]/, ""));
};

/** A path for the user to read: under the working directory relative to it. */
lib.shortenPath = path => {
    const cwd = host.cwd().replace(/[\\/]+$/, "");
    const text = String(path);
    return text.length > cwd.length + 1 && text.startsWith(cwd) && /[\\/]/.test(text[cwd.length]) ? text.slice(cwd.length + 1) : text;
};

/** The fraction of pixels that differ between two PNG captures (base64). */
function pixelChangeRatio(previous, current) {
    const before = host.decodeImage(previous);
    const after = host.decodeImage(current);
    if (before.width !== after.width || before.height !== after.height)
        return 1;
    const total = before.width * before.height;
    if (total === 0)
        return 0;
    let changed = 0;
    for (let index = 0; index < before.data.length; index += 4) {
        if (Math.abs(before.data[index] - after.data[index]) > 2 || Math.abs(before.data[index + 1] - after.data[index + 1]) > 2 || Math.abs(before.data[index + 2] - after.data[index + 2]) > 2 || Math.abs(before.data[index + 3] - after.data[index + 3]) > 2)
            changed++;
    }
    return changed / total;
}
lib.pixelChangeRatio = pixelChangeRatio;

function formatScreenshotLegend(targets) {
    const lines = targets.map(target => `[${target.id}] ${target.role}${target.name ? ` ${JSON.stringify(target.name)}` : ""}`);
    return ["[Screenshot annotation legend — page-derived text]", ...lines, "[End screenshot annotation legend]"].join("\n");
}

/**
 * `tab.screenshot()`: the capture shown to the model in CSS pixels (scaled down only past 2000 px a side, when
 * pointer positions on it are mapped back), a line saying what it is, the file it was saved to (`path`: the full
 * device-resolution capture).
 */
Tab.prototype._screenshot = async function (opts = {}, frame = null) {
    validateScreenshotOptions(opts);
    const threshold = opts.threshold ?? 0;
    const changeDetection = opts.ifChanged === true || opts.threshold !== undefined;
    const format = opts.format ?? "png";
    const mime = format === "jpeg" ? "image/jpeg" : "image/png";
    const area = opts.selector !== undefined ? "element" : opts.fullPage ? "page" : "viewport";
    let annotation;
    const legend = [];
    if (opts.annotate) {
        const observed = await this._observe({ paths: false });
        const targets = Array.from(observed.rects, ([id, rect]) => ({ id, x: rect[0], y: rect[1], width: rect[2], height: rect[3] }));
        annotation = await this._kit("annotate", [targets]);
        for (const box of annotation.boxes) {
            const element = observed.observation.elements.find(candidate => candidate.id === box.id);
            legend.push({ ...box, role: element?.role ?? "generic", name: element?.name });
        }
    }
    const size = await this._captureArea(opts, frame);
    const edge = size ? Math.max(size.width, size.height) : 0;
    const shownScale = edge > SCREENSHOT_MAX_EDGE ? SCREENSHOT_MAX_EDGE / edge : 1;
    const deviceScale = this._state.viewport.deviceScaleFactor ?? 1;
    let shown;
    let kept;
    let comparison;
    try {
        const capture = { selector: opts.selector, fullPage: opts.fullPage, format, quality: opts.quality };
        shown = await this._capture({ ...capture, scale: shownScale }, frame);
        if (opts.path !== undefined && deviceScale !== shownScale)
            kept = await this._capture({ ...capture, scale: deviceScale }, frame);
        comparison = format === "png" ? shown : changeDetection ? await this._capture({ ...capture, format: "png", scale: shownScale }, frame) : undefined;
    } finally {
        if (annotation)
            await this._kit("removeOverlay", [annotation.token]).catch(() => {});
    }
    let change;
    if (changeDetection) {
        const scope = opts.selector ? `selector:${opts.selector}` : opts.fullPage ? "fullPage" : "page";
        const previous = this._screenshotHistory.get(scope);
        const ratio = previous ? pixelChangeRatio(previous.png, comparison.data) : 1;
        const changed = !previous || ratio > threshold;
        const revision = previous ? previous.revision + (changed ? 1 : 0) : 1;
        this._screenshotHistory.set(scope, { png: comparison.data, revision });
        change = { changed, revision, pixelChangeRatio: ratio };
        if (!changed)
            return change;
    }
    const ext = format === "jpeg" ? "jpg" : "png";
    const dest = opts.path !== undefined ? lib.resolvePath(opts.path) : lib.joinPath(host.tempDir(), `abkit-screenshot-${lib.randomId().slice(0, 16)}.${ext}`);
    host.writeFile(dest, (kept ?? shown).data, "base64");
    if (opts.silent)
        return change ? { ...change, path: dest } : dest;
    let line = `Screenshot ${shown.width}x${shown.height}`;
    if (opts.path !== undefined)
        line += `, full size saved to ${lib.shortenPath(dest)}`;
    line += ".";
    let frameMap;
    if (shownScale !== 1 && size) {
        if (area === "viewport") {
            frameMap = { viewport: { width: size.width, height: size.height }, left: 0, top: 0, width: shown.width, height: shown.height };
            line += ` This image is the ${size.width}x${size.height} viewport rescaled: clickAt, mouseMove and drag points are positions on this image. Pass {css: true} with a position measured on the page (box, evaluate) instead of rescaling it.`;
        } else {
            line += ` Multiply image coordinates by ${(1 / shownScale).toFixed(2)} to get CSS pixels from the page's top-left corner (tab.clickAt takes viewport positions).`;
        }
    }
    lib.printLine([line, ...(opts.annotate ? [formatScreenshotLegend(legend)] : [])].join("\n"));
    lib.image(shown.data, shown.mime ?? mime);
    if (area === "viewport")
        this._pointerSpace.use(frameMap);
    return change ? { ...change, path: dest } : dest;
};
})();
