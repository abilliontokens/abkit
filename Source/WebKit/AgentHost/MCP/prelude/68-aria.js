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

// `tab.ariaSnapshot(selector?, {interactive?, compact?, urls?, diff?})` and `frame.ariaSnapshot(…)`: Playwright's
// ARIA snapshot in `ai` mode, taken by the page kit (20-page-kit.js) in the isolated world. Each node carries a
// `[ref=eN]` id, renumbered from e1 per snapshot; the kit keeps refs on the elements, which is where `tab.ref(…)` and
// `aria-ref=` selectors find them. Post-processing (`interactive`, `compact`, `urls`) and `diff` baselines are
// omp's snapshot-plus.ts; the call is TernTab.ariaSnapshotIn (tools/browser/tern/tern-tab.ts).

(function () {
"use strict";

const lib = globalThis.__abhost.lib;

/** Roles a user operates directly; the snapshot's `interactive` filter keeps these and the path to them. */
const INTERACTIVE_ROLES = new Set(
    "button link textbox combobox listbox checkbox radio tab menuitem menuitemcheckbox menuitemradio slider switch option spinbutton searchbox".split(" "),
);

/** Unnamed wrappers `compact` may drop when they hold no interactive descendants. */
const EMPTY_STRUCTURAL_ROLES = new Set(["generic", "none", "group"]);

/** Indentation width of a tree line: spaces count one, tabs two. */
function lineIndent(line) {
    let width = 0;
    for (const char of line) {
        if (char === " ")
            width++;
        else if (char === "\t")
            width += 2;
        else
            break;
    }
    return width;
}

/** Nest indented tree lines; lines `parse` rejects are skipped, and their children join the line above. */
function nestIndentedLines(text, parse) {
    const roots = [];
    const stack = [];
    for (const line of text.split("\n")) {
        if (!line.trim())
            continue;
        const node = parse(line);
        if (!node)
            continue;
        const indent = lineIndent(line);
        while (stack.length > 0 && stack[stack.length - 1].indent >= indent)
            stack.pop();
        const parent = stack[stack.length - 1]?.node;
        if (parent)
            parent.children.push(node);
        else
            roots.push(node);
        stack.push({ indent, node });
    }
    return roots;
}

/** Parse indented snapshot YAML into a line tree, marking each node holding an interactive control. */
function parseSnapshot(snapshot) {
    const roots = nestIndentedLines(snapshot, text => {
        const body = text.trimStart().replace(/^-[ \t]*/, "");
        const role = /^([a-z][\w-]*)\b/i.exec(body)?.[1]?.toLowerCase();
        const name = (role ? body.slice(role.length) : body)
            .replace(/\[[^\]]*\]/g, "")
            .replace(/:\s*$/, "")
            .trim()
            .replace(/^(?:""|'')$/, "");
        const interactive = role !== undefined && INTERACTIVE_ROLES.has(role);
        return { text, indent: lineIndent(text), role, name, children: [], containsInteractive: interactive };
    });
    const mark = node => {
        for (const child of node.children)
            node.containsInteractive = mark(child) || node.containsInteractive;
        return node.containsInteractive;
    };
    for (const root of roots)
        mark(root);
    return roots;
}

function appendHref(text, role, hrefs) {
    if (role !== "link" || text.includes("[href="))
        return text;
    const ref = /\[ref=(e\d+)\]/.exec(text)?.[1];
    const href = ref ? hrefs[ref] : undefined;
    if (!href)
        return text;
    const suffix = `[href=${JSON.stringify(href)}]`;
    return text.trimEnd().endsWith(":") ? `${text.trimEnd().slice(0, -1)} ${suffix}:` : `${text} ${suffix}`;
}

function renderSnapshot(nodes, options, hrefs, indent) {
    const output = [];
    for (const node of nodes) {
        if (options.interactive && !node.containsInteractive)
            continue;
        const promote = options.compact && node.role !== undefined && EMPTY_STRUCTURAL_ROLES.has(node.role) && !node.name && !node.containsInteractive;
        if (promote) {
            output.push(...renderSnapshot(node.children, options, hrefs, indent));
            continue;
        }
        output.push(`${" ".repeat(indent)}${appendHref(node.text.trimStart(), node.role, hrefs)}`);
        if (node.children.length > 0) {
            const originalStep = Math.max(2, node.children[0].indent - node.indent);
            output.push(...renderSnapshot(node.children, options, hrefs, indent + originalStep));
        }
    }
    return output;
}

/** Apply interactive, compact, and URL decorations to rendered ARIA YAML. */
function postProcessAriaSnapshot(snapshot, options = {}, hrefs = {}) {
    if (!options.interactive && !options.compact && !options.urls)
        return snapshot;
    const roots = parseSnapshot(snapshot);
    if (roots.length === 0)
        return snapshot;
    return renderSnapshot(roots, options, options.urls ? hrefs : {}, roots[0].indent).join("\n");
}

/** A stable baseline key excluding the `diff` output-mode switch. */
function ariaSnapshotBaselineKey(selector, options) {
    return JSON.stringify({
        selector: selector ?? null,
        depth: options.depth ?? null,
        boxes: options.boxes ?? false,
        interactive: options.interactive ?? false,
        compact: options.compact ?? false,
        urls: options.urls ?? false,
    });
}

/** One unified-diff hunk replacing the changed middle of `oldText`, with up to three context lines. */
function unifiedReplacement(oldText, newText) {
    const oldLines = oldText.split("\n");
    const newLines = newText.split("\n");
    let prefix = 0;
    while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix])
        prefix++;
    let suffix = 0;
    while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix])
        suffix++;
    const start = Math.max(0, prefix - 3);
    const oldChangeEnd = oldLines.length - suffix;
    const newChangeEnd = newLines.length - suffix;
    const after = Math.min(3, suffix);
    return [
        `@@ -${start + 1},${oldChangeEnd + after - start} +${start + 1},${newChangeEnd + after - start} @@`,
        ...oldLines.slice(start, prefix).map(line => ` ${line}`),
        ...oldLines.slice(prefix, oldChangeEnd).map(line => `-${line}`),
        ...newLines.slice(prefix, newChangeEnd).map(line => `+${line}`),
        ...oldLines.slice(oldChangeEnd, oldChangeEnd + after).map(line => ` ${line}`),
    ].join("\n");
}

