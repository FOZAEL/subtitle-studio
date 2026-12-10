// The translator libs publish their API on `window.ST`; a service worker has no window
self.window = self;
importScripts('lib/parser.js', 'lib/batcher.js', 'lib/translator.js', 'lib/subtitle-formats.js');

const subtitleExtensions = [
    '.ass',
    '.cap',
    '.dfxp',
    '.dks',
    '.idx',
    '.itt',
    '.jss',
    '.lrc',
    '.mks',
    '.mpl',
    '.pjs',
    '.psb',
    '.qt.txt',
    '.qttext',
    '.rt',
    '.sbv',
    '.scc',
    '.smi',
    '.srt',
    '.ssa',
    '.stl',
    '.sub',
    '.sup',
    '.ttml',
    '.ttml2',
    '.usf',
    '.vtt'
];

const subtitleContentTypeHints = [
    'application/x-subrip',
    'application/x-subtitle',
    'application/vtt',
    'application/ttml+xml',
    'text/srt',
    'text/vtt'
];

const CAPTURE_PREFS_KEY = 'originCaptureModes';
const ELEVATED_MODE_KEY = 'elevatedPermissionsEnabled';
const ELEVATED_CAPTURE_ARMS_KEY = 'elevatedCaptureArmedTabs';
const ELEVATED_DEFAULT_OFF_KEY = 'elevatedDefaultOffApplied';
const TEMP_ELEVATED_KEY = 'temporaryElevatedCapture';
const TEMP_ELEVATED_OFFER_DELAY_MS = 1500;
const TEMP_ELEVATED_TIMEOUT_MS = 30000;
const TEMP_ELEVATED_SETTLE_MS = 1500;
const PAGE_COPY_GRACE_MS = 1200;
const DEBUGGER_PROTOCOL_VERSION = '1.3';
const DEBUGGER_CAPTURE_TIMEOUT_MS = 4000;
const ELEVATED_CAPTURE_ARM_TIMEOUT_MS = 15000;
const ELEVATED_DEBUGGER_MISS_GRACE_MS = 750;
const ELEVATED_DEBUG_TRACE_LIMIT = 25;
const FETCH_SUBTITLE_PATTERNS = subtitleExtensions.map((extension) => ({
    urlPattern: `*${extension}*`,
    requestStage: 'Response'
}));

const detectedSubtitles = [];
const captureArmedTabs = new Map();
const fetchInFlight = new Set();
const debuggerSessions = new Map();
const debuggerCaptureTimeouts = new Map();
const debuggerAttachInFlight = new Map();
const elevatedCaptureArmedTabs = new Map();
const elevatedReloadCaptureTabs = new Map();
const elevatedMissGraceTimeouts = new Map();
const elevatedCaptureDebugState = new Map();
const detectedVideoStreamsByTab = new Map();
const tempElevatedTabs = new Map();      // tabId -> { pageUrl, fileName, reloaded, expiresAt, timeoutId, settleId }
const tempElevatedOutcomes = new Map();  // tabId -> { pageUrl, fileName, phase: offer|running|declined|done|failed, error }
const tempElevatedOfferTimers = new Map();
const videoStreamExtensionsList = ['.m3u8', '.mpd', '.mp4', '.webm', '.mkv', '.m4v', '.mov', '.ts'];

let originCaptureModes = {};
let elevatedPermissionsEnabled = false;

void loadSettings();

function createDebuggerRequestScope(sessionId = '', targetInfo = null) {
    return {
        sessionId,
        targetInfo,
        requestUrls: new Map(),
        requestMetadata: new Map()
    };
}

function createDebuggerSession(tabUrl = '') {
    return {
        attached: true,
        tabUrl,
        rootScope: createDebuggerRequestScope(''),
        childScopes: new Map()
    };
}

function getDebuggerRequestKey(sessionId, requestId) {
    return sessionId ? `${sessionId}:${requestId}` : requestId;
}

function getDebuggerRequestScope(tabId, sessionId = '') {
    const session = debuggerSessions.get(tabId);
    if (!session) {
        return null;
    }

    if (!sessionId) {
        return session.rootScope;
    }

    return session.childScopes.get(sessionId) || null;
}

function getOrCreateDebuggerRequestScope(tabId, sessionId = '', targetInfo = null) {
    const session = debuggerSessions.get(tabId);
    if (!session) {
        return null;
    }

    if (!sessionId) {
        if (targetInfo) {
            session.rootScope.targetInfo = targetInfo;
        }
        return session.rootScope;
    }

    let scope = session.childScopes.get(sessionId);
    if (!scope) {
        scope = createDebuggerRequestScope(sessionId, targetInfo);
        session.childScopes.set(sessionId, scope);
    } else if (targetInfo) {
        scope.targetInfo = targetInfo;
    }
    return scope;
}

function getAllDebuggerRequestScopes(session) {
    if (!session) {
        return [];
    }

    return [
        session.rootScope,
        ...Array.from(session.childScopes.values())
    ];
}

// Referer/Origin are only exposed with 'extraHeaders'
chrome.webRequest.onSendHeaders.addListener(
    (details) => {
        if (details.tabId >= 0 && isVideoStreamUrl(details.url)) {
            rememberStreamRequestHeaders(details);
        }
    },
    { urls: ['http://*/*', 'https://*/*'], types: ['xmlhttprequest', 'media', 'other'] },
    ['requestHeaders', 'extraHeaders']
);

chrome.webRequest.onCompleted.addListener(
    (details) => {
        if (shouldHandleVideoStreamRequest(details)) {
            recordVideoStreamForTab(details.tabId, {
                sourceUrl: details.url,
                format: guessVideoStreamFormat(details.url),
                transport: 'webrequest'
            });
        }

        if (!shouldHandleSubtitleRequest(details)) {
            return;
        }

        const elevatedForTab = isElevatedForTab(details.tabId);
        const captureEnabled = elevatedForTab || isCaptureEnabledForRequest(details.tabId, details.url, details.initiator);
        const urlExtension = getExtensionFromUrl(details.url);
        const typedExtension = urlExtension
            || getExtensionForContentType(getHeaderValue(details.responseHeaders || [], 'content-type'));
        const subtitle = ensureSubtitleRecord({
            tabId: details.tabId,
            sourceUrl: details.url,
            origin: getOrigin(details.initiator || details.url),
            fileName: urlExtension ? getFileNameFromUrl(details.url) : getContentFileName(details.url, typedExtension),
            extension: typedExtension,
            mode: captureEnabled ? 'capture' : 'direct',
            status: elevatedForTab ? 'elevated_waiting_attach' : 'detected',
            captureMethod: elevatedForTab ? 'debugger_pending' : 'pending'
        });

        if (elevatedForTab) {
            handleElevatedSubtitleCompletion(details, subtitle);
            return;
        }

        if (subtitle.mode === 'capture') {
            if (subtitle.status !== 'ready') {
                subtitle.status = 'capture_armed';
                subtitle.captureMethod = subtitle.captureMethod === 'page_intercept' ? 'page_intercept' : 'pending';
                subtitle.rememberedOrigin = Boolean(originCaptureModes[subtitle.origin]);
                updateBadge();
            }
            return;
        }

        if (!urlExtension) {
            // Found by its Content-Type alone. The page's own copy usually arrives first
            // (injected.js reads it), and then the fetch below finds it ready and skips.
            setTimeout(() => void attemptDirectFetch(subtitle.id), PAGE_COPY_GRACE_MS);
            return;
        }

        void attemptDirectFetch(subtitle.id);
    },
    { urls: ['http://*/*', 'https://*/*'] },
    ['responseHeaders']
);

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    void handleMessage(request, sender)
        .then((response) => sendResponse(response))
        .catch((error) => {
            console.error('Message handling failed', error);
            sendResponse({ success: false, error: error.message });
        });

    return true;
});

chrome.debugger.onEvent.addListener((source, method, params) => {
    void handleDebuggerEvent(source, method, params);
});

chrome.debugger.onDetach.addListener((source) => {
    if (typeof source.tabId !== 'number') {
        return;
    }

    failElevatedCaptureForDetachedTab(source.tabId);
    debuggerSessions.delete(source.tabId);
    // The user cancelled Chrome's "started debugging" bar, or DevTools took over
    void finishTemporaryCapture(source.tabId, false, 'Elevated capture was stopped before the subtitle was read.');
});

chrome.tabs.onActivated.addListener((activeInfo) => {
    if (!elevatedPermissionsEnabled) {
        return;
    }

    void ensureDebuggerAttached(activeInfo.tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
    sitePromptClaims.delete(tabId);
    forgetTemporaryCapture(tabId);
    detectedVideoStreamsByTab.delete(tabId);
    void removeExclusivePlayerRule(tabId);
    clearDetectedSubtitlesByTab(tabId);
    void clearTranslationsForTab(tabId);
    captureArmedTabs.delete(tabId);
    clearElevatedCaptureArm(tabId);
    clearElevatedReloadCaptureState(tabId);
    clearElevatedCaptureDebugState(tabId);
    clearDebuggerTrackingForTab(tabId);
    void detachDebugger(tabId);
    updateBadge();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status === 'loading') {
        sitePromptClaims.delete(tabId);
        detectedVideoStreamsByTab.delete(tabId);
        const preservedReload = preserveElevatedReloadCaptureOnNavigation(tabId, changeInfo.url || tab?.url);
        const temporaryCapture = tempElevatedTabs.get(tabId);
        if (temporaryCapture) {
            if (preservedReload) {
                temporaryCapture.reloaded = true;
                persistTemporaryCapture();
            } else {
                // The tab moved on before the subtitle was read
                void finishTemporaryCapture(tabId, false, '', { quiet: true });
            }
        }
        clearDetectedSubtitlesByTab(tabId);

        if (!preservedReload) {
            clearDebuggerTrackingForTab(tabId);
        }

        if (!preservedReload) {
            clearElevatedCaptureArm(tabId);
        }

        updateBadge();

        if (!preservedReload && elevatedPermissionsEnabled && isAttachableTabUrl(changeInfo.url || tab?.url)) {
            const rememberedSelection = captureArmedTabs.get(tabId);
            void ensureDebuggerAttached(tabId).then((result) => {
                if (!result.success) {
                    failElevatedSelection(
                        tabId,
                        rememberedSelection?.subtitleIds || new Set(),
                        'Debugger was never attached before reload.'
                    );
                    return;
                }

                armElevatedCaptureForTab(tabId, {
                    origin: getOrigin(changeInfo.url || tab?.url),
                    subtitleIds: rememberedSelection?.subtitleIds,
                    subtitleUrls: rememberedSelection?.subtitleUrls
                });
            });
        }
    }

    if (elevatedPermissionsEnabled && isAttachableTabUrl(changeInfo.url || tab?.url)) {
        void ensureDebuggerAttached(tabId);
    }
});

async function handleMessage(request, sender) {
    switch (request.action) {
        case 'getSubtitles':
            return buildSubtitlesResponse(
                typeof request.tabId === 'number' ? request.tabId : sender?.tab?.id,
                request.origin,
                request.tabUrl
            );
        case 'getCurrentTabState':
            return getCurrentTabState(request.tabId, request.origin, request.tabUrl);
        case 'clearSubtitles':
            clearDetectedSubtitlesByTab(request.tabId);
            updateBadge();
            return { success: true };
        case 'saveSubtitle':
            return getSubtitlePayload(request.subtitleId);
        case 'captureSubtitle':
            return captureSubtitleFromPage(request, sender);
        case 'setCaptureOnRefresh':
            return setCaptureOnRefresh(request);
        case 'refreshForCapture':
            return refreshForCapture(request);
        case 'setOriginCaptureMode':
            return setOriginCaptureMode(request.origin, request.enabled);
        case 'getOriginCaptureMode':
            return {
                success: true,
                enabled: Boolean(originCaptureModes[request.origin])
            };
        case 'getCaptureConfig': {
            const tabOrigin = getOrigin(sender.tab?.url);
            const elevatedAvailability = getElevatedAvailabilityForUrl(sender.tab?.url);
            const pageCaptureEnabled = isCaptureEnabledForTab(sender.tab?.id, request.origin)
                || Boolean(tabOrigin && originCaptureModes[tabOrigin]);
            return {
                success: true,
                enabled: pageCaptureEnabled,
                remembered: Boolean(originCaptureModes[request.origin]),
                elevatedPermissionsEnabled,
                elevatedAvailableOnCurrentTab: elevatedAvailability.available,
                elevatedUnavailableReason: elevatedAvailability.reason
            };
        }
        case 'getElevatedPermissionsState':
            return {
                success: true,
                enabled: elevatedPermissionsEnabled
            };
        case 'setElevatedPermissionsState':
            return setElevatedPermissionsState(request.enabled);
        case 'attachDebuggerForActiveTab':
            return attachDebuggerForActiveTab(request.tabId);
        case 'detachDebuggerForTabIfUnused':
            return detachDebuggerForTabIfUnused(request.tabId);
        case 'getElevatedCaptureDebugState':
            return {
                success: true,
                debugState: getElevatedCaptureDebugState(request.tabId)
            };
        case 'resetExtensionData':
            return resetExtensionData();
        case 'openTranslator':
            return openTranslator(request, sender);
        case 'storeTranslation':
            return storeTranslation(request, sender);
        case 'getTranslations':
            return getTranslationsResponse(request, sender);
        case 'getTranslationPayload':
            return getTranslationPayload(request);
        case 'deleteTranslation':
            return deleteTranslation(request);
        case 'applyTranslationToTab':
            return applyTranslationToTab(request, sender);
        case 'getSiteAccess':
            return getSiteAccess(request, sender);
        case 'setSiteAccess':
            return setSiteAccess(request, sender);
        case 'claimSitePrompt':
            return claimSitePrompt(request, sender);
        case 'saveLoaderPosition':
            return saveLoaderPosition(request, sender);
        case 'getAnime4kConfig':
            return getAnime4kConfig(request, sender);
        case 'setAnime4kConfig':
            return setAnime4kConfig(request);
        case 'openExclusivePlayer':
            return openExclusivePlayer(request, sender);
        case 'prepareExclusivePlayback':
        case 'prepareStreamAccess':
            return prepareExclusivePlayback(request, sender);
        case 'recordVideoStream':
            return handleRecordVideoStream(request, sender);
        case 'getVideoStreams':
            return handleGetVideoStreams(request, sender);
        case 'getQuickTranslateState':
            return getQuickTranslateState(request, sender);
        case 'startTemporaryCapture':
            return startTemporaryCapture(request, sender);
        case 'cancelTemporaryCapture':
            return cancelTemporaryCapture(request, sender);
        default:
            return { success: false, error: `Unknown action: ${request.action}` };
    }
}

function shouldHandleSubtitleRequest(details) {
    if (!details?.url || details.statusCode !== 200 || details.tabId < 0) {
        return false;
    }

    // A URL that names no subtitle file still counts when the server says it sends one
    return hasSubtitleExtension(details.url)
        || subtitleContentTypeHints.includes(getHeaderValue(details.responseHeaders || [], 'content-type'));
}

function buildSubtitlesResponse(tabId, origin, tabUrl) {
    const elevatedAvailability = getElevatedAvailabilityForKnownTab(tabId, tabUrl);

    return {
        success: true,
        subtitles: getSubtitlesForTab(tabId),
        captureEnabled: isElevatedForTab(tabId) || isCaptureEnabledForTab(tabId, origin),
        elevatedPermissionsEnabled,
        elevatedTemporary: tempElevatedTabs.has(tabId),
        elevatedAvailableOnCurrentTab: elevatedAvailability.available,
        elevatedUnavailableReason: elevatedAvailability.reason
    };
}

function getCurrentTabState(tabId, origin, tabUrl) {
    const elevatedAvailability = getElevatedAvailabilityForKnownTab(tabId, tabUrl);

    return {
        success: true,
        elevatedPermissionsEnabled,
        elevatedTemporary: tempElevatedTabs.has(tabId),
        captureEnabled: isElevatedForTab(tabId) || isCaptureEnabledForTab(tabId, origin),
        elevatedAvailableOnCurrentTab: elevatedAvailability.available,
        elevatedUnavailableReason: elevatedAvailability.reason
    };
}

