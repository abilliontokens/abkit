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

// Init scripts: page-world scripts every future document of the tab runs at its start, in all frames, before the
// page's own scripts. Ported from omp's TernTab (tools/browser/tern/tern-tab.ts, init scripts), the open option
// `init_scripts` included: its scripts are the tab's first ones, listed and removable like added ones.

(function () {
"use strict";

const lib = globalThis.__abhost.lib;
const { ToolError } = lib;

/** The tab's init scripts `[{ id, source }]` in the order they run. */
function initScriptsOf(tab) {
    tab._initScripts ??= [];
    return tab._initScripts;
}

function addScript(tab, source) {
    tab._nextInitScript ??= 1;
    const script = { id: `tern-init-${tab._nextInitScript++}`, source };
    initScriptsOf(tab).push(script);
    tab._setScript(`init:${script.id}`, { source, world: "page", frames: "all", at: "start" });
    return script;
}

// The open's `init_scripts` (set by the open under its own keys) become the tab's first registered scripts.
lib.tabOpenHooks.push((tab, opts) => {
    for (const [index, source] of (opts.initScripts ?? []).entries()) {
        tab._setScript(`init:open:${index}`, null);
        addScript(tab, source);
    }
});

lib.extendTab({
    /** Run `source` in every future document (all frames). */
    async addInitScript(source) {
        if (typeof source !== "string")
            throw new ToolError("tab.addInitScript(source) requires a string");
        const script = addScript(this, source);
        try {
            await this._syncScripts();
        } catch (error) {
            initScriptsOf(this).pop();
            this._setScript(`init:${script.id}`, null);
            throw error;
        }
        return { id: script.id };
    },

    /** Stop running a registered script in future documents. */
    async removeInitScript(id) {
        if (typeof id !== "string" || id.length === 0)
            throw new ToolError("tab.removeInitScript(id) requires a non-empty script id");
        const scripts = initScriptsOf(this);
        const index = scripts.findIndex(script => script.id === id);
        if (index < 0)
            throw new ToolError(`Unknown init script ${JSON.stringify(id)}`);
        scripts.splice(index, 1);
        this._setScript(`init:${id}`, null);
        await this._syncScripts();
    },

    /** Registered init scripts. */
    async initScripts() {
        return initScriptsOf(this).map(script => ({ ...script }));
    },
});
})();