/** Update one keyed snapshot baseline and return its compact revision result. */
function diffAriaSnapshot(baselines, key, url, snapshot) {
    const previous = baselines.get(key);
    if (previous?.url === url && previous.snapshot === snapshot)
        return { status: "unchanged", revision: previous.revision };
    const revision = (previous?.revision ?? 0) + 1;
    baselines.set(key, { url, revision, snapshot });
    // Without a same-page baseline, or when the delta is no shorter than the snapshot, send it whole.
    const delta = previous?.url === url ? unifiedReplacement(previous.snapshot, snapshot) : snapshot;
    if (delta.length >= snapshot.length)
        return { status: "full", revision, snapshot };
    return { status: "delta", revision, baseRevision: revision - 1, delta };
}

/** Each tab's `diff` baselines. */
const tabBaselines = new WeakMap();

lib.extendTab({
    /**
     * Playwright-format ARIA snapshot (refs resolve through `ref()`/`aria-ref=`); `frame` is a frame path when a
     * frame handle asks. With `diff` the result is revisioned against the last snapshot of the same selector and
     * options: `full`, `unchanged` or a `delta` hunk.
     */
    async ariaSnapshot(selectorArg, optsArg, frame = null) {
        const { selector, opts } = lib.optionalSelectorArgs(selectorArg, optsArg);
        const request = { depth: opts?.depth, boxes: opts?.boxes };
        const urls = opts?.urls === true;
        const payload = selector
            ? await this._onKit(this._spec(selector), frame, (kitSpec, kitFrame) => this._kit("ariaSnapshot", [kitSpec, request, urls], kitFrame))
            : await this._kit("ariaSnapshot", [null, request, urls], frame);
        const snapshot = postProcessAriaSnapshot(payload.snapshot, opts, payload.hrefs);
        if (!opts?.diff)
            return snapshot;
        await this._refreshState();
        let baselines = tabBaselines.get(this);
        if (!baselines)
            tabBaselines.set(this, baselines = new Map());
        const key = ariaSnapshotBaselineKey(selector, opts);
        if (!frame)
            return diffAriaSnapshot(baselines, key, this._state.url, snapshot);
        // A frame's baseline is its own and resets when the frame or its page navigates.
        const frameUrl = (await this.frames()).find(info => info.id === frame)?.url ?? "";
        return diffAriaSnapshot(baselines, JSON.stringify([frame, key]), JSON.stringify([this._state.url, frameUrl]), snapshot);
    },
});
})();