function getSubtitlesForTab(tabId) {
    return detectedSubtitles
        .filter((subtitle) => subtitle.tabId === tabId && isListedSubtitle(subtitle))
        .sort((a, b) => b.timestamp - a.timestamp)
        .map((subtitle) => ({
            id: subtitle.id,
            tabId: subtitle.tabId,
            origin: subtitle.origin,
            sourceUrl: subtitle.sourceUrl,
            fileName: subtitle.fileName,
            extension: subtitle.extension,
            timestamp: subtitle.timestamp,
            mode: subtitle.mode,
            status: subtitle.status,
            mimeType: subtitle.mimeType,
            rememberedOrigin: subtitle.rememberedOrigin,
            captureMethod: subtitle.captureMethod,
            captureError: subtitle.captureError || '',
            debuggerRequestId: subtitle.debuggerRequestId || '',
            convertedFrom: subtitle.convertedFrom || ''
        }));
}

async function attemptDirectFetch(subtitleId) {
    const subtitle = detectedSubtitles.find((item) => item.id === subtitleId);
    if (!subtitle || subtitle.status === 'ready' || fetchInFlight.has(subtitleId)) {
        return;
    }

    fetchInFlight.add(subtitleId);
    subtitle.status = 'detected';
    subtitle.captureMethod = 'pending';
    updateBadge();

    try {
        const response = await fetch(subtitle.sourceUrl, {
            credentials: 'include'
        });

        if (!response.ok) {
            throw new Error(`Unexpected response status ${response.status}`);
        }

        const mimeType = response.headers.get('content-type') || guessMimeType(subtitle.extension);
        const buffer = await response.arrayBuffer();

        if (!buffer.byteLength) {
            throw new Error('Subtitle response was empty');
        }

        subtitle.mode = 'direct';
        subtitle.status = 'ready';
        subtitle.mimeType = mimeType;
        subtitle.blobBytes = arrayBufferToBase64(buffer);
        subtitle.timestamp = Date.now();
        subtitle.captureMethod = 'direct_fetch';
        subtitle.captureError = '';
        subtitle.rememberedOrigin = Boolean(originCaptureModes[subtitle.origin]);
        settleSubtitleContent(subtitle);
        noteSubtitleReady(subtitle);
    } catch (error) {
        if (subtitle.status === 'ready' && subtitle.blobBytes) {
            // The page's own copy arrived while this fetch failed: keep it
            return;
        }
        subtitle.mode = 'capture';
        subtitle.status = 'needs_refresh_capture';
        subtitle.blobBytes = null;
        subtitle.mimeType = guessMimeType(subtitle.extension);
        subtitle.captureMethod = 'pending';
        subtitle.captureError = error.message;
        if (isListedSubtitle(subtitle)) {
            scheduleTemporaryCaptureOffer(subtitle.tabId);
        }
    } finally {
        fetchInFlight.delete(subtitleId);
        updateBadge();
    }
}

async function captureSubtitleFromPage(request, sender) {
    const tabId = sender.tab?.id;
    if (typeof tabId !== 'number') {
        return { success: false, error: 'Capture message did not include a tab.' };
    }

    if (!request.sourceUrl || !request.blobBytes) {
        return { success: false, error: 'Capture message was missing subtitle data.' };
    }

    // injected.js sniffed this response from its first few kilobytes: read all of it
    // before it becomes a subtitle
    let prepared = null;
    if (request.sniffed) {
        prepared = readSubtitleContent(request.blobBytes);
        if (!prepared) {
            return { success: false, error: 'The response is not a subtitle.' };
        }
    }

    const origin = getOrigin(sender.url || sender.tab?.url || request.sourceUrl);
    const subtitle = ensureSubtitleRecord({
        tabId,
        sourceUrl: request.sourceUrl,
        origin,
        fileName: request.fileName || getFileNameFromUrl(request.sourceUrl),
        extension: request.extension || getExtensionFromUrl(request.sourceUrl),
        mode: 'capture',
        status: 'ready',
        captureMethod: 'page_intercept'
    });

    if (subtitle.captureMethod === 'debugger' && subtitle.status === 'ready') {
        return { success: true, subtitleId: subtitle.id };
    }

    subtitle.mode = 'capture';
    subtitle.status = 'ready';
    subtitle.mimeType = request.mimeType || guessMimeType(subtitle.extension);
    subtitle.blobBytes = request.blobBytes;
    subtitle.timestamp = Date.now();
    subtitle.captureMethod = 'page_intercept';
    subtitle.captureError = '';
    subtitle.rememberedOrigin = Boolean(originCaptureModes[origin]);
    settleSubtitleContent(subtitle, prepared);

    clearDebuggerCaptureTimeout(subtitle.id);
    clearElevatedMissGraceTimeout(subtitle.id);

    if (isElevatedForTab(tabId)) {
        const armedState = getElevatedCaptureArm(tabId);
        const selectedUrlMatched = armedState?.selectedSourceUrls?.size > 0
            ? matchesSelectedSubtitleUrl(armedState.selectedSourceUrls, subtitle.sourceUrl)
            : true;
        if (selectedUrlMatched) {
            setElevatedDebugStage(tabId, 'page_capture_fallback', {
                requestId: subtitle.id,
                sourceUrl: subtitle.sourceUrl,
                lastMatchReason: 'Fell back to page interception because DevTools did not capture the subtitle response.'
            });
            clearElevatedCaptureArmIfMatched(tabId, subtitle.id);
        }
    }

    noteSubtitleReady(subtitle);
    updateBadge();
    return { success: true, subtitleId: subtitle.id };
}

function setCaptureOnRefresh(request) {
    const subtitleIds = Array.isArray(request.subtitleIds) ? request.subtitleIds : [];
    const tabId = request.tabId;
    const origin = request.origin;

    if (typeof tabId !== 'number') {
        return { success: false, error: 'Missing tab id for capture setup.' };
    }

    const armedSet = new Set(subtitleIds);
    if (armedSet.size > 0) {
        captureArmedTabs.set(tabId, {
            subtitleIds: armedSet,
            origin,
            subtitleUrls: getSelectedSubtitleUrls(tabId, armedSet)
        });
        if (isElevatedForTab(tabId)) {
            void ensureDebuggerAttached(tabId);
        }
    } else {
        captureArmedTabs.delete(tabId);
    }

    detectedSubtitles.forEach((subtitle) => {
        if (subtitle.tabId !== tabId) {
            return;
        }

        if (armedSet.has(subtitle.id)) {
            subtitle.mode = 'capture';
            if (isElevatedForTab(tabId)) {
                subtitle.status = 'elevated_waiting_attach';
                subtitle.captureMethod = subtitle.captureMethod === 'debugger' ? 'debugger' : 'debugger_pending';
                subtitle.captureError = '';
            } else {
                subtitle.status = 'capture_armed';
                subtitle.captureMethod = subtitle.captureMethod === 'page_intercept' ? 'page_intercept' : 'pending';
            }
        } else if (subtitle.status === 'capture_armed' || subtitle.status === 'elevated_waiting_attach' || subtitle.status === 'elevated_armed') {
            subtitle.status = subtitle.blobBytes ? 'ready' : 'needs_refresh_capture';
        }
    });

    updateBadge();
    return { success: true };
}

async function refreshForCapture(request) {
    if (typeof request.tabId !== 'number') {
        return { success: false, error: 'Missing tab id for refresh.' };
    }

    if (isElevatedForTab(request.tabId)) {
        const rememberedSelection = captureArmedTabs.get(request.tabId);
        const selectedSubtitleIds = rememberedSelection?.subtitleIds || new Set();
        const attachResult = await ensureDebuggerAttached(request.tabId);
        if (!attachResult.success) {
            failElevatedSelection(
                request.tabId,
                selectedSubtitleIds,
                'Debugger was never attached before reload.'
            );
            return {
                success: false,
                error: attachResult.error || 'Debugger was never attached before reload.'
            };
        }

        clearDebuggerTrackingForTab(request.tabId);
        armElevatedCaptureForTab(request.tabId, {
            origin: request.origin,
            subtitleIds: selectedSubtitleIds,
            subtitleUrls: rememberedSelection?.subtitleUrls
        });
        markElevatedReloadCapturePending(request.tabId, {
            origin: request.origin,
            subtitleIds: selectedSubtitleIds,
            subtitleUrls: rememberedSelection?.subtitleUrls
        });
        startElevatedDebugAttempt(request.tabId, {
            origin: request.origin,
            subtitleIds: selectedSubtitleIds,
            subtitleUrls: rememberedSelection?.subtitleUrls
        });
    }

    await chrome.tabs.reload(request.tabId);
    return { success: true };
}

async function setOriginCaptureMode(origin, enabled) {
    if (!origin) {
        return { success: false, error: 'Origin is required.' };
    }

    if (enabled) {
        originCaptureModes[origin] = true;
    } else {
        delete originCaptureModes[origin];
    }

    await chrome.storage.local.set({ [CAPTURE_PREFS_KEY]: originCaptureModes });

    detectedSubtitles.forEach((subtitle) => {
        if (subtitle.origin === origin) {
            subtitle.rememberedOrigin = Boolean(enabled);
        }
    });

    return { success: true };
}

async function setElevatedPermissionsState(enabled) {
    elevatedPermissionsEnabled = Boolean(enabled);
    await chrome.storage.local.set({ [ELEVATED_MODE_KEY]: elevatedPermissionsEnabled });

    if (elevatedPermissionsEnabled) {
        const tabs = await chrome.tabs.query({});
        await Promise.all(
            tabs
                .filter((tab) => typeof tab.id === 'number' && isAttachableTabUrl(tab.url))
                .map((tab) => ensureDebuggerAttached(tab.id))
        );
    } else {
        await Promise.all(Array.from(tempElevatedTabs.keys()).map((tabId) =>
            finishTemporaryCapture(tabId, false, 'Elevated capture was turned off.')));
        await detachAllDebuggers();
        clearAllDebuggerCaptureTimeouts();
        clearAllElevatedMissGraceTimeouts();
        clearAllElevatedCaptureArms();
        elevatedCaptureDebugState.clear();

        detectedSubtitles.forEach((subtitle) => {
            if (subtitle.captureMethod.startsWith('debugger') && subtitle.status !== 'ready') {
                subtitle.captureMethod = 'pending';
                subtitle.status = subtitle.blobBytes ? 'ready' : 'needs_refresh_capture';
            }
        });

        updateBadge();
    }

    return {
        success: true,
        enabled: elevatedPermissionsEnabled
    };
}

async function resetExtensionData() {
    await Promise.all(Array.from(tempElevatedTabs.keys()).map((tabId) =>
        finishTemporaryCapture(tabId, false, '', { quiet: true })));
    Array.from(tempElevatedOutcomes.keys()).forEach((tabId) => forgetTemporaryCapture(tabId));
    detectedSubtitles.length = 0;
    captureArmedTabs.clear();
    clearAllDebuggerCaptureTimeouts();
    clearAllElevatedMissGraceTimeouts();
    clearAllDebuggerTracking();
    clearAllElevatedCaptureArms();
    elevatedCaptureDebugState.clear();
    originCaptureModes = {};
    elevatedPermissionsEnabled = false;
    await siteSettingsReady;
    siteAccess = {};
    loaderWidgetPositions = {};
    sitePromptClaims.clear();

    await chrome.storage.local.remove([
        CAPTURE_PREFS_KEY,
        ELEVATED_MODE_KEY,
        LOADER_POSITIONS_KEY
    ]);
    // An empty list, not a missing one: a missing list re-runs the migration
    await chrome.storage.local.set({ [SITE_ACCESS_KEY]: siteAccess });
    await broadcastSiteAccess();
    if (chrome.storage.session) {
        await chrome.storage.session.remove(ELEVATED_CAPTURE_ARMS_KEY);
    }
    await detachAllDebuggers();
    updateBadge();

    return {
        success: true
    };
}

async function attachDebuggerForActiveTab(tabId) {
    let targetTabId = tabId;

    if (typeof targetTabId !== 'number') {
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        targetTabId = activeTab?.id;
    }

    if (typeof targetTabId !== 'number') {
        return { success: false, error: 'No active tab was available for debugger attach.' };
    }

    return ensureDebuggerAttached(targetTabId);
}

async function detachDebuggerForTabIfUnused(tabId) {
    if (typeof tabId !== 'number') {
        return { success: false, error: 'Missing tab id for debugger detach.' };
    }

    await detachDebugger(tabId);
    return { success: true };
}

async function handleDebuggerEvent(source, method, params) {
    const tabId = source.tabId;
    const sessionId = source.sessionId || '';
    if (typeof tabId !== 'number') {
        return;
    }

    if (method === 'Target.attachedToTarget') {
        await handleAttachedToTarget(tabId, params);
        return;
    }

    if (method === 'Target.detachedFromTarget') {
        handleDetachedFromTarget(tabId, params);
        return;
    }

    if (!debuggerSessions.has(tabId)) {
        if (!isElevatedForTab(tabId)) {
            return;
        }

        const rehydrated = await rehydrateDebuggerSession(tabId);
        if (!rehydrated.success) {
            return;
        }
    }

    if (method === 'Network.requestWillBeSent') {
        noteElevatedDebugEvent(tabId, 'requestWillBeSent', {
            requestId: getDebuggerRequestKey(sessionId, params?.requestId || ''),
            sourceUrl: params?.request?.url || '',
            sessionId
        });
        trackDebuggerRequestUrl(tabId, params, sessionId);
        return;
    }

    if (method === 'Network.responseReceived') {
        noteElevatedDebugEvent(tabId, 'responseReceived', {
            requestId: getDebuggerRequestKey(sessionId, params?.requestId || ''),
            sourceUrl: params?.response?.url || '',
            mimeType: normalizeContentType(params?.response?.mimeType || ''),
            sessionId
        });
        trackDebuggerResponse(tabId, params, sessionId);
        return;
    }

    if (method === 'Fetch.requestPaused') {
        noteElevatedDebugEvent(tabId, 'requestPaused', {
            requestId: getDebuggerRequestKey(sessionId, `fetch:${params?.requestId || ''}`),
            sourceUrl: params?.request?.url || '',
            mimeType: getHeaderValue(Array.isArray(params?.responseHeaders) ? params.responseHeaders : [], 'content-type'),
            sessionId
        });
        await handleFetchRequestPaused(tabId, params, sessionId);
        return;
    }

    if (method === 'Network.loadingFinished') {
        const scope = getDebuggerRequestScope(tabId, sessionId);
        const metadata = scope?.requestMetadata.get(params.requestId);
        if (metadata) {
            metadata.loadingFinished = true;
        }
        await captureDebuggerResponseBody(tabId, params.requestId, sessionId);
        return;
    }

    if (method === 'Network.loadingFailed') {
        markDebuggerRequestFailed(tabId, params.requestId, params.errorText || 'Debugger network load failed.', sessionId);
    }
}

async function handleAttachedToTarget(tabId, params) {
    const childSessionId = params?.sessionId || '';
    if (!childSessionId) {
        return;
    }

    getOrCreateDebuggerRequestScope(tabId, childSessionId, params?.targetInfo || null);
    pushElevatedDebugTrace(tabId, 'child_target_attached', {
        sessionId: childSessionId,
        sourceUrl: params?.targetInfo?.url || '',
        targetType: params?.targetInfo?.type || ''
    });

    try {
        await enableDebuggerCaptureDomains(tabId, childSessionId);
    } catch (error) {
        pushElevatedDebugTrace(tabId, 'child_target_attach_failed', {
            sessionId: childSessionId,
            sourceUrl: params?.targetInfo?.url || '',
            targetType: params?.targetInfo?.type || '',
            lastError: error.message || 'Debugger could not enable capture for the child target.'
        });
    }
}

function handleDetachedFromTarget(tabId, params) {
    const childSessionId = params?.sessionId || '';
    if (!childSessionId) {
        return;
    }

    const session = debuggerSessions.get(tabId);
    const scope = session?.childScopes.get(childSessionId);
    if (!session || !scope) {
        return;
    }

    scope.requestMetadata.forEach((metadata) => clearDebuggerCaptureTimeout(metadata.subtitleId));
    session.childScopes.delete(childSessionId);
    pushElevatedDebugTrace(tabId, 'child_target_detached', {
        sessionId: childSessionId,
        targetType: scope.targetInfo?.type || ''
    });
}

