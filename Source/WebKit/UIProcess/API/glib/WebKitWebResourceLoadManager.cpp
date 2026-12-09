/*
 * Copyright (C) 2022 Igalia S.L.
 *
 * This library is free software; you can redistribute it and/or
 * modify it under the terms of the GNU Library General Public
 * License as published by the Free Software Foundation; either
 * version 2 of the License, or (at your option) any later version.
 *
 * This library is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
 * Library General Public License for more details.
 *
 * You should have received a copy of the GNU Library General Public License
 * along with this library; see the file COPYING.LIB.  If not, write to
 * the Free Software Foundation, Inc., 51 Franklin Street, Fifth Floor,
 * Boston, MA 02110-1301, USA.
 */

#include "config.h"
#include "WebKitWebResourceLoadManager.h"

#include "WebErrors.h"
#include "WebFrameProxy.h"
#include "WebKitWebResourcePrivate.h"
#include "WebKitWebViewPrivate.h"
#include <wtf/RunLoop.h>
#include <wtf/TZoneMallocInlines.h>

namespace WebKit {
using namespace WebCore;

WTF_MAKE_TZONE_ALLOCATED_IMPL(WebKitWebResourceLoadManager);

WebKitWebResourceLoadManager::WebKitWebResourceLoadManager(WebKitWebView* webView)
    : m_webView(webView)
{
    g_signal_connect(m_webView, "load-changed", G_CALLBACK(+[](WebKitWebView*, WebKitLoadEvent loadEvent, WebKitWebResourceLoadManager* manager) {
        if (loadEvent != WEBKIT_LOAD_STARTED)
            return;
        manager->cancelMainResourceTransfer();
        manager->m_resources.clear();
        manager->m_mainResourceLoad = std::nullopt;
    }), this);
}

WebKitWebResourceLoadManager::~WebKitWebResourceLoadManager()
{
    g_signal_handlers_disconnect_by_data(m_webView, this);
    cancelMainResourceTransfer();
}

void WebKitWebResourceLoadManager::didInitiateLoad(ScopedResourceLoaderIdentifier resourceID, FrameIdentifier frameID, std::optional<NavigationIdentifier> navigationID, ResourceRequest&& request)
{
    RefPtr frame = WebFrameProxy::webFrame(frameID);
    if (!frame)
        return;

    ResourceKey key { resourceID.object(), frameID, resourceID.processIdentifier() };
    bool isMainResource = frame->isMainFrame() && request.requester() == ResourceRequestRequester::Main;
    if (isMainResource && navigationID) {
        m_mainResourceLoad = MainResourceLoad { *navigationID, key };
        if (m_mainResourceTransfer && m_mainResourceTransfer->navigationID == *navigationID && m_mainResourceTransfer->destination == resourceID.processIdentifier()) {
            if (auto* resource = std::get_if<GRefPtr<WebKitWebResource>>(&m_mainResourceTransfer->resource)) {
                webkitWebResourceSetFrame(resource->get(), *frame);
                m_resources.set(key, WTF::move(*resource));
                m_mainResourceTransfer->resource = AdoptedMainResource { key };
                return;
            }
        }
    }

    GRefPtr<WebKitWebResource> resource = adoptGRef(webkitWebResourceCreate(*frame, request));
    m_resources.set(key, resource);
    webkitWebViewResourceLoadStarted(m_webView, resource.get(), WTF::move(request));
}

void WebKitWebResourceLoadManager::didSendRequest(ScopedResourceLoaderIdentifier resourceID, FrameIdentifier frameID, ResourceRequest&& request, ResourceResponse&& redirectResponse)
{
    ResourceKey key { resourceID.object(), frameID, resourceID.processIdentifier() };
    if (auto* adoptedResource = adoptedMainResource(key); adoptedResource && adoptedResource->suppressInitialRequest && redirectResponse.isNull()) {
        // The original loader already signalled the initial request. Only the resumed loader's repeat is redundant.
        adoptedResource->suppressInitialRequest = false;
        return;
    }
    if (auto* resource = m_resources.get(key))
        webkitWebResourceSentRequest(resource, WTF::move(request), WTF::move(redirectResponse));
}

void WebKitWebResourceLoadManager::didReceiveResponse(ScopedResourceLoaderIdentifier resourceID, FrameIdentifier frameID, ResourceResponse&& response)
{
    if (auto* resource = m_resources.get({ resourceID.object(), frameID, resourceID.processIdentifier() }))
        webkitWebResourceSetResponse(resource, WTF::move(response));
}

void WebKitWebResourceLoadManager::didFinishLoad(ScopedResourceLoaderIdentifier resourceID, FrameIdentifier frameID, ResourceError&& error)
{
    ResourceKey key { resourceID.object(), frameID, resourceID.processIdentifier() };
    if (adoptedMainResource(key))
        m_mainResourceTransfer = std::nullopt;
    auto resource = takeResource(key);
    if (!resource)
        return;

    if (error.isNull())
        webkitWebResourceFinished(resource.get());
    else
        webkitWebResourceFailed(resource.get(), error);
}

void WebKitWebResourceLoadManager::willTransferMainResourceLoad(NavigationIdentifier navigationID, ProcessIdentifier source, ProcessIdentifier destination)
{
    if (!m_mainResourceLoad || m_mainResourceLoad->navigationID != navigationID || std::get<ProcessIdentifier>(m_mainResourceLoad->key) != source)
        return;

    // The network loader will resume in the destination process. Retain the resource, but stop routing events
    // from the old provisional loader, including the cancellation that stopping it will produce.
    auto key = m_mainResourceLoad->key;
    if (m_mainResourceTransfer && m_mainResourceTransfer->navigationID != navigationID)
        cancelMainResourceTransfer();
    m_mainResourceTransfer = MainResourceTransfer { navigationID, destination, takeResource(key), std::nullopt };
}

void WebKitWebResourceLoadManager::didFailMainResourceTransfer(NavigationIdentifier navigationID, const ResourceError& error)
{
    if (!m_mainResourceTransfer || m_mainResourceTransfer->navigationID != navigationID)
        return;
    if (auto resource = takeMainResourceTransfer())
        webkitWebResourceFailed(resource.get(), error);
}

void WebKitWebResourceLoadManager::provisionalPageWillResumeMainResourceTransfer(NavigationIdentifier navigationID, ProcessIdentifier processID, PageIdentifier pageID)
{
    // A response swap can reuse the outgoing provisional page's process, so track the new page itself.
    if (m_mainResourceTransfer && m_mainResourceTransfer->navigationID == navigationID && m_mainResourceTransfer->destination == processID)
        m_mainResourceTransfer->provisionalPageID = pageID;
}

void WebKitWebResourceLoadManager::didDestroyProvisionalPage(PageIdentifier pageID)
{
    if (m_mainResourceTransfer && m_mainResourceTransfer->provisionalPageID == pageID)
        cancelMainResourceTransfer();
}

WebKitWebResourceLoadManager::AdoptedMainResource* WebKitWebResourceLoadManager::adoptedMainResource(const ResourceKey& key)
{
    if (!m_mainResourceTransfer)
        return nullptr;
    auto* adoptedResource = std::get_if<AdoptedMainResource>(&m_mainResourceTransfer->resource);
    return adoptedResource && adoptedResource->key == key ? adoptedResource : nullptr;
}

GRefPtr<WebKitWebResource> WebKitWebResourceLoadManager::takeResource(const ResourceKey& key)
{
    if (m_mainResourceLoad && m_mainResourceLoad->key == key)
        m_mainResourceLoad = std::nullopt;
    return m_resources.take(key);
}

GRefPtr<WebKitWebResource> WebKitWebResourceLoadManager::takeMainResourceTransfer()
{
    auto transfer = std::exchange(m_mainResourceTransfer, std::nullopt);
    if (!transfer)
        return nullptr;
    if (auto* adoptedResource = std::get_if<AdoptedMainResource>(&transfer->resource))
        return takeResource(adoptedResource->key);
    return WTF::move(std::get<GRefPtr<WebKitWebResource>>(transfer->resource));
}

void WebKitWebResourceLoadManager::cancelMainResourceTransfer()
{
    auto resource = takeMainResourceTransfer();
    if (!resource)
        return;

    // Detach the resource now, but let provisional-page or view teardown finish before notifying clients.
    RunLoop::mainSingleton().dispatch([resource = WTF::move(resource)] {
        URL url { String::fromUTF8(webkit_web_resource_get_uri(resource.get())) };
        webkitWebResourceFailed(resource.get(), cancelledError(ResourceRequest { WTF::move(url) }));
    });
}
} // namespace WebKit
