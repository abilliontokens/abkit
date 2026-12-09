/*
 * Copyright (C) 2026 Stencil
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions
 * are met:
 * 1. Redistributions of source code must retain the above copyright
 *    notice, this list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright
 *    notice, this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
 * "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
 * LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
 * A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
 * HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
 * SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
 * LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
 * DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
 * THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
 * (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */

#include "Block.h"

#include "Display.h"
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <thread>

namespace AgentHost {

// Images of the page. A block renders no frames (CompositionSuppressed): a
// capture lifts that, takes a frame, and puts it back. Lifting it, the engine
// renders nothing until the page's next rendering update has painted what the
// suppression left unpainted, and the frame of that update is the first it
// renders: the page as it is when the capture began, which the capture takes.
// The frame is rendered at the capture's scale, the view taking it for that
// moment (a page shown small renders few pixels; scaling its frame up would
// blur the image), as near as the engine renders (`frameScale`). The whole
// document is such a frame with the view at the document's size for that
// moment too (layout that depends on the viewport's height sees the taller
// one). The view takes the capture's size and scale while the page renders
// nothing, and the page takes them (two animation frames) before the
// suppression is lifted, so that the first frame is of them. A presented page
// renders already: its last frame is the capture's when it is of the
// capture's size and scale; else the page stops rendering for the capture and
// renders its frame as one not presented does. The still is cropped, scaled
// the rest of the way and encoded off the main loop.

// How long a capture waits for the page to settle (to measure itself, to take the view's size), and then for its frame.
static constexpr unsigned settlePatience = 500;
static constexpr unsigned framePatience = 3000;
// The engine renders at most this many pixels a side.
static constexpr double maxFrameSide = 16384;
static const char settleScript[] = "await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));";
// The page's document size (CSS px), as `width,height`.
static const char extentScript[] = R"JS(
const d = document.documentElement, b = document.body;
const width = Math.max(d?.scrollWidth ?? 0, b?.scrollWidth ?? 0, innerWidth);
const height = Math.max(d?.scrollHeight ?? 0, b?.scrollHeight ?? 0, innerHeight);
)JS";

// Keep the nodes themselves in the isolated world so a resize cannot invalidate a selector or
// point it at a different scroller. A newly navigated document has no saved positions.
static const char saveScrollScript[] = R"JS(
const roots = [document];
const windows = [], scrollers = [];
for (const root of roots) {
    if (root.defaultView)
        windows.push([root, root.defaultView.scrollX, root.defaultView.scrollY]);
    const doc = root.ownerDocument ?? root;
    const viewport = doc.scrollingElement;
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let element; (element = walker.nextNode());) {
        const shadow = element.shadowRoot, child = element.contentDocument;
        if (shadow)
            roots.push(shadow);
        if (child)
            roots.push(child);
        if (element === viewport)
            continue;
        const x = element.scrollLeft, y = element.scrollTop;
        if (x || y || element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight)
            scrollers.push([element, x, y]);
    }
}
globalThis.__abHostCaptureScroll = { windows, scrollers };
)JS";

static const char restoreScrollScript[] = R"JS(
if (saved && saved === globalThis.__abHostCaptureScroll) {
    delete globalThis.__abHostCaptureScroll;
    for (const [doc, x, y] of saved.windows) {
        const view = doc.defaultView;
        if (view && (view.scrollX !== x || view.scrollY !== y))
            view.scrollTo({ left: x, top: y, behavior: "instant" });
    }
    for (const [element, x, y] of saved.scrollers) {
        if (element.isConnected && (element.scrollLeft !== x || element.scrollTop !== y))
            element.scrollTo({ left: x, top: y, behavior: "instant" });
    }
}
)JS";

// The scale (px per CSS px) a capture at `scale` renders its frame of a `width` x `height` CSS px view at: `scale`
// within the block's scales, lowered to fit `maxFrameSide` while that stays within them.
static double frameScale(double scale, double width, double height)
{
    return std::clamp(std::min(scale, maxFrameSide / std::max(width, height)), minScale, maxScale);
}

struct Block::CaptureRequest {
    Reply reply;
    std::optional<Area> rect;
    bool full { false };
    double scale { 1 };
    ImageFormat format { ImageFormat::PNG };
    int quality { 80 };

    // The size (CSS px) of the view the frame is of, and the scale it renders the frame at.
    unsigned viewWidth { 0 };
    unsigned viewHeight { 0 };
    double frameScale { 1 };
    guint timer { 0 };
    bool restoreScroll { false };
    bool finishing { false };
};