function trackDebuggerRequestUrl(tabId, params, sessionId = '') {
    const scope = getDebuggerRequestScope(tabId, sessionId);
    if (!scope || !params?.requestId) {
        return;
    }

    const requestKey = getDebuggerRequestKey(sessionId, params.requestId);
    const resolvedUrl = params.request?.url || scope.requestUrls.get(params.requestId) || '';
    scope.requestUrls.set(params.requestId, resolvedUrl);

    const matchResult = evaluateElevatedSubtitleCandidate(tabId, {
        requestId: requestKey,
        sourceUrl: resolvedUrl,
        mimeType: '',
        stage: 'requestWillBeSent'
    });

    if (!matchResult.accepted) {
        if (matchResult.reason) {
            if (shouldPromoteElevatedMatchReason(tabId, {
                sourceUrl: resolvedUrl,
                mimeType: ''
            }, matchResult.reason)) {
                setElevatedLastMatchReason(tabId, matchResult.reason);
            }
            pushElevatedDebugTrace(tabId, 'candidate_rejected', {
                stage: 'requestWillBeSent',
                requestId: requestKey,
                sourceUrl: resolvedUrl,
                sessionId,
                reason: matchResult.reason
            });
        }
        return;
    }

    bindDebuggerSubtitleRequest(tabId, params.requestId, matchResult, sessionId);
}

function trackDebuggerResponse(tabId, params, sessionId = '') {
    const scope = getDebuggerRequestScope(tabId, sessionId);
    const requestId = params?.requestId;
    const response = params?.response;
    if (!scope || !requestId || !response?.url) {
        return;
    }

    if (!isSubtitleLike(response.url, response.mimeType || '')) {
        return;
    }

    const sourceUrl = response.url;
    const requestKey = getDebuggerRequestKey(sessionId, requestId);
    scope.requestUrls.set(requestId, sourceUrl);
    const matchResult = evaluateElevatedSubtitleCandidate(tabId, {
        requestId: requestKey,
        sourceUrl,
        mimeType: response.mimeType || '',
        stage: 'responseReceived'
    });

    if (!matchResult.accepted) {
        if (matchResult.reason) {
            if (shouldPromoteElevatedMatchReason(tabId, {
                sourceUrl,
                mimeType: response.mimeType || ''
            }, matchResult.reason)) {
                setElevatedLastMatchReason(tabId, matchResult.reason);
            }
            pushElevatedDebugTrace(tabId, 'candidate_rejected', {
                stage: 'responseReceived',
                requestId: requestKey,
                sourceUrl,
                mimeType: normalizeContentType(response.mimeType || ''),
                sessionId,
                reason: matchResult.reason
            });
        }
        return;
    }

    bindDebuggerSubtitleRequest(tabId, requestId, matchResult, sessionId);
}

function bindDebuggerSubtitleRequest(tabId, requestId, options = {}, sessionId = '') {
    const scope = getDebuggerRequestScope(tabId, sessionId);
    if (!scope || !requestId) {
        return;
    }

    const requestKey = getDebuggerRequestKey(sessionId, requestId);
    const sourceUrl = options.sourceUrl || scope.requestUrls.get(requestId) || '';
    if (!sourceUrl) {
        return;
    }

    const mimeType = options.mimeType || '';

    const subtitle = ensureSubtitleRecord({
        tabId,
        sourceUrl,
        origin: getOrigin(sourceUrl),
        fileName: getFileNameFromUrl(sourceUrl),
        extension: getExtensionFromUrl(sourceUrl),
        mode: 'capture',
        status: 'elevated_tracking_request',
        captureMethod: 'debugger_pending'
    });

    subtitle.mode = 'capture';
    subtitle.status = subtitle.status === 'ready' ? 'ready' : 'elevated_tracking_request';
    subtitle.mimeType = mimeType || subtitle.mimeType || guessMimeType(subtitle.extension);
    subtitle.captureMethod = subtitle.captureMethod === 'debugger' ? 'debugger' : 'debugger_pending';
    subtitle.debuggerRequestId = requestKey;
    subtitle.captureError = '';

    claimElevatedArmedRequest(tabId, subtitle, requestKey, sourceUrl);

    const existingMetadata = scope.requestMetadata.get(requestId);
    scope.requestMetadata.set(requestId, {
        requestId: requestKey,
        rawRequestId: requestId,
        sessionId,
        sourceUrl,
        subtitleId: subtitle.id,
        mimeType: subtitle.mimeType,
        loadingFinished: existingMetadata?.loadingFinished || false
    });

    setElevatedDebugStage(tabId, 'request_matched', {
        requestId: requestKey,
        sourceUrl,
        mimeType: subtitle.mimeType,
        sessionId,
        lastMatchReason: options.matchReason || 'Matched subtitle candidate.'
    });
    scheduleDebuggerCaptureTimeout(subtitle.id);
    updateBadge();
}

function evaluateElevatedSubtitleCandidate(tabId, candidate) {
    const sourceUrl = candidate.sourceUrl || '';
    const mimeType = normalizeContentType(candidate.mimeType || '');
    const stage = candidate.stage || 'unknown';
    const armedState = getElevatedCaptureArm(tabId);

    if (!armedState) {
        return {
            accepted: false,
            reason: 'Elevated capture was not armed when this debugger event arrived.'
        };
    }

    if (!sourceUrl) {
        return {
            accepted: false,
            reason: 'Debugger event did not include a subtitle URL.'
        };
    }

    const hasSelectedSourceUrls = armedState.selectedSourceUrls?.size > 0;
    const selectedSourceUrlMatched = hasSelectedSourceUrls
        && matchesSelectedSubtitleUrl(armedState.selectedSourceUrls, sourceUrl);
    const subtitleLike = isSubtitleLike(sourceUrl, mimeType);
    if (!selectedSourceUrlMatched && !subtitleLike) {
        return {
            accepted: false,
            reason: mimeType
                ? 'URL and content type did not look like a subtitle response.'
                : 'URL did not look like a subtitle response.'
        };
    }

    if (armedState.matchedRequestId && armedState.matchedRequestId !== candidate.requestId) {
        return {
            accepted: false,
            reason: 'Elevated capture already matched another request for this navigation.'
        };
    }

    if (hasSelectedSourceUrls && !selectedSourceUrlMatched) {
        return {
            accepted: false,
            reason: 'Selected subtitle URL did not match this debugger request.'
        };
    }

    return {
        accepted: true,
        sourceUrl,
        mimeType,
        stage,
        matchReason: hasSelectedSourceUrls
            ? 'Matched the selected subtitle URL exactly.'
            : 'Matched subtitle heuristics because no selected subtitle URL was available.'
    };
}

/**
 * Exact URL first. Signed subtitle URLs get a new query on every load while the
 * path stays, so after the capture reload the same path counts as a match.
 */
function matchesSelectedSubtitleUrl(selectedUrls, sourceUrl) {
    if (selectedUrls.has(sourceUrl)) {
        return true;
    }

    const pathKey = getUrlPathKey(sourceUrl);
    if (!pathKey) {
        return false;
    }

    for (const url of selectedUrls) {
        if (getUrlPathKey(url) === pathKey) {
            return true;
        }
    }
    return false;
}

function getUrlPathKey(url) {
    try {
        const parsed = new URL(url);
        return `${parsed.origin}${parsed.pathname}`;
    } catch (error) {
        return '';
    }
}

function claimElevatedArmedRequest(tabId, subtitle, requestId, sourceUrl) {
    const armedState = getElevatedCaptureArm(tabId);
    if (!armedState || armedState.matchedRequestId) {
        return;
    }

    armedState.matchedRequestId = requestId;
    armedState.matchedSubtitleId = subtitle.id;
    armedState.matchedSourceUrl = sourceUrl;
    persistElevatedCaptureArms();
}

async function handleFetchRequestPaused(tabId, params, sessionId = '') {
    const pausedRequestId = params?.requestId;
    if (!pausedRequestId) {
        return;
    }

    const requestUrl = params.request?.url || '';
    const responseHeaders = Array.isArray(params.responseHeaders) ? params.responseHeaders : [];
    const contentType = getHeaderValue(responseHeaders, 'content-type');
    const debuggerRequestId = getDebuggerRequestKey(sessionId, `fetch:${pausedRequestId}`);
    const matchResult = evaluateElevatedSubtitleCandidate(tabId, {
        requestId: debuggerRequestId,
        sourceUrl: requestUrl,
        mimeType: contentType || '',
        stage: 'requestPaused'
    });

    if (!matchResult.accepted) {
        if (matchResult.reason) {
            if (shouldPromoteElevatedMatchReason(tabId, {
                sourceUrl: requestUrl,
                mimeType: contentType || ''
            }, matchResult.reason)) {
                setElevatedLastMatchReason(tabId, matchResult.reason);
            }
            pushElevatedDebugTrace(tabId, 'candidate_rejected', {
                stage: 'requestPaused',
                requestId: debuggerRequestId,
                sourceUrl: requestUrl,
                mimeType: contentType,
                sessionId,
                reason: matchResult.reason
            });
        }
        await continuePausedFetchRequest(tabId, pausedRequestId, sessionId);
        return;
    }

    const subtitle = ensureSubtitleRecord({
        tabId,
        sourceUrl: matchResult.sourceUrl,
        origin: getOrigin(matchResult.sourceUrl),
        fileName: getFileNameFromUrl(matchResult.sourceUrl),
        extension: getExtensionFromUrl(matchResult.sourceUrl),
        mode: 'capture',
        status: 'elevated_tracking_request',
        captureMethod: 'debugger_pending'
    });

    subtitle.mode = 'capture';
    subtitle.status = 'elevated_tracking_request';
    subtitle.mimeType = matchResult.mimeType || subtitle.mimeType || guessMimeType(subtitle.extension);
    subtitle.captureMethod = 'debugger_pending';
    subtitle.debuggerRequestId = debuggerRequestId;
    subtitle.captureError = '';

    claimElevatedArmedRequest(tabId, subtitle, debuggerRequestId, matchResult.sourceUrl);
    setElevatedDebugStage(tabId, 'body_read_pending', {
        requestId: debuggerRequestId,
        sourceUrl: matchResult.sourceUrl,
        sessionId
    });

    try {
        const responseBody = await chrome.debugger.sendCommand(
            sessionId ? { tabId, sessionId } : { tabId },
            'Fetch.getResponseBody',
            { requestId: pausedRequestId }
        );

        const blobBytes = responseBody.base64Encoded
            ? responseBody.body
            : textToBase64(responseBody.body || '');

        if (!blobBytes) {
            throw new Error('Paused response body was empty.');
        }

        subtitle.status = 'ready';
        subtitle.blobBytes = blobBytes;
        subtitle.timestamp = Date.now();
        subtitle.captureMethod = 'debugger';
        subtitle.captureError = '';
        settleSubtitleContent(subtitle);
        clearElevatedMissGraceTimeout(subtitle.id);
        clearElevatedCaptureArmIfMatched(tabId, subtitle.id, debuggerRequestId);
        setElevatedDebugStage(tabId, 'body_read_succeeded', {
            requestId: debuggerRequestId,
            sourceUrl: matchResult.sourceUrl,
            sessionId,
            lastMatchReason: sessionId
                ? 'Matched subtitle response in a child target session.'
                : 'Matched subtitle response in the root target session.'
        });
        noteSubtitleReady(subtitle);
        updateBadge();
    } catch (error) {
        markElevatedSubtitleFailed(
            subtitle,
            error.message || 'Debugger could not read the paused subtitle response body.'
        );
        clearElevatedCaptureArmIfMatched(tabId, subtitle.id, debuggerRequestId);
        setElevatedDebugStage(tabId, 'body_read_failed', {
            requestId: debuggerRequestId,
            sourceUrl: matchResult.sourceUrl,
            sessionId,
            lastError: error.message || 'Debugger could not read the paused subtitle response body.'
        });
        updateBadge();
    } finally {
        await continuePausedFetchRequest(tabId, pausedRequestId, sessionId);
    }
}

async function continuePausedFetchRequest(tabId, requestId, sessionId = '') {
    try {
        await chrome.debugger.sendCommand(
            sessionId ? { tabId, sessionId } : { tabId },
            'Fetch.continueRequest',
            { requestId }
        );
    } catch (error) {
        // Ignore continue failures when the request has already been resumed or canceled.
    }
}

async function captureDebuggerResponseBody(tabId, requestId, sessionId = '') {
    const scope = getDebuggerRequestScope(tabId, sessionId);
    const metadata = scope?.requestMetadata.get(requestId);
    if (!scope || !metadata) {
        return;
    }

    let responseBody;
    try {
        responseBody = await chrome.debugger.sendCommand(
            sessionId ? { tabId, sessionId } : { tabId },
            'Network.getResponseBody',
            { requestId }
        );
    } catch (error) {
        markDebuggerRequestFailed(tabId, requestId, error.message || 'Debugger could not read the response body.', sessionId);
        return;
    }

    const subtitle = detectedSubtitles.find((item) => item.id === metadata.subtitleId)
        || ensureSubtitleRecord({
            tabId,
            sourceUrl: metadata.sourceUrl,
            origin: getOrigin(metadata.sourceUrl),
            fileName: getFileNameFromUrl(metadata.sourceUrl),
            extension: getExtensionFromUrl(metadata.sourceUrl),
            mode: 'capture',
            status: 'detected',
            captureMethod: 'pending'
        });

    const blobBytes = responseBody.base64Encoded
        ? responseBody.body
        : textToBase64(responseBody.body || '');

    if (!blobBytes) {
        markDebuggerRequestFailed(tabId, requestId, 'Debugger returned an empty subtitle response.');
        return;
    }

    subtitle.mode = 'capture';
    subtitle.status = 'ready';
    subtitle.mimeType = metadata.mimeType || guessMimeType(subtitle.extension);
    subtitle.blobBytes = blobBytes;
    subtitle.timestamp = Date.now();
    subtitle.captureMethod = 'debugger';
    subtitle.debuggerRequestId = metadata.requestId;
    subtitle.captureError = '';
    settleSubtitleContent(subtitle);

    clearDebuggerCaptureTimeout(subtitle.id);
    clearElevatedMissGraceTimeout(subtitle.id);
    scope.requestMetadata.delete(requestId);
    clearElevatedCaptureArmIfMatched(tabId, subtitle.id, metadata.requestId);
    setElevatedDebugStage(tabId, 'body_read_succeeded', {
        requestId: metadata.requestId,
        sourceUrl: metadata.sourceUrl,
        sessionId,
        lastMatchReason: sessionId
            ? 'Matched subtitle response in a child target session.'
            : 'Matched subtitle response in the root target session.'
    });
    noteSubtitleReady(subtitle);
    updateBadge();
}

function markDebuggerRequestFailed(tabId, requestId, errorMessage, sessionId = '') {
    const scope = getDebuggerRequestScope(tabId, sessionId);
    const metadata = scope?.requestMetadata.get(requestId);
    if (!metadata) {
        return;
    }

    const subtitle = detectedSubtitles.find((item) => item.id === metadata.subtitleId);
    if (!subtitle || subtitle.status === 'ready') {
        scope.requestMetadata.delete(requestId);
        return;
    }

    subtitle.mode = 'capture';
    subtitle.status = 'capture_failed';
    subtitle.captureMethod = 'debugger';
    subtitle.captureError = errorMessage;
    subtitle.debuggerRequestId = metadata.requestId;

    clearDebuggerCaptureTimeout(subtitle.id);
    clearElevatedMissGraceTimeout(subtitle.id);
    scope.requestMetadata.delete(requestId);
    clearElevatedCaptureArmIfMatched(tabId, subtitle.id, metadata.requestId);
    setElevatedDebugStage(tabId, 'body_read_failed', {
        requestId: metadata.requestId,
        sourceUrl: metadata.sourceUrl,
        sessionId,
        lastError: errorMessage
    });
    updateBadge();
}

async function ensureDebuggerAttached(tabId) {
    const inFlight = debuggerAttachInFlight.get(tabId);
    if (inFlight) {
        return inFlight;
    }

    const attachPromise = ensureDebuggerAttachedInternal(tabId)
        .finally(() => debuggerAttachInFlight.delete(tabId));

    debuggerAttachInFlight.set(tabId, attachPromise);
    return attachPromise;
}

