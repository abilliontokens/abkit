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

// The headed viewer, ported from omp's WebKit backend (tools/browser/webkit/viewer.ts, the windows of
// webkit/host.ts, tab-supervisor.ts setWebKitTabShown): `browser.open({ headed: true })` presents the tab's block
// to `ABView` (docs/viewer.md), beside ABHost, which gives it a window; `headed: false` takes the window away. The
// viewer starts with the first window and its input closes with the last. What the user does in a window is
// forwarded to the block as live input. The page goes on either way.

(function () {
"use strict";

const host = globalThis.__abhost;
const lib = host.lib;
const { ToolError } = lib;

/** How long a viewer may take to check in its Mach service and say so. */
const READY_TIMEOUT_MS = 5_000;

/** The engine's viewer program, when it ships one (macOS). */
function viewerPath() {
    const path = `${host.executableDirectory().replace(/\/$/, "")}/ABView`;
    try {
        return host.stat(path)?.file ? path : undefined;
    } catch {
        return undefined;
    }
}

/** The title of a tab's window: the tab's name, which is how the user and the agent both know it. */
function windowTitle(name) {
    return `${name} — ABKit browser`;
}

/** One running viewer process and the Mach service it takes presented blocks on. */
class Viewer {
    constructor(child, mach) {
        this.child = child;
        this.mach = mach;
    }

    /** Start `executable` and wait until its service is checked in. */
    static launch(executable, events) {
        return new Promise((resolve, reject) => {
            let child;
            let ready = false;
            let timer;
            const fail = error => {
                if (ready)
                    return;
                ready = true;
                host.clearTimer(timer);
                reject(error);
            };
            try {
                child = host.launch([executable], {
                    onLine(line) {
                        let message;
                        try {
                            message = JSON.parse(line);
                        } catch {
                            return;
                        }
                        if (!lib.isRecord(message))
                            return;
                        if (lib.isRecord(message.ready) && typeof message.ready.mach === "string") {
                            if (!ready) {
                                ready = true;
                                host.clearTimer(timer);
                                resolve(new Viewer(child, message.ready.mach));
                            }
                        } else if (lib.isRecord(message.input) && typeof message.input.block === "number") {
                            if (Array.isArray(message.input.events))
                                events.input(message.input.block, message.input.events);
                        } else if (lib.isRecord(message.closed) && typeof message.closed.block === "number") {
                            events.closed(message.closed.block, true);
                        } else if (lib.isRecord(message.ended) && typeof message.ended.block === "number") {
                            events.closed(message.ended.block, false);
                        }
                    },
                    onExit() {
                        fail(new ToolError("The WebKit browser's window program exited before it was ready."));
                        events.exited();
                    },
                });
            } catch (error) {
                fail(new ToolError(`The WebKit browser's window program did not start: ${error?.message ?? error}`));
                return;
            }
            timer = host.setTimer(() => {
                fail(new ToolError("The WebKit browser's window program did not become ready."));
                child.kill();
            }, READY_TIMEOUT_MS, false);
        });
    }

    send(command) {
        this.child.write(`${JSON.stringify(command)}\n`);
    }

    /** Stop the viewer: close its input, which closes every window and ends the process. */
    close() {
        this.child.close();
    }
}

/** The windows of this host's tabs. */
const windows = {
    /** The viewer process, started with the first window and stopped with the last. */
    viewer: undefined,
    /** Blocks that have a window. */
    shown: new Set(),
    /** What the user did in the windows and the host has not been sent yet, by block. */
    userInput: new Map(),
    forwarding: false,

    /** Put `tab`'s block in a window; showing a shown block renames its window. */
    async show(tab) {
        const path = viewerPath();
        if (path === undefined)
            throw new ToolError("ABKit's WebKit browser cannot show a window here: its engine ships no viewer.");
        this.viewer ??= Viewer.launch(path, {
            input: (block, events) => this.userInputFrom(block, events),
            closed: (block, byUser) => void this.windowClosed(block, byUser),
            exited: () => {
                this.viewer = undefined;
                this.shown.clear();
                this.userInput.clear();
            },
        });
        let viewer;
        try {
            viewer = await lib.untilCancelled(this.viewer);
        } catch (error) {
            this.viewer = undefined;
            throw error;
        }
        viewer.send({ show: { block: tab.block, title: windowTitle(tab.name), scale: tab._state.viewport.deviceScaleFactor ?? 1 } });
        await tab._op("present", { to: { mach: viewer.mach } });
        this.shown.add(tab.block);
    },

    /** Take `block`'s window away; the page goes on unseen. The viewer ends with its last window. */
    async hide(block) {
        if (!this.shown.delete(block))
            return;
        this.userInput.delete(block);
        // A block that closed meanwhile has nothing left to stop.
        await host.op({ op: "present", block, to: null }).catch(() => {});
        const viewer = await this.viewer?.catch(() => undefined);
        viewer?.send({ hide: { block } });
        this.stopWhenUnused();
    },

    /** A window went away on its own: the user closed it, or its block's presentation ended. */
    async windowClosed(block, byUser) {
        if (byUser) {
            await this.hide(block);
            return;
        }
        this.shown.delete(block);
        this.userInput.delete(block);
        this.stopWhenUnused();
    },

    stopWhenUnused() {
        if (this.shown.size > 0)
            return;
        const viewer = this.viewer;
        this.viewer = undefined;
        void viewer?.then(running => running.close(), () => {});
    },

    /** Queue what the user did in `block`'s window; a run of pointer moves keeps only where it ended. */
    userInputFrom(block, events) {
        if (!this.shown.has(block))
            return;
        const queued = this.userInput.get(block) ?? [];
        for (const event of events) {
            const last = queued.at(-1);
            if (event?.type === "mouse" && event.action === "move" && last?.type === "mouse" && last.action === "move" && last.button === event.button)
                queued[queued.length - 1] = event;
            else
                queued.push(event);
        }
        this.userInput.set(block, queued);
        void this.forwardUserInput();
    },

    /** Send the queued input to the host, one call at a time so steps keep their order. */
    async forwardUserInput() {
        if (this.forwarding)
            return;
        this.forwarding = true;
        try {
            for (;;) {
                const next = this.userInput.entries().next();
                if (next.done)
                    return;
                const [block, events] = next.value;
                this.userInput.delete(block);
                // A key the host cannot play, or a block that closed under the pointer: the user's next input goes on.
                await host.op({ op: "input", block, events, live: true }).catch(() => {});
            }
        } finally {
            this.forwarding = false;
        }
    },
};

/** `browser.open({ headed })`: give a live tab its window, or take it away. */
lib.headedHook = async (tab, headed) => {
    if (headed === windows.shown.has(tab.block))
        return;
    if (headed)
        await windows.show(tab);
    else
        await windows.hide(tab.block);
};

/** Whether `tab` has a window now. */
lib.isShown = tab => windows.shown.has(tab.block);

lib.tabCloseHooks.push(tab => windows.hide(tab.block));
})();