void Block::capture(const Json& operation, const Reply& reply)
{
    auto request = std::make_shared<CaptureRequest>();
    request->reply = reply;
    if (auto rect = operation.get("rect"); rect && !rect.isNull()) {
        Area area;
        for (auto [name, value] : { std::pair { "x", &area.x }, std::pair { "y", &area.y }, std::pair { "width", &area.width }, std::pair { "height", &area.height } }) {
            auto number = rect.numberMember(name);
            if (!number || !std::isfinite(*number)) {
                reply->invalid(std::string("`") + name + "` must be a number");
                return;
            }
            *value = *number;
        }
        request->rect = area;
    }
    if (auto full = operation.get("full"); full && !full.isNull()) {
        if (!full.isBoolean()) {
            reply->invalid("`full` must be true or false");
            return;
        }
        request->full = full.toBoolean();
    }
    if (auto scale = operation.get("scale"); scale && !scale.isNull()) {
        if (!scale.isNumber()) {
            reply->invalid("`scale` must be a number");
            return;
        }
        request->scale = scale.toNumber();
    }
    if (auto format = operation.get("format"); format && !format.isNull()) {
        auto name = format.isString() ? format.toString() : std::string();
        if (name == "jpeg" || name == "jpg")
            request->format = ImageFormat::JPEG;
        else if (name != "png") {
            reply->invalid("capture: unknown format " + format.serialize() + " (png, jpeg)");
            return;
        }
    }
    if (auto quality = operation.get("quality"); quality && !quality.isNull()) {
        if (!quality.isNumber()) {
            reply->invalid("`quality` must be a number");
            return;
        }
        request->quality = static_cast<int>(std::clamp(std::round(quality.toNumber()), 1.0, 100.0));
    }
    if (!(std::isfinite(request->scale) && request->scale > 0)) {
        reply->failed("capture: the scale must be positive, not " + Json::number(request->scale).serialize());
        return;
    }
    if (!admitPageCall(operation, reply))
        return;
    reply->setUnansweredMessage("capture: the page is gone");
    m_captures.push_back(std::move(request));
    if (!m_capture)
        startNextCapture();
}

void Block::startNextCapture()
{
    // A request that failed while waiting (the page was unresponsive) is not taken.
    while (!m_captures.empty() && m_captures.front()->reply->answered())
        m_captures.pop_front();
    if (m_capture || m_captures.empty() || m_closed)
        return;
    m_capture = std::move(m_captures.front());
    m_captures.pop_front();
    auto request = m_capture;
    request->viewWidth = m_width;
    request->viewHeight = m_height;
    request->frameScale = frameScale(request->scale, m_width, m_height);
    // One wait for the whole capture: a page held by a dialog neither measures itself nor draws.
    request->timer = runAfter(2 * settlePatience + framePatience, [weakThis = weak_from_this(), request] {
        request->timer = 0;
        auto block = weakThis.lock();
        if (!block || block->m_closed || block->m_capture != request)
            return;
        // A page whose web process answers nothing draws nothing: that is the reason given.
        if (block->unresponsive())
            request->reply->fail("unresponsive", block->unresponsiveMessage("capture"));
        block->finishCapture(request, std::nullopt, "capture: the page drew no frame");
    });

    if (!request->full) {
        grabStill(request);
        return;
    }
    // Measure the document once it has laid out. Save its scroll state in the same round trip,
    // but only when the view will grow and the document can fit in a frame.
    auto measure = std::string(settleScript) + extentScript
        + "delete globalThis.__abHostCaptureScroll;"
        + "if ((width > " + std::to_string(request->viewWidth) + " || height > " + std::to_string(request->viewHeight)
        + ") && Math.max(width, height) <= " + std::to_string(maxFrameSide / minScale) + ") {"
        + saveScrollScript + "} return [width, height].join();";
    run(measure, "[]", World::Isolated, [weakThis = weak_from_this(), request](std::optional<std::string>&& result, GError* error) {
        auto block = weakThis.lock();
        if (!block || block->m_closed || block->m_capture != request)
            return;
        double width = 0, height = 0;
        if (error || !result || sscanf(result->c_str(), "%lf,%lf", &width, &height) != 2) {
            block->finishCapture(request, std::nullopt, error ? error->message : "capture: the page did not give its size");
            return;
        }
        width = std::max(std::round(width), static_cast<double>(request->viewWidth));
        height = std::max(std::round(height), static_cast<double>(request->viewHeight));
        double scale = frameScale(request->scale, width, height);
        if (width * scale > maxFrameSide || height * scale > maxFrameSide) {
            GChars message(g_strdup_printf("capture: WPE WebKit renders at most %.0f px a side; the document is %.0f×%.0f CSS px at %g px each", maxFrameSide, width, height, scale));
            block->finishCapture(request, std::nullopt, message.get());
            return;
        }
        request->viewWidth = static_cast<unsigned>(width);
        request->viewHeight = static_cast<unsigned>(height);
        request->frameScale = scale;
        block->grabStill(request);
    });
}