async function ensureDebuggerAttachedInternal(tabId) {
    if (typeof tabId !== 'number' || !isElevatedForTab(tabId)) {
        return {
            success: false,
            code: 'disabled',
            error: 'Elevated permissions are disabled.'
        };
    }

    const rehydrated = await rehydrateDebuggerSession(tabId);
    if (rehydrated.success) {
        setElevatedDebugStage(tabId, 'debugger_attached', {
            debuggerAttached: true,
            attachCode: rehydrated.code
        });
        return rehydrated;
    }

    const session = debuggerSessions.get(tabId);
    if (session?.attached) {
        return {
            success: true,
            code: 'already_attached'
        };
    }

    let tab;
    try {
        tab = await chrome.tabs.get(tabId);
    } catch (error) {
        return {
            success: false,
            code: 'tab_unavailable',
            error: 'The tab is no longer available.'
        };
    }

    const availability = getElevatedAvailabilityForUrl(tab.url);
    if (!availability.available) {
        return {
            success: false,
            code: 'tab_not_debuggable',
            error: availability.reason
        };
    }

    try {
        await chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION);
    } catch (error) {
        if (error.message?.includes('Another debugger is already attached')) {
            return {
                success: false,
                code: 'debugger_busy',
                error: 'Another debugger is already attached to this tab.'
            };
        }
        return {
            success: false,
            code: 'attach_failed',
            error: error.message || 'Debugger attach failed.'
        };
    }

    try {
        debuggerSessions.set(tabId, createDebuggerSession(tab.url));
        await enableDebuggerCaptureDomains(tabId);
        setElevatedDebugStage(tabId, 'debugger_attached', {
            debuggerAttached: true,
            attachCode: 'attached'
        });
        return {
            success: true,
            code: 'attached'
        };
    } catch (error) {
        try {
            await chrome.debugger.detach({ tabId });
        } catch (detachError) {
            // Ignore cleanup failures after a setup error.
        }

        debuggerSessions.delete(tabId);

        return {
            success: false,
            code: 'network_enable_failed',
            error: error.message || 'Debugger could not enable network capture.'
        };
    }
}

async function rehydrateDebuggerSession(tabId) {
    const session = debuggerSessions.get(tabId);
    if (session?.attached) {
        return {
            success: true,
            code: 'already_attached'
        };
    }

    let targets;
    try {
        targets = await chrome.debugger.getTargets();
    } catch (error) {
        return {
            success: false,
            code: 'targets_unavailable',
            error: error.message || 'Debugger targets could not be queried.'
        };
    }

    const attachedTarget = targets.find((target) => target.tabId === tabId && target.attached);
    if (!attachedTarget) {
        return {
            success: false,
            code: 'not_attached'
        };
    }

    let tabUrl = attachedTarget.url || '';
    try {
        const tab = await chrome.tabs.get(tabId);
        tabUrl = tab?.url || tabUrl;
    } catch (error) {
        // Keep the URL from getTargets when the tab lookup is unavailable.
    }

    debuggerSessions.set(tabId, createDebuggerSession(tabUrl));

    try {
        await enableDebuggerCaptureDomains(tabId);
        setElevatedDebugStage(tabId, 'debugger_attached', {
            debuggerAttached: true,
            attachCode: 'rehydrated'
        });
        return {
            success: true,
            code: 'rehydrated'
        };
    } catch (error) {
        debuggerSessions.delete(tabId);
        return {
            success: false,
            code: 'rehydrate_failed',
            error: error.message || 'Debugger session could not be rehydrated.'
        };
    }
}

async function detachDebugger(tabId) {
    if (typeof tabId !== 'number') {
        return;
    }

    if (!debuggerSessions.has(tabId)) {
        return;
    }

    try {
        await chrome.debugger.detach({ tabId });
    } catch (error) {
        console.error('Debugger detach failed', error);
    } finally {
        debuggerSessions.delete(tabId);
    }
}

async function detachAllDebuggers() {
    const tabIds = Array.from(debuggerSessions.keys());
    await Promise.all(tabIds.map((tabId) => detachDebugger(tabId)));
}

async function enableDebuggerCaptureDomains(tabId, sessionId = '') {
    const debuggee = sessionId ? { tabId, sessionId } : { tabId };
    await chrome.debugger.sendCommand(debuggee, 'Network.enable');
    await chrome.debugger.sendCommand(
        debuggee,
        'Fetch.enable',
        { patterns: FETCH_SUBTITLE_PATTERNS }
    );

    if (!sessionId) {
        await chrome.debugger.sendCommand(
            debuggee,
            'Target.setAutoAttach',
            {
                autoAttach: true,
                waitForDebuggerOnStart: false,
                flatten: true
            }
        );
    }
}

function scheduleDebuggerCaptureTimeout(subtitleId) {
    clearDebuggerCaptureTimeout(subtitleId);

    const timeoutId = setTimeout(() => {
        const subtitle = detectedSubtitles.find((item) => item.id === subtitleId);
        if (!subtitle || subtitle.status === 'ready') {
            return;
        }

        const metadata = getDebuggerMetadataBySubtitleId(subtitleId);
        subtitle.status = 'capture_failed';
        subtitle.captureMethod = 'debugger';
        subtitle.captureError = metadata?.loadingFinished === false
            ? 'Timed out waiting for the subtitle request to finish loading.'
            : 'The subtitle request finished, but DevTools could not return a readable response body.';
        clearElevatedCaptureArmIfMatched(subtitle.tabId, subtitle.id, subtitle.debuggerRequestId);
        removeDebuggerMetadataBySubtitleId(subtitleId);
        updateBadge();
    }, DEBUGGER_CAPTURE_TIMEOUT_MS);

    debuggerCaptureTimeouts.set(subtitleId, timeoutId);
}

function clearDebuggerCaptureTimeout(subtitleId) {
    const timeoutId = debuggerCaptureTimeouts.get(subtitleId);
    if (timeoutId) {
        clearTimeout(timeoutId);
        debuggerCaptureTimeouts.delete(subtitleId);
    }
}

function clearAllDebuggerCaptureTimeouts() {
    Array.from(debuggerCaptureTimeouts.keys()).forEach((subtitleId) => {
        clearDebuggerCaptureTimeout(subtitleId);
    });
}

function scheduleElevatedMissGraceTimeout(details, subtitleId) {
    clearElevatedMissGraceTimeout(subtitleId);

    const timeoutId = setTimeout(() => {
        const subtitle = detectedSubtitles.find((item) => item.id === subtitleId);
        if (!subtitle || subtitle.status === 'ready') {
            return;
        }

        const metadata = getDebuggerMetadataBySubtitleId(subtitleId);
        if (metadata || subtitle.debuggerRequestId) {
            subtitle.status = 'elevated_tracking_request';
            subtitle.captureMethod = 'debugger_pending';
            setElevatedDebugStage(details.tabId, 'request_claimed_after_grace', {
                requestId: subtitle.debuggerRequestId || subtitleId,
                sourceUrl: subtitle.sourceUrl
            });
            updateBadge();
            return;
        }

        const armedState = getElevatedCaptureArm(details.tabId);
        if (armedState) {
            markElevatedSubtitleFailed(
                subtitle,
                'The site fetched the subtitle before elevated capture bound that request, so the first response body was missed.'
            );
            setElevatedDebugStage(details.tabId, 'debugger_missed', {
                requestId: subtitleId,
                sourceUrl: subtitle.sourceUrl,
                lastError: 'The site fetched the subtitle before elevated capture bound that request, so the first response body was missed.'
            });
            clearElevatedCaptureArm(details.tabId);
            updateBadge();
            return;
        }

        markElevatedSubtitleFailed(
            subtitle,
            'The subtitle request completed before elevated capture was armed for this navigation.'
        );
        setElevatedDebugStage(details.tabId, 'not_armed', {
            requestId: subtitleId,
            sourceUrl: subtitle.sourceUrl,
            lastError: 'The subtitle request completed before elevated capture was armed for this navigation.'
        });
        updateBadge();
    }, ELEVATED_DEBUGGER_MISS_GRACE_MS);

    elevatedMissGraceTimeouts.set(subtitleId, timeoutId);
}

function clearElevatedMissGraceTimeout(subtitleId) {
    const timeoutId = elevatedMissGraceTimeouts.get(subtitleId);
    if (timeoutId) {
        clearTimeout(timeoutId);
        elevatedMissGraceTimeouts.delete(subtitleId);
    }
}

function clearAllElevatedMissGraceTimeouts() {
    Array.from(elevatedMissGraceTimeouts.keys()).forEach((subtitleId) => {
        clearElevatedMissGraceTimeout(subtitleId);
    });
}

function ensureElevatedCaptureDebugState(tabId) {
    let state = elevatedCaptureDebugState.get(tabId);
    if (!state) {
        state = {
            tabId,
            attemptStartedAt: 0,
            stage: 'idle',
            debuggerAttached: false,
            selectedSubtitleIds: [],
            selectedSubtitleUrls: [],
            eventFlags: {
                requestWillBeSent: false,
                responseReceived: false,
                requestPaused: false
            },
            lastError: '',
            lastMatchReason: '',
            trace: []
        };
        elevatedCaptureDebugState.set(tabId, state);
    }

    return state;
}

function startElevatedDebugAttempt(tabId, options = {}) {
    const state = ensureElevatedCaptureDebugState(tabId);
    state.attemptStartedAt = Date.now();
    state.stage = 'armed_for_reload';
    state.debuggerAttached = false;
    state.selectedSubtitleIds = Array.from(options.subtitleIds || []);
    state.selectedSubtitleUrls = Array.from(options.subtitleUrls || []);
    state.eventFlags = {
        requestWillBeSent: false,
        responseReceived: false,
        requestPaused: false
    };
    state.lastError = '';
    state.lastMatchReason = '';
    state.trace = [];
    pushElevatedDebugTrace(tabId, 'reload_armed', {
        origin: options.origin || '',
        selectedSubtitleIds: state.selectedSubtitleIds,
        selectedSubtitleUrls: state.selectedSubtitleUrls
    });
}

function pushElevatedDebugTrace(tabId, event, details = {}) {
    const state = ensureElevatedCaptureDebugState(tabId);
    state.trace.unshift({
        timestamp: Date.now(),
        event,
        ...details
    });
    if (state.trace.length > ELEVATED_DEBUG_TRACE_LIMIT) {
        state.trace.length = ELEVATED_DEBUG_TRACE_LIMIT;
    }
}

function setElevatedDebugStage(tabId, stage, details = {}) {
    const state = ensureElevatedCaptureDebugState(tabId);
    state.stage = stage;
    if (typeof details.debuggerAttached === 'boolean') {
        state.debuggerAttached = details.debuggerAttached;
    }
    if (details.lastError) {
        state.lastError = details.lastError;
    }
    if (details.lastMatchReason) {
        state.lastMatchReason = details.lastMatchReason;
    }
    pushElevatedDebugTrace(tabId, stage, details);
}

function noteElevatedDebugEvent(tabId, eventType, details = {}) {
    const state = ensureElevatedCaptureDebugState(tabId);
    if (eventType === 'requestWillBeSent') {
        state.eventFlags.requestWillBeSent = true;
    } else if (eventType === 'responseReceived') {
        state.eventFlags.responseReceived = true;
    } else if (eventType === 'requestPaused') {
        state.eventFlags.requestPaused = true;
    }
    pushElevatedDebugTrace(tabId, eventType, details);
}

function setElevatedLastMatchReason(tabId, reason) {
    const state = ensureElevatedCaptureDebugState(tabId);
    state.lastMatchReason = reason || '';
}

function shouldPromoteElevatedMatchReason(tabId, candidate, reason) {
    if (!reason) {
        return false;
    }

    const armedState = getElevatedCaptureArm(tabId);
    if (!armedState) {
        return false;
    }

    const sourceUrl = candidate?.sourceUrl || '';
    if (!sourceUrl) {
        return false;
    }

    if (armedState.selectedSourceUrls?.size > 0) {
        return armedState.selectedSourceUrls.has(sourceUrl);
    }

    return isSubtitleLike(sourceUrl, candidate?.mimeType || '');
}

function getElevatedNoRequestObservedMessage(armedState, subtitle) {
    if (armedState?.selectedSourceUrls?.size > 0) {
        if (subtitle?.sourceUrl && armedState.selectedSourceUrls.has(subtitle.sourceUrl)) {
            return 'The selected subtitle URL was never observed while elevated capture was armed for this navigation.';
        }

        return 'None of the selected subtitle URLs were observed while elevated capture was armed for this navigation.';
    }

    return 'No subtitle request was observed while elevated capture was armed for this navigation.';
}

function getElevatedMissFailureMessage(subtitle, armedState, debugState) {
    if (armedState && !armedState.matchedRequestId) {
        return getElevatedNoRequestObservedMessage(armedState, subtitle);
    }

    return debugState?.lastError
        || debugState?.lastMatchReason
        || 'The site fetched the subtitle before elevated capture bound that request, so the first response body was missed.';
}

function clearElevatedCaptureDebugState(tabId) {
    elevatedCaptureDebugState.delete(tabId);
}

function getElevatedCaptureDebugState(tabId) {
    if (typeof tabId !== 'number') {
        return null;
    }

    const state = elevatedCaptureDebugState.get(tabId);
    if (!state) {
        return null;
    }

    return {
        tabId: state.tabId,
        attemptStartedAt: state.attemptStartedAt,
        stage: state.stage,
        debuggerAttached: state.debuggerAttached,
        selectedSubtitleIds: [...state.selectedSubtitleIds],
        selectedSubtitleUrls: [...state.selectedSubtitleUrls],
        eventFlags: { ...state.eventFlags },
        lastError: state.lastError,
        lastMatchReason: state.lastMatchReason,
        trace: state.trace.map((entry) => ({ ...entry }))
    };
}

function getSubtitlePayload(subtitleId) {
    const subtitle = detectedSubtitles.find((item) => item.id === subtitleId);
    if (!subtitle) {
        return { success: false, error: 'Subtitle was not found.' };
    }

    if (!subtitle.blobBytes) {
        return { success: false, error: 'Subtitle is not cached yet.' };
    }

    return {
        success: true,
        subtitle: {
            id: subtitle.id,
            fileName: subtitle.fileName,
            mimeType: subtitle.mimeType || guessMimeType(subtitle.extension),
            blobBytes: subtitle.blobBytes,
            sourceUrl: subtitle.sourceUrl,
            pageUrl: subtitle.pageUrl || ''
        }
    };
}

function ensureSubtitleRecord(data) {
    const existing = detectedSubtitles.find(
        (subtitle) => subtitle.tabId === data.tabId && subtitle.sourceUrl === data.sourceUrl
    );

    if (existing) {
        existing.fileName = data.fileName || existing.fileName;
        existing.extension = data.extension || existing.extension;
        existing.origin = data.origin || existing.origin;
        existing.mode = data.mode || existing.mode;
        if (existing.status !== 'ready' && existing.status !== 'capture_failed') {
            existing.status = data.status || existing.status;
        }
        existing.captureMethod = data.captureMethod || existing.captureMethod || 'pending';
        existing.rememberedOrigin = Boolean(originCaptureModes[existing.origin]);
        if (!existing.blobBytes) {
            markThumbnailTrack(existing);
        }
        return existing;
    }

    const subtitle = {
        id: createSubtitleId(data.tabId, data.sourceUrl),
        tabId: data.tabId,
        origin: data.origin,
        sourceUrl: data.sourceUrl,
        fileName: data.fileName,
        extension: data.extension,
        timestamp: Date.now(),
        mode: data.mode || 'direct',
        status: data.status || 'detected',
        blobBytes: null,
        mimeType: guessMimeType(data.extension),
        rememberedOrigin: Boolean(originCaptureModes[data.origin]),
        captureMethod: data.captureMethod || 'pending',
        captureError: '',
        debuggerRequestId: '',
        pageUrl: ''             // the tab's page when it was detected: tells episodes apart
    };
    markThumbnailTrack(subtitle);

    detectedSubtitles.push(subtitle);
    chrome.tabs.get(data.tabId).then((tab) => {
        if (!subtitle.pageUrl) {
            subtitle.pageUrl = getPageUrl(tab?.url || '');
        }
    }, () => {});
    updateBadge();
    return subtitle;
}

function createSubtitleId(tabId, sourceUrl) {
    return `${tabId}:${sourceUrl}`;
}

