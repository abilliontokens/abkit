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

// Video recording of a tab, ported from omp's recording.ts (RecordingController, encodeRecording), the Tern
// tab's frame source (tools/browser/tern/tern-tab.ts: repeated `capture`s) and utils/video.ts (runFfmpeg,
// buildChangedFrameContactSheetPng). Frames are JPEG captures spooled to a temporary folder while the recording
// runs, across cells; `recordStop` encodes them with the system's ffmpeg (`__abhost.spawn`) at a constant rate.

(function () {
"use strict";

const host = globalThis.__abhost;
const lib = host.lib;
const { ToolError } = lib;

const DEFAULT_FPS = 30;
const DEFAULT_QUALITY = 80;
const DEFAULT_CONTACT_SHEET_THRESHOLD = 0.02;
const MAX_CONTACT_SHEET_TILES = 12;
const CAPTURE_TIMEOUT_MS = 10_000;
const CONTACT_SHEET_COLS = 3;
const CHANGE_SAMPLE_WIDTH = 64;
const CHANGE_SAMPLE_HEIGHT = 64;
const CHANGE_PIXEL_DELTA = 16;
const RECORDING_CONTACT_THUMB_WIDTH = 320;
const LABEL_HEIGHT = 30;
/** Where a media binary is looked for when it is not on the host's PATH (a client's launch may omit Homebrew's). */
const MEDIA_BINARY_FALLBACK_DIRS = ["/opt/homebrew/bin", "/usr/local/bin"];

/** Named user-facing recording failure raised by every `tab.record*` helper. */
class BrowserRecordingError extends ToolError {
    constructor(message) {
        super(message);
        this.name = "BrowserRecordingError";
    }
}

function validateNumber(label, value, min, max) {
    if (!Number.isFinite(value) || value < min || value > max)
        throw new BrowserRecordingError(`${label} must be a finite number from ${min} through ${max}`);
    return value;
}

function validateOptions(options) {
    if (options !== undefined && (options === null || typeof options !== "object" || Array.isArray(options)))
        throw new BrowserRecordingError("tab.recordStart() options must be an object");
    const fps = validateNumber("tab.recordStart() fps", options?.fps ?? DEFAULT_FPS, 1, 60);
    const quality = validateNumber("tab.recordStart() quality", options?.quality ?? DEFAULT_QUALITY, 0, 100);
    const contactSheetThreshold = validateNumber("tab.recordStart() contactSheetThreshold", options?.contactSheetThreshold ?? DEFAULT_CONTACT_SHEET_THRESHOLD, 0, 1);
    return {
        fps,
        quality: Math.round(quality),
        cursor: options?.cursor ?? false,
        contactSheet: options?.contactSheet ?? false,
        contactSheetThreshold,
    };
}

function recordingError(error, action) {
    if (error instanceof BrowserRecordingError)
        return error;
    const message = error instanceof Error ? error.message : String(error);
    return new BrowserRecordingError(`${action} failed: ${message}`);
}

// ─── Media binaries (utils/video.ts) ─────────────────────────────────────

/** The path of a system media binary, or a user-facing install hint. */
function requireMediaBinary(name) {
    const found = host.which(name) ?? MEDIA_BINARY_FALLBACK_DIRS.map(dir => `${dir}/${name}`).find(path => host.stat(path)?.file);
    if (!found)
        throw new ToolError(`Video operations require ${name}, which was not found on PATH. Install it (e.g. \`brew install ffmpeg\`) and retry.`);
    return found;
}
lib.requireMediaBinary = requireMediaBinary;

/** Run ffmpeg quietly, overwriting its output; a failure names its exit status and the end of what it said. */
async function runFfmpeg(args) {
    const ffmpeg = requireMediaBinary("ffmpeg");
    lib.cancelToken().throwIfAborted();
    const { status, stderr } = await lib.untilCancelled(host.spawn([ffmpeg, "-hide_banner", "-loglevel", "error", "-y", ...args]));
    if (status !== 0)
        throw new ToolError(`ffmpeg failed (exit ${status}): ${stderr.trim().slice(-300)}`);
}
lib.runFfmpeg = runFfmpeg;

/** A file's size, 0 when it is missing. */
function fileSize(path) {
    try {
        return host.stat(path)?.size ?? 0;
    } catch {
        return 0;
    }
}

/** Remove a file or a folder with everything in it; what is gone already is no error. */
function removeTree(path) {
    let stat;
    try {
        stat = host.stat(path);
    } catch {
        return;
    }
    if (!stat)
        return;
    if (stat.directory) {
        for (const name of host.listDir(path))
            removeTree(lib.joinPath(path, name));
    }
    try {
        host.removeFile(path);
    } catch {}
}
lib.removeTree = removeTree;

/** A new empty folder in the host's temporary directory. */
function makeSpool(prefix) {
    const dir = lib.joinPath(host.tempDir(), `${prefix}${lib.randomId().slice(0, 12)}`);
    // writeFile makes the parents; the marker goes again at once.
    host.writeFile(lib.joinPath(dir, ".spool"), "");
    host.removeFile(lib.joinPath(dir, ".spool"));
    return dir;
}

// ─── Page cursor overlay ─────────────────────────────────────────────────

/** Page function (self-contained): draw a pointer and click ripples that follow page mouse events. Re-entrant. */
function installCursorOverlay() {
    const state = globalThis;
    const document = state.document;
    state.__ompRecordingCursorCleanup?.();
    let root;
    let pointer;
    const onMove = event => {
        if (pointer) pointer.style.transform = `translate(${event.clientX}px, ${event.clientY}px)`;
    };
    const onDown = event => {
        if (!root) return;
        const ripple = document.createElement("div");
        ripple.className = "ripple";
        ripple.style.left = `${event.clientX}px`;
        ripple.style.top = `${event.clientY}px`;
        root.shadowRoot?.append(ripple);
        ripple.addEventListener("animationend", () => ripple.remove(), { once: true });
    };
    const mount = () => {
        if (document.getElementById("__omp_recording_cursor__")) return;
        root = document.createElement("div");
        root.id = "__omp_recording_cursor__";
        root.setAttribute("aria-label", "OMP recording cursor overlay");
        root.setAttribute("aria-hidden", "true");
        root.setAttribute("inert", "");
        root.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;overflow:hidden";
        const shadow = root.attachShadow({ mode: "open" });
        const style = document.createElement("style");
        style.textContent = ".pointer{position:absolute;left:0;top:0;width:0;height:0;border-left:8px solid white;border-top:14px solid black;border-right:4px solid transparent;filter:drop-shadow(0 0 1px white);transform:translate(-100px,-100px);transform-origin:0 0}.ripple{position:absolute;width:8px;height:8px;margin:-4px;border:2px solid #fff;border-radius:999px;box-shadow:0 0 0 1px #000;animation:omp-recording-ripple .45s ease-out forwards}@keyframes omp-recording-ripple{to{width:34px;height:34px;margin:-17px;opacity:0}}";
        pointer = document.createElement("div");
        pointer.className = "pointer";
        shadow.append(style, pointer);
        document.documentElement?.append(root);
    };
    if (document.documentElement) mount();
    else document.addEventListener("DOMContentLoaded", mount, { once: true });
    state.addEventListener("mousemove", onMove, true);
    state.addEventListener("mousedown", onDown, true);
    state.__ompRecordingCursorCleanup = () => {
        document.removeEventListener("DOMContentLoaded", mount);
        state.removeEventListener("mousemove", onMove, true);
        state.removeEventListener("mousedown", onDown, true);
        root?.remove();
        document.getElementById("__omp_recording_cursor__")?.remove();
        delete state.__ompRecordingCursorCleanup;
    };
}

/** Page function removing the cursor overlay `installCursorOverlay` drew, and its listeners. */
function removeCursorOverlay() {
    globalThis.__ompRecordingCursorCleanup?.();
    globalThis.document.getElementById("__omp_recording_cursor__")?.remove();
}

const CURSOR_SCRIPT_KEY = "recording:cursor";

// ─── Frame source (TernTab #recordingSource) ─────────────────────────────

/** One `capture` of the block, bounded by `timeoutMs`, outside any cell's cancellation (it runs between cells). */
function captureOnce(tab, fields, timeoutMs) {
    return new Promise((resolve, reject) => {
        const timer = host.setTimer(() => reject(new ToolError(`WebKit capture timed out after ${timeoutMs}ms`)), timeoutMs, false);
        host.op({ op: "capture", block: tab.block, ...fields }).then(resolve, reject).finally(() => host.clearTimer(timer));
    });
}

function recordingSource(tab) {
    let active = false;
    let loop;
    const quiet = new lib.Cancel();
    return {
        start(params) {
            active = true;
            const intervalMs = Math.max(33, (params.everyNthFrame ?? 2) * (1000 / 60));
            loop = (async () => {
                while (active) {
                    const startedAt = lib.now();
                    try {
                        const data = await captureOnce(tab, { format: "jpeg", quality: params.quality, scale: 1 }, CAPTURE_TIMEOUT_MS);
                        if (active && lib.isRecord(data) && typeof data.data === "string")
                            params.onFrame({ data: data.data, timestampMs: startedAt });
                    } catch (error) {
                        if (error?.kind === "not_found" || tab.closed)
                            return;
                    }
                    await lib.sleep(Math.max(0, intervalMs - (lib.now() - startedAt)), quiet);
                }
            })();
        },
        async stop() {
            active = false;
            await loop;
        },
        async captureFrame(quality) {
            const answer = await tab._capture({ format: "jpeg", quality: Math.max(1, Math.min(100, Math.round(quality))) });
            return answer.data;
        },
        async installCursor() {
            tab._setScript(CURSOR_SCRIPT_KEY, { source: `(${installCursorOverlay.toString()})();`, world: "page", frames: "main", at: "start" });
            await tab._syncScripts();
            await tab._eval(installCursorOverlay.toString(), [], { world: "page" }).catch(() => {});
        },
        async removeCursor() {
            tab._setScript(CURSOR_SCRIPT_KEY, null);
            await tab._syncScripts().catch(() => {});
            await tab._eval(removeCursorOverlay.toString(), [], { world: "page" }).catch(() => {});
        },
    };
}

// ─── Encoding (recording.ts encodeRecording) ─────────────────────────────

function concatPath(filePath) {
    return filePath.replaceAll("'", "'\\''");
}

function extensionOf(path) {
    const name = lib.baseName(path);
    const dot = name.lastIndexOf(".");
    return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

async function encodeRecording(active, durationMs) {
    const frames = active.frames;
    const firstTimestamp = frames[0].timestampMs;
    const framePeriodMs = 1_000 / active.options.fps;
    const encodedDurationMs = Math.max(durationMs, framePeriodMs);
    const offsets = [];
    let previous = 0;
    for (const [index, frame] of frames.entries()) {
        const observed = index === 0 ? 0 : Math.max(0, frame.timestampMs - firstTimestamp);
        const clamped = Math.min(encodedDurationMs, Math.max(previous, observed));
        offsets.push(clamped);
        previous = clamped;
    }
    const concatLines = [];
    for (let index = 0; index < frames.length; index++) {
        const current = offsets[index];
        const next = index + 1 < frames.length ? offsets[index + 1] : encodedDurationMs;
        concatLines.push(`file '${concatPath(frames[index].path)}'`);
        concatLines.push(`duration ${(Math.max(1, next - current) / 1_000).toFixed(6)}`);
    }
    concatLines.push(`file '${concatPath(frames.at(-1).path)}'`);
    const concatFile = lib.joinPath(active.spool, `frames.concat`);
    host.writeFile(concatFile, `${concatLines.join("\n")}\n`);
    // Makes the output's folder; ffmpeg replaces the empty file.
    host.writeFile(active.path, "");
    const quality = active.options.quality;
    const fpsFilter = `fps=${active.options.fps}`;
    if (extensionOf(active.path) === ".mp4") {
        await runFfmpeg(["-f", "concat", "-safe", "0", "-i", concatFile, "-an", "-vf", `${fpsFilter},scale=trunc(iw/2)*2:trunc(ih/2)*2`, "-c:v", "libx264", "-crf", String(Math.round(((100 - quality) * 51) / 100)), "-pix_fmt", "yuv420p", "-movflags", "+faststart", active.path]);
        return;
    }
    const input = ["-f", "concat", "-safe", "0", "-i", concatFile, "-an", "-vf", fpsFilter];
    try {
        await runFfmpeg([...input, "-c:v", "libvpx-vp9", "-crf", String(Math.round(((100 - quality) * 63) / 100)), "-b:v", "0", "-deadline", "realtime", "-cpu-used", "5", active.path]);
    } catch (error) {
        if (lib.cancelToken().aborted)
            throw error;
        await runFfmpeg([...input, "-c:v", "libvpx", "-crf", String(Math.round(((100 - quality) * 63) / 100)), "-b:v", "1M", active.path]);
    }
}

// ─── Changed-frame contact sheet (utils/video.ts) ────────────────────────

/** 5×7 glyphs of the label characters, one row a number (bit 4 the leftmost column). */
const GLYPHS = {
    "0": [14, 17, 19, 21, 25, 17, 14], "1": [4, 12, 4, 4, 4, 4, 14], "2": [14, 17, 1, 2, 4, 8, 31],
    "3": [31, 2, 4, 2, 1, 17, 14], "4": [2, 6, 10, 18, 31, 2, 2], "5": [31, 16, 30, 1, 1, 17, 14],
    "6": [6, 8, 16, 30, 17, 17, 14], "7": [31, 1, 2, 4, 8, 8, 8], "8": [14, 17, 17, 14, 17, 17, 14],
    "9": [14, 17, 17, 15, 1, 2, 12], ":": [0, 12, 12, 0, 12, 12, 0], ".": [0, 0, 0, 0, 0, 12, 12],
};
const GLYPH_SCALE = 2;

/** A timestamp label PNG (base64): white monospace text on 70% black, as omp's SVG label. */
function labelPng(text) {
    const width = RECORDING_CONTACT_THUMB_WIDTH;
    const data = new Uint8Array(width * LABEL_HEIGHT * 4);
    for (let at = 0; at < data.length; at += 4)
        data[at + 3] = 179;
    let left = 8;
    const top = 8;
    for (const char of text) {
        const rows = GLYPHS[char] ?? [];
        for (const [row, bits] of rows.entries()) {
            for (let column = 0; column < 5; column++) {
                if (!(bits & (16 >> column)))
                    continue;
                for (let dy = 0; dy < GLYPH_SCALE; dy++) {
                    for (let dx = 0; dx < GLYPH_SCALE; dx++) {
                        const at = ((top + row * GLYPH_SCALE + dy) * width + left + column * GLYPH_SCALE + dx) * 4;
                        data[at] = data[at + 1] = data[at + 2] = data[at + 3] = 255;
                    }
                }
            }
        }
        left += 6 * GLYPH_SCALE;
    }
    return host.encodePng({ width, height: LABEL_HEIGHT, data });
}

function formatContactSheetTimestamp(seconds) {
    const tenths = Math.max(0, Math.round(seconds * 10));
    const minutes = Math.floor(tenths / 600);
    const secondsWithinMinute = Math.floor((tenths % 600) / 10);
    return `${String(minutes).padStart(2, "0")}:${String(secondsWithinMinute).padStart(2, "0")}.${tenths % 10}`;
}

/** Indexes of the first, the last and the most changed frames of a raw 64×64 gray stream. */
function selectChangedFrames(rawPath, threshold, maxTiles) {
    const frameBytes = CHANGE_SAMPLE_WIDTH * CHANGE_SAMPLE_HEIGHT;
    const bytes = lib.base64ToBytes(host.readFile(rawPath, "base64"));
    const count = Math.floor(bytes.length / frameBytes);
    if (count === 0)
        throw new ToolError("Could not decode frames for the recording contact sheet.");
    const changed = [];
    for (let index = 1; index < count; index++) {
        const frame = index * frameBytes;
        const previous = frame - frameBytes;
        let changedPixels = 0;
        for (let i = 0; i < frameBytes; i++) {
            if (Math.abs(bytes[frame + i] - bytes[previous + i]) > CHANGE_PIXEL_DELTA)
                changedPixels++;
        }
        const score = changedPixels / frameBytes;
        if (score >= threshold) {
            changed.push({ index, score });
            changed.sort((a, b) => b.score - a.score || a.index - b.index);
            if (changed.length > Math.max(0, maxTiles - 2))
                changed.pop();
        }
    }
    const selected = new Set([0, count - 1]);
    for (const frame of changed)
        selected.add(frame.index);
    return [...selected].sort((a, b) => a - b);
}

/** Tile `thumbs` into one frame at `output`; `tile` is the ffmpeg tile spec. */
async function tileThumbs(thumbs, tile, output) {
    const concat = thumbs.map((_, i) => `[${i}:v]`).join("");
    await runFfmpeg([...thumbs.flatMap(thumb => ["-i", thumb]), "-filter_complex", `${concat}concat=n=${thumbs.length}:v=1:a=0,tile=${tile}`, "-frames:v", "1", output]);
}

/** A timestamp-labeled PNG contact sheet of the visually changed frames of a constant-rate video. */
async function buildChangedFrameContactSheetPng(videoPath, options) {
    const maxTiles = Math.max(2, Math.min(12, Math.floor(options.maxTiles ?? 12)));
    const tmp = makeSpool("contact-sheet-");
    try {
        const raw = lib.joinPath(tmp, `frames.gray`);
        await runFfmpeg(["-i", videoPath, "-vf", `scale=${CHANGE_SAMPLE_WIDTH}:${CHANGE_SAMPLE_HEIGHT},format=gray`, "-f", "rawvideo", raw]);
        const indexes = selectChangedFrames(raw, options.threshold, maxTiles);
        const thumbPaths = indexes.map((_, i) => lib.joinPath(tmp, `thumb-${i}.png`));
        await Promise.all(indexes.map(async (index, i) => {
            const seconds = index / options.fps;
            const rawThumb = lib.joinPath(tmp, `thumb-raw-${i}.png`);
            const label = lib.joinPath(tmp, `label-${i}.png`);
            try {
                await runFfmpeg(["-ss", String(Math.max(0, seconds - 0.001)), "-i", videoPath, "-frames:v", "1", "-vf", `scale=${RECORDING_CONTACT_THUMB_WIDTH}:-2`, rawThumb]);
                host.writeFile(label, labelPng(formatContactSheetTimestamp(seconds)), "base64");
                await runFfmpeg(["-i", rawThumb, "-i", label, "-filter_complex", "[0:v][1:v]overlay=0:H-h", "-frames:v", "1", thumbPaths[i]]);
            } catch (error) {
                if (lib.cancelToken().aborted)
                    throw error;
            }
        }));
        const available = thumbPaths.filter(thumb => fileSize(thumb) > 0);
        if (available.length === 0)
            throw new ToolError("Could not extract contact-sheet frames from the recording.");
        const cols = Math.min(CONTACT_SHEET_COLS, available.length);
        const rows = Math.ceil(available.length / cols);
        await tileThumbs(available, `${cols}x${rows}:padding=0:margin=0:color=black`, options.outputPath);
        if (fileSize(options.outputPath) === 0)
            throw new ToolError("Could not build the recording contact sheet.");
        return { path: options.outputPath, png: host.readFile(options.outputPath, "base64") };
    } finally {
        removeTree(tmp);
    }
}

// ─── Controller (recording.ts RecordingController) ───────────────────────

class RecordingController {
    constructor(tab) {
        this.tab = tab;
        this.active = undefined;
        this.starting = false;
    }

    async start(rawPath, options) {
        if (this.active)
            throw new BrowserRecordingError(`A recording is already active at ${this.active.path}`);
        if (this.starting)
            throw new BrowserRecordingError("A recording is already starting");
        if (typeof rawPath !== "string" || rawPath.trim().length === 0)
            throw new BrowserRecordingError("tab.recordStart() requires a non-empty output path");
        const absolutePath = lib.resolvePath(rawPath);
        const extension = extensionOf(absolutePath);
        if (extension !== ".mp4" && extension !== ".webm")
            throw new BrowserRecordingError("tab.recordStart() path must end in .mp4 or .webm");
        const validated = validateOptions(options);
        try {
            requireMediaBinary("ffmpeg");
        } catch (error) {
            throw recordingError(error, "tab.recordStart()");
        }
        this.starting = true;
        const source = recordingSource(this.tab);
        let spool;
        try {
            spool = makeSpool("recording-");
            if (validated.cursor)
                await source.installCursor();
            const active = { source, spool, path: absolutePath, options: validated, startedAt: lib.now(), frames: [], nextFrame: 0, writeError: undefined, finalizing: false };
            const onFrame = frame => {
                const framePath = lib.joinPath(spool, `frame-${String(active.nextFrame++).padStart(9, "0")}.jpg`);
                try {
                    host.writeFile(framePath, frame.data, "base64");
                    active.frames.push({ path: framePath, timestampMs: frame.timestampMs });
                } catch (error) {
                    active.writeError ??= error;
                }
            };
            source.start({ quality: validated.quality, everyNthFrame: Math.max(1, Math.round(60 / validated.fps)), onFrame });
            this.active = active;
            return { path: absolutePath, fps: validated.fps };
        } catch (error) {
            if (validated.cursor)
                await source.removeCursor();
            await source.stop().catch(() => {});
            if (spool)
                removeTree(spool);
            throw recordingError(error, "tab.recordStart()");
        } finally {
            this.starting = false;
        }
    }

    /** Stop and finalize the active recording; `show` attaches the contact sheet to the cell's output. */
    async stop(show = true) {
        const active = this.active;
        if (!active)
            throw new BrowserRecordingError("tab.recordStop() requires an active recording");
        if (active.finalizing)
            throw new BrowserRecordingError("tab.recordStop() is already finalizing the active recording");
        active.finalizing = true;
        const durationMs = Math.max(0, lib.now() - active.startedAt);
        const contactPath = `${active.path}.contact.png`;
        let finalized = false;
        try {
            await lib.untilCancelled(active.source.stop());
            if (active.writeError)
                throw active.writeError;
            if (active.options.cursor)
                await active.source.removeCursor();
            if (active.frames.length === 0) {
                const fallback = lib.joinPath(active.spool, `frame-000000000.jpg`);
                host.writeFile(fallback, await active.source.captureFrame(active.options.quality), "base64");
                active.frames.push({ path: fallback, timestampMs: 0 });
            }
            await encodeRecording(active, durationMs);
            let contactSheet;
            if (active.options.contactSheet) {
                const sheet = await buildChangedFrameContactSheetPng(active.path, { outputPath: contactPath, fps: active.options.fps, threshold: active.options.contactSheetThreshold, maxTiles: MAX_CONTACT_SHEET_TILES });
                contactSheet = sheet.path;
                if (show)
                    lib.image(sheet.png, "image/png");
            }
            const bytes = fileSize(active.path);
            finalized = true;
            return { path: active.path, durationMs, frames: active.frames.length, bytes, ...(contactSheet ? { contactSheet } : {}) };
        } catch (error) {
            throw recordingError(error, "tab.recordStop()");
        } finally {
            await active.source.stop().catch(() => {});
            if (active.options.cursor)
                await active.source.removeCursor();
            removeTree(active.spool);
            if (this.active === active)
                this.active = undefined;
            if (!finalized) {
                removeTree(active.path);
                removeTree(contactPath);
            }
        }
    }

    status() {
        const active = this.active;
        if (!active)
            return { active: false };
        return { active: true, path: active.path, fps: active.options.fps, durationMs: Math.max(0, lib.now() - active.startedAt), frames: active.frames.length };
    }
}

function controller(tab) {
    tab._recording ??= new RecordingController(tab);
    return tab._recording;
}

// A tab closing finalizes its recording; a failed one leaves no file.
lib.tabCloseHooks.push(async tab => {
    if (tab._recording?.active)
        await tab._recording.stop(false);
});

lib.extendTab({
    /** Record the tab to MP4/WebM from repeated captures. */
    async recordStart(rawPath, options) {
        return await controller(this).start(rawPath, options);
    },

    /** Finalize the recording. */
    async recordStop() {
        return await controller(this).stop();
    },

    /** Finalize the active recording (if any), then start another. */
    async recordRestart(rawPath, options) {
        const recording = controller(this);
        if (recording.active)
            await recording.stop();
        return await recording.start(rawPath, options);
    },

    /** Recording state. */
    async recording() {
        return controller(this).status();
    },
});
})();
