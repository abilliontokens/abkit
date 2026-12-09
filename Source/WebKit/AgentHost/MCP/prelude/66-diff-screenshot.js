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

// `tab.diffScreenshot()`, ported from omp's screenshot.ts (`emitScreenshotDiff`, `createPngDiff`): the viewport,
// captured as PNG at the tab's device scale, against a baseline image file. Changed pixels are magenta over the
// current capture dimmed to gray; the diff is saved and shown, scaled to fit 1024 px.

(function () {
"use strict";

const host = globalThis.__abhost;
const lib = host.lib;
const { ToolError } = lib;

/** Largest per-channel delta treated as unchanged: rasterizer jitter on anti-aliased edges. */
const PIXEL_CHANNEL_TOLERANCE = 2;
/** Longest side of the diff shown to the model. */
const SHOWN_MAX_EDGE = 1024;

function screenshotThreshold(value) {
    if (value === undefined)
        return 0;
    if (!Number.isFinite(value) || value < 0 || value > 1)
        throw new ToolError("Screenshot threshold must be a finite number from 0 to 1");
    return value;
}

/** The RGBA pixel of `image` at (x, y); out of bounds is transparent black. */
function channel(image, x, y, c) {
    if (x >= image.width || y >= image.height)
        return 0;
    return image.data[(y * image.width + x) * 4 + c];
}

/** A diff image highlighting changed pixels in magenta over a dimmed current image, and the changed ratio. */
function createDiff(before, after) {
    const width = Math.max(before.width, after.width);
    const height = Math.max(before.height, after.height);
    const pixels = new Uint8Array(width * height * 4);
    let changed = 0;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const index = (y * width + x) * 4;
            let differs = false;
            for (let c = 0; c < 4 && !differs; c++)
                differs = Math.abs(channel(before, x, y, c) - channel(after, x, y, c)) > PIXEL_CHANNEL_TOLERANCE;
            if (differs) {
                changed++;
                pixels[index] = 255;
                pixels[index + 1] = 0;
                pixels[index + 2] = 180;
                pixels[index + 3] = 255;
            } else {
                const gray = Math.round((channel(after, x, y, 0) + channel(after, x, y, 1) + channel(after, x, y, 2)) / 3);
                pixels[index] = gray;
                pixels[index + 1] = gray;
                pixels[index + 2] = gray;
                pixels[index + 3] = 128;
            }
        }
    }
    return { image: { width, height, data: pixels }, pixelChangeRatio: width * height === 0 ? 0 : changed / (width * height) };
}

/** `image` scaled down (area average) to fit `maxEdge` px a side; itself when it fits. */
function fitImage(image, maxEdge) {
    const scale = maxEdge / Math.max(image.width, image.height);
    if (scale >= 1)
        return image;
    const width = Math.max(1, Math.round(image.width * scale));
    const height = Math.max(1, Math.round(image.height * scale));
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
        const y0 = Math.floor(y * image.height / height);
        const y1 = Math.max(y0 + 1, Math.floor((y + 1) * image.height / height));
        for (let x = 0; x < width; x++) {
            const x0 = Math.floor(x * image.width / width);
            const x1 = Math.max(x0 + 1, Math.floor((x + 1) * image.width / width));
            const sums = [0, 0, 0, 0];
            for (let sy = y0; sy < y1; sy++) {
                for (let sx = x0; sx < x1; sx++) {
                    const at = (sy * image.width + sx) * 4;
                    for (let c = 0; c < 4; c++)
                        sums[c] += image.data[at + c];
                }
            }
            const count = (y1 - y0) * (x1 - x0);
            const out = (y * width + x) * 4;
            for (let c = 0; c < 4; c++)
                data[out + c] = Math.round(sums[c] / count);
        }
    }
    return { width, height, data };
}
lib.fitImage = fitImage;

lib.extendTab({
    /** Compare the viewport with a baseline image and show the highlighted diff. */
    async diffScreenshot(baselinePath, opts = {}) {
        const threshold = screenshotThreshold(opts?.threshold);
        let baseline;
        try {
            baseline = host.decodeImage(host.readFile(lib.resolvePath(baselinePath), "base64"));
        } catch (error) {
            throw new ToolError(`tab.diffScreenshot() cannot read the baseline: ${error?.message ?? error}`);
        }
        const capture = await this._capture({ format: "png", scale: this._state.viewport.deviceScaleFactor ?? 1 });
        const diff = createDiff(baseline, host.decodeImage(capture.data));
        const changed = diff.pixelChangeRatio > threshold;
        const diffPath = opts?.output ? lib.resolvePath(opts.output) : lib.joinPath(host.tempDir(), `abkit-screenshot-diff-${lib.randomId().slice(0, 16)}.png`);
        const png = host.encodePng(diff.image);
        host.writeFile(diffPath, png, "base64");
        const shown = fitImage(diff.image, SHOWN_MAX_EDGE);
        lib.printLine(`Screenshot diff: ${diff.pixelChangeRatio.toFixed(6)} changed-pixel ratio (${changed ? "changed" : "unchanged"}); saved to ${diffPath}`);
        lib.image(shown === diff.image ? png : host.encodePng(shown), "image/png");
        return { pixelChangeRatio: diff.pixelChangeRatio, changed, diffPath };
    },
});
})();