function getSelectedSubtitleUrls(tabId, subtitleIds) {
    const selectedIds = new Set(Array.from(subtitleIds || []));
    return detectedSubtitles
        .filter((subtitle) => subtitle.tabId === tabId && selectedIds.has(subtitle.id))
        .map((subtitle) => subtitle.sourceUrl);
}

function clearDetectedSubtitlesByTab(tabId) {
    detectedSubtitles
        .filter((subtitle) => subtitle.tabId === tabId)
        .forEach((subtitle) => {
            clearDebuggerCaptureTimeout(subtitle.id);
            clearElevatedMissGraceTimeout(subtitle.id);
        });

    const nextSubtitles = detectedSubtitles.filter((subtitle) => subtitle.tabId !== tabId);
    detectedSubtitles.length = 0;
    detectedSubtitles.push(...nextSubtitles);
}

function clearDebuggerTrackingForTab(tabId) {
    const session = debuggerSessions.get(tabId);
    if (session) {
        getAllDebuggerRequestScopes(session).forEach((scope) => {
            scope.requestMetadata.forEach((metadata) => clearDebuggerCaptureTimeout(metadata.subtitleId));
            scope.requestMetadata.clear();
            scope.requestUrls.clear();
        });
    }
}

function clearAllDebuggerTracking() {
    Array.from(debuggerSessions.keys()).forEach((tabId) => {
        clearDebuggerTrackingForTab(tabId);
    });
}

function getDebuggerMetadataBySubtitleId(subtitleId) {
    for (const session of debuggerSessions.values()) {
        for (const scope of getAllDebuggerRequestScopes(session)) {
            for (const metadata of scope.requestMetadata.values()) {
                if (metadata.subtitleId === subtitleId) {
                    return metadata;
                }
            }
        }
    }

    return null;
}

function removeDebuggerMetadataBySubtitleId(subtitleId) {
    for (const session of debuggerSessions.values()) {
        for (const scope of getAllDebuggerRequestScopes(session)) {
            for (const [requestId, metadata] of scope.requestMetadata.entries()) {
                if (metadata.subtitleId === subtitleId) {
                    scope.requestMetadata.delete(requestId);
                }
            }
        }
    }
}

function handleElevatedSubtitleCompletion(details, subtitle) {
    subtitle.mode = 'capture';
    subtitle.rememberedOrigin = Boolean(originCaptureModes[subtitle.origin]);

    if (subtitle.status === 'ready') {
        clearElevatedCaptureArmIfMatched(details.tabId, subtitle.id, subtitle.debuggerRequestId);
        updateBadge();
        return;
    }

    if (subtitle.captureMethod === 'debugger') {
        subtitle.captureMethod = 'debugger';
        clearElevatedCaptureArmIfMatched(details.tabId, subtitle.id, subtitle.debuggerRequestId);
        updateBadge();
        return;
    }

    const metadata = getDebuggerMetadataBySubtitleId(subtitle.id);
    if (metadata || subtitle.debuggerRequestId) {
        subtitle.status = 'elevated_tracking_request';
        subtitle.captureMethod = 'debugger_pending';
        updateBadge();
        return;
    }

    const armedState = getElevatedCaptureArm(details.tabId);
    if (armedState) {
        const reloadState = getElevatedReloadCaptureState(details.tabId);
        if (reloadState && Date.now() <= reloadState.missGraceDeadline) {
            subtitle.status = 'elevated_tracking_request';
            subtitle.captureMethod = 'debugger_pending';
            setElevatedDebugStage(details.tabId, 'waiting_for_debugger_claim', {
                requestId: subtitle.id,
                sourceUrl: subtitle.sourceUrl
            });
            scheduleElevatedMissGraceTimeout(details, subtitle.id);
            updateBadge();
            return;
        }

        const debugState = getElevatedCaptureDebugState(details.tabId);
        const failureMessage = getElevatedMissFailureMessage(subtitle, armedState, debugState);
        markElevatedSubtitleFailed(
            subtitle,
            failureMessage
        );
        setElevatedDebugStage(details.tabId, 'debugger_missed', {
            requestId: subtitle.id,
            sourceUrl: subtitle.sourceUrl,
            lastError: failureMessage
        });
        clearElevatedCaptureArm(details.tabId);
        updateBadge();
        return;
    }

    const notArmedMessage = 'The subtitle request completed before elevated capture was armed for this navigation.';
    markElevatedSubtitleFailed(subtitle, notArmedMessage);
    setElevatedDebugStage(details.tabId, 'not_armed', {
        requestId: subtitle.id,
        sourceUrl: subtitle.sourceUrl,
        lastError: notArmedMessage
    });
    updateBadge();
}

function armElevatedCaptureForTab(tabId, options = {}) {
    clearElevatedCaptureArm(tabId);

    const selectedIds = new Set(Array.from(options.subtitleIds || []));
    const selectedSourceUrls = new Set(Array.from(options.subtitleUrls || []));
    const expiresAt = Date.now() + ELEVATED_CAPTURE_ARM_TIMEOUT_MS;
    const armedState = {
        tabId,
        origin: options.origin || '',
        selectedSubtitleIds: selectedIds,
        selectedSourceUrls,
        matchedRequestId: '',
        matchedSubtitleId: '',
        matchedSourceUrl: '',
        expiresAt,
        timeoutId: setTimeout(() => {
            handleElevatedCaptureArmTimeout(tabId);
        }, ELEVATED_CAPTURE_ARM_TIMEOUT_MS)
    };

    elevatedCaptureArmedTabs.set(tabId, armedState);

    detectedSubtitles.forEach((subtitle) => {
        if (subtitle.tabId !== tabId || subtitle.status === 'ready') {
            return;
        }

        if (selectedIds.size > 0 && !selectedIds.has(subtitle.id)) {
            return;
        }

        subtitle.mode = 'capture';
        subtitle.status = 'elevated_armed';
        subtitle.captureMethod = subtitle.captureMethod === 'debugger' ? 'debugger' : 'debugger_pending';
        subtitle.captureError = '';
    });

    persistElevatedCaptureArms();
    updateBadge();
}

function getElevatedCaptureArm(tabId) {
    return elevatedCaptureArmedTabs.get(tabId) || null;
}

function clearElevatedCaptureArm(tabId) {
    const armedState = elevatedCaptureArmedTabs.get(tabId);
    if (!armedState) {
        return;
    }

    clearTimeout(armedState.timeoutId);
    elevatedCaptureArmedTabs.delete(tabId);
    clearElevatedReloadCaptureState(tabId);
    persistElevatedCaptureArms();
}

function clearAllElevatedCaptureArms() {
    Array.from(elevatedCaptureArmedTabs.keys()).forEach((tabId) => clearElevatedCaptureArm(tabId));
}

function markElevatedReloadCapturePending(tabId, options = {}) {
    elevatedReloadCaptureTabs.set(tabId, {
        origin: options.origin || '',
        selectedSubtitleIds: new Set(Array.from(options.subtitleIds || [])),
        selectedSourceUrls: new Set(Array.from(options.subtitleUrls || [])),
        missGraceDeadline: 0
    });
}

function getElevatedReloadCaptureState(tabId) {
    return elevatedReloadCaptureTabs.get(tabId) || null;
}

function clearElevatedReloadCaptureState(tabId) {
    elevatedReloadCaptureTabs.delete(tabId);
}

function preserveElevatedReloadCaptureOnNavigation(tabId, url) {
    const reloadState = getElevatedReloadCaptureState(tabId);
    if (!reloadState || !isAttachableTabUrl(url) || !getElevatedCaptureArm(tabId)) {
        clearElevatedReloadCaptureState(tabId);
        return false;
    }

    reloadState.missGraceDeadline = Date.now() + ELEVATED_DEBUGGER_MISS_GRACE_MS;
    return true;
}

function clearElevatedCaptureArmIfMatched(tabId, subtitleId, requestId) {
    const armedState = elevatedCaptureArmedTabs.get(tabId);
    if (!armedState) {
        return;
    }

    const requestMatches = !requestId || !armedState.matchedRequestId || armedState.matchedRequestId === requestId;
    const subtitleMatches = !subtitleId || !armedState.matchedSubtitleId || armedState.matchedSubtitleId === subtitleId;

    if (requestMatches && subtitleMatches) {
        clearElevatedCaptureArm(tabId);
    }
}

function handleElevatedCaptureArmTimeout(tabId) {
    const armedState = elevatedCaptureArmedTabs.get(tabId);
    if (!armedState) {
        return;
    }

    if (!armedState.matchedRequestId) {
        const noRequestMessage = getElevatedNoRequestObservedMessage(armedState);
        setElevatedDebugStage(tabId, 'no_request_observed', {
            lastError: noRequestMessage
        });
        failElevatedSelection(
            tabId,
            armedState.selectedSubtitleIds,
            noRequestMessage
        );
    }

    clearElevatedCaptureArm(tabId);
    updateBadge();

    // The armed window is over: a temporary capture ends with it
    const temporaryCapture = tempElevatedTabs.get(tabId);
    if (temporaryCapture?.reloaded) {
        const captured = getTranslatableSubtitles(tabId).some((subtitle) => subtitle.blobBytes);
        void finishTemporaryCapture(
            tabId,
            captured,
            armedState.matchedRequestId
                ? 'Elevated capture saw the subtitle request but could not read its body.'
                : 'The site did not request the subtitle again after the reload.'
        );
    }
}

function failElevatedSelection(tabId, subtitleIds, errorMessage) {
    const selectedIds = new Set(Array.from(subtitleIds || []));
    if (selectedIds.size === 0) {
        return;
    }

    detectedSubtitles.forEach((subtitle) => {
        if (subtitle.tabId !== tabId || !selectedIds.has(subtitle.id) || subtitle.status === 'ready') {
            return;
        }

        markElevatedSubtitleFailed(subtitle, errorMessage);
    });

    updateBadge();
}

function failElevatedCaptureForDetachedTab(tabId) {
    clearElevatedCaptureArm(tabId);
    clearElevatedReloadCaptureState(tabId);
    setElevatedDebugStage(tabId, 'detached', {
        lastError: 'Elevated capture detached before the subtitle response body could be read.'
    });

    detectedSubtitles.forEach((subtitle) => {
        if (subtitle.tabId !== tabId || subtitle.status === 'ready' || !subtitle.captureMethod.startsWith('debugger')) {
            return;
        }

        markElevatedSubtitleFailed(
            subtitle,
            'Elevated capture detached before the subtitle response body could be read.'
        );
    });

    updateBadge();
}

function markElevatedSubtitleFailed(subtitle, errorMessage) {
    subtitle.mode = 'capture';
    subtitle.status = 'capture_failed';
    subtitle.captureMethod = subtitle.captureMethod === 'debugger' ? 'debugger' : 'debugger_missed';
    subtitle.captureError = errorMessage;
    clearElevatedMissGraceTimeout(subtitle.id);
    setElevatedLastMatchReason(subtitle.tabId, errorMessage);
}

// ---------------------------------------------------------------------------
// Temporary elevated capture. The always-on switch stays off by default. When
// no SRT/VTT subtitle on an added site can be read, the dock offers to retry:
// the debugger attaches to that one tab, the page reloads once so the site
// requests the subtitle again, and the debugger detaches as soon as the
// subtitle is read, the attempt times out, or the tab moves on. The dock then
// asks to translate the captured subtitle. Each page gets one attempt.
// ---------------------------------------------------------------------------

function isElevatedForTab(tabId) {
    return elevatedPermissionsEnabled || tempElevatedTabs.has(tabId);
}

function getPageUrl(url) {
    return (url || '').split('#')[0];
}

function getTranslatableSubtitles(tabId) {
    return detectedSubtitles.filter((subtitle) => subtitle.tabId === tabId && isTranslatableSubtitle(subtitle));
}

/** Waits for the page's other subtitle requests to settle before deciding. */
function scheduleTemporaryCaptureOffer(tabId) {
    if (typeof tabId !== 'number' || elevatedPermissionsEnabled || tempElevatedTabs.has(tabId)) {
        return;
    }

    clearTimeout(tempElevatedOfferTimers.get(tabId));
    tempElevatedOfferTimers.set(tabId, setTimeout(() => {
        tempElevatedOfferTimers.delete(tabId);
        void offerTemporaryCapture(tabId);
    }, TEMP_ELEVATED_OFFER_DELAY_MS));
}

async function offerTemporaryCapture(tabId) {
    if (elevatedPermissionsEnabled || tempElevatedTabs.has(tabId)) {
        return;
    }

    await siteSettingsReady;
    let tab;
    try {
        tab = await chrome.tabs.get(tabId);
    } catch (error) {
        return;
    }
    if (!isAttachableTabUrl(tab.url) || !isSiteAllowed(getSiteKey(tab.url))) {
        return;
    }

    const pageUrl = getPageUrl(tab.url);
    const outcome = tempElevatedOutcomes.get(tabId);
    if (outcome && outcome.pageUrl === pageUrl) {
        return; // this page had its offer
    }

    const subtitles = getTranslatableSubtitles(tabId);
    if (subtitles.some((subtitle) => subtitle.blobBytes)) {
        return;
    }
    const stuck = subtitles.find((subtitle) => subtitle.status === 'needs_refresh_capture'
        || subtitle.status === 'capture_failed');
    if (!stuck) {
        return;
    }

    tempElevatedOutcomes.set(tabId, { pageUrl, fileName: stuck.fileName, phase: 'offer', error: '' });
    persistTemporaryCapture();
    notifyTemporaryCapture(tabId);
}

/** What the dock shows for this page: offer | running | done | failed, or nothing. */
function getTemporaryCaptureState(tabId, tabUrl) {
    const pageUrl = getPageUrl(tabUrl);
    const outcome = tempElevatedOutcomes.get(tabId);
    if (!outcome || (outcome.pageUrl !== pageUrl && !tempElevatedTabs.has(tabId))) {
        return null;
    }
    if (outcome.phase === 'declined') {
        return null;
    }
    return { phase: outcome.phase, fileName: outcome.fileName, error: outcome.error || '' };
}

async function startTemporaryCapture(request, sender) {
    const tabId = sender?.tab?.id;
    const tabUrl = sender?.tab?.url || '';
    if (typeof tabId !== 'number') {
        return { success: false, error: 'No tab.' };
    }
    if (tempElevatedTabs.has(tabId)) {
        return { success: true, already: true };
    }
    if (elevatedPermissionsEnabled) {
        return { success: false, error: 'Elevated capture is already on for every tab.' };
    }

    await siteSettingsReady;
    if (!isSiteAllowed(getSiteKey(tabUrl))) {
        return { success: false, error: 'This site is not added.' };
    }

    const pageUrl = getPageUrl(tabUrl);
    const outcome = tempElevatedOutcomes.get(tabId);
    if (!outcome || outcome.pageUrl !== pageUrl || outcome.phase !== 'offer') {
        return { success: false, error: 'There is no unread subtitle on this page.' };
    }

    const origin = getOrigin(tabUrl);
    const subtitleIds = getTranslatableSubtitles(tabId)
        .filter((subtitle) => !subtitle.blobBytes)
        .map((subtitle) => subtitle.id);
    const entry = {
        pageUrl,
        fileName: outcome.fileName,
        reloaded: false,
        expiresAt: Date.now() + TEMP_ELEVATED_TIMEOUT_MS,
        timeoutId: null,
        settleId: null
    };
    entry.timeoutId = setTimeout(() => {
        void finishTemporaryCapture(tabId, false, 'Elevated capture timed out before the subtitle was read.');
    }, TEMP_ELEVATED_TIMEOUT_MS);
    tempElevatedTabs.set(tabId, entry);
    tempElevatedOutcomes.set(tabId, { ...outcome, phase: 'running' });
    persistTemporaryCapture();
    updateBadge();

    // The same path as the popup's "Capture on refresh" with elevated capture on
    setCaptureOnRefresh({ tabId, origin, subtitleIds });
    const result = await refreshForCapture({ tabId, origin });
    if (!result.success) {
        await finishTemporaryCapture(tabId, false, result.error || 'The debugger could not attach to this tab.');
        return { success: false, error: result.error };
    }
    return { success: true };
}

