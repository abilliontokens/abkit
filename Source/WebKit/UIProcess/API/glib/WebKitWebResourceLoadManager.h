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

#pragma once

#include "WebKitWebResource.h"
#include "WebKitWebView.h"
#include <WebCore/GlobalFrameIdentifier.h>
#include <WebCore/NavigationIdentifier.h>
#include <WebCore/PageIdentifier.h>
#include <WebCore/ProcessQualified.h>
#include <WebCore/ResourceLoaderIdentifier.h>
#include <variant>
#include <wtf/HashMap.h>
#include <wtf/TZoneMalloc.h>
#include <wtf/glib/GRefPtr.h>

namespace WebCore {
class ResourceError;
class ResourceRequest;
class ResourceResponse;
}

namespace WebKit {

class WebKitWebResourceLoadManager {
    WTF_MAKE_TZONE_ALLOCATED(WebKitWebResourceLoadManager);
public:
    explicit WebKitWebResourceLoadManager(WebKitWebView*);
    ~WebKitWebResourceLoadManager();

    void didInitiateLoad(WebCore::ScopedResourceLoaderIdentifier, WebCore::FrameIdentifier, std::optional<WebCore::NavigationIdentifier>, WebCore::ResourceRequest&&);
    void didSendRequest(WebCore::ScopedResourceLoaderIdentifier, WebCore::FrameIdentifier, WebCore::ResourceRequest&&, WebCore::ResourceResponse&&);
    void didReceiveResponse(WebCore::ScopedResourceLoaderIdentifier, WebCore::FrameIdentifier, WebCore::ResourceResponse&&);
    void didFinishLoad(WebCore::ScopedResourceLoaderIdentifier, WebCore::FrameIdentifier, WebCore::ResourceError&&);
    void willTransferMainResourceLoad(WebCore::NavigationIdentifier, WebCore::ProcessIdentifier source, WebCore::ProcessIdentifier destination);
    void didFailMainResourceTransfer(WebCore::NavigationIdentifier, const WebCore::ResourceError&);
    void provisionalPageWillResumeMainResourceTransfer(WebCore::NavigationIdentifier, WebCore::ProcessIdentifier, WebCore::PageIdentifier);
    void didDestroyProvisionalPage(WebCore::PageIdentifier);

private:
    using ResourceKey = std::tuple<WebCore::ResourceLoaderIdentifier, WebCore::FrameIdentifier, WebCore::ProcessIdentifier>;
    struct MainResourceLoad {
        WebCore::NavigationIdentifier navigationID;
        ResourceKey key;
    };
    struct AdoptedMainResource {
        ResourceKey key;
        bool suppressInitialRequest { true };
    };
    struct MainResourceTransfer {
        WebCore::NavigationIdentifier navigationID;
        WebCore::ProcessIdentifier destination;
        std::variant<GRefPtr<WebKitWebResource>, AdoptedMainResource> resource;
        std::optional<WebCore::PageIdentifier> provisionalPageID;
    };

    AdoptedMainResource* adoptedMainResource(const ResourceKey&);
    GRefPtr<WebKitWebResource> takeResource(const ResourceKey&);
    GRefPtr<WebKitWebResource> takeMainResourceTransfer();
    void cancelMainResourceTransfer();

    WebKitWebView* m_webView { nullptr };
    HashMap<ResourceKey, GRefPtr<WebKitWebResource>> m_resources;
    std::optional<MainResourceLoad> m_mainResourceLoad;
    std::optional<MainResourceTransfer> m_mainResourceTransfer;
};

} // namespace WebKit