void Block::grabStill(const std::shared_ptr<CaptureRequest>& request)
{
    bool rescaled = wpe_view_get_scale(m_wpeView) != request->frameScale;
    bool resized = wpe_view_get_width(m_wpeView) != static_cast<int>(request->viewWidth) || wpe_view_get_height(m_wpeView) != static_cast<int>(request->viewHeight);
    // A presented page renders only when it changes: what it shows now is its last frame, which the client still
    // holds (so it is not drawn into).
    if (!rescaled && !resized && m_presentation && m_presentation->latest && takeStill(request, m_presentation->latest.get()))
        return;
    // One that is not presented renders nothing already.
    if (m_presentation)
        updateCompositionSuppressed();
    if (rescaled)
        setViewScale(m_wpeView, request->frameScale);
    if (resized) {
        request->restoreScroll = request->full;
        resizeView(m_wpeView, static_cast<int>(request->viewWidth), static_cast<int>(request->viewHeight));
    }
    auto render = [weakThis = weak_from_this(), request] {
        auto block = weakThis.lock();
        if (!block || block->m_closed || block->m_capture != request || request->finishing)
            return;
        block->m_captureRenders = true;
        block->m_frameWaiter = [block = block.get(), request](WPEBuffer* buffer) {
            block->takeStill(request, buffer);
        };
        block->updateCompositionSuppressed();
    };
    // The page takes the view's size and scale (and a presented one stops rendering) before it renders the frame. A
    // page held by a dialog does not settle: it renders when it can.
    if (rescaled || resized || m_presentation)
        runPatiently(settleScript, settlePatience, std::move(render));
    else
        render();
}

bool Block::takeStill(const std::shared_ptr<CaptureRequest>& request, WPEBuffer* buffer)
{
    int width = wpe_buffer_get_width(buffer);
    int height = wpe_buffer_get_height(buffer);
    // A frame of another size is of the view before it took the size and scale the capture gave it.
    if (std::abs(width - request->viewWidth * request->frameScale) > 1 || std::abs(height - request->viewHeight * request->frameScale) > 1)
        return false;
    GError* error = nullptr;
    // The bytes stay the buffer's.
    auto* bytes = wpe_buffer_import_to_pixels(buffer, &error);
    if (!bytes) {
        auto message = "capture: " + takeError(error, "the frame has no pixels");
        finishCapture(request, std::nullopt, message.c_str());
        return true;
    }
    gsize size = 0;
    auto* data = static_cast<const uint8_t*>(g_bytes_get_data(bytes, &size));
    Still still;
    still.width = static_cast<unsigned>(width);
    still.height = static_cast<unsigned>(height);
    still.stride = height > 0 ? size / static_cast<size_t>(height) : 0;
    // The buffer dimensions may be rounded; the compositor's scale maps CSS coordinates on both axes.
    still.scale = request->frameScale;
    if (still.stride < static_cast<size_t>(width) * 4) {
        finishCapture(request, std::nullopt, "capture: the frame's pixels are not 32 bits each");
        return true;
    }
    still.pixels.assign(data, data + size);
    finishCapture(request, std::move(still), nullptr);
    return true;
}

void Block::releaseFailedCapture()
{
    if (m_capture && m_capture->reply->answered())
        finishCapture(m_capture, std::nullopt, nullptr);
}

void Block::cancelCaptureTimer(CaptureRequest& request)
{
    if (auto timer = std::exchange(request.timer, 0))
        g_source_remove(timer);
}

bool Block::frameRendered(WPEBuffer* buffer)
{
    AGENT_HOST_DEBUG("block %" G_GUINT64_FORMAT ": frame %dx%d%s", m_identifier, wpe_buffer_get_width(buffer), wpe_buffer_get_height(buffer), m_frameWaiter || m_presentation ? "" : " (dropped)");
    // A frame nobody waits for (one more rendered before the suppression took hold again) is dropped.
    if (auto waiter = m_frameWaiter)
        waiter(buffer);
    // A capture's waiter may have finished it and stopped the presentation of a closing block: ask again.
    return !m_closed && m_presentation && presentFrame(buffer);
}