async function cancelTemporaryCapture(request, sender) {
    const tabId = sender?.tab?.id;
    if (typeof tabId !== 'number') {
        return { success: false, error: 'No tab.' };
    }

    const outcome = tempElevatedOutcomes.get(tabId);
    if (outcome?.phase === 'offer') {
        tempElevatedOutcomes.set(tabId, { ...outcome, phase: 'declined' });
        persistTemporaryCapture();
    } else if (outcome?.phase === 'failed' || outcome?.phase === 'done') {
        tempElevatedOutcomes.set(tabId, { ...outcome, phase: 'declined' }); // dismissed
        persistTemporaryCapture();
    }
    return { success: true };
}

/** A subtitle became readable; after the capture reload, end the attempt. */
function noteSubtitleReady(subtitle) {
    const entry = tempElevatedTabs.get(subtitle?.tabId);
    if (!entry || !entry.reloaded || entry.settleId) {
        return;
    }
    if (!isTranslatableSubtitle(subtitle)) {
        return;
    }

    // Short grace: lets other language tracks requested alongside it finish,
    // and lets a paused request resume before the debugger detaches
    entry.settleId = setTimeout(() => {
        void finishTemporaryCapture(subtitle.tabId, true, '');
    }, TEMP_ELEVATED_SETTLE_MS);
}

async function finishTemporaryCapture(tabId, captured, error, options = {}) {
    const entry = tempElevatedTabs.get(tabId);
    if (!entry) {
        return;
    }

    clearTimeout(entry.timeoutId);
    clearTimeout(entry.settleId);
    tempElevatedTabs.delete(tabId);
    captureArmedTabs.delete(tabId);
    clearElevatedCaptureArm(tabId);
    clearElevatedReloadCaptureState(tabId);

    if (options.quiet) {
        tempElevatedOutcomes.delete(tabId);
    } else {
        tempElevatedOutcomes.set(tabId, {
            pageUrl: entry.pageUrl,
            fileName: entry.fileName,
            phase: captured ? 'done' : 'failed',
            error: captured ? '' : (error || 'Elevated capture could not read the subtitle.')
        });
    }
    persistTemporaryCapture();

    if (!elevatedPermissionsEnabled) {
        clearDebuggerTrackingForTab(tabId);
        try {
            await chrome.debugger.detach({ tabId });
        } catch (detachError) {
            // Not attached (already detached, or the tab closed)
        }
        debuggerSessions.delete(tabId);
    }

    updateBadge();
    notifyTemporaryCapture(tabId);
}

function forgetTemporaryCapture(tabId) {
    const entry = tempElevatedTabs.get(tabId);
    if (entry) {
        clearTimeout(entry.timeoutId);
        clearTimeout(entry.settleId);
        tempElevatedTabs.delete(tabId);
    }
    clearTimeout(tempElevatedOfferTimers.get(tabId));
    tempElevatedOfferTimers.delete(tabId);
    if (tempElevatedOutcomes.delete(tabId) || entry) {
        persistTemporaryCapture();
    }
}

function notifyTemporaryCapture(tabId) {
    chrome.tabs.sendMessage(tabId, { action: 'temporaryCaptureChanged' }).catch(() => {});
}

function persistTemporaryCapture() {
    if (!chrome.storage.session) {
        return;
    }

    const tabs = {};
    tempElevatedTabs.forEach((entry, tabId) => {
        tabs[tabId] = {
            pageUrl: entry.pageUrl,
            fileName: entry.fileName,
            reloaded: entry.reloaded,
            expiresAt: entry.expiresAt
        };
    });
    const outcomes = {};
    tempElevatedOutcomes.forEach((outcome, tabId) => {
        outcomes[tabId] = outcome;
    });

    void chrome.storage.session.set({ [TEMP_ELEVATED_KEY]: { tabs, outcomes } });
}

/** A worker restart mid-attempt must not leave the debugger attached. */
async function restoreTemporaryCapture() {
    if (!chrome.storage.session) {
        return;
    }

    let saved = null;
    try {
        saved = (await chrome.storage.session.get(TEMP_ELEVATED_KEY))[TEMP_ELEVATED_KEY];
    } catch (error) {
        return;
    }
    if (!saved) {
        return;
    }

    Object.entries(saved.outcomes || {}).forEach(([tabIdKey, outcome]) => {
        tempElevatedOutcomes.set(Number(tabIdKey), outcome);
    });

    for (const [tabIdKey, stored] of Object.entries(saved.tabs || {})) {
        const tabId = Number(tabIdKey);
        const remaining = (Number(stored.expiresAt) || 0) - Date.now();
        if (remaining > 0) {
            tempElevatedTabs.set(tabId, {
                ...stored,
                settleId: null,
                timeoutId: setTimeout(() => {
                    void finishTemporaryCapture(tabId, false, 'Elevated capture timed out before the subtitle was read.');
                }, remaining)
            });
            continue;
        }

        if (!elevatedPermissionsEnabled) {
            try {
                await chrome.debugger.detach({ tabId });
            } catch (error) {
                // Not attached
            }
        }
        tempElevatedOutcomes.set(tabId, {
            pageUrl: stored.pageUrl,
            fileName: stored.fileName,
            phase: 'failed',
            error: 'Elevated capture stopped before the subtitle was read.'
        });
    }

    persistTemporaryCapture();
    updateBadge();
}

function isCaptureEnabledForRequest(tabId, url, initiator) {
    const requestOrigin = getOrigin(initiator || url);
    return isCaptureEnabledForTab(tabId, requestOrigin);
}

function isCaptureEnabledForTab(tabId, origin) {
    if (origin && originCaptureModes[origin]) {
        return true;
    }

    return captureArmedTabs.has(tabId);
}

function isSubtitleLike(url, contentType) {
    const lowerUrl = (url || '').toLowerCase();
    const normalizedContentType = normalizeContentType(contentType);

    return hasSubtitleExtension(lowerUrl)
        || subtitleContentTypeHints.includes(normalizedContentType);
}

function isAttachableTabUrl(url) {
    return typeof url === 'string' && /^https?:\/\//.test(url);
}

function getElevatedAvailabilityForKnownTab(tabId, fallbackUrl) {
    if (fallbackUrl) {
        return getElevatedAvailabilityForUrl(fallbackUrl);
    }

    const session = typeof tabId === 'number' ? debuggerSessions.get(tabId) : null;
    if (session?.tabUrl) {
        return getElevatedAvailabilityForUrl(session.tabUrl);
    }

    return {
        available: true,
        reason: ''
    };
}

function getElevatedAvailabilityForUrl(url) {
    if (!url) {
        return {
            available: true,
            reason: ''
        };
    }

    if (!isAttachableTabUrl(url)) {
        return {
            available: false,
            reason: 'Elevated capture is unavailable on this page and will resume on regular websites.'
        };
    }

    return {
        available: true,
        reason: ''
    };
}

function getOrigin(url) {
    try {
        return new URL(url).origin;
    } catch (error) {
        return '';
    }
}

function getFileNameFromUrl(url) {
    try {
        const parsedUrl = new URL(url);
        const pathname = parsedUrl.pathname;
        const segments = pathname.split('/');
        const lastSegment = segments[segments.length - 1];

        return lastSegment || `subtitle${getExtensionFromUrl(url) || '.vtt'}`;
    } catch (error) {
        return `subtitle${getExtensionFromUrl(url) || '.vtt'}`;
    }
}

/**
 * A file name for a subtitle whose URL names no subtitle file: the last path
 * segment, without another extension it may have (".json", ".php"), plus the
 * subtitle's own.
 */
function getContentFileName(url, extension) {
    let base = '';
    try {
        base = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
    } catch (error) {
        base = '';
    }
    base = base.replace(/\.[a-z0-9]{1,5}$/i, '').replace(/[\\/:*?"<>|]+/g, '_').trim();
    return `${base || 'subtitle'}${extension || ''}`;
}

function getExtensionForContentType(contentType) {
    switch (normalizeContentType(contentType)) {
        case 'text/vtt':
        case 'application/vtt':
            return '.vtt';
        case 'application/x-subrip':
        case 'text/srt':
            return '.srt';
        case 'application/ttml+xml':
            return '.ttml';
        default:
            return '';
    }
}

function readSubtitleContent(blobBytes) {
    try {
        return self.ST.prepareSubtitleText(base64ToUtf8(blobBytes));
    } catch (error) {
        return null;
    }
}

/**
 * A subtitle whose URL names no subtitle file takes its format and name from its
 * content. Formats the translator can't read become WebVTT here, so the popup, the
 * translator and the dock all see SRT or VTT. A URL with a subtitle extension keeps
 * the file exactly as the site sent it.
 */
function settleSubtitleContent(subtitle, prepared = null) {
    if (!subtitle?.blobBytes) {
        return;
    }
    if (!getExtensionFromUrl(subtitle.sourceUrl)) {
        const content = prepared || readSubtitleContent(subtitle.blobBytes);
        if (content) {
            if (content.converted) {
                subtitle.blobBytes = textToBase64(content.text);
                subtitle.convertedFrom = content.format;
            }
            subtitle.extension = content.extension;
            subtitle.fileName = getContentFileName(subtitle.sourceUrl, content.extension);
            subtitle.mimeType = guessMimeType(content.extension);
        }
    }
    markThumbnailTrack(subtitle);
}

// Names players give thumbnail-preview tracks. Used only until the content is read.
const THUMBNAIL_TRACK_NAME_PATTERN = /^(?:thumbnails?(?:[-_.][\w-]*)?|thumbs?(?:[-_.]?\d+)?|sprites?[\w.-]*|storyboards?[\w.-]*)\.vtt$/i;

function hasThumbnailTrackName(subtitle) {
    let urlName = '';
    try {
        urlName = decodeURIComponent(new URL(subtitle.sourceUrl).pathname.split('/').pop() || '');
    } catch (error) {
        urlName = '';
    }
    return [urlName, subtitle.fileName || ''].some((name) => THUMBNAIL_TRACK_NAME_PATTERN.test(name));
}

/**
 * Thumbnail-preview tracks (seek-bar images, no dialogue) are kept out of the
 * popup, the badge, the dock and temporary elevated capture. The content decides
 * once it is read; until then, the file name does.
 */
function markThumbnailTrack(subtitle) {
    if (subtitle.blobBytes) {
        let text = '';
        try {
            text = base64ToUtf8(subtitle.blobBytes);
        } catch (error) {
            text = '';
        }
        subtitle.thumbnailTrack = self.ST.isThumbnailTrackText(text);
    } else {
        subtitle.thumbnailTrack = hasThumbnailTrackName(subtitle);
    }
    return subtitle.thumbnailTrack;
}

function isListedSubtitle(subtitle) {
    return !subtitle.thumbnailTrack;
}

function getExtensionFromUrl(url) {
    try {
        const pathname = new URL(url).pathname.toLowerCase();
        const extension = subtitleExtensions.find((item) => pathname.endsWith(item));
        return extension || '';
    } catch (error) {
        return '';
    }
}

function hasSubtitleExtension(url) {
    return Boolean(getExtensionFromUrl(url));
}

function normalizeContentType(contentType) {
    return (contentType || '')
        .split(';', 1)[0]
        .trim()
        .toLowerCase();
}

function getHeaderValue(headers, name) {
    const targetName = (name || '').toLowerCase();
    const header = headers.find((item) => (item?.name || '').toLowerCase() === targetName);
    return normalizeContentType(header?.value || '');
}

function guessMimeType(extension) {
    switch ((extension || '').toLowerCase()) {
        case '.srt':
            return 'application/x-subrip';
        case '.ttml':
        case '.ttml2':
        case '.dfxp':
            return 'application/ttml+xml';
        case '.vtt':
            return 'text/vtt';
        default:
            return 'text/plain';
    }
}

function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x8000;
    let binary = '';

    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        const chunk = bytes.subarray(offset, offset + chunkSize);
        binary += String.fromCharCode(...chunk);
    }

    return btoa(binary);
}

function textToBase64(text) {
    const bytes = new TextEncoder().encode(text);
    return arrayBufferToBase64(bytes.buffer);
}

async function loadSettings() {
    const stored = await chrome.storage.local.get([CAPTURE_PREFS_KEY, ELEVATED_MODE_KEY, ELEVATED_DEFAULT_OFF_KEY]);
    originCaptureModes = stored[CAPTURE_PREFS_KEY] || {};
    if (stored[ELEVATED_DEFAULT_OFF_KEY]) {
        elevatedPermissionsEnabled = Boolean(stored[ELEVATED_MODE_KEY]);
    } else {
        // Elevated capture now steps in by itself, one tab at a time, so the
        // always-on switch starts off once, whatever it was before
        elevatedPermissionsEnabled = false;
        await chrome.storage.local.set({ [ELEVATED_MODE_KEY]: false, [ELEVATED_DEFAULT_OFF_KEY]: true });
    }
    await loadPersistedElevatedCaptureArms();
    await restoreTemporaryCapture();

    if (elevatedPermissionsEnabled) {
        const tabs = await chrome.tabs.query({});
        await Promise.all(
            tabs
                .filter((tab) => typeof tab.id === 'number' && isAttachableTabUrl(tab.url))
                .map((tab) => ensureDebuggerAttached(tab.id))
        );
    }
}

async function loadPersistedElevatedCaptureArms() {
    if (!chrome.storage.session) {
        return;
    }

    const stored = await chrome.storage.session.get(ELEVATED_CAPTURE_ARMS_KEY);
    const persistedArms = stored[ELEVATED_CAPTURE_ARMS_KEY] || {};

    Object.entries(persistedArms).forEach(([tabIdKey, persistedArm]) => {
        const tabId = Number(tabIdKey);
        if (!Number.isFinite(tabId) || !persistedArm) {
            return;
        }

        restoreElevatedCaptureArm(tabId, persistedArm);
    });
}

function restoreElevatedCaptureArm(tabId, persistedArm) {
    const expiresAt = Number(persistedArm.expiresAt) || Date.now();
    const timeoutMs = Math.max(0, expiresAt - Date.now());

    clearElevatedCaptureArm(tabId);
    elevatedCaptureArmedTabs.set(tabId, {
        tabId,
        origin: persistedArm.origin || '',
        selectedSubtitleIds: new Set(Array.from(persistedArm.selectedSubtitleIds || [])),
        selectedSourceUrls: new Set(Array.from(persistedArm.selectedSourceUrls || [])),
        matchedRequestId: persistedArm.matchedRequestId || '',
        matchedSubtitleId: persistedArm.matchedSubtitleId || '',
        matchedSourceUrl: persistedArm.matchedSourceUrl || '',
        expiresAt,
        timeoutId: setTimeout(() => {
            handleElevatedCaptureArmTimeout(tabId);
        }, timeoutMs)
    });
}

function persistElevatedCaptureArms() {
    if (!chrome.storage.session) {
        return;
    }

    const serializedArms = {};
    elevatedCaptureArmedTabs.forEach((armedState, tabId) => {
        serializedArms[tabId] = {
            origin: armedState.origin,
            selectedSubtitleIds: Array.from(armedState.selectedSubtitleIds),
            selectedSourceUrls: Array.from(armedState.selectedSourceUrls || []),
            matchedRequestId: armedState.matchedRequestId,
            matchedSubtitleId: armedState.matchedSubtitleId,
            matchedSourceUrl: armedState.matchedSourceUrl,
            expiresAt: armedState.expiresAt
        };
    });

    void chrome.storage.session.set({ [ELEVATED_CAPTURE_ARMS_KEY]: serializedArms });
}

function updateBadge() {
    const count = detectedSubtitles.filter(isListedSubtitle).length;
    chrome.action.setBadgeText({ text: count > 0 ? count.toString() : '' });
    const elevatedActive = elevatedPermissionsEnabled || tempElevatedTabs.size > 0;
    chrome.action.setBadgeBackgroundColor({ color: elevatedActive ? '#C2410C' : '#0A7DCC' });
}

// ---------------------------------------------------------------------------
// Translation pipeline (translator page <-> popup <-> video loader)
// ---------------------------------------------------------------------------

const TRANSLATIONS_KEY = 'translationsByTab';
const MAX_TRANSLATIONS_PER_TAB = 5;

let translationsByTab = {};

/** Same cold-start race as the widget settings — every accessor awaits this. */
const translationsReady = loadStoredTranslations();

async function loadStoredTranslations() {
    if (!chrome.storage.session) {
        return;
    }

    try {
        const stored = await chrome.storage.session.get(TRANSLATIONS_KEY);
        translationsByTab = stored[TRANSLATIONS_KEY] || {};
    } catch (error) {
        console.error('Could not load stored translations', error);
    }
}

