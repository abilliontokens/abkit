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

// Files in and out of a tab, ported from omp's TernTab (tools/browser/tern/tern-tab.ts: uploadFile, the download
// event, waitForDownload, downloads, fetchFile) with upload-files.ts. An upload presets the host's file chooser
// (`files` op) and opens the input's chooser in the page; one no chooser asks for is dropped on the element by the
// page kit. Downloads are the host's `download` events, saved to the tab's download folder (`downloads` op).

(function () {
"use strict";

const host = globalThis.__abhost;
const lib = host.lib;
const { ToolError } = lib;

/** How long an opened input may take to ask for the preset files. */
const CHOOSER_WAIT_MS = 3_000;

/** Types of a file's extension, as a browser's own pick reports them ("" for an unknown one). */
const MIME_TYPES = {
    txt: "text/plain", text: "text/plain", csv: "text/csv", tsv: "text/tab-separated-values", md: "text/markdown",
    html: "text/html", htm: "text/html", css: "text/css", js: "text/javascript", mjs: "text/javascript",
    json: "application/json", xml: "application/xml", yaml: "application/yaml", yml: "application/yaml",
    pdf: "application/pdf", zip: "application/zip", gz: "application/gzip", tar: "application/x-tar",
    "7z": "application/x-7z-compressed", rtf: "application/rtf", wasm: "application/wasm",
    bin: "application/octet-stream", exe: "application/octet-stream", com: "application/octet-stream",
    doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    odt: "application/vnd.oasis.opendocument.text", ods: "application/vnd.oasis.opendocument.spreadsheet",
    epub: "application/epub+zip",
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
    avif: "image/avif", bmp: "image/bmp", ico: "image/x-icon", tif: "image/tiff", tiff: "image/tiff",
    heic: "image/heic", heif: "image/heif",
    mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", oga: "audio/ogg", flac: "audio/flac", m4a: "audio/mp4",
    aac: "audio/aac", opus: "audio/opus",
    mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", mkv: "video/x-matroska",
    avi: "video/x-msvideo", ogv: "video/ogg",
    woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf",
};

function basename(path) {
    return lib.baseName(path);
}

function describe(selector) {
    if (selector && typeof selector === "object") {
        if (selector.engine === "ref" || selector.engine === "handle")
            return "<element>";
        if (selector.engine === "id")
            return `id ${selector.id}`;
    }
    return JSON.stringify(selector);
}

/** Whole files read into the page kit's `setFiles` payloads (upload-files.ts `readFilePayloads`). */
function readFilePayloads(paths) {
    const payloads = [];
    for (const path of paths) {
        const stat = host.stat(path);
        if (stat?.directory)
            throw new ToolError(`${path} is a folder, and only a file input's chooser takes a folder; upload the files inside it instead`);
        const dot = basename(path).lastIndexOf(".");
        const extension = dot > 0 ? basename(path).slice(dot + 1).toLowerCase() : "";
        payloads.push({ name: basename(path), type: MIME_TYPES[extension] ?? "", lastModified: Math.floor(stat?.mtimeMs ?? 0), data: host.readFile(path, "base64") });
    }
    return payloads;
}

// ─── Downloads ───────────────────────────────────────────────────────────

function downloadState(tab) {
    tab._downloads ??= { entries: new Map(), completed: [], unclaimed: [], dir: undefined };
    return tab._downloads;
}

/** One `download` event: the entry it updates, and a finished file as a Download. */
function ingestDownload(tab, event) {
    if (typeof event.id !== "number")
        return;
    const state = downloadState(tab);
    const known = state.entries.get(event.id);
    const entry = {
        url: typeof event.url === "string" ? event.url : (known?.url ?? ""),
        path: typeof event.path === "string" ? event.path : known?.path,
        state: typeof event.state === "string" ? event.state : "started",
        error: typeof event.error === "string" ? event.error : undefined,
        navigationMime: known?.navigationMime,
    };
    state.entries.set(event.id, entry);
    reportNavigationDownload(entry);
    if (entry.state !== "finished" || !entry.path)
        return;
    let bytes = 0;
    try {
        bytes = host.stat(entry.path)?.size ?? 0;
    } catch {}
    const download = {
        path: entry.path,
        suggestedFilename: basename(entry.path),
        filename: basename(entry.path),
        url: entry.url,
        finalUrl: entry.url,
        mimeType: "",
        bytes,
        state: "complete",
    };
    state.completed.push(download);
    state.unclaimed.push(download);
}

/** A download can finish between cells; report it when the user next runs one. */
const pendingDownloadNotices = [];
lib.cellHooks.push({
    start() {
        for (const notice of pendingDownloadNotices)
            lib.printLine(notice);
        pendingDownloadNotices.length = 0;
    },
});

function reportNavigationDownload(entry) {
    if (entry.navigationMime === undefined || (entry.state !== "finished" && entry.state !== "failed"))
        return;
    const what = `The page's ${entry.navigationMime === "application/pdf" ? "PDF" : "attachment"} at ${entry.url}`;
    if (entry.state === "finished" && !entry.path)
        return;
    const notice = entry.state === "finished"
        ? `${what} was saved to ${entry.path} (tab.downloads() lists it).`
        : `${what} ended interrupted: ${entry.error ?? "no reason given"}.`;
    if (lib.cell)
        lib.printLine(notice);
    else
        pendingDownloadNotices.push(notice);
}

lib.tabOpenHooks.push(async (tab, opts) => {
    const state = downloadState(tab);
    tab._on("download", event => ingestDownload(tab, event));
    // The open sent the `downloads` op for its own folder. Without one, the tab's own folder takes downloads from
    // the first navigation on, so a wait claims a file clicked before it.
    if (opts.downloadsPath !== undefined)
        state.dir = opts.downloadsPath;
    else
        await tab._enableDownloads();
});

lib.extendTab({
    async _reportNavigationDownload(id, mime, remaining) {
        const entry = downloadState(this).entries.get(id);
        if (!entry || entry.navigationMime !== undefined)
            return;
        entry.navigationMime = mime ?? "";
        reportNavigationDownload(entry);
        if (entry.state !== "started" || remaining <= 0)
            return;
        // Let small downloads print their saved path in this cell, without waiting out a slow transfer.
        let stop;
        let timer;
        const finished = new Promise(resolve => {
            stop = this._on("download", event => {
                if (event.id === id && event.state !== "started")
                    resolve();
            });
            timer = host.setTimer(resolve, Math.min(500, remaining), false);
        });
        try {
            await lib.untilCancelled(finished);
        } finally {
            stop();
            host.clearTimer(timer);
        }
    },

    /** Save downloads to `dir` (default a folder of the tab's own in the host's temporary directory). */
    async _enableDownloads(dir) {
        const state = downloadState(this);
        const resolved = dir ?? lib.joinPath(host.tempDir(), `downloads-${this.block}`);
        if (state.dir === resolved)
            return;
        await this._op("downloads", { dir: resolved });
        state.dir = resolved;
    },

    /**
     * Upload files: a file input (or its label) gets them through the host's chooser (preset, then opened); any
     * other element gets them dropped.
     */
    async uploadFile(selector, ...paths) {
        const filePaths = paths.flat();
        if (filePaths.length === 0)
            throw new ToolError("tab.uploadFile() requires at least one file path");
        const absolute = filePaths.map(path => lib.resolvePath(path));
        for (const file of absolute) {
            let readable = false;
            try {
                readable = host.stat(file) !== null;
            } catch {}
            if (!readable)
                throw new ToolError(`tab.uploadFile() cannot read ${file}`);
        }
        const spec = this._spec(selector);
        const label = `tab.uploadFile(${describe(selector)})`;
        const nodes = await this._waitNative(label, spec, null, "attached", this._waitTimeout(), true);
        let target = await this._waitedSpec(spec, null, nodes, false);
        const fileInput = await this._onKit(target, null, (kitSpec, kitFrame) => this._kit("isFileInput", [kitSpec], kitFrame));
        if (!fileInput) {
            const box = await this._resolve(label, spec, "upload");
            target = { engine: "ref", ref: box.ref };
        }
        await this._onKit(target, null, async (kitSpec, kitFrame) => {
            if (await this._kit("isFileInput", [kitSpec], kitFrame)) {
                await this._pull();
                const since = this._cursor;
                await this._op("files", { paths: absolute });
                if ((await this._kit("openChooser", [kitSpec], kitFrame)) === "input") {
                    const answered = await this._poll("tab.uploadFile() chooser", CHOOSER_WAIT_MS, () => (this._eventsSince(since).some(event => event.type === "chooser") ? true : undefined), { pull: true }).catch(() => false);
                    if (answered)
                        return;
                }
                // No chooser asked for the preset: disarm it before dropping the files instead.
                await this._op("files", { paths: null });
            }
            await this._kit("setFiles", [kitSpec, readFilePayloads(absolute)], kitFrame);
        });
    },

    /** Saving a response body from the page needs Chromium's page protocol. */
    async fetchFile() {
        throw this._unsupported("fetchFile", "saving a response body from the page needs Chromium's page protocol");
    },

    /** The tab's next completed download no wait took yet. */
    async waitForDownload(opts) {
        if (opts?.dir !== undefined || opts?.filename !== undefined)
            throw new ToolError("tab.waitForDownload({ dir, filename }) is not supported on the WebKit browser backend; open the tab with a downloads folder instead");
        const state = downloadState(this);
        if (!state.dir)
            await this._enableDownloads();
        const failedBefore = new Set([...state.entries].filter(([, entry]) => entry.state === "failed").map(([id]) => id));
        return await this._poll("tab.waitForDownload()", this._waitTimeout(opts?.timeout ?? this._timeouts().budgetBound), () => {
            const ready = state.unclaimed.shift();
            if (ready)
                return { ...ready };
            for (const [id, entry] of state.entries) {
                if (entry.state === "failed" && !failedBefore.has(id))
                    throw new ToolError(`Download of ${entry.url} failed: ${entry.error ?? "unknown error"}`);
            }
            return undefined;
        }, { pull: true });
    },

    /** Completed downloads of this tab. */
    async downloads() {
        const state = downloadState(this);
        if (!state.dir)
            await this._enableDownloads();
        await this._pull();
        return state.completed.map(download => ({ ...download }));
    },
});
})();
