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

(function () {
"use strict";

const lib = globalThis.__abhost.lib;
const { ToolError } = lib;
const VIEWER_ORIGIN = "webkit-pdfjs-viewer://pdfjs";
const VIEWER_URL = `${VIEWER_ORIGIN}/web/viewer.html?file=`;
let nextRequest = 0;

const BIND_VIEWER = String(function (viewerOrigin, viewerURL, request, timeoutMs) {
    const isViewer = () => {
        const href = location.href;
        return window !== top && parent === top && origin === viewerOrigin && (href === viewerURL || href.startsWith(`${viewerURL}#`));
    };
    // The engine routes this setup call by frame index. Only the authenticated document holds the
    // proof, so even another document at the viewer origin cannot claim the channel after navigation.
    if (!isViewer())
        return null;
    const proof = crypto.randomUUID();

    const controller = new AbortController();
    let port;
    const timer = setTimeout(() => {
        controller.abort();
        port?.close();
    }, timeoutMs);
    addEventListener("message", event => {
        if (!event.isTrusted || event.source !== parent || event.data?.abhostPdf !== request || !event.ports[0] || !isViewer())
            return;
        event.stopImmediatePropagation();
        controller.abort();
        port = event.ports[0];
        port.onmessage = async ({ data }) => {
            clearTimeout(timer);
            port.onmessage = null;
            try {
                port.postMessage(await convertPdf(data));
            } catch (error) {
                port.postMessage({ error: error.message });
            } finally {
                port.close();
            }
        };
        port.postMessage(proof);
    }, { capture: true, signal: controller.signal });
    return proof;

    async function convertPdf(bytes) {
        let task;
        try {
            const { getDocument, GlobalWorkerOptions } = await import("webkit-pdfjs-viewer://pdfjs/build/pdf.mjs");
            GlobalWorkerOptions.workerSrc = `${viewerOrigin}/build/pdf.worker.mjs`;
            task = getDocument({
                data: bytes,
                cMapUrl: `${viewerOrigin}/web/cmaps/`,
                standardFontDataUrl: `${viewerOrigin}/web/standard_fonts/`,
                disableFontFace: true,
            });
            const pdf = await task.promise;
            const pages = [];
            const emptyPages = [];
            for (let number = 1; number <= pdf.numPages; ++number) {
                const page = await pdf.getPage(number);
                const { items } = await page.getTextContent();
                let text = "";
                for (const { str, hasEOL } of items) {
                    text += str;
                    if (hasEOL)
                        text += "\n";
                }
                text = text.trim();
                if (text)
                    pages.push(`<!-- Page ${number} -->\n\n${text}`);
                else
                    emptyPages.push(number);
                page.cleanup();
            }
            return { markdown: pages.join("\n\n"), emptyPages };
        } finally {
            await task?.destroy();
        }
    }
});

const READ_WITH_VIEWER = String(async function (viewerOrigin, viewerURL, request, proof, base64, timeoutMs) {
    if (!/^(?:application|text)\/pdf$/.test(document.contentType))
        return { error: "the page no longer displays a PDF" };
    const viewer = document.querySelector(`iframe[src="${viewerURL}"]`)?.contentWindow;
    if (!viewer)
        return { error: "the built-in PDF viewer is not available" };

    const { port1, port2 } = new MessageChannel();
    const nextMessage = () => new Promise(resolve => { port1.onmessage = event => resolve(event.data); });
    const signal = AbortSignal.timeout(timeoutMs);
    const expired = new Promise(resolve => signal.addEventListener("abort", () => resolve(null), { once: true }));
    try {
        const ready = nextMessage();
        // Transfer only a port to the exact origin. Wait for the verified viewer document to claim
        // it before sending bytes: a replacement document cannot take over an established port.
        viewer.postMessage({ abhostPdf: request }, viewerOrigin, [port2]);
        if (await Promise.race([ready, expired]) !== proof)
            return { error: "the built-in PDF viewer did not answer" };

        let bytes;
        if (base64) {
            bytes = Uint8Array.fromBase64(base64);
        } else {
            // Fall back to re-fetching only if the engine could not read the PDF's loaded main resource.
            const response = await fetch(location.href, { signal });
            if (!response.ok)
                return { error: `could not read the PDF at ${location.href}` };
            bytes = new Uint8Array(await response.arrayBuffer());
        }
        const result = nextMessage();
        port1.postMessage(bytes, [bytes.buffer]);
        return await Promise.race([result, expired]) ?? { error: "the built-in PDF viewer did not answer" };
    } catch (error) {
        return { error: error.message };
    } finally {
        port1.close();
    }
});

lib.extractPdf = async function (tab, label) {
    const url = tab._state.url;
    const timeoutMs = tab._timeouts().quickOpMs;
    const request = ++nextRequest;
    const frame = await tab._frame(`iframe[src="${VIEWER_URL}"]`);
    const args = [VIEWER_ORIGIN, VIEWER_URL, request];
    const proof = await tab._eval(BIND_VIEWER, [...args, timeoutMs], { frame, failUnresponsive: true, timeoutMs });
    if (!proof)
        throw new ToolError(`${label} could not reach the built-in PDF viewer at ${url}`);
    const { data, mime } = await tab._op("resource", { failUnresponsive: true }, { timeoutMs });
    if (data && !/^(?:application|text)\/pdf$/.test(mime))
        throw new ToolError(`${label}: the page no longer displays a PDF`);
    const { markdown, emptyPages, error } = await tab._eval(READ_WITH_VIEWER, [...args, proof, data ?? null, timeoutMs], { failUnresponsive: true, timeoutMs });
    if (error !== undefined)
        throw new ToolError(`PDF conversion failed: ${error}`);
    if (emptyPages.length) {
        const notice = `Text extraction is incomplete for PDF pages ${emptyPages.join(", ")}. If this PDF is a file on disk, append \`:page<N>.png\` to its file path to read a page as an image (e.g. \`doc.pdf:page${emptyPages[0]}.png\`).`;
        return markdown ? `${markdown}\n\n${notice}` : notice;
    }
    if (!markdown)
        throw new ToolError(`${label} found no text in the PDF at ${url}`);
    return `${markdown}\n`;
};
})();
