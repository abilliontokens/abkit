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

// Web Vitals and React introspection: `tab.vitals({reload?})`, `tab.reactEnable()`, `tab.reactTree({maxDepth?,
// includeHost?})`, `tab.reactInspect(id)`, `tab.reactRenders({action})`, `tab.reactSuspense({onlyDynamic?})`. omp's
// react/devtools-hook.ts, tree.ts, renders.ts, suspense.ts and vitals.ts, as TernTab runs them
// (tools/browser/tern/tern-tab.ts): page expressions in the main frame's page world, the observers and the minimal
// React DevTools hook made document-start scripts of the tab when first asked for.

(function () {
"use strict";

const lib = globalThis.__abhost.lib;
const { ToolError } = lib;

// ─── React DevTools hook (devtools-hook.ts) ──────────────────────────────

/** Page expression installing the minimal React DevTools hook; safe to run at document start or on a live page. */
const REACT_HOOK_INIT_SOURCE = `(() => {
	const existing = globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__;
	if (existing && existing.__ompReact) return true;
	const renderers = new Map();
	const roots = new Map();
	const fiberIds = new WeakMap();
	const fibersById = new Map();
	const dynamicSuspenseIds = new Set();
	let nextRendererId = 1;
	let nextFiberId = 1;
	const recording = { active: false, commits: 0, components: new Map() };

	const fiberName = fiber => {
		if (!fiber) return null;
		const type = fiber.type || fiber.elementType;
		if (typeof type === "string") return type;
		if (typeof type === "function") return type.displayName || type.name || "Anonymous";
		if (type && typeof type === "object") {
			const inner = type.type || type.render;
			return type.displayName || (inner && (inner.displayName || inner.name)) || null;
		}
		if (fiber.tag === 13) return "Suspense";
		if (fiber.tag === 7) return "Fragment";
		return null;
	};
	const FIBER_TYPES = {
		0: "function", 1: "class", 2: "function", 5: "host", 6: "host", 7: "fragment", 8: "mode", 9: "consumer",
		10: "provider", 11: "forwardRef", 12: "profiler", 13: "suspense", 14: "memo", 15: "memo", 16: "lazy",
		19: "suspense-list", 22: "offscreen", 23: "offscreen",
	};
	const fiberType = fiber => FIBER_TYPES[fiber.tag] || "other";
	const getFiberId = fiber => {
		let id = fiberIds.get(fiber);
		if (id === undefined && fiber.alternate) id = fiberIds.get(fiber.alternate);
		if (id === undefined) id = nextFiberId++;
		fiberIds.set(fiber, id);
		if (fiber.alternate) fiberIds.set(fiber.alternate, id);
		fibersById.set(id, fiber);
		return id;
	};
	const didRender = fiber => {
		const previous = fiber.alternate;
		if (!previous || fiber.flags !== 0) return true;
		return fiber.memoizedProps !== previous.memoizedProps || fiber.memoizedState !== previous.memoizedState;
	};
	const walkCommit = rootFiber => {
		const stack = rootFiber ? [rootFiber] : [];
		while (stack.length > 0) {
			const fiber = stack.pop();
			const id = getFiberId(fiber);
			if (fiber.tag === 13 && fiber.memoizedState != null) dynamicSuspenseIds.add(id);
			if (recording.active && didRender(fiber)) {
				const kind = fiberType(fiber);
				const name = fiberName(fiber);
				if (name && kind !== "host" && kind !== "fragment" && kind !== "mode" && kind !== "offscreen") {
					const previous = recording.components.get(name) || { name, renders: 0, totalMs: 0 };
					previous.renders += 1;
					previous.totalMs += typeof fiber.actualDuration === "number" ? fiber.actualDuration : 0;
					recording.components.set(name, previous);
				}
			}
			if (fiber.sibling) stack.push(fiber.sibling);
			if (fiber.child) stack.push(fiber.child);
		}
	};
	const hook = {
		supportsFiber: true,
		renderers,
		inject(renderer) {
			const id = nextRendererId++;
			renderers.set(id, renderer);
			roots.set(id, new Set());
			return id;
		},
		getFiberRoots(rendererId) {
			if (!roots.has(rendererId)) roots.set(rendererId, new Set());
			return roots.get(rendererId);
		},
		onCommitFiberRoot(rendererId, root) {
			this.getFiberRoots(rendererId).add(root);
			walkCommit(root && root.current);
			if (recording.active) recording.commits += 1;
			const vitals = globalThis.__ompBrowserVitals;
			if (vitals && !vitals.hydration) vitals.hydration = { framework: "React", hydratedAt: performance.now() };
		},
		onCommitFiberUnmount(_rendererId, fiber) {
			const id = fiberIds.get(fiber);
			if (id !== undefined) fibersById.delete(id);
		},
	};
	Object.defineProperty(hook, "__ompReact", {
		value: { roots, fiberIds, fibersById, dynamicSuspenseIds, recording, fiberName, fiberType, getFiberId },
	});
	try {
		Object.defineProperty(globalThis, "__REACT_DEVTOOLS_GLOBAL_HOOK__", { value: hook, configurable: true });
	} catch {
		globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__ = hook;
	}
	return true;
})()`;

/** Page expression reporting whether the hook is installed and the first renderer's React version. */
const REACT_ENABLE_READ_SOURCE = `(() => {
	const hook = globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__;
	if (!hook || !hook.__ompReact) return { installed: false };
	const renderer = [...hook.renderers.values()].find(entry => entry && typeof entry.version === "string");
	return { installed: true, reactVersion: renderer && renderer.version };
})()`;

/** Unwrap a page-side React helper result or throw the shared missing-hook error. */
function requireReactHookResult(result) {
    if (result.missingHook || result.value === undefined)
        throw new ToolError("React DevTools hook not installed — call tab.reactEnable() first");
    return result.value;
}

// ─── Tree and inspection (tree.ts) ───────────────────────────────────────

/** Opens a page expression that bails with `{ missingHook: true }` unless the hook is installed. */
const HOOK_PRELUDE = `(() => {
	const hook = globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__;
	if (!hook || !hook.__ompReact) return { missingHook: true };
	const internals = hook.__ompReact;`;

const TREE_SOURCE_BODY = `
	const maxDepth = Number.isFinite(options.maxDepth) ? Math.max(0, Math.min(100, Math.floor(options.maxDepth))) : 20;
	const primitive = value => {
		if (value === null || typeof value === "boolean" || typeof value === "number") return value;
		if (typeof value === "string") return value.length > 160 ? value.slice(0, 157) + "..." : value;
		if (typeof value === "undefined") return "undefined";
		if (typeof value === "function") return "[Function]";
		if (Array.isArray(value)) return "[Array(" + value.length + ")]";
		return "[Object]";
	};
	const summarizeProps = props => {
		if (!props || typeof props !== "object") return {};
		const summary = {};
		const keys = Object.keys(props).filter(key => key !== "children");
		for (const key of keys.slice(0, 20)) {
			try { summary[key] = primitive(props[key]); } catch { summary[key] = "[Unavailable]"; }
		}
		if (keys.length > 20) summary["..."] = "truncated";
		return summary;
	};
	const visit = (fiber, depth) => {
		if (!fiber || depth > maxDepth) return [];
		const kind = internals.fiberType(fiber);
		const internalWrapper = kind === "fragment" || kind === "mode" || kind === "offscreen";
		const include = fiber.tag !== 3 && fiber.tag !== 6 && !internalWrapper && (options.includeHost === true || kind !== "host");
		const children = [];
		for (let child = fiber.child; child; child = child.sibling) children.push(...visit(child, include ? depth + 1 : depth));
		if (!include) return children;
		const name = internals.fiberName(fiber) || kind;
		const node = { id: internals.getFiberId(fiber), name, type: kind, props: summarizeProps(fiber.memoizedProps), children };
		if (fiber.key != null) node.key = String(fiber.key);
		return [node];
	};
	const value = [];
	for (const rendererRoots of internals.roots.values()) {
		for (const root of rendererRoots) value.push(...visit(root && root.current, 0));
	}
	return { value };
})()`;

const INSPECT_SOURCE_BODY = `
	if (!fiber) return { notFound: true };
	const bounded = (value, depth, seen) => {
		if (value === null || typeof value === "boolean" || typeof value === "number") return value;
		if (typeof value === "string") return value.length > 500 ? value.slice(0, 497) + "..." : value;
		if (typeof value === "undefined") return "undefined";
		if (typeof value === "bigint" || typeof value === "symbol") return String(value);
		if (typeof value === "function") return "[Function " + (value.name || "anonymous") + "]";
		if (typeof value !== "object") return String(value);
		if (depth >= 4) return Array.isArray(value) ? "[Array(" + value.length + ")]" : "[Object]";
		if (seen.has(value)) return "[Circular]";
		seen.add(value);
		if (Array.isArray(value)) {
			const result = value.slice(0, 20).map(item => bounded(item, depth + 1, seen));
			if (value.length > 20) result.push("... truncated");
			return result;
		}
		const result = {};
		const keys = Object.keys(value);
		for (const key of keys.slice(0, 20)) {
			try { result[key] = bounded(value[key], depth + 1, seen); } catch { result[key] = "[Unavailable]"; }
		}
		if (keys.length > 20) result["..."] = "truncated";
		return result;
	};
	const summarize = value => bounded(value, 0, new WeakSet());
	const hookKind = (name, hookNode) => {
		if (typeof name === "string" && name.length > 0) {
			const clean = name.startsWith("use") ? name.slice(3) : name;
			return clean || "Unknown";
		}
		const state = hookNode && hookNode.memoizedState;
		if (hookNode && hookNode.queue && typeof hookNode.queue.dispatch === "function") return "State";
		if (state && typeof state === "object" && "current" in state) return "Ref";
		if (state && typeof state === "object" && "create" in state && "deps" in state) return "Effect";
		if (Array.isArray(state) && state.length === 2 && Array.isArray(state[1])) return "Memo";
		return "Unknown";
	};
	const hooks = [];
	let hookNode = fiber.memoizedState;
	let index = 0;
	const debugTypes = Array.isArray(fiber._debugHookTypes) ? fiber._debugHookTypes : [];
	while (hookNode && index < 100) {
		hooks.push({ index, kind: hookKind(debugTypes[index], hookNode), value: summarize(hookNode.memoizedState) });
		hookNode = hookNode.next;
		index += 1;
	}
	const source = {};
	const debugSource = fiber._debugSource || {};
	for (const [key, type] of [["fileName", "string"], ["lineNumber", "number"], ["columnNumber", "number"]]) {
		if (typeof debugSource[key] === type) source[key] = debugSource[key];
	}
	if (fiber._debugOwner) source.owner = internals.fiberName(fiber._debugOwner) || undefined;
	const firstHost = start => {
		const stack = start ? [start] : [];
		while (stack.length > 0) {
			const current = stack.pop();
			if (current && current.tag === 5 && current.stateNode instanceof Element) return current.stateNode;
			if (current && current.sibling) stack.push(current.sibling);
			if (current && current.child) stack.push(current.child);
		}
		return null;
	};
	const selectorFor = element => {
		if (!element) return undefined;
		if (element.id) return "#" + CSS.escape(element.id);
		const parts = [];
		let current = element;
		while (current && current.nodeType === 1 && parts.length < 6) {
			let part = current.localName;
			const parent = current.parentElement;
			if (parent) {
				const sameTag = Array.from(parent.children).filter(child => child.localName === current.localName);
				if (sameTag.length > 1) part += ":nth-of-type(" + (sameTag.indexOf(current) + 1) + ")";
			}
			parts.unshift(part);
			current = parent;
		}
		return parts.join(" > ");
	};
	const kind = internals.fiberType(fiber);
	const value = { name: internals.fiberName(fiber) || kind, props: summarize(fiber.memoizedProps) };
	if (kind === "class") value.state = summarize(fiber.memoizedState);
	else if (hooks.length > 0) value.state = hooks;
	if (Object.keys(source).length > 0) value.source = source;
	const domSelector = selectorFor(firstHost(fiber));
	if (domSelector) value.domSelector = domSelector;
	return { value };
})()`;

/** Page expression walking every mounted fiber root; evaluates to an envelope of the tree. */
function reactTreeSource(options) {
    const normalized = { maxDepth: options.maxDepth, includeHost: options.includeHost === true };
    return `${HOOK_PRELUDE}\n\tconst options = ${JSON.stringify(normalized)};${TREE_SOURCE_BODY}`;
}

/** Page expression inspecting fiber `id`; rejects non-positive-integer ids. */
function reactInspectSource(id) {
    if (!Number.isInteger(id) || id <= 0)
        throw new ToolError("tab.reactInspect(id) expects a positive integer fiber id");
    return `${HOOK_PRELUDE}\n\tconst fiber = internals.fibersById.get(${JSON.stringify(id)});${INSPECT_SOURCE_BODY}`;
}

/** Unwrap the page result of `reactInspectSource(id)`, mapping a missing fiber or hook to a ToolError. */
function reactInspectResult(result, id) {
    if (result.notFound)
        throw new ToolError(`React fiber ${id} was not found in the current commit`);
    return requireReactHookResult(result);
}

// ─── Render recording (renders.ts) ───────────────────────────────────────

const RENDERS_SOURCE_PREFIX = `(() => {
	const hook = globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__;
	if (!hook || !hook.__ompReact) return { missingHook: true };
	const recording = hook.__ompReact.recording;
	const action = `;

const RENDERS_SOURCE_SUFFIX = `;
	if (action === "start") {
		recording.commits = 0;
		recording.components.clear();
		recording.active = true;
	}
	const components = Array.from(recording.components.values())
		.map(component => ({
			name: component.name,
			renders: component.renders,
			totalMs: Math.round(component.totalMs * 100) / 100,
		}))
		.sort((left, right) => right.totalMs - left.totalMs || right.renders - left.renders || left.name.localeCompare(right.name));
	const value = { commits: recording.commits, components };
	if (action === "status") value.active = recording.active === true;
	if (action === "stop") recording.active = false;
	return { value };
})()`;

/** Page expression applying `action` (start, stop, status) to commit recording. */
function reactRendersSource(action) {
    return `${RENDERS_SOURCE_PREFIX}${JSON.stringify(action)}${RENDERS_SOURCE_SUFFIX}`;
}

// ─── Suspense boundaries (suspense.ts) ───────────────────────────────────

const SUSPENSE_SOURCE_PREFIX = `(() => {
	const hook = globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__;
	if (!hook || !hook.__ompReact) return { missingHook: true };
	const internals = hook.__ompReact;
	const onlyDynamic = `;

const SUSPENSE_SOURCE_SUFFIX = `;
	const fallbackSummary = value => {
		if (value == null || typeof value === "boolean" || typeof value === "number") return value;
		if (typeof value === "string") return value.length > 160 ? value.slice(0, 157) + "..." : value;
		if (Array.isArray(value)) return "[Array(" + value.length + ")]";
		if (typeof value === "object" && value.type) {
			const type = value.type;
			if (typeof type === "string") return "<" + type + ">";
			if (typeof type === "function") return "<" + (type.displayName || type.name || "Anonymous") + ">";
			if (type && typeof type === "object") {
				const inner = type.type || type.render;
				return "<" + (type.displayName || (inner && (inner.displayName || inner.name)) || "Component") + ">";
			}
		}
		return "[Object]";
	};
	const value = [];
	for (const rendererRoots of internals.roots.values()) {
		for (const root of rendererRoots) {
			const stack = root && root.current ? [root.current] : [];
			while (stack.length > 0) {
				const fiber = stack.pop();
				if (fiber.tag === 13) {
					const id = internals.getFiberId(fiber);
					const dynamic = internals.dynamicSuspenseIds.has(id);
					if (!onlyDynamic || dynamic) {
						const boundary = {
							id,
							state: fiber.memoizedState == null ? "resolved" : "pending",
							classification: dynamic ? "dynamic" : "static",
						};
						const ownerName = internals.fiberName(fiber._debugOwner);
						if (ownerName) boundary.name = ownerName;
						if (fiber.memoizedProps && "fallback" in fiber.memoizedProps) {
							boundary.fallback = fallbackSummary(fiber.memoizedProps.fallback);
						}
						value.push(boundary);
					}
				}
				if (fiber.sibling) stack.push(fiber.sibling);
				if (fiber.child) stack.push(fiber.child);
			}
		}
	}
	return { value };
})()`;

/** Page expression listing Suspense boundaries. */
function reactSuspenseSource(options) {
    return `${SUSPENSE_SOURCE_PREFIX}${JSON.stringify(options.onlyDynamic === true)}${SUSPENSE_SOURCE_SUFFIX}`;
}

// ─── Web Vitals (vitals.ts) ──────────────────────────────────────────────

/** Page expression installing buffered Web Vitals observers (idempotent); run at document start and on the live page. */
const VITALS_INIT_SOURCE = `(() => {
	const root = globalThis;
	if (root.__ompBrowserVitals) return root.__ompBrowserVitals;
	const round = value => Math.round(value * 100) / 100;
	const state = {
		fromDocumentStart: document.readyState === "loading" && performance.now() < 50,
		lcp: 0,
		cls: 0,
		fcp: 0,
		inp: 0,
		longTasks: 0,
		hydration: undefined,
	};
	root.__ompBrowserVitals = state;
	const observe = (type, callback, options) => {
		try {
			const observer = new PerformanceObserver(list => callback(list.getEntries()));
			observer.observe(options || { type, buffered: true });
		} catch {}
	};
	observe("largest-contentful-paint", entries => {
		const entry = entries[entries.length - 1];
		if (entry) state.lcp = round(entry.renderTime || entry.loadTime || entry.startTime || 0);
	});
	observe("layout-shift", entries => {
		for (const entry of entries) {
			if (!entry.hadRecentInput) state.cls = round(state.cls + (entry.value || 0));
		}
	});
	observe("paint", entries => {
		for (const entry of entries) {
			if (entry.name === "first-contentful-paint") state.fcp = round(entry.startTime || 0);
		}
	});
	const recordInput = entries => {
		for (const entry of entries) state.inp = Math.max(state.inp, round(entry.duration || 0));
	};
	observe("first-input", recordInput);
	observe("event", recordInput, { type: "event", buffered: true, durationThreshold: 16 });
	observe("navigation", () => {});
	observe("longtask", entries => {
		for (const entry of entries) state.longTasks = round(state.longTasks + (entry.duration || 0));
	});
	return state;
})()`;

/** Page expression reading the installed observers: install state and, when installed, the current vitals. */
const VITALS_READ_SOURCE = `(() => {
	const state = globalThis.__ompBrowserVitals;
	if (!state) return { installed: false, fromDocumentStart: false };
	const round = value => Math.round((Number(value) || 0) * 100) / 100;
	const nav = performance.getEntriesByType("navigation")[0];
	const paint = performance.getEntriesByName("first-contentful-paint")[0];
	if (paint && !state.fcp) state.fcp = round(paint.startTime);
	if (!state.hydration) {
		if (document.querySelector("[data-reactroot], #__next")) state.hydration = { framework: "React" };
		else if (globalThis.__VUE__ || document.querySelector("[data-v-app]")) state.hydration = { framework: "Vue" };
		else if (globalThis.__SVELTE_HMR || document.querySelector("[data-svelte-h], [data-sveltekit-preload-data]")) {
			state.hydration = { framework: "Svelte" };
		}
	}
	return {
		installed: true,
		fromDocumentStart: state.fromDocumentStart === true,
		value: {
			url: location.href,
			lcp: round(state.lcp),
			cls: round(state.cls),
			fcp: round(state.fcp),
			ttfb: round(nav ? nav.responseStart - nav.requestStart : 0),
			inp: round(state.inp),
			domContentLoaded: round(nav ? nav.domContentLoadedEventEnd : 0),
			load: round(nav ? nav.loadEventEnd : 0),
			hydration: state.hydration,
			longTasks: round(state.longTasks),
		},
	};
})()`;

// ─── Tab helpers ─────────────────────────────────────────────────────────

/** An expression source in the main frame's page world. */
async function evalExpression(tab, source) {
    return await tab._eval(`function () {\nreturn ${source};\n}`, [], { world: "page" });
}

/** The keys of the document-start scripts each tab was given here. */
const keptScripts = new WeakMap();

/** Keep `source` a document-start script of `tab`'s main frame under `key`, for every future document. */
async function keepMainScript(tab, key, source) {
    let kept = keptScripts.get(tab);
    if (kept?.has(key))
        return;
    keptScripts.set(tab, kept ??= new Set());
    kept.add(key);
    tab._setScript(key, { source: `${source};`, world: "page", frames: "main", at: "start" });
    await tab._syncScripts();
}

lib.extendTab({
    /**
     * Web Vitals of the current document. The observers are no default script: the first call makes them one, and
     * installs them in the current document and reloads it once (unless `reload: false`) so they see it from the start.
     */
    async vitals(options = {}) {
        await keepMainScript(this, "vitals", VITALS_INIT_SOURCE);
        let envelope = await evalExpression(this, VITALS_READ_SOURCE);
        if (!envelope.installed) {
            await evalExpression(this, VITALS_INIT_SOURCE);
            envelope = await evalExpression(this, VITALS_READ_SOURCE);
        }
        if (options.reload === true || (options.reload === undefined && !envelope.fromDocumentStart))
            await this.reload({ waitUntil: "load" });
        const result = await evalExpression(this, VITALS_READ_SOURCE);
        if (!result.value)
            throw new ToolError("Web Vitals observers are unavailable in this document");
        return result.value;
    },

    /** Install the React DevTools hook (for this and every future document) and reload. */
    async reactEnable() {
        await keepMainScript(this, "react", REACT_HOOK_INIT_SOURCE);
        await evalExpression(this, REACT_HOOK_INIT_SOURCE);
        await this.reload({ waitUntil: "load" });
        const result = await evalExpression(this, REACT_ENABLE_READ_SOURCE);
        if (!result.installed)
            throw new ToolError("Unable to install the React DevTools hook in this document");
        return result;
    },

    /** The mounted React tree. */
    async reactTree(options = {}) {
        return requireReactHookResult(await evalExpression(this, reactTreeSource(options)));
    },

    /** One React fiber. */
    async reactInspect(id) {
        return reactInspectResult(await evalExpression(this, reactInspectSource(id)), id);
    },

    /** React render recording. */
    async reactRenders(options) {
        return requireReactHookResult(await evalExpression(this, reactRendersSource(options.action)));
    },

    /** React Suspense boundaries. */
    async reactSuspense(options = {}) {
        return requireReactHookResult(await evalExpression(this, reactSuspenseSource(options)));
    },
});
})();
