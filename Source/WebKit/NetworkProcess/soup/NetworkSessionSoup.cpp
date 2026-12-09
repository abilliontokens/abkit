/*
 * Copyright (C) 2016 Igalia S.L.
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
 * THIS SOFTWARE IS PROVIDED BY APPLE INC. AND ITS CONTRIBUTORS ``AS IS''
 * AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO,
 * THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR
 * PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL APPLE INC. OR ITS CONTRIBUTORS
 * BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
 * CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
 * SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
 * INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
 * CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
 * ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF
 * THE POSSIBILITY OF SUCH DAMAGE.
 */

#include "config.h"
#include "NetworkSessionSoup.h"

#include "DataTaskLoad.h"
#include "NetworkProcess.h"
#include "NetworkSessionCreationParameters.h"
#include "NetworkStorageSession.h"
#include "WebCookieManager.h"
#include "WebSocketTaskSoup.h"
#include <WebCore/DeprecatedGlobalSettings.h>
#include <WebCore/ResourceRequest.h>
#include <WebCore/SoupNetworkSession.h>
#include <libsoup/soup.h>
#include <wtf/TZoneMallocInlines.h>

namespace WebKit {
using namespace WebCore;

WTF_MAKE_TZONE_ALLOCATED_IMPL(NetworkSessionSoup);

NetworkSessionSoup::NetworkSessionSoup(NetworkProcess& networkProcess, const NetworkSessionCreationParameters& parameters)
    : NetworkSession(networkProcess, parameters)
    , m_networkSession(makeUnique<SoupNetworkSession>(m_sessionID))
#if OS(DARWIN)
    // CFNetwork never reuses a connection between a request that uses stored credentials and one
    // that does not, so a second session, configured exactly like the first, handles the requests
    // that carry no cookies and no credentials.
    , m_networkSessionWithoutCredentials(makeUnique<SoupNetworkSession>(m_sessionID))
#endif
    , m_hstsStorageDirectory(parameters.hstsStorageDirectory)
    , m_persistentCredentialStorageEnabled(parameters.persistentCredentialStorageEnabled)
{
    CheckedPtr storageSession = networkStorageSession();
    ASSERT(storageSession);

    storageSession->setCookieAcceptPolicy(parameters.cookieAcceptPolicy);

    setIgnoreTLSErrors(parameters.ignoreTLSErrors);

    if (parameters.proxySettings.mode != SoupNetworkProxySettings::Mode::Default)
        setProxySettings(parameters.proxySettings);

    // Only the session that uses credentials gets the cookie jar.
    if (!parameters.cookiePersistentStoragePath.isEmpty())
        setCookiePersistentStorage(parameters.cookiePersistentStoragePath, parameters.cookiePersistentStorageType);
    else
        m_networkSession->setCookieJar(storageSession->cookieStorage());

    if (!m_hstsStorageDirectory.isEmpty())
        forEachSoupNetworkSession([&](auto& session) { session.setHSTSPersistentStorage(m_hstsStorageDirectory); });
}

NetworkSessionSoup::~NetworkSessionSoup()
{
    auto loads = std::exchange(m_dataTaskLoads, { });
    for (auto& load : loads.values())
        load->cancel();
}

void NetworkSessionSoup::dataTaskWithRequest(WebPageProxyIdentifier pageID, ResourceRequest&& request, const std::optional<SecurityOriginData>& topOrigin, CompletionHandler<void(DataTaskIdentifier)>&& completionHandler)
{
    auto identifier = DataTaskIdentifier::generate();
    Ref load = DataTaskLoad::create(*this, identifier, pageID, WTF::move(request), topOrigin, [this, identifier] {
        m_dataTaskLoads.remove(identifier);
    });
    m_dataTaskLoads.add(identifier, load.copyRef());

    // The UI process has to know the task before it hears anything about its load.
    completionHandler(identifier);
    load->start();
}

void NetworkSessionSoup::cancelDataTask(DataTaskIdentifier identifier)
{
    if (RefPtr load = m_dataTaskLoads.take(identifier))
        load->cancel();
}

SoupSession* NetworkSessionSoup::soupSession() const
{
    return m_networkSession->soupSession();
}

void NetworkSessionSoup::forEachSoupNetworkSession(NOESCAPE const Function<void(SoupNetworkSession&)>& function) const
{
    function(*m_networkSession);
    if (m_relaxedTLSNetworkSession)
        function(*m_relaxedTLSNetworkSession);
#if OS(DARWIN)
    function(*m_networkSessionWithoutCredentials);
    if (m_relaxedTLSNetworkSessionWithoutCredentials)
        function(*m_relaxedTLSNetworkSessionWithoutCredentials);
#endif
}

SoupNetworkSession& NetworkSessionSoup::soupNetworkSessionForStoredCredentialsPolicy(StoredCredentialsPolicy storedCredentialsPolicy, bool allowInvalidTLSCertificates)
{
#if OS(DARWIN)
    if (storedCredentialsPolicy != StoredCredentialsPolicy::Use) {
        if (!allowInvalidTLSCertificates)
            return *m_networkSessionWithoutCredentials;
        if (!m_relaxedTLSNetworkSessionWithoutCredentials)
            m_relaxedTLSNetworkSessionWithoutCredentials = createRelaxedTLSSession(*m_networkSessionWithoutCredentials);
        return *m_relaxedTLSNetworkSessionWithoutCredentials;
    }
#else
    UNUSED_PARAM(storedCredentialsPolicy);
#endif
    if (!allowInvalidTLSCertificates)
        return *m_networkSession;
    if (!m_relaxedTLSNetworkSession)
        m_relaxedTLSNetworkSession = createRelaxedTLSSession(*m_networkSession);
    return *m_relaxedTLSNetworkSession;
}

std::unique_ptr<SoupNetworkSession> NetworkSessionSoup::createRelaxedTLSSession(SoupNetworkSession& strict) const
{
    auto session = makeUnique<SoupNetworkSession>(m_sessionID);
    session->setIgnoreTLSErrors(true);
    if (auto* jar = strict.cookieJar())
        session->setCookieJar(jar);
    soup_session_set_proxy_resolver(session->soupSession(), soup_session_get_proxy_resolver(strict.soupSession()));
    soup_session_set_accept_language(session->soupSession(), soup_session_get_accept_language(strict.soupSession()));
    if (!m_hstsStorageDirectory.isEmpty())
        session->setHSTSPersistentStorage(m_hstsStorageDirectory);
    return session;
}

bool NetworkSessionSoup::allowsInvalidTLSCertificatesForPage(std::optional<WebPageProxyIdentifier> pageID) const
{
    return pageID && m_pagesAllowingInvalidTLSCertificates.contains(*pageID);
}

void NetworkSessionSoup::setAllowInvalidTLSCertificatesForPage(WebPageProxyIdentifier pageID, bool allow)
{
    if (allow)
        m_pagesAllowingInvalidTLSCertificates.add(pageID);
    else
        m_pagesAllowingInvalidTLSCertificates.remove(pageID);
}

void NetworkSessionSoup::removeWebPageNetworkParameters(WebPageProxyIdentifier pageID)
{
    m_pagesAllowingInvalidTLSCertificates.remove(pageID);
}

void NetworkSessionSoup::setAcceptLanguages(const UTF8CString& languages) const
{
    forEachSoupNetworkSession([&](auto& session) { session.setAcceptLanguages(languages); });
}

void NetworkSessionSoup::setCookiePersistentStorage(const String& storagePath, SoupCookiePersistentStorageType storageType)
{
    CheckedPtr storageSession = networkStorageSession();
    if (!storageSession)
        return;

    GRefPtr<SoupCookieJar> jar;
    switch (storageType) {
    case SoupCookiePersistentStorageType::Text:
        jar = adoptGRef(soup_cookie_jar_text_new(storagePath.utf8().legacyCStringPointer(), FALSE));
        break;
    case SoupCookiePersistentStorageType::SQLite:
        jar = adoptGRef(soup_cookie_jar_db_new(storagePath.utf8().legacyCStringPointer(), FALSE));
        break;
    }
    storageSession->setCookieStorage(WTF::move(jar));

    m_networkSession->setCookieJar(storageSession->cookieStorage());
    if (m_relaxedTLSNetworkSession)
        m_relaxedTLSNetworkSession->setCookieJar(storageSession->cookieStorage());
}

void NetworkSessionSoup::clearCredentials(WallTime)
{
    forEachSoupNetworkSession([](auto& session) {
        soup_auth_manager_clear_cached_credentials(SOUP_AUTH_MANAGER(soup_session_get_feature(session.soupSession(), SOUP_TYPE_AUTH_MANAGER)));
    });
}

bool NetworkSessionSoup::hasCompressionDictionarySupport() const
{
#if HAVE(SOUP_COMPRESSION_DICTIONARY_SUPPORT)
    return true;
#else
    return false;
#endif
}

RefPtr<WebSocketTask> NetworkSessionSoup::createWebSocketTask(WebPageProxyIdentifier webPageProxyID, std::optional<FrameIdentifier> frameID, std::optional<PageIdentifier> pageID, NetworkSocketChannel& channel, const ResourceRequest& request, const String& protocol, const ClientOrigin&, bool, bool, OptionSet<WebCore::AdvancedPrivacyProtections>, StoredCredentialsPolicy, IsInitiatedByWorker isInitiatedByWorker)
{
    GRefPtr<SoupMessage> soupMessage = request.createSoupMessage(blobRegistry());
    if (!soupMessage)
        return nullptr;

#if OS(DARWIN)
    // CFNetwork runs a WebSocket task at its default priority whatever the request says, and the
    // handshake Safari sends states that priority.
    soup_message_set_priority(soupMessage.get(), SOUP_MESSAGE_PRIORITY_NORMAL);
#endif

    auto& session = soupNetworkSessionForStoredCredentialsPolicy(StoredCredentialsPolicy::Use, allowsInvalidTLSCertificatesForPage(webPageProxyID));
    if (request.url().protocolIs("wss"_s)) {
        g_signal_connect(soupMessage.get(), "accept-certificate", G_CALLBACK(+[](SoupMessage* message, GTlsCertificate* certificate, GTlsCertificateFlags errors, SoupNetworkSession* session) -> gboolean {
            if (DeprecatedGlobalSettings::allowsAnySSLCertificate())
                return TRUE;

            return !session->checkTLSErrors(soup_message_get_uri(message), certificate, errors);
        }), &session);
    }

    bool shouldBlockCookies = protect(networkStorageSession())->shouldBlockCookies(request, frameID, webPageProxyID, networkProcess().shouldRelaxThirdPartyCookieBlockingForPage(webPageProxyID), WebCore::IsKnownCrossSiteTracker::No);
    if (shouldBlockCookies)
        soup_message_disable_feature(soupMessage.get(), SOUP_TYPE_COOKIE_JAR);

    return WebSocketTask::create(channel, request, session.soupSession(), soupMessage.get(), protocol);
}

void NetworkSessionSoup::setIgnoreTLSErrors(bool ignoreTLSErrors)
{
    m_networkSession->setIgnoreTLSErrors(ignoreTLSErrors);
#if OS(DARWIN)
    m_networkSessionWithoutCredentials->setIgnoreTLSErrors(ignoreTLSErrors);
#endif
}

void NetworkSessionSoup::allowSpecificHTTPSCertificateForHost(const CertificateInfo& certificateInfo, const String& host)
{
    forEachSoupNetworkSession([&](auto& session) { session.allowSpecificHTTPSCertificateForHost(certificateInfo, host); });
}

void NetworkSessionSoup::setProxySettings(const SoupNetworkProxySettings& settings)
{
    forEachSoupNetworkSession([&](auto& session) { session.setProxySettings(settings); });
}

} // namespace WebKit