void Block::finishCapture(const std::shared_ptr<CaptureRequest>& request, std::optional<Still>&& still, const char* error)
{
    if (m_capture != request || request->finishing)
        return;
    request->finishing = true;
    // `error` may be the waiter's own, which goes with it: keep the text.
    std::optional<std::string> message;
    if (error)
        message = error;
    m_captureRenders = false;
    m_frameWaiter = nullptr;
    cancelCaptureTimer(*request);
    if (request->restoreScroll)
        updateCompositionSuppressed();
    // Back to the block's scale and size, which `viewport` may have changed meanwhile.
    auto resetView = [](Block& block) {
        if (wpe_view_get_scale(block.m_wpeView) != block.m_scale)
            setViewScale(block.m_wpeView, block.m_scale);
        if (wpe_view_get_width(block.m_wpeView) != static_cast<int>(block.m_width) || wpe_view_get_height(block.m_wpeView) != static_cast<int>(block.m_height))
            resizeView(block.m_wpeView, static_cast<int>(block.m_width), static_cast<int>(block.m_height));
    };
    resetView(*this);

    auto complete = [weakThis = weak_from_this(), request, still = std::move(still), message = std::move(message), resetView](const char* restoreError) mutable {
        auto block = weakThis.lock();
        if (!block || block->m_capture != request)
            return;
        cancelCaptureTimer(*request);
        block->m_capture = nullptr;
        if (request->restoreScroll)
            resetView(*block); // Apply any `viewport` changes made while restoration was pending.
        block->updateCompositionSuppressed();

        auto reply = request->reply;
        if (message)
            reply->failed(*message);
        else if (restoreError)
            reply->failed(restoreError);
        else if (!still)
            reply->failed("capture: the page drew no frame");
        else {
            Area area = request->rect ? *request->rect : Area { 0, 0, static_cast<double>(request->viewWidth), static_cast<double>(request->viewHeight) };
            double width = std::round(area.width * request->scale);
            double height = std::round(area.height * request->scale);
            if (!(width >= 1 && height >= 1 && width * height <= maxImagePixels)) {
                GChars text(g_strdup_printf("capture: a %.0f×%.0f px image is out of range", width, height));
                reply->failed(text.get());
            } else {
                std::thread([reply, area, width = static_cast<unsigned>(width), height = static_cast<unsigned>(height), format = request->format, quality = request->quality, still = std::move(*still)]() mutable {
                    std::vector<uint8_t> encoded;
                    std::string error;
                    std::string answer;
                    if (encodeImage(still, area, width, height, format, quality, encoded, error)) {
                        GChars base64(g_base64_encode(encoded.data(), encoded.size()));
                        answer.reserve(strlen(base64.get()) + 96);
                        answer.append("{\"data\":\"").append(base64.get()).append("\",\"mime\":\"").append(format == ImageFormat::JPEG ? "image/jpeg" : "image/png");
                        answer.append("\",\"width\":").append(std::to_string(width)).append(",\"height\":").append(std::to_string(height)).append("}");
                    }
                    // The answer is given, and let go of, on the main loop.
                    runOnMainLoop([reply = std::move(reply), answer = std::move(answer), error = std::move(error)] {
                        if (answer.empty())
                            reply->failed(error);
                        else
                            reply->ok(answer);
                    });
                }).detach();
            }
        }
        block->startNextCapture();
    };

    if (!request->restoreScroll) {
        complete(nullptr);
        return;
    }
    // A restoration can be held by a dialog, just like the capture. Never return a successful
    // image without its restoration; keep the next capture queued until this one finishes.
    auto callback = std::make_shared<std::function<void(const char*)>>(std::move(complete));
    auto whenRestored = [callback](const char* error) {
        if (auto complete = std::exchange(*callback, { }))
            complete(error);
    };
    request->timer = runAfter(settlePatience, [request, whenRestored] {
        request->timer = 0;
        whenRestored("capture: the page did not restore its scroll position");
    });
    run(std::string("const saved = globalThis.__abHostCaptureScroll;") + settleScript + restoreScrollScript, "[]", World::Isolated, [whenRestored](std::optional<std::string>&&, GError* error) {
        whenRestored(error ? error->message : nullptr);
    });
}

} // namespace AgentHost