function persistTranslations() {
    if (!chrome.storage.session) {
        return;
    }

    void chrome.storage.session.set({ [TRANSLATIONS_KEY]: translationsByTab });
}

async function clearTranslationsForTab(tabId) {
    await translationsReady;

    if (translationsByTab[tabId]) {
        delete translationsByTab[tabId];
        persistTranslations();
    }
}

async function openTranslator(request, sender) {
    const url = new URL(chrome.runtime.getURL('translator.html'));

    if (request.subtitleId) {
        url.searchParams.set('subtitleId', request.subtitleId);
    }
    const tabId = typeof request.tabId === 'number' ? request.tabId : sender?.tab?.id;
    if (typeof tabId === 'number') {
        url.searchParams.set('tabId', String(tabId));
    }
    // "AI subtitles" from the on-video button: transcribe the page's stream
    if (request.mediaSrc) {
        const referer = request.referer || sender?.url || '';
        const known = streamRequestHeadersByUrl.get(request.mediaSrc) || {};
        rememberHeadersForUrl(request.mediaSrc, {
            referer: known.referer || referer,
            origin: known.origin || getOrigin(known.referer || referer) || ''
        });
        url.searchParams.set('mediaSrc', request.mediaSrc);
        url.searchParams.set('referer', referer);
        // An embed iframe's own title is useless ("MegaPlay"); the tab's is the episode name
        const title = sender?.tab?.title || request.title;
        if (title) url.searchParams.set('title', title);
        url.searchParams.set('auto', '1');
    }

    await chrome.tabs.create({ url: url.href });
    return { success: true };
}

async function storeTranslation(request, sender) {
    await translationsReady;

    const tabId = typeof request.tabId === 'number' ? request.tabId : sender.tab?.id;

    if (typeof tabId !== 'number') {
        return { success: false, error: 'Missing tab id for translation.' };
    }

    if (!request.vttText) {
        return { success: false, error: 'Missing translated subtitle text.' };
    }

    // Where the source came from, so the dock offers "Load" only on that page
    const source = request.sourceSubtitleId
        ? detectedSubtitles.find((item) => item.id === request.sourceSubtitleId)
        : null;

    const translation = {
        id: `${tabId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
        tabId,
        fileName: request.fileName || 'translated.vtt',
        language: request.language || '',
        languageName: request.languageName || request.language || '',
        sourceFileName: request.sourceFileName || '',
        sourceUrl: request.sourceUrl || source?.sourceUrl || '',
        pageUrl: getPageUrl(request.pageUrl || source?.pageUrl || ''),
        vttText: request.vttText,
        srtText: request.srtText || '',
        createdAt: Date.now()
    };

    const list = translationsByTab[tabId] || [];
    list.unshift(translation);
    translationsByTab[tabId] = list.slice(0, MAX_TRANSLATIONS_PER_TAB);
    persistTranslations();

    return { success: true, translationId: translation.id };
}

async function deleteTranslation(request) {
    await translationsReady;

    for (const [tabId, list] of Object.entries(translationsByTab)) {
        const index = list.findIndex((item) => item.id === request.translationId);
        if (index >= 0) {
            list.splice(index, 1);
            if (!list.length) {
                delete translationsByTab[tabId];
            }
            persistTranslations();
            return { success: true };
        }
    }

    return { success: false, error: 'Translation was not found. It may have been cleared.' };
}

function findTranslation(translationId) {
    for (const list of Object.values(translationsByTab)) {
        const match = list.find((item) => item.id === translationId);
        if (match) {
            return match;
        }
    }

    return null;
}

async function getTranslationsResponse(request, sender) {
    await translationsReady;

    const tabId = typeof request.tabId === 'number' ? request.tabId : sender.tab?.id;
    const list = (typeof tabId === 'number' && translationsByTab[tabId]) || [];

    return {
        success: true,
        translations: list.map((item) => ({
            id: item.id,
            tabId: item.tabId,
            fileName: item.fileName,
            language: item.language,
            languageName: item.languageName,
            sourceFileName: item.sourceFileName,
            createdAt: item.createdAt
        }))
    };
}

async function getTranslationPayload(request) {
    await translationsReady;

    const translation = findTranslation(request.translationId);
    if (!translation) {
        return { success: false, error: 'Translation was not found. It may have been cleared.' };
    }

    return {
        success: true,
        translation: {
            id: translation.id,
            fileName: translation.fileName,
            language: translation.language,
            languageName: translation.languageName,
            vttText: translation.vttText,
            srtText: translation.srtText
        }
    };
}

async function applyTranslationToTab(request, sender) {
    await translationsReady;

    const tabId = typeof request.tabId === 'number' ? request.tabId : sender.tab?.id;

    if (typeof tabId !== 'number') {
        return { success: false, error: 'Missing tab id for loading the subtitle.' };
    }

    // Loading onto the page is an on-page feature: added sites only
    await siteSettingsReady;
    let tabUrl = '';
    try {
        tabUrl = (await chrome.tabs.get(tabId)).url || '';
    } catch (error) {
        return { success: false, error: 'The video tab is no longer open.' };
    }
    const site = getSiteKey(tabUrl);
    if (!isSiteAllowed(site)) {
        return {
            success: false,
            code: 'site_not_added',
            site,
            error: site
                ? `${site} isn't added. Open the extension popup, turn on "Use on ${site}", then load again.`
                : 'Subtitles can only be loaded onto a video on a website.'
        };
    }

    const list = translationsByTab[tabId] || [];
    const translation = request.translationId
        ? list.find((item) => item.id === request.translationId) || findTranslation(request.translationId)
        : list[0];

    if (!translation) {
        return { success: false, error: 'No stored translation for this tab.' };
    }

    const label = translation.languageName
        ? `${translation.languageName} (AI translated)`
        : 'AI translated subtitles';

    try {
        const response = await chrome.tabs.sendMessage(tabId, {
            action: 'applySubtitle',
            vttText: translation.vttText,
            label
        });

        if (response?.success) {
            return { success: true, applied: response.applied || 1 };
        }

        return { success: false, error: 'No video element was found on the page. Start the video first, then try again.' };
    } catch (error) {
        return { success: false, error: 'Could not reach the page. Reload the video tab and try again.' };
    }
}

// ---------------------------------------------------------------------------
// Site list. The on-page features (dock, quick-translate card, Anime4K, HDR,
// loading subtitles onto the video) run only on sites the user added. The list
// starts empty; a site with a video asks once and the answer is remembered,
// a "no" included. A site is the tab's top-level hostname without "www.", so a
// player iframe served from another domain follows the page that embeds it.
// Subtitle detection (webRequest, page interception) still runs on every page,
// so the popup can list, download and translate anywhere.
// ---------------------------------------------------------------------------

const SITE_ACCESS_KEY = 'siteAccess';
const SITE_ALLOWED = 'allowed';
const SITE_DECLINED = 'declined';
const SITE_ASK = 'ask';
const LOADER_POSITIONS_KEY = 'loaderWidgetPositions';
// Retired switches, folded into the site list on the first start that has one
const LEGACY_LOADER_ENABLED_KEY = 'loaderWidgetEnabled';
const LEGACY_LOADER_ORIGINS_KEY = 'loaderEnabledOrigins';
const LEGACY_ANIME4K_ORIGINS_KEY = 'anime4kEnabledOrigins';

let siteAccess = {};                  // site -> 'allowed' | 'declined'; absent = ask
let loaderWidgetPositions = {};       // origin -> { xPct, yPct } of the dock
const sitePromptClaims = new Map();   // tabId -> { url, frameId }: one frame per page asks

/**
 * The service worker is torn down when idle, so this state resets on every cold
 * start. Every reader and writer awaits this first: a request handled while the
 * load is still in flight would otherwise read the default (reporting "not
 * added" when it is) or write it back over the stored value.
 */
const siteSettingsReady = loadSiteSettings();

async function loadSiteSettings() {
    try {
        const stored = await chrome.storage.local.get([
            SITE_ACCESS_KEY,
            LOADER_POSITIONS_KEY,
            LEGACY_LOADER_ORIGINS_KEY,
            LEGACY_ANIME4K_ORIGINS_KEY
        ]);
        loaderWidgetPositions = stored[LOADER_POSITIONS_KEY] || {};
        if (stored[SITE_ACCESS_KEY]) {
            siteAccess = stored[SITE_ACCESS_KEY];
            return;
        }

        // Keep the sites the user had already turned the dock on for
        siteAccess = {};
        [stored[LEGACY_LOADER_ORIGINS_KEY], stored[LEGACY_ANIME4K_ORIGINS_KEY]].forEach((origins) => {
            Object.keys(origins || {}).forEach((origin) => {
                const site = getSiteKey(origin);
                if (site) {
                    siteAccess[site] = SITE_ALLOWED;
                }
            });
        });
        await chrome.storage.local.set({ [SITE_ACCESS_KEY]: siteAccess });
        await chrome.storage.local.remove([
            LEGACY_LOADER_ENABLED_KEY,
            LEGACY_LOADER_ORIGINS_KEY,
            LEGACY_ANIME4K_ORIGINS_KEY
        ]);
    } catch (error) {
        // Keep the defaults, but never leave the promise rejected:
        // every accessor awaits it.
        console.error('Could not load site settings', error);
    }
}

/** "www.example.com" and "example.com" are one site; only http(s) pages count. */
function getSiteKey(url) {
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return '';
        }
        return parsed.hostname.toLowerCase().replace(/^www\./, '');
    } catch (error) {
        return '';
    }
}

function getSiteState(site) {
    return (site && siteAccess[site]) || SITE_ASK;
}

function isSiteAllowed(site) {
    return Boolean(site) && siteAccess[site] === SITE_ALLOWED;
}

/**
 * A content script asks about its own tab. An extension page (the popup, or
 * the popup opened in a tab) names the site or URL it shows.
 */
function resolveRequestSite(request, sender) {
    const fromExtensionPage = !sender?.tab || (sender.url || '').startsWith('chrome-extension://');
    if (!fromExtensionPage) {
        return getSiteKey(sender.tab.url || '');
    }
    return request.site || getSiteKey(request.url || '');
}

function listAddedSites() {
    return Object.keys(siteAccess)
        .filter((site) => siteAccess[site] === SITE_ALLOWED)
        .sort();
}

function buildSiteAccessResponse(site, origin) {
    return {
        success: true,
        site,
        state: site ? getSiteState(site) : 'unavailable',
        allowed: isSiteAllowed(site),
        sites: listAddedSites(),
        position: (origin && loaderWidgetPositions[origin]) || null
    };
}

async function getSiteAccess(request, sender) {
    await siteSettingsReady;
    const site = resolveRequestSite(request, sender);
    const origin = getOrigin(sender?.tab?.url || request.url || '');
    return buildSiteAccessResponse(site, origin);
}

/** state: 'allowed', 'declined', or anything else to forget the answer. */
async function setSiteAccess(request, sender) {
    await siteSettingsReady;
    const site = resolveRequestSite(request, sender);
    if (!site) {
        return { success: false, error: 'Only websites can be added.' };
    }

    if (request.state === SITE_ALLOWED || request.state === SITE_DECLINED) {
        siteAccess[site] = request.state;
    } else {
        delete siteAccess[site];
    }

    await chrome.storage.local.set({ [SITE_ACCESS_KEY]: siteAccess });
    await broadcastSiteAccess(site);
    return buildSiteAccessResponse(site, getOrigin(sender?.tab?.url || request.url || ''));
}

/**
 * Asks once per page: the first frame with a video to ask wins, so a page with
 * several frames shows one prompt.
 */
async function claimSitePrompt(request, sender) {
    await siteSettingsReady;
    const tabId = sender?.tab?.id;
    const site = getSiteKey(sender?.tab?.url || '');
    if (typeof tabId !== 'number' || !site || getSiteState(site) !== SITE_ASK) {
        return { success: true, show: false };
    }

    const pageUrl = (sender.tab.url || '').split('#')[0];
    const claim = sitePromptClaims.get(tabId);
    if (claim && claim.url === pageUrl && claim.frameId !== sender.frameId) {
        return { success: true, show: false };
    }

    sitePromptClaims.set(tabId, { url: pageUrl, frameId: sender.frameId });
    return { success: true, show: true, site };
}

async function saveLoaderPosition(request, sender) {
    await siteSettingsReady;

    const origin = getOrigin(sender.tab?.url || '');
    if (!origin) {
        return { success: false, error: 'Could not resolve the site for this position.' };
    }

    const xPct = Number(request.xPct);
    const yPct = Number(request.yPct);
    if (!Number.isFinite(xPct) || !Number.isFinite(yPct)) {
        return { success: false, error: 'Invalid widget position.' };
    }

    loaderWidgetPositions[origin] = {
        xPct: Math.min(Math.max(xPct, 0), 1),
        yPct: Math.min(Math.max(yPct, 0), 1)
    };

    await chrome.storage.local.set({ [LOADER_POSITIONS_KEY]: loaderWidgetPositions });
    await broadcastSiteAccess(getSiteKey(sender.tab?.url || ''), sender.tab?.id);

    return { success: true };
}

/** Pushes the site's answer to its open tabs, each with its own origin's dock position. */
async function broadcastSiteAccess(onlySite, excludeTabId) {
    let tabs = [];
    try {
        tabs = await chrome.tabs.query({});
    } catch (error) {
        return;
    }

    await Promise.all(
        tabs
            .filter((tab) => typeof tab.id === 'number'
                && tab.id !== excludeTabId
                && isAttachableTabUrl(tab.url)
                && (!onlySite || getSiteKey(tab.url) === onlySite))
            .map((tab) => {
                const site = getSiteKey(tab.url || '');
                const origin = getOrigin(tab.url || '');
                return chrome.tabs.sendMessage(tab.id, {
                    action: 'siteAccessChanged',
                    state: getSiteState(site),
                    allowed: isSiteAllowed(site),
                    position: (origin && loaderWidgetPositions[origin]) || null
                }).catch(() => {});
            })
    );
}

// ---------------------------------------------------------------------------
// Anime4K settings. One config for every added site; `enabled` is the user's
// Anime4K switch, and it only takes effect on sites in the site list.
// ---------------------------------------------------------------------------

const ANIME4K_CONFIG_KEY = 'anime4kConfig';
const CORS_RULE_ID = 4001;

let anime4kConfig = {
    enabled: true,
    mode: 'balanced',
    strength: 1.0,
    scale: 'auto',
    fxaa: true,
    splitMode: false,
    splitPos: 0.5,
    fpsLimit: 60,
    hdr: false,
    hdrPeak: 2.5,
    hdrSaturation: 0.16,
    hdrGamut: 0.4
};

const anime4kSettingsReady = loadAnime4kSettings();

async function loadAnime4kSettings() {
    try {
        const stored = await chrome.storage.local.get(ANIME4K_CONFIG_KEY);
        if (stored[ANIME4K_CONFIG_KEY]) {
            anime4kConfig = Object.assign(anime4kConfig, stored[ANIME4K_CONFIG_KEY]);
        }
    } catch (error) {
        console.error('Could not load Anime4K settings', error);
    }
}

async function getAnime4kConfig(request, sender) {
    await Promise.all([anime4kSettingsReady, siteSettingsReady]);
    return {
        success: true,
        config: anime4kConfig,
        siteAllowed: isSiteAllowed(resolveRequestSite(request, sender))
    };
}

async function setAnime4kConfig(request) {
    await anime4kSettingsReady;
    if (request.config) {
        Object.assign(anime4kConfig, request.config);
        await chrome.storage.local.set({ [ANIME4K_CONFIG_KEY]: anime4kConfig });
    }
    await broadcastAnime4kConfig();
    return {
        success: true,
        config: anime4kConfig
    };
}

async function broadcastAnime4kConfig(excludeTabId) {
    let tabs = [];
    try {
        tabs = await chrome.tabs.query({});
    } catch (error) {
        return;
    }

    await Promise.all(
        tabs
            .filter((tab) => typeof tab.id === 'number'
                && tab.id !== excludeTabId
                && isAttachableTabUrl(tab.url))
            .map((tab) => chrome.tabs.sendMessage(tab.id, {
                action: 'anime4kConfigChanged',
                config: anime4kConfig
            }).catch(() => {}))
    );
}

async function openExclusivePlayer(request, sender) {
    const params = new URLSearchParams(request.query || '');
    const src = params.get('src');
    // Remember which page the stream came from so the player can present as that page
    if (src) {
        const known = streamRequestHeadersByUrl.get(src) || {};
        const referer = known.referer || request.referer || sender?.url || sender?.tab?.url || '';
        rememberHeadersForUrl(src, {
            referer,
            origin: known.origin || getOrigin(referer) || ''
        });
    }
    const query = request.query ? `?${request.query}` : '';
    const url = chrome.runtime.getURL(`exclusive-player.html${query}`);
    const tab = await chrome.tabs.create({ url });
    return { success: true, tabId: tab.id };
}

// -------------------------------------------------------------------
// Exclusive Player stream access (same approach as Stream Recorder):
// embed CDNs (megaplay, vidstream, ...) reject requests whose Referer/Origin
// isn't the embedding page, and a chrome-extension:// page sends neither.
// We record the headers the page sent for the playlist, then a session rule
// scoped to the player tab replays them on every request (playlist, keys,
// segments).
// -------------------------------------------------------------------
const STREAM_HEADER_CACHE_LIMIT = 100;
const EXCLUSIVE_RULE_ID_BASE = 5000;
const EXCLUSIVE_RULE_ID_MAX = 5999;
const streamRequestHeadersByUrl = new Map();
const exclusivePlayerRuleIds = new Map(); // tabId -> ruleId

function isVideoStreamUrl(url) {
    const cleanUrl = (url || '').split('?')[0].toLowerCase();
    return cleanUrl.includes('.m3u8') || cleanUrl.includes('.mpd')
        || videoStreamExtensionsList.some((ext) => ext !== '.ts' && cleanUrl.endsWith(ext));
}

function rememberHeadersForUrl(url, headers) {
    streamRequestHeadersByUrl.delete(url);
    streamRequestHeadersByUrl.set(url, headers);
    if (streamRequestHeadersByUrl.size > STREAM_HEADER_CACHE_LIMIT) {
        streamRequestHeadersByUrl.delete(streamRequestHeadersByUrl.keys().next().value);
    }
}

function rememberStreamRequestHeaders(details) {
    const headers = {};
    for (const h of details.requestHeaders || []) {
        const name = h.name.toLowerCase();
        if (name === 'referer' || name === 'origin') {
            headers[name] = h.value;
        }
    }
    if (!headers.referer && details.documentUrl) {
        headers.referer = details.documentUrl;
    }
    if (headers.referer || headers.origin) {
        rememberHeadersForUrl(details.url, headers);
    }
}

function allocateExclusiveRuleId(tabId) {
    if (exclusivePlayerRuleIds.has(tabId)) {
        return exclusivePlayerRuleIds.get(tabId);
    }
    const used = new Set(exclusivePlayerRuleIds.values());
    let id = EXCLUSIVE_RULE_ID_BASE;
    while (used.has(id) && id < EXCLUSIVE_RULE_ID_MAX) id++;
    exclusivePlayerRuleIds.set(tabId, id);
    return id;
}

async function prepareExclusivePlayback(request, sender) {
    const tabId = sender?.tab?.id;
    if (typeof tabId !== 'number' || !request.src || !chrome.declarativeNetRequest) {
        return { success: false };
    }
    await exclusiveRulesRestored;

    const known = streamRequestHeadersByUrl.get(request.src) || {};
    const referer = known.referer || request.referer || '';
    const origin = known.origin || getOrigin(referer) || '';
    if (!referer && !origin) {
        return { success: true, headers: null };
    }

    const requestHeaders = [];
    if (referer) requestHeaders.push({ header: 'referer', operation: 'set', value: referer });
    if (origin) requestHeaders.push({ header: 'origin', operation: 'set', value: origin });

    const ruleId = allocateExclusiveRuleId(tabId);
    try {
        await chrome.declarativeNetRequest.updateSessionRules({
            removeRuleIds: [ruleId],
            addRules: [{
                id: ruleId,
                priority: 2,
                action: {
                    type: 'modifyHeaders',
                    requestHeaders,
                    responseHeaders: [
                        { header: 'access-control-allow-origin', operation: 'set', value: '*' }
                    ]
                },
                condition: {
                    tabIds: [tabId],
                    resourceTypes: ['xmlhttprequest', 'media', 'other']
                }
            }]
        });
    } catch (error) {
        console.warn('Exclusive player header rule failed:', error);
        return { success: false, error: error.message };
    }

    return { success: true, headers: { referer, origin } };
}

async function removeExclusivePlayerRule(tabId) {
    await exclusiveRulesRestored;
    const ruleId = exclusivePlayerRuleIds.get(tabId);
    if (ruleId === undefined || !chrome.declarativeNetRequest) {
        return;
    }
    exclusivePlayerRuleIds.delete(tabId);
    try {
        await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] });
    } catch (error) {
        // Best-effort cleanup.
    }
}

// Session rules outlive service-worker restarts; rebuild the tab map from them
// (dropping rules for tabs that no longer exist). Also removes the old global
// dynamic rule that forced `Access-Control-Allow-Origin: *` on every site,
// which broke credentialed CORS requests across the web.
async function restoreExclusivePlayerRules() {
    if (!chrome.declarativeNetRequest) {
        return;
    }
    try {
        await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [CORS_RULE_ID] });

        const rules = await chrome.declarativeNetRequest.getSessionRules();
        const stale = [];
        for (const rule of rules) {
            if (rule.id < EXCLUSIVE_RULE_ID_BASE || rule.id > EXCLUSIVE_RULE_ID_MAX) continue;
            const tabId = rule.condition?.tabIds?.[0];
            const alive = typeof tabId === 'number' && await chrome.tabs.get(tabId).then(() => true, () => false);
            if (alive) {
                exclusivePlayerRuleIds.set(tabId, rule.id);
            } else {
                stale.push(rule.id);
            }
        }
        if (stale.length) {
            await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: stale });
        }
    } catch (error) {
        // Best-effort.
    }
}

const exclusiveRulesRestored = restoreExclusivePlayerRules();

function shouldHandleVideoStreamRequest(details) {
    if (!details?.url || details.statusCode !== 200 || details.tabId < 0) {
        return false;
    }

    const cleanUrl = details.url.split('?')[0].toLowerCase();
    if (cleanUrl.includes('.m3u8') || cleanUrl.includes('.mpd')) {
        return true;
    }
    return videoStreamExtensionsList.some((ext) => ext !== '.ts' && cleanUrl.endsWith(ext));
}

function guessVideoStreamFormat(url) {
    const cleanUrl = (url || '').split('?')[0].toLowerCase();
    if (cleanUrl.includes('.m3u8')) return 'HLS (.m3u8)';
    if (cleanUrl.includes('.mpd')) return 'DASH (.mpd)';
    if (cleanUrl.endsWith('.mp4')) return 'MP4';
    if (cleanUrl.endsWith('.webm')) return 'WebM';
    if (cleanUrl.endsWith('.mkv')) return 'MKV';
    return 'Stream';
}

function recordVideoStreamForTab(tabId, data) {
    if (typeof tabId !== 'number' || tabId < 0 || !data?.sourceUrl) {
        return;
    }

    const url = data.sourceUrl;
    if (url.startsWith('blob:') || url.startsWith('data:') || url.startsWith('chrome-extension:')) {
        return;
    }

    let streams = detectedVideoStreamsByTab.get(tabId);
    if (!streams) {
        streams = [];
        detectedVideoStreamsByTab.set(tabId, streams);
    }

    const existingIndex = streams.findIndex((s) => s.url === url);
    const streamRecord = {
        url,
        format: data.format || guessVideoStreamFormat(url),
        transport: data.transport || 'unknown',
        timestamp: Date.now()
    };

    if (existingIndex >= 0) {
        streams[existingIndex] = { ...streams[existingIndex], ...streamRecord };
    } else {
        streams.unshift(streamRecord);
        if (streams.length > 20) {
            streams.length = 20;
        }
    }
}

function handleRecordVideoStream(request, sender) {
    const tabId = typeof request.tabId === 'number' ? request.tabId : sender?.tab?.id;
    if (typeof tabId !== 'number') {
        return { success: false, error: 'Missing tab ID for video stream' };
    }

    recordVideoStreamForTab(tabId, {
        sourceUrl: request.sourceUrl,
        format: request.format,
        transport: request.transport
    });

    return { success: true };
}

function handleGetVideoStreams(request, sender) {
    const tabId = typeof request.tabId === 'number' ? request.tabId : sender?.tab?.id;
    if (typeof tabId !== 'number') {
        return { success: false, streams: [] };
    }

    const streams = detectedVideoStreamsByTab.get(tabId) || [];
    return {
        success: true,
        streams
    };
}


// ---------------------------------------------------------------------------
// Quick translate: the dock's "Translate" card. Translates the tab's captured
// subtitle with the translator page's saved settings and streams progress back
// over a port, so the page can draw a progress bar and load the result itself.
// ---------------------------------------------------------------------------

const QUICK_PORT_NAME = 'ss-quick-translate';
const QUICK_SETTINGS_KEYS = ['geminiApiKey', 'targetLanguage', 'geminiModel', 'batchSize'];
const QUICK_DEFAULT_LANGUAGE = 'persian';

async function getQuickSettings() {
    const stored = await chrome.storage.local.get(QUICK_SETTINGS_KEYS);
    const language = stored.targetLanguage && self.ST.LANGUAGE_NAMES[stored.targetLanguage]
        ? stored.targetLanguage
        : QUICK_DEFAULT_LANGUAGE;
    return {
        apiKey: (stored.geminiApiKey || '').trim(),
        language,
        languageName: self.ST.getLanguageName(language),
        model: stored.geminiModel || self.ST.DEFAULT_GEMINI_MODEL,
        batchSize: Number(stored.batchSize) || self.ST.DEFAULT_CONFIG.maxEntriesPerBatch
    };
}

function isTranslatableSubtitle(subtitle) {
    return isListedSubtitle(subtitle)
        && /\.(srt|vtt)\b/i.test(`${subtitle.extension || ''} ${subtitle.fileName || ''}`);
}

/**
 * The translation of this subtitle on this page, if there is one. "This page"
 * is the tab's URL when the subtitle was detected: the next episode is another
 * page even when its subtitle file has the same name. A signed subtitle URL
 * counts as the same file when only its query changed.
 */
function findPageTranslation(tabId, subtitle, language, pageUrl) {
    if (!pageUrl) {
        return null;
    }

    return (translationsByTab[tabId] || []).find((item) => {
        if (item.language !== language || item.pageUrl !== pageUrl) {
            return false;
        }
        if (item.sourceUrl) {
            return item.sourceUrl === subtitle.sourceUrl
                || getUrlPathKey(item.sourceUrl) === getUrlPathKey(subtitle.sourceUrl);
        }
        return item.sourceFileName === subtitle.fileName;
    }) || null;
}

/**
 * Text formats the parser understands, detected on the page the tab shows now;
 * the newest captured one wins, preferring one not yet translated on this page.
 */
function pickQuickSubtitle(tabId, language, pageUrl) {
    const candidates = detectedSubtitles
        .filter((subtitle) => subtitle.tabId === tabId
            && isTranslatableSubtitle(subtitle)
            && (!subtitle.pageUrl || subtitle.pageUrl === pageUrl))
        .sort((a, b) => b.timestamp - a.timestamp);
    const ready = candidates.filter((subtitle) => subtitle.blobBytes);
    const fresh = ready.find((subtitle) => !findPageTranslation(tabId, subtitle, language, pageUrl));
    if (fresh || ready[0]) {
        return fresh || ready[0];
    }
    // Not cached yet: fetch it now so it's ready on the next poll
    const pending = candidates.find((subtitle) => subtitle.status !== 'capture_failed');
    if (pending) {
        void attemptDirectFetch(pending.id);
    }
    return null;
}

function quickTranslationFileName(subtitle, language) {
    const base = (subtitle.fileName || 'subtitle').replace(/\.(srt|vtt)$/i, '');
    return `${base}.${language}.srt`;
}

async function getQuickTranslateState(request, sender) {
    const tabId = sender?.tab?.id;
    if (typeof tabId !== 'number') {
        return { success: false, error: 'No tab.' };
    }
    await translationsReady;

    const settings = await getQuickSettings();
    const pageUrl = getPageUrl(sender.tab.url);
    const temporaryCapture = getTemporaryCaptureState(tabId, sender.tab.url);
    const subtitle = pickQuickSubtitle(tabId, settings.language, pageUrl);
    if (!subtitle) {
        return { success: true, subtitle: null, languageName: settings.languageName, temporaryCapture };
    }

    const existing = findPageTranslation(tabId, subtitle, settings.language, pageUrl);
    // Beside "Translate": the newest translation in this tab, in case this
    // really is the same episode (a reload or another server)
    const last = existing ? null : (translationsByTab[tabId] || [])[0] || null;

    return {
        success: true,
        subtitle: { id: subtitle.id, fileName: subtitle.fileName },
        language: settings.language,
        languageName: settings.languageName,
        model: settings.model,
        hasKey: Boolean(settings.apiKey),
        existingTranslationId: existing ? existing.id : '',
        lastTranslation: last
            ? {
                id: last.id,
                languageName: last.languageName || last.language || '',
                sourceFileName: last.sourceFileName || last.fileName || ''
            }
            : null,
        temporaryCapture
    };
}

function base64ToUtf8(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return new TextDecoder('utf-8').decode(bytes);
}

chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== QUICK_PORT_NAME) {
        return;
    }

    const controller = new AbortController();
    const post = (message) => {
        try { port.postMessage(message); } catch (error) { /* page went away */ }
    };

    port.onDisconnect.addListener(() => controller.abort());
    port.onMessage.addListener((message) => {
        if (message?.type === 'start') {
            void runQuickTranslate(port, message, controller.signal, post);
        } else if (message?.type === 'cancel') {
            controller.abort();
        }
        // 'ping' messages only exist to keep this worker awake mid-translation
    });
});

async function runQuickTranslate(port, message, signal, post) {
    const tabId = port.sender?.tab?.id;
    try {
        const settings = await getQuickSettings();
        if (!settings.apiKey) {
            post({ type: 'error', code: 'no-key', message: 'Add your Gemini API key in AI Translate Studio first.' });
            return;
        }

        const subtitle = detectedSubtitles.find((item) => item.id === message.subtitleId);
        if (!subtitle?.blobBytes) {
            post({ type: 'error', message: 'The captured subtitle is no longer available. Replay the video to capture it again.' });
            return;
        }

        const parsed = self.ST.parseSubtitle(base64ToUtf8(subtitle.blobBytes).replace(/^\uFEFF/, ''));
        if (!parsed?.entries?.length) {
            post({ type: 'error', message: 'That subtitle file has no readable lines.' });
            return;
        }

        self.ST.setModel(settings.model);
        const batches = self.ST.createBatches(parsed.entries, settings.batchSize);
        post({ type: 'progress', completed: 0, total: batches.length, status: `Translating to ${settings.languageName}…` });

        const entries = await self.ST.translateAllBatches(
            settings.apiKey,
            batches,
            settings.language,
            (completed, total, entriesInBatch, statusText) => {
                post({ type: 'progress', completed, total, status: statusText || '' });
            },
            signal
        );

        const header = parsed.format === 'vtt' ? parsed.header : 'WEBVTT';
        const vttText = self.ST.generateVTT(entries, header);
        const srtText = self.ST.generateSRT(entries);
        const stored = typeof tabId === 'number'
            ? await storeTranslation({
                tabId,
                fileName: quickTranslationFileName(subtitle, settings.language),
                language: settings.language,
                languageName: settings.languageName,
                sourceFileName: subtitle.fileName,
                sourceSubtitleId: subtitle.id,
                sourceUrl: subtitle.sourceUrl,
                pageUrl: subtitle.pageUrl || port.sender?.tab?.url || '',
                vttText,
                srtText
            }, port.sender)
            : null;

        post({
            type: 'done',
            vttText,
            lines: entries.length,
            languageName: settings.languageName,
            translationId: stored?.translationId || ''
        });
    } catch (error) {
        const cancelled = signal.aborted || error?.message === 'Translation cancelled';
        post({ type: 'error', code: cancelled ? 'cancelled' : '', message: cancelled ? 'Translation cancelled.' : (error?.message || 'Translation failed.') });
    }
}
