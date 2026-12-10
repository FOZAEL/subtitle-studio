(function initSubtitleLoader() {
    'use strict';

    if (window.__subtitleStudioLoaderInstalled) {
        return;
    }
    window.__subtitleStudioLoaderInstalled = true;

    const HIDE_DELAY_MS = 3000;
    const VIDEO_POLL_MS = 2000;
    const DRAG_THRESHOLD_PX = 6;
    const EDGE_MARGIN_PX = 10;
    const TRACK_CLASS = 'subtitle-studio-track';
    const TRACK_LABEL_FALLBACK = 'Loaded subtitles';

    let host = null;
    let shadow = null;
    let stack = null;
    let pillGroup = null;
    let button = null;
    let buttonAnime4k = null;
    let buttonExclusive = null;
    let badgeAnime4k = null;
    let panel = null;
    let anime4kPanel = null;
    let toast = null;
    let fileInput = null;
    let fadeStyle = null;
    let dock = null;            // the one morphing shape: pills <-> panels
    let morph = null;
    let morphObserver = null;
    let panelMotionCleanup = [];
    let fontsRegistered = false;
    let pollTimer = null;
    let activityBound = false;
    let detectedStreams = [];
    let buttonAiSubs = null;
    let aiSubsCheckAt = 0;
    const AI_SUBS_CHECK_MS = 5000;

    // Quick translate card (captured subtitle -> Translate / Advanced)
    let quickCard = null;           // { root, fill, name, sub, primary, advanced }
    let quickInfo = null;           // last getQuickTranslateState response
    let quickPort = null;
    let quickPingTimer = null;
    let quickDoneTimer = null;
    let quickPhase = 'idle';        // idle | running | done | error
    const quickDismissed = new Set();
    const QUICK_PING_MS = 20000;
    let captureCountdownTimer = null; // temporary elevated capture: reload countdown
    let captureCountdownEnd = 0;
    const CAPTURE_COUNTDOWN_MS = 4000;
    const CAPTURE_ANNOUNCE_MS = 8000;
    let announcedSubtitleId = '';

    window.addEventListener('subtitle-studio-video-stream', (event) => {
        if (event?.detail?.sourceUrl) {
            addDetectedStream(event.detail.sourceUrl, event.detail.format, event.detail.transport);
        }
    });

    let hasVideo = false;
    // Everything on the page waits for the site to be added. 'ask' until the user
    // answers the one-time prompt; 'declined' stays quiet.
    let siteState = 'unavailable';  // allowed | declined | ask | unavailable (not loaded yet)
    let widgetEnabled = false;      // siteState === 'allowed'
    let savedPosition = null;       // { xPct, yPct } of the button center, per-site
    let sitePrompt = null;          // { host, hideTimer, cleanup } while the prompt shows
    let sitePromptPending = false;
    let sitePromptAsked = false;    // this frame asked already (shown, or another frame has it)
    const SITE_PROMPT_MIN_VIDEO_AREA = 200 * 112;
    const SITE_PROMPT_HIDE_MS = 6000;
    let panelOpen = false;
    let anime4kPanelOpen = false;
    let hideTimer = null;
    let toastTimer = null;
    let lastApplied = null;
    let dragState = null;
    let suppressNextClick = false;

    // Anime4K In-Page State
    let anime4kEnabled = false;
    let anime4kConfig = {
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
    let activeVideo = null;
    let activeAnime4kEngine = null;
    let overlayCanvas = null;
    let videoResizeObserver = null;
    let nativeControlsCleanup = null;
    let overlayResizeHandler = null;
    let cueOverlay = null;
    let cueOverlayCleanup = null;
    const NATIVE_CONTROLS_REVEAL_MS = 2500;
    let isCorsRestricted = false;
    let liveFps = 0;
    let liveRenderTime = 0;
    let hdrState = { status: 'off', text: '' };
    const HDR_STATUS_TEXT = {
        off: 'Brightens highlights beyond SDR white on HDR displays (needs Windows "Use HDR").',
        starting: 'Starting HDR output…',
        on: 'HDR active — highlights are brighter than SDR white.'
    };

    // -------------------------------------------------------------------
    // Messages from the extension (popup / background)
    // -------------------------------------------------------------------
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (!message) {
            return;
        }

        if (message.action === 'applySubtitle') {
            if (!widgetEnabled) {
                return;
            }
            const applied = applySubtitleText(message.vttText, message.label || TRACK_LABEL_FALLBACK);
            if (applied > 0) {
                showToast(`Subtitles loaded on ${applied === 1 ? 'the video' : `${applied} videos`}`);
                sendResponse({ success: true, applied });
            }
            return;
        }

        if (message.action === 'siteAccessChanged') {
            if (message.position) {
                savedPosition = message.position;
            }
            setSiteState(message.state);
            checkForVideos();
            sendResponse({ success: true });
            return;
        }

        if (message.action === 'temporaryCaptureChanged') {
            void refreshQuickCard();
            sendResponse({ success: true });
            return;
        }

        if (message.action === 'anime4kConfigChanged') {
            if (message.config) {
                Object.assign(anime4kConfig, message.config);
                refreshAnime4kEnabled();
            }
            updateBadge();
            if (activeAnime4kEngine) {
                activeAnime4kEngine.setConfig(anime4kConfig);
            }
            updateWidgetVisibility();
            if (anime4kPanelOpen) {
                renderAnime4kPanel();
            }
            sendResponse({ success: true });
            return;
        }
    });

    void (async function loadConfig() {
        let state = 'unavailable';
        try {
            const response = await chrome.runtime.sendMessage({ action: 'getSiteAccess' });
            if (response?.success) {
                state = response.state;
                savedPosition = response.position || null;
            }
        } catch (error) {
            // Background not reachable: stay off.
        }

        try {
            const a4kResp = await chrome.runtime.sendMessage({ action: 'getAnime4kConfig' });
            if (a4kResp?.success && a4kResp.config) {
                Object.assign(anime4kConfig, a4kResp.config);
            }
        } catch (error) {
            // Keep default Anime4K settings.
        }

        setSiteState(state);
        checkForVideos();
    })();

    function setSiteState(state) {
        const next = state || 'unavailable';
        if (next === 'ask' && siteState !== 'ask') {
            sitePromptAsked = false; // the answer was forgotten (reset): ask again
        }
        siteState = next;
        widgetEnabled = siteState === 'allowed';
        refreshAnime4kEnabled();
        updateWidgetVisibility();
    }

    /** Anime4K's own switch only counts on an added site. */
    function refreshAnime4kEnabled() {
        anime4kEnabled = widgetEnabled && Boolean(anime4kConfig.enabled);
        updateBadge();
        if (activeAnime4kEngine) {
            activeAnime4kEngine.setConfig(anime4kConfig);
        }
    }

    // -------------------------------------------------------------------
    // Video detection + button visibility
    // -------------------------------------------------------------------
    function checkForVideos() {
        const found = Boolean(document.querySelector('video'));
        if (found !== hasVideo) {
            hasVideo = found;
            updateWidgetVisibility();
        }

        if (hasVideo && anime4kEnabled) {
            syncAnime4kOverlay();
        }

        if (hasVideo && siteState === 'ask') {
            void maybeShowSitePrompt();
        }

        if (hasVideo && buttonAiSubs && Date.now() - aiSubsCheckAt > AI_SUBS_CHECK_MS) {
            aiSubsCheckAt = Date.now();
            void refreshAiSubsButton();
            void refreshQuickCard();
        }
    }

    /** The dock only shows on sites the user added from the popup. */
    function isWidgetActive() {
        return widgetEnabled;
    }

    function updateWidgetVisibility() {
        if (!widgetEnabled) {
            destroyUi();
            detachAnime4kFromPageVideo();
            if (siteState === 'ask' && !sitePromptAsked) {
                // Only watch for a video to ask about
                startAmbientWatchers();
            } else {
                stopAmbientWatchers();
                if (siteState !== 'ask') {
                    removeSitePrompt();
                }
            }
            return;
        }

        removeSitePrompt();
        startAmbientWatchers();

        if (!hasVideo) {
            hideButton();
            detachAnime4kFromPageVideo();
            return;
        }

        if (widgetEnabled) {
            ensureUi();
            applyPosition();
            showButton();
            scheduleHide();
        }
        syncAnime4kOverlay();
    }

    function startAmbientWatchers() {
        if (pollTimer === null) {
            pollTimer = setInterval(checkForVideos, VIDEO_POLL_MS);
        }

        if (!activityBound) {
            document.addEventListener('mousemove', onPageActivity, { passive: true });
            document.addEventListener('touchstart', onPageActivity, { passive: true });
            window.addEventListener('resize', onViewportResize);
            activityBound = true;
        }
    }

    function stopAmbientWatchers() {
        if (pollTimer !== null) {
            clearInterval(pollTimer);
            pollTimer = null;
        }

        if (activityBound) {
            document.removeEventListener('mousemove', onPageActivity);
            document.removeEventListener('touchstart', onPageActivity);
            window.removeEventListener('resize', onViewportResize);
            activityBound = false;
        }
    }

    if (document.readyState === 'complete' || document.readyState === 'interactive') {
        checkForVideos();
    } else {
        document.addEventListener('DOMContentLoaded', checkForVideos, { once: true });
    }

    function onPageActivity() {
        if (!hasVideo || !isWidgetActive()) {
            return;
        }

        showButton();
        scheduleHide();
    }

    function onViewportResize() {
        if (host) {
            applyPosition();
        }
    }

    function scheduleHide() {
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => {
            if (!panelOpen && !anime4kPanelOpen && !dragState && quickPhase !== 'running' && !isCaptureInProgress()) {
                hideButton();
            }
        }, HIDE_DELAY_MS);
    }

    function showButton() {
        if (host) {
            host.classList.remove('sub-studio-hidden');
        }
    }

    function hideButton() {
        if (host) {
            host.classList.add('sub-studio-hidden');
        }
    }

    // -------------------------------------------------------------------
    // Site prompt: a site that isn't in the list asks once, from the frame
    // that shows its video. The background stores the answer and tells every
    // frame of the tab.
    // -------------------------------------------------------------------
    function largestVideoArea() {
        let best = 0;
        document.querySelectorAll('video').forEach((video) => {
            const rect = video.getBoundingClientRect();
            best = Math.max(best, rect.width * rect.height);
        });
        return best;
    }

    async function maybeShowSitePrompt() {
        if (sitePrompt || sitePromptPending || sitePromptAsked || siteState !== 'ask') {
            return;
        }
        // Thumbnails and hidden ad players don't ask
        if (largestVideoArea() < SITE_PROMPT_MIN_VIDEO_AREA) {
            return;
        }

        sitePromptPending = true;
        let response = null;
        try {
            response = await chrome.runtime.sendMessage({ action: 'claimSitePrompt' });
        } catch (error) {
            response = null;
        }
        sitePromptPending = false;

        if (siteState !== 'ask') {
            return;
        }
        sitePromptAsked = true;
        stopAmbientWatchers();
        if (response?.show && response.site) {
            showSitePrompt(response.site);
        }
    }

    function showSitePrompt(site) {
        removeSitePrompt();
        registerFonts();

        const promptHost = document.createElement('div');
        promptHost.setAttribute('data-subtitle-studio-prompt', '');
        promptHost.style.cssText = 'position:fixed;bottom:18px;right:18px;z-index:2147483647;transition:opacity .35s ease, transform .35s ease;';
        const promptShadow = promptHost.attachShadow({ mode: 'closed' });
        promptShadow.innerHTML = `
            <style>
                :host { all: initial; }
                * { box-sizing: border-box; font-family: "SS Geist", "Geist", system-ui, -apple-system, "Segoe UI", sans-serif; -webkit-font-smoothing: antialiased; }
                .card {
                    width: 296px; padding: 12px 12px 10px; border-radius: 18px;
                    background: #0A0A0A; color: #FAFAFA;
                    box-shadow: 0 18px 40px -14px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 255, 255, 0.06);
                    animation: ss-in .32s cubic-bezier(.2, .9, .25, 1.05);
                }
                .row { display: flex; align-items: flex-start; gap: 10px; }
                .ico { width: 30px; height: 30px; border-radius: 9px; flex: none; display: grid; place-items: center; background: #1A1A1A; }
                .ico svg { width: 15px; height: 15px; fill: currentColor; }
                .meta { flex: 1; min-width: 0; }
                .label {
                    font: 600 9.5px "SS Geist Mono", "Geist Mono", ui-monospace, monospace;
                    text-transform: uppercase; letter-spacing: .08em; color: #8C8C8C;
                }
                .title { font-size: 13px; font-weight: 600; margin-top: 1px; overflow-wrap: anywhere; }
                .sub { font-size: 11.5px; color: #A3A3A3; margin-top: 3px; line-height: 1.4; }
                .actions { display: flex; gap: 6px; margin-top: 10px; }
                button {
                    flex: 1; height: 32px; border: 0; border-radius: 10px; cursor: pointer;
                    font-size: 12.5px; font-weight: 600; background: #1F1F1F; color: #FAFAFA;
                    transition: background-color .15s, transform .12s;
                }
                button:hover { background: #2A2A2A; }
                button:active { transform: scale(0.97); }
                button.primary { background: #FAFAFA; color: #0A0A0A; }
                button.primary:hover { background: #FFFFFF; }
                button:disabled { opacity: .5; cursor: default; }
                button:focus-visible { outline: 2px solid #FAFAFA; outline-offset: 2px; }
                @keyframes ss-in { from { opacity: 0; transform: translateY(6px) scale(.96); } to { opacity: 1; transform: none; } }
                @media (prefers-reduced-motion: reduce) { .card { animation: none; } }
            </style>
            <div class="card" role="dialog" aria-label="Subtitle Studio">
                <div class="row">
                    <span class="ico">${iconSubtitles()}</span>
                    <div class="meta">
                        <div class="label">Subtitle Studio</div>
                        <div class="title"></div>
                        <div class="sub">Adds the subtitle dock, Anime4K and HDR to this site's videos. Asked once: change it later in the extension popup.</div>
                    </div>
                </div>
                <div class="actions">
                    <button class="primary" type="button">Add site</button>
                    <button type="button">No thanks</button>
                </div>
            </div>`;
        promptShadow.querySelector('.title').textContent = `Use it on ${site}?`;

        const card = promptShadow.querySelector('.card');
        const [addBtn, noBtn] = promptShadow.querySelectorAll('button');
        const answer = async (state) => {
            addBtn.disabled = true;
            noBtn.disabled = true;
            try {
                const response = await chrome.runtime.sendMessage({ action: 'setSiteAccess', state });
                if (!response?.success) {
                    throw new Error(response?.error || 'Could not save the answer.');
                }
                // The broadcast does this too; don't wait for it
                setSiteState(response.state);
                checkForVideos();
            } catch (error) {
                addBtn.disabled = false;
                noBtn.disabled = false;
            }
        };
        card.addEventListener('click', (event) => event.stopPropagation());
        addBtn.addEventListener('click', () => void answer('allowed'));
        noBtn.addEventListener('click', () => void answer('declined'));
        if (window.MS) {
            [addBtn, noBtn].forEach((el) => window.MS.pressable(el, 0.97));
        }

        // Fades out like the dock when the mouse rests, back on movement
        const onActivity = () => revealSitePrompt();
        document.addEventListener('mousemove', onActivity, { passive: true });
        document.addEventListener('touchstart', onActivity, { passive: true });
        sitePrompt = {
            host: promptHost,
            hideTimer: null,
            cleanup: () => {
                document.removeEventListener('mousemove', onActivity);
                document.removeEventListener('touchstart', onActivity);
            }
        };

        hostParent().appendChild(promptHost);
        revealSitePrompt();
    }

    function revealSitePrompt() {
        if (!sitePrompt) {
            return;
        }
        const el = sitePrompt.host;
        el.style.opacity = '';
        el.style.transform = '';
        el.style.pointerEvents = '';
        clearTimeout(sitePrompt.hideTimer);
        sitePrompt.hideTimer = setTimeout(() => {
            el.style.opacity = '0';
            el.style.transform = 'translateY(8px)';
            el.style.pointerEvents = 'none';
        }, SITE_PROMPT_HIDE_MS);
    }

    function removeSitePrompt() {
        if (!sitePrompt) {
            return;
        }
        clearTimeout(sitePrompt.hideTimer);
        sitePrompt.cleanup();
        sitePrompt.host.remove();
        sitePrompt = null;
    }

    // -------------------------------------------------------------------
    // Positioning (per-site, draggable)
    // -------------------------------------------------------------------
    function clamp(value, min, max) {
        return Math.min(Math.max(value, min), max);
    }

    function applyPosition() {
        if (!host || !pillGroup) {
            return;
        }

        const rect = pillGroup.getBoundingClientRect();
        if (!rect.width) {
            return;
        }

        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const pos = savedPosition || { xPct: 1, yPct: 1 }; // default: bottom-right

        const cx = clamp(pos.xPct * vw, EDGE_MARGIN_PX + rect.width / 2, vw - EDGE_MARGIN_PX - rect.width / 2);
        const cy = clamp(pos.yPct * vh, EDGE_MARGIN_PX + rect.height / 2, vh - EDGE_MARGIN_PX - rect.height / 2);
        const left = cx - rect.width / 2;
        const top = cy - rect.height / 2;
        const onRight = cx > vw / 2;
        const onBottom = cy > vh / 2;

        host.style.left = onRight ? 'auto' : `${Math.round(left)}px`;
        host.style.right = onRight ? `${Math.round(vw - left - rect.width)}px` : 'auto';
        host.style.top = onBottom ? 'auto' : `${Math.round(top)}px`;
        host.style.bottom = onBottom ? `${Math.round(vh - top - rect.height)}px` : 'auto';

        stack.classList.toggle('flip-v', !onBottom);
        stack.classList.toggle('flip-h', !onRight);
    }

    function onDragStart(event) {
        if (event.button !== 0) {
            return;
        }

        dragState = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            moved: false,
            offsetX: 0,
            offsetY: 0,
            width: 0,
            height: 0
        };
        // No pointer capture here: while captured, Chrome retargets the resulting
        // `click` to pillGroup, so the buttons' own click handlers never fire.
        // Capture starts in onDragMove once the pointer passes the drag threshold.
    }

    function onDragMove(event) {
        if (!dragState || event.pointerId !== dragState.pointerId) {
            return;
        }

        const dx = event.clientX - dragState.startX;
        const dy = event.clientY - dragState.startY;

        if (!dragState.moved) {
            if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) {
                return;
            }

            dragState.moved = true;
            try {
                pillGroup.setPointerCapture(event.pointerId);
            } catch (error) {
                // Pointer capture is best-effort.
            }
            closeAllPanels();
            const rect = pillGroup.getBoundingClientRect();
            dragState.offsetX = dragState.startX - rect.left;
            dragState.offsetY = dragState.startY - rect.top;
            dragState.width = rect.width;
            dragState.height = rect.height;
            pillGroup.style.cursor = 'grabbing';
        }

        const left = clamp(
            event.clientX - dragState.offsetX,
            EDGE_MARGIN_PX,
            window.innerWidth - dragState.width - EDGE_MARGIN_PX
        );
        const top = clamp(
            event.clientY - dragState.offsetY,
            EDGE_MARGIN_PX,
            window.innerHeight - dragState.height - EDGE_MARGIN_PX
        );

        host.style.left = `${left}px`;
        host.style.top = `${top}px`;
        host.style.right = 'auto';
        host.style.bottom = 'auto';
    }

    function onDragEnd(event) {
        if (!dragState || event.pointerId !== dragState.pointerId) {
            return;
        }

        const wasDrag = dragState.moved;
        dragState = null;
        pillGroup.style.cursor = '';

        try {
            if (pillGroup.hasPointerCapture(event.pointerId)) {
                pillGroup.releasePointerCapture(event.pointerId);
            }
        } catch (error) {
            // Ignore release failures.
        }

        if (!wasDrag) {
            return;
        }

        suppressNextClick = true;

        const rect = pillGroup.getBoundingClientRect();
        savedPosition = {
            xPct: clamp((rect.left + rect.width / 2) / window.innerWidth, 0, 1),
            yPct: clamp((rect.top + rect.height / 2) / window.innerHeight, 0, 1)
        };

        applyPosition();
        scheduleHide();

        chrome.runtime.sendMessage({
            action: 'saveLoaderPosition',
            xPct: savedPosition.xPct,
            yPct: savedPosition.yPct
        }).catch(() => {});
    }

    // -------------------------------------------------------------------
    // UI (Isolated in a Shadow Root)
    // -------------------------------------------------------------------
    function destroyUi() {
        clearTimeout(hideTimer);
        clearTimeout(toastTimer);
        panelOpen = false;
        anime4kPanelOpen = false;
        dragState = null;
        stopQuickTranslate(false);
        syncCaptureCountdown(false);
        quickPhase = 'idle';
        quickCard = null;
        quickInfo = null;

        panelMotionCleanup.forEach((fn) => fn());
        panelMotionCleanup = [];
        if (morphObserver) {
            morphObserver.disconnect();
            morphObserver = null;
        }
        if (morph) {
            morph.destroy();
            morph = null;
        }
        dock = null;

        if (host) {
            host.remove();
            host = null;
            shadow = null;
            stack = null;
            pillGroup = null;
            button = null;
            buttonAnime4k = null;
            buttonExclusive = null;
            buttonAiSubs = null;
            badgeAnime4k = null;
            panel = null;
            anime4kPanel = null;
            toast = null;
            fileInput = null;
        }

        if (fadeStyle) {
            fadeStyle.remove();
            fadeStyle = null;
        }
    }

    // In fullscreen the browser only draws the fullscreen element's subtree, so a
    // widget attached to <body> vanishes. Move it into the fullscreen element and back.
    function fullscreenElement() {
        return document.fullscreenElement || document.webkitFullscreenElement || null;
    }

    function hostParent() {
        const fs = fullscreenElement();
        // A fullscreen <video>/<iframe> can't hold children: nothing can overlay it
        if (fs && fs instanceof HTMLElement && !(fs instanceof HTMLVideoElement) && !(fs instanceof HTMLIFrameElement)) {
            return fs;
        }
        return document.body || document.documentElement;
    }

    function onFullscreenChange() {
        if (sitePrompt && sitePrompt.host.parentNode !== hostParent()) {
            hostParent().appendChild(sitePrompt.host);
        }
        if (!host) return;
        const parent = hostParent();
        if (host.parentNode !== parent) {
            parent.appendChild(host);
        }
        applyPosition();
        if (hasVideo && isWidgetActive()) {
            showButton();
            scheduleHide();
        }
    }

    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onFullscreenChange);

    function registerFonts() {
        if (fontsRegistered || typeof FontFace === 'undefined') return;
        fontsRegistered = true;
        try {
            const faces = [
                new FontFace('SS Geist', `url(${chrome.runtime.getURL('fonts/Geist-Variable.woff2')})`, { weight: '100 900' }),
                new FontFace('SS Geist Mono', `url(${chrome.runtime.getURL('fonts/GeistMono-Variable.woff2')})`, { weight: '100 900' })
            ];
            faces.forEach((face) => {
                document.fonts.add(face);
                face.load().catch(() => {}); // page CSP may block it: the system font stack takes over
            });
        } catch (error) {
            // Fonts are cosmetic
        }
    }

    function ensureUi() {
        if (host) {
            return;
        }

        if (!fadeStyle) {
            fadeStyle = document.createElement('style');
            fadeStyle.textContent = '[data-subtitle-studio].sub-studio-hidden { opacity: 0; transform: translateY(8px); pointer-events: none; }';
            (document.head || document.documentElement).appendChild(fadeStyle);
        }

        host = document.createElement('div');
        host.setAttribute('data-subtitle-studio', '');
        host.classList.add('sub-studio-hidden');
        host.style.cssText = 'position:fixed;bottom:18px;right:18px;z-index:2147483647;transition:opacity .35s ease, transform .35s ease;';

        shadow = host.attachShadow({ mode: 'closed' });

        const style = document.createElement('style');
        style.textContent = `
            :host { all: initial; }
            * { box-sizing: border-box; font-family: "SS Geist", "Geist", system-ui, -apple-system, "Segoe UI", sans-serif; -webkit-font-smoothing: antialiased; }

            /* Mono Studio: pure black UI, white type, springs (lib/motion.js) */
            .stack { display: flex; flex-direction: column; align-items: flex-end; gap: 10px; }
            .stack.flip-v { flex-direction: column-reverse; }
            .stack.flip-h { align-items: flex-start; }

            .dock {
                position: relative; overflow: hidden;
                background: #0A0A0A; color: #FAFAFA;
                box-shadow: 0 18px 40px -14px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 255, 255, 0.06);
            }
            .layer { position: absolute; right: 0; bottom: 0; }
            .dock.static { border-radius: 22px; }
            .dock.static .layer { position: static; }
            .stack.flip-v .layer { bottom: auto; top: 0; }
            .stack.flip-h .layer { right: auto; left: 0; }

            .pill-group {
                display: inline-flex; align-items: center; gap: 2px;
                height: 44px; padding: 0 4px; white-space: nowrap;
                touch-action: none; user-select: none;
            }
            .pill {
                display: inline-flex; align-items: center; gap: 7px;
                height: 36px; padding: 0 12px;
                background: transparent; color: #FAFAFA;
                border: 0; border-radius: 18px;
                font-size: 13px; font-weight: 600; letter-spacing: -0.005em;
                cursor: pointer; transition: background-color .15s, transform .12s;
            }
            .pill:hover { background: rgba(255, 255, 255, 0.09); }
            .pill:active { transform: scale(0.96); }
            .pill:focus-visible { outline: 2px solid #FAFAFA; outline-offset: -2px; }
            .pill svg { width: 15px; height: 15px; fill: currentColor; flex: none; pointer-events: none; }
            .pill span { pointer-events: none; }
            .pill[hidden] { display: none; }
            .pill-ai { color: #FAFAFA; }

            .badge {
                font: 700 9.5px "SS Geist Mono", "Geist Mono", ui-monospace, monospace;
                padding: 2px 6px; border-radius: 999px;
                letter-spacing: .06em; text-transform: uppercase;
            }
            .badge-on { background: #FAFAFA; color: #0A0A0A; }
            .badge-off { background: #262626; color: #8C8C8C; }
            .badge-cors { background: #262626; color: #FBBF24; }

            .panel, .anime4k-panel {
                width: 300px; padding: 12px;
                max-height: min(560px, calc(100vh - 120px));
                overflow-y: auto; overscroll-behavior: contain;
                scrollbar-width: thin; scrollbar-color: #333 transparent;
                color: #FAFAFA;
            }

            .panel-title {
                font: 600 10.5px "SS Geist Mono", "Geist Mono", ui-monospace, monospace;
                text-transform: uppercase; letter-spacing: .08em;
                color: #8C8C8C; padding: 8px 8px 6px;
            }

            .panel-head-row {
                display: flex; align-items: center; justify-content: space-between;
                padding: 4px 6px 10px; margin-bottom: 8px;
                border-bottom: 1px solid #222;
            }
            .head-title { font-size: 15px; font-weight: 700; letter-spacing: -0.02em; color: #FAFAFA; }
            .head-sub { font: 500 11px "SS Geist Mono", "Geist Mono", ui-monospace, monospace; color: #8C8C8C; margin-top: 2px; }

            /* Toggle: the knob is added by MS.enhanceToggle (stretchy spring) */
            .switch { position: relative; display: inline-block; width: 40px; height: 24px; flex: none; }
            .switch input { opacity: 0; width: 0; height: 0; position: absolute; }
            .slider {
                position: absolute; cursor: pointer; inset: 0;
                background-color: #3A3A3A; border-radius: 999px;
            }
            .slider:before {
                position: absolute; content: ""; height: 18px; width: 18px;
                left: 3px; bottom: 3px; background-color: #FFF;
                border-radius: 50%; transition: transform .2s;
            }
            input:checked + .slider { background-color: #FAFAFA; }
            input:checked + .slider:before { transform: translateX(16px); background: #0A0A0A; }
            .ms-track { --on: 0; background: color-mix(in srgb, #FAFAFA calc(var(--on) * 100%), #3A3A3A) !important; }
            .ms-track::before { display: none !important; }
            .ms-knob {
                position: absolute; top: 12%; left: 0; height: 76%; border-radius: 999px;
                background: color-mix(in srgb, #0A0A0A calc(var(--on, 0) * 100%), #FFFFFF);
                box-shadow: 0 1px 3px rgba(0, 0, 0, .35); pointer-events: none;
            }

            .status-banner {
                padding: 8px 10px; border-radius: 10px; margin-bottom: 8px; font-size: 12px; font-weight: 500;
                background: #1A1A1A; color: #FAFAFA;
            }
            .status-banner.active { color: #4ADE80; }
            .status-banner.warn { color: #FBBF24; }

            .a4k-card { background: #1A1A1A; border-radius: 12px; padding: 8px 10px; margin-bottom: 8px; }
            .a4k-card .card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 3px; }
            .a4k-card .card-label {
                font: 600 10px "SS Geist Mono", "Geist Mono", ui-monospace, monospace;
                color: #8C8C8C; text-transform: uppercase; letter-spacing: .08em;
            }
            .a4k-card .card-name { font-size: 12px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
            .a4k-card .card-url {
                font: 11px "SS Geist Mono", "Geist Mono", ui-monospace, monospace; color: #A3A3A3;
                overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-bottom: 8px;
            }
            .a4k-card .card-tip { font-size: 11px; color: #FBBF24; margin-top: 4px; line-height: 1.35; }

            .preset-grid {
                display: grid; grid-template-columns: 1fr 1fr; gap: 4px;
                margin: 2px 0 10px; padding: 3px; background: #1A1A1A; border-radius: 12px;
            }
            .preset-btn {
                background: transparent; border: 0;
                color: #8C8C8C; border-radius: 9px; padding: 8px 6px;
                font-size: 12px; font-weight: 600; cursor: pointer; text-align: center;
                transition: background-color .18s, color .18s, transform .12s;
            }
            .preset-btn:hover { color: #FAFAFA; }
            .preset-btn:active { transform: scale(0.96); }
            .preset-btn.active { background: #FAFAFA; color: #0A0A0A; }

            .config-row { display: flex; align-items: center; justify-content: space-between; padding: 6px 8px; gap: 10px; }
            .row-label { font-size: 12.5px; color: #D4D4D4; font-weight: 500; white-space: nowrap; }
            .row-val { font: 600 11.5px "SS Geist Mono", "Geist Mono", ui-monospace, monospace; color: #8C8C8C; min-width: 36px; text-align: right; }

            .styled-range {
                flex: 1; height: 4px; appearance: none; -webkit-appearance: none;
                background: #3A3A3A; border-radius: 999px; outline: none;
            }
            .styled-range::-webkit-slider-thumb {
                -webkit-appearance: none; width: 14px; height: 14px; border-radius: 50%;
                background: #FAFAFA; box-shadow: 0 1px 4px rgba(0, 0, 0, .5);
            }

            .item {
                display: flex; align-items: center; gap: 10px; width: 100%;
                background: none; border: 0; color: #FAFAFA; text-align: left;
                font-size: 13px; font-weight: 500; padding: 9px 10px; border-radius: 10px; cursor: pointer;
                transition: background-color .15s, transform .12s;
            }
            .item:hover { background: #1A1A1A; }
            .item:active { transform: scale(0.98); }
            .item.highlight { background: #FAFAFA; color: #0A0A0A; }
            .item.highlight small { color: #525252; }
            .item.highlight:hover { background: #FFFFFF; }
            .item svg { width: 15px; height: 15px; fill: currentColor; flex: none; }
            .item .grow { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
            .item small { display: block; color: #8C8C8C; font-size: 11px; margin-top: 1px; }
            .item-del {
                flex: none; min-width: 24px; height: 24px; padding: 0 6px; border-radius: 8px;
                display: inline-flex; align-items: center; justify-content: center;
                color: #8C8C8C; font-size: 15px; line-height: 1; cursor: pointer;
                transition: background-color .15s, color .15s;
            }
            .item-del:hover, .item-del:focus-visible { background: #262626; color: #F87171; outline: none; }
            .item-del.armed { background: #F87171; color: #1A0505; font-size: 11.5px; font-weight: 700; }
            .divider { height: 1px; background: #222; margin: 6px 8px; }
            .empty { color: #8C8C8C; font-size: 12px; padding: 4px 10px 10px; }
            .hdr-status { font-size: 11px; line-height: 1.35; padding: 2px 8px 6px; }

            /* Quick translate card: captured subtitle -> Translate / Advanced */
            .qt {
                position: relative; overflow: hidden;
                width: 286px; padding: 12px 12px 10px; border-radius: 18px;
                background: #0A0A0A; color: #FAFAFA;
                box-shadow: 0 18px 40px -14px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 255, 255, 0.06);
                animation: ss-toast-in .32s cubic-bezier(.2, .9, .25, 1.05);
            }
            .qt[hidden] { display: none; }
            .qt-bar { position: absolute; left: 0; right: 0; top: 0; height: 3px; background: #1F1F1F; opacity: 0; transition: opacity .2s; }
            .qt.running .qt-bar, .qt.done .qt-bar { opacity: 1; }
            .qt-fill { height: 100%; width: 0%; background: #FAFAFA; transition: width .45s cubic-bezier(.2, .9, .3, 1.04); }
            .qt.done .qt-fill { background: #4ADE80; }
            .qt.running .qt-fill.indeterminate { width: 30% !important; animation: ss-qt-slide 1.1s ease-in-out infinite; }
            @keyframes ss-qt-slide { from { transform: translateX(-100%); } to { transform: translateX(340%); } }
            .qt-row { display: flex; align-items: flex-start; gap: 10px; }
            .qt-ico {
                width: 30px; height: 30px; border-radius: 9px; flex: none;
                display: grid; place-items: center; background: #1A1A1A;
            }
            .qt-ico svg { width: 15px; height: 15px; fill: currentColor; }
            .qt.done .qt-ico { color: #4ADE80; }
            .qt.error .qt-ico { color: #FBBF24; }
            .qt-meta { flex: 1; min-width: 0; }
            .qt-label {
                font: 600 9.5px "SS Geist Mono", "Geist Mono", ui-monospace, monospace;
                text-transform: uppercase; letter-spacing: .08em; color: #8C8C8C;
            }
            .qt-name { font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-top: 1px; }
            .qt-sub { font-size: 11.5px; color: #A3A3A3; margin-top: 2px; line-height: 1.35; }
            .qt.error .qt-sub { color: #FBBF24; }
            .qt-x {
                flex: none; width: 24px; height: 24px; margin: -3px -3px 0 0; border: 0; border-radius: 8px;
                background: transparent; color: #8C8C8C; font-size: 16px; line-height: 1; cursor: pointer;
            }
            .qt-x:hover { background: #1A1A1A; color: #FAFAFA; }
            .qt-actions { display: flex; gap: 6px; margin-top: 10px; }
            .qt-btn {
                flex: 1; height: 32px; border: 0; border-radius: 10px; cursor: pointer;
                font-size: 12.5px; font-weight: 600; background: #1F1F1F; color: #FAFAFA;
                display: inline-flex; align-items: center; justify-content: center; gap: 6px;
                transition: background-color .15s, transform .12s;
            }
            .qt-btn svg { width: 14px; height: 14px; fill: currentColor; }
            .qt-btn:hover { background: #2A2A2A; }
            .qt-btn:active { transform: scale(0.97); }
            .qt-btn.primary { background: #FAFAFA; color: #0A0A0A; }
            .qt-btn.primary:hover { background: #FFFFFF; }
            .qt-btn[hidden] { display: none; }
            .qt-btn:disabled { opacity: .6; cursor: default; }
            .qt-btn:focus-visible, .qt-x:focus-visible { outline: 2px solid #FAFAFA; outline-offset: 2px; }
            @media (prefers-reduced-motion: reduce) { .qt { animation: none; } .qt.running .qt-fill.indeterminate { animation: none; } }

            .toast {
                display: none;
                background: #FAFAFA; color: #0A0A0A;
                font-size: 12.5px; font-weight: 600;
                border-radius: 999px; padding: 9px 16px;
                box-shadow: 0 12px 28px -10px rgba(0, 0, 0, 0.5);
            }
            .toast.error { background: #FBBF24; color: #1A1203; }
            .toast.show { display: block; animation: ss-toast-in .32s cubic-bezier(.2, .9, .25, 1.05); }
            @keyframes ss-toast-in { from { opacity: 0; transform: translateY(6px) scale(.96); filter: blur(4px); } to { opacity: 1; transform: none; filter: none; } }
            @media (prefers-reduced-motion: reduce) { .toast.show { animation: none; } }
        `;

        stack = document.createElement('div');
        stack.className = 'stack';

        toast = document.createElement('div');
        toast.className = 'toast';

        dock = document.createElement('div');
        dock.className = 'dock';

        panel = document.createElement('div');
        panel.className = 'panel layer';

        anime4kPanel = document.createElement('div');
        anime4kPanel.className = 'anime4k-panel layer';

        pillGroup = document.createElement('div');
        pillGroup.className = 'pill-group layer';

        // Anime4K Button
        buttonAnime4k = document.createElement('button');
        buttonAnime4k.className = 'pill';
        buttonAnime4k.type = 'button';
        buttonAnime4k.title = 'Anime4K GPU Upscaler — click for configs, drag to move';
        buttonAnime4k.innerHTML = `${iconSparkles()}<span>Anime4K</span><span class="badge badge-off" id="a4k-badge">OFF</span>`;
        badgeAnime4k = buttonAnime4k.querySelector('#a4k-badge');

        buttonAnime4k.addEventListener('click', (event) => {
            event.stopPropagation();
            if (suppressNextClick) {
                suppressNextClick = false;
                return;
            }
            toggleAnime4kPanel();
        });

        // Subtitles Button
        button = document.createElement('button');
        button.className = 'pill';
        button.type = 'button';
        button.title = 'Subtitles — click for menu, drag to move';
        button.innerHTML = `${iconSubtitles()}<span>Subtitles</span>`;
        button.addEventListener('click', (event) => {
            event.stopPropagation();
            if (suppressNextClick) {
                suppressNextClick = false;
                return;
            }
            toggleSubtitlesPanel();
        });

        // Exclusive Player Button
        buttonExclusive = document.createElement('button');
        buttonExclusive.className = 'pill';
        buttonExclusive.type = 'button';
        buttonExclusive.title = 'Play in Exclusive Player (HLS stream & 4K WebGL)';
        buttonExclusive.innerHTML = `${iconPlay()}<span>Exclusive</span>`;
        buttonExclusive.addEventListener('click', (event) => {
            event.stopPropagation();
            if (suppressNextClick) {
                suppressNextClick = false;
                return;
            }
            launchExclusivePlayerWithBestStream();
        });

        // AI Subtitles button: only shown when the video has no subtitles
        buttonAiSubs = document.createElement('button');
        buttonAiSubs.className = 'pill pill-ai';
        buttonAiSubs.type = 'button';
        buttonAiSubs.hidden = true;
        buttonAiSubs.title = 'No subtitles on this video — generate them with ElevenLabs and translate with Gemini';
        buttonAiSubs.innerHTML = `${iconMic()}<span>AI Subtitles</span>`;
        buttonAiSubs.addEventListener('click', (event) => {
            event.stopPropagation();
            if (suppressNextClick) {
                suppressNextClick = false;
                return;
            }
            void startAiSubtitles();
        });

        // Dragging event listeners on pill group
        pillGroup.addEventListener('pointerdown', onDragStart);
        pillGroup.addEventListener('pointermove', onDragMove);
        pillGroup.addEventListener('pointerup', onDragEnd);
        pillGroup.addEventListener('pointercancel', onDragEnd);

        pillGroup.appendChild(buttonAnime4k);
        pillGroup.appendChild(buttonExclusive);
        pillGroup.appendChild(buttonAiSubs);
        pillGroup.appendChild(button);

        fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.accept = '.vtt,.srt';
        fileInput.style.display = 'none';
        fileInput.addEventListener('change', onFileChosen);

        dock.appendChild(panel);
        dock.appendChild(anime4kPanel);
        dock.appendChild(pillGroup);
        stack.appendChild(toast);
        stack.appendChild(buildQuickCard());
        stack.appendChild(dock);
        shadow.appendChild(style);
        shadow.appendChild(stack);
        shadow.appendChild(fileInput);

        // One shape, never cut: the pill row morphs into whichever panel is open
        registerFonts();
        try {
            if (!window.MS || typeof window.MS.Morph !== 'function') throw new Error('motion kit not loaded');
            morph = new window.MS.Morph(dock, { pill: pillGroup, subs: panel, a4k: anime4kPanel }, {
                radius: { pill: 22, subs: 22, a4k: 22 },
                initial: 'pill'
            });
            morphObserver = new ResizeObserver(() => morph && morph.refresh());
            [pillGroup, panel, anime4kPanel].forEach((el) => morphObserver.observe(el));
            requestAnimationFrame(() => morph && morph.refresh(true));
            // Watchdog: if the morph never gets a real size (rAF starved, layout
            // quirks, anything unexpected), fall back to the static layout rather
            // than leaving an invisible 0x0 widget.
            setTimeout(() => {
                if (morph && dock && dock.offsetWidth < 20) {
                    console.warn('[Subtitle Studio] dock morph did not size itself; using static layout');
                    useStaticDock();
                }
            }, 1500);
        } catch (error) {
            console.warn('[Subtitle Studio] motion unavailable, using static layout:', error);
            useStaticDock();
        }

        hostParent().appendChild(host);
        applyPosition();
        updateBadge();
        void refreshQuickCard();

        document.addEventListener('click', () => {
            closeAllPanels();
        });
    }

    function updateBadge() {
        if (!badgeAnime4k) return;
        if (isCorsRestricted) {
            badgeAnime4k.textContent = 'CORS';
            badgeAnime4k.className = 'badge badge-cors';
        } else if (anime4kEnabled) {
            badgeAnime4k.textContent = 'ON';
            badgeAnime4k.className = 'badge badge-on';
        } else {
            badgeAnime4k.textContent = 'OFF';
            badgeAnime4k.className = 'badge badge-off';
        }
    }

    function iconSparkles() {
        return '<svg viewBox="0 0 24 24"><path d="m19 9 1.25-2.75L23 5l-2.75-1.25L19 1l-1.25 2.75L15 5l2.75 1.25L19 9zm-7.5.5L9 4 6.5 9.5 1 12l5.5 2.5L9 20l2.5-5.5L17 12l-5.5-2.5zM19 15l-1.25 2.75L15 19l2.75 1.25L19 23l1.25-2.75L23 19l-2.75-1.25L19 15z"/></svg>';
    }

    function iconMic() {
        return '<svg viewBox="0 0 24 24"><path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2Z"/></svg>';
    }

    function iconSubtitles() {
        return '<svg viewBox="0 0 24 24"><path d="M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm2 9h2v2H6v-2Zm4 0h8v2h-8v-2ZM6 9h8v2H6V9Zm10 0h2v2h-2V9Z"/></svg>';
    }

    function iconUpload() {
        return '<svg viewBox="0 0 24 24"><path d="M12 3l5 5h-3v6h-4V8H7l5-5ZM5 19h14v2H5v-2Z"/></svg>';
    }

    function iconGlobe() {
        return '<svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm7.93 9h-3.02a15.7 15.7 0 0 0-1.2-5.03A8.03 8.03 0 0 1 19.93 11ZM12 4.06c.9 1.2 1.86 3.34 2.18 6.94H9.82c.32-3.6 1.28-5.74 2.18-6.94ZM8.29 5.97A15.7 15.7 0 0 0 7.09 11H4.07a8.03 8.03 0 0 1 4.22-5.03ZM4.07 13h3.02c.16 1.86.58 3.6 1.2 5.03A8.03 8.03 0 0 1 4.07 13ZM12 19.94c-.9-1.2-1.86-3.34-2.18-6.94h4.36c-.32 3.6-1.28 5.74-2.18 6.94Zm3.71-1.91a15.7 15.7 0 0 0 1.2-5.03h3.02a8.03 8.03 0 0 1-4.22 5.03Z"/></svg>';
    }

    function iconOff() {
        return '<svg viewBox="0 0 24 24"><path d="M12 5a7 7 0 0 1 7 7c0 1.3-.36 2.53-.98 3.58l1.46 1.46A8.96 8.96 0 0 0 21 12a9 9 0 0 0-13.04-8.04l1.5 1.5A6.97 6.97 0 0 1 12 5ZM3.7 3.7 2.3 5.1l2.03 2.03A8.96 8.96 0 0 0 3 12a9 9 0 0 0 13.87 7.57l2.03 2.03 1.4-1.4L3.7 3.7Z"/></svg>';
    }

    function iconPlay() {
        return '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>';
    }

    // -------------------------------------------------------------------
    // Panels Management
    // -------------------------------------------------------------------
    function closeAllPanels() {
        if (panelOpen) closeSubtitlesPanel();
        if (anime4kPanelOpen) closeAnime4kPanel();
    }

    function toggleSubtitlesPanel() {
        if (panelOpen) {
            closeSubtitlesPanel();
        } else {
            closeAnime4kPanel();
            openSubtitlesPanel();
        }
    }

    // Plain layout without springs: layers in normal flow, only the open one shown
    function useStaticDock() {
        if (morph) {
            morph.destroy();
            morph = null;
        }
        if (morphObserver) {
            morphObserver.disconnect();
            morphObserver = null;
        }
        if (!dock) return;
        dock.classList.add('static');
        dock.style.width = '';
        dock.style.height = '';
        dock.style.borderRadius = '22px';
        [pillGroup, panel, anime4kPanel].forEach((el) => {
            if (!el) return;
            el.style.opacity = '';
            el.style.filter = '';
            el.style.visibility = '';
            el.style.pointerEvents = '';
        });
        showLayer(anime4kPanelOpen ? 'a4k' : panelOpen ? 'subs' : 'pill');
        applyPosition();
    }

    function showLayer(name) {
        if (morph) {
            morph.show(name);
            return;
        }
        if (panel) panel.style.display = name === 'subs' ? 'block' : 'none';
        if (anime4kPanel) anime4kPanel.style.display = name === 'a4k' ? 'block' : 'none';
        if (pillGroup) pillGroup.style.display = name === 'pill' ? '' : 'none';
    }

    function openSubtitlesPanel() {
        panelOpen = true;
        renderQuickCard();
        panel.classList.add('open');
        showLayer('subs');
        showButton();
        clearTimeout(hideTimer);
        renderSubtitlesPanel();
    }

    function closeSubtitlesPanel() {
        if (!panel) return;
        panelOpen = false;
        panel.classList.remove('open');
        if (!anime4kPanelOpen) showLayer('pill');
        renderQuickCard();
        scheduleHide();
    }

    function toggleAnime4kPanel() {
        if (anime4kPanelOpen) {
            closeAnime4kPanel();
        } else {
            closeSubtitlesPanel();
            openAnime4kPanel();
        }
    }

    function openAnime4kPanel() {
        anime4kPanelOpen = true;
        renderQuickCard();
        anime4kPanel.classList.add('open');
        showLayer('a4k');
        showButton();
        clearTimeout(hideTimer);
        renderAnime4kPanel();
    }

    function closeAnime4kPanel() {
        if (!anime4kPanel) return;
        anime4kPanelOpen = false;
        anime4kPanel.classList.remove('open');
        if (!panelOpen) showLayer('pill');
        renderQuickCard();
        scheduleHide();
    }

    // -------------------------------------------------------------------
    // Anime4K Configuration Panel Rendering
    // -------------------------------------------------------------------
    function renderAnime4kPanel() {
        panelMotionCleanup.forEach((fn) => fn());
        panelMotionCleanup = [];
        renderAnime4kPanelContent();
        if (window.MS) {
            anime4kPanel.querySelectorAll('.switch input[type="checkbox"]').forEach((input) => {
                panelMotionCleanup.push(window.MS.enhanceToggle(input));
            });
        }
    }

    function renderAnime4kPanelContent() {
        anime4kPanel.innerHTML = '';

        // Head row with switch
        const headRow = document.createElement('div');
        headRow.className = 'panel-head-row';

        const headTitle = document.createElement('div');
        headTitle.innerHTML = '<div class="head-title">Anime4K Shader</div><div class="head-sub">Real-time GPU Upscaler</div>';

        const switchLabel = document.createElement('label');
        switchLabel.className = 'switch';
        const toggleInput = document.createElement('input');
        toggleInput.type = 'checkbox';
        toggleInput.checked = anime4kEnabled;
        toggleInput.addEventListener('change', () => {
            anime4kEnabled = toggleInput.checked;
            anime4kConfig.enabled = anime4kEnabled;
            chrome.runtime.sendMessage({
                action: 'setAnime4kConfig',
                config: { enabled: anime4kEnabled }
            }).catch(() => {});
            updateBadge();
            syncAnime4kOverlay();
            renderAnime4kPanel();
            showToast(anime4kEnabled ? 'Anime4K enabled' : 'Anime4K disabled');
        });

        const switchSlider = document.createElement('span');
        switchSlider.className = 'slider';
        switchLabel.appendChild(toggleInput);
        switchLabel.appendChild(switchSlider);

        headRow.appendChild(headTitle);
        headRow.appendChild(switchLabel);
        anime4kPanel.appendChild(headRow);

        // Status Banner
        if (isCorsRestricted) {
            const banner = document.createElement('div');
            banner.className = 'status-banner warn';
            banner.innerHTML = '<strong>⚠️ Protected Video</strong><div style="margin-top:2px;font-size:11px;">CORS security prevents reading video texture directly on this site.</div>';
            const corsBtn = document.createElement('button');
            corsBtn.type = 'button';
            corsBtn.className = 'preset-btn active';
            corsBtn.style.cssText = 'width: 100%; margin-top: 8px; display: flex; align-items: center; justify-content: center; gap: 6px; font-weight: 700;';
            corsBtn.innerHTML = `${iconPlay()} Play in Exclusive Player`;
            corsBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                closeAllPanels();
                launchExclusivePlayerWithBestStream();
            });
            banner.appendChild(corsBtn);
            anime4kPanel.appendChild(banner);
        } else if (anime4kEnabled) {
            const banner = document.createElement('div');
            banner.className = 'status-banner active';
            banner.id = 'a4k-status-banner';
            const fpsText = liveFps > 0 ? `${liveFps} FPS` : 'Running';
            const gpu = activeAnime4kEngine?.getGpuInfo();
            const gpuTag = gpu ? ` [${gpu.vendor}]` : '';
            banner.textContent = `● GPU Active${gpuTag} (${fpsText})`;
            anime4kPanel.appendChild(banner);
        }

        // Active GPU Card
        const gpuInfo = activeAnime4kEngine?.getGpuInfo() || (window.Anime4KEngine ? window.Anime4KEngine.getGpuInfo() : null);
        if (gpuInfo) {
            const gpuCard = document.createElement('div');
            gpuCard.className = 'a4k-card';
            const badgeClass = gpuInfo.isDedicated ? 'badge-on' : (gpuInfo.isIntel ? 'badge-cors' : 'badge-off');
            const badgeText = gpuInfo.isDedicated ? `${gpuInfo.vendor} · dedicated` : `${gpuInfo.vendor} · integrated`;

            gpuCard.innerHTML = `
                <div class="card-head">
                    <span class="card-label">GPU</span>
                    <span class="badge ${badgeClass}">${badgeText}</span>
                </div>
                <div class="card-name" title="${gpuInfo.raw || gpuInfo.name}">${gpuInfo.name}</div>
                ${gpuInfo.isIntel ? `
                <div class="card-tip">Using the Intel iGPU. To use NVIDIA: Windows Settings &gt; Display &gt; Graphics &gt; set your browser to "High performance".</div>` : ''}
            `;
            anime4kPanel.appendChild(gpuCard);
        }

        // Preset Grid
        const presetTitle = document.createElement('div');
        presetTitle.className = 'panel-title';
        presetTitle.textContent = 'Shader Preset';
        anime4kPanel.appendChild(presetTitle);

        const presetGrid = document.createElement('div');
        presetGrid.className = 'preset-grid';

        const presets = [
            { id: 'ultra', label: 'Ultra (HQ)' },
            { id: 'balanced', label: 'Balanced' },
            { id: 'fast', label: 'Fast' },
            { id: 'sharp', label: 'Line Sharp' }
        ];

        presets.forEach((p) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `preset-btn ${anime4kConfig.mode === p.id ? 'active' : ''}`;
            btn.textContent = p.label;
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                anime4kConfig.mode = p.id;
                if (activeAnime4kEngine) activeAnime4kEngine.setConfig(anime4kConfig);
                chrome.runtime.sendMessage({
                    action: 'setAnime4kConfig',
                    config: { mode: p.id }
                }).catch(() => {});
                renderAnime4kPanel();
            });
            presetGrid.appendChild(btn);
        });
        anime4kPanel.appendChild(presetGrid);

        // Strength Slider
        const strengthRow = document.createElement('div');
        strengthRow.className = 'config-row';
        const strengthLabel = document.createElement('span');
        strengthLabel.className = 'row-label';
        strengthLabel.textContent = 'Line Strength';
        const strengthVal = document.createElement('span');
        strengthVal.className = 'row-val';
        strengthVal.textContent = `${Number(anime4kConfig.strength).toFixed(1)}x`;

        const strengthRange = document.createElement('input');
        strengthRange.type = 'range';
        strengthRange.className = 'styled-range';
        strengthRange.min = '0.2';
        strengthRange.max = '2.0';
        strengthRange.step = '0.1';
        strengthRange.value = String(anime4kConfig.strength);
        strengthRange.addEventListener('input', () => {
            const val = Number(strengthRange.value);
            strengthVal.textContent = `${val.toFixed(1)}x`;
            anime4kConfig.strength = val;
            if (activeAnime4kEngine) activeAnime4kEngine.setConfig(anime4kConfig);
        });
        strengthRange.addEventListener('change', () => {
            chrome.runtime.sendMessage({
                action: 'setAnime4kConfig',
                config: { strength: anime4kConfig.strength }
            }).catch(() => {});
        });

        strengthRow.appendChild(strengthLabel);
        strengthRow.appendChild(strengthRange);
        strengthRow.appendChild(strengthVal);
        anime4kPanel.appendChild(strengthRow);

        // Split-Screen Comparison Switch
        const splitRow = document.createElement('div');
        splitRow.className = 'config-row';
        const splitLabel = document.createElement('span');
        splitLabel.className = 'row-label';
        splitLabel.textContent = 'Split Comparison';

        const splitSwitch = document.createElement('label');
        splitSwitch.className = 'switch';
        const splitInput = document.createElement('input');
        splitInput.type = 'checkbox';
        splitInput.checked = Boolean(anime4kConfig.splitMode);
        splitInput.addEventListener('change', () => {
            anime4kConfig.splitMode = splitInput.checked;
            if (activeAnime4kEngine) activeAnime4kEngine.setConfig(anime4kConfig);
            showToast(anime4kConfig.splitMode ? 'Split View active (Left: Raw, Right: 4K)' : 'Split View off');
        });
        const splitSlider = document.createElement('span');
        splitSlider.className = 'slider';
        splitSwitch.appendChild(splitInput);
        splitSwitch.appendChild(splitSlider);

        splitRow.appendChild(splitLabel);
        splitRow.appendChild(splitSwitch);
        anime4kPanel.appendChild(splitRow);

        renderHdrControls();

        anime4kPanel.appendChild(divider());

        // Detected Stream Card & Launch in Exclusive Player Action
        const streamCard = document.createElement('div');
        streamCard.className = 'a4k-card';
        streamCard.innerHTML = `
            <div class="card-head">
                <span class="card-label">Detected stream</span>
                <span class="badge badge-off" id="stream-card-badge">Scanning…</span>
            </div>
            <div id="stream-card-url" class="card-url">Detecting stream URL…</div>
        `;
        const btnExclusive = makeItem(iconPlay(), 'Play on Exclusive Player', 'Full GPU upscaling, files & stream support', () => {
            closeAllPanels();
            launchExclusivePlayerWithBestStream();
        });
        btnExclusive.classList.add('highlight');
        streamCard.appendChild(btnExclusive);
        anime4kPanel.appendChild(streamCard);

        void getBestVideoStream().then((stream) => {
            const badgeEl = streamCard.querySelector('#stream-card-badge');
            const urlEl = streamCard.querySelector('#stream-card-url');
            if (badgeEl && urlEl) {
                if (stream && stream.url) {
                    badgeEl.className = 'badge badge-on';
                    badgeEl.textContent = stream.format || 'STREAM';
                    urlEl.textContent = stream.url;
                    urlEl.title = stream.url;
                } else {
                    badgeEl.className = 'badge badge-off';
                    badgeEl.textContent = 'PAGE VIDEO';
                    urlEl.textContent = 'Native player active (click to launch)';
                }
            }
        });
    }

    function updateAnime4kStatsUI() {
        const banner = shadow ? shadow.getElementById('a4k-status-banner') : null;
        if (banner && anime4kEnabled && !isCorsRestricted) {
            const gpu = activeAnime4kEngine?.getGpuInfo();
            const gpuTag = gpu ? ` [${gpu.vendor}]` : '';
            banner.textContent = `● GPU Active${gpuTag} (${liveFps} FPS, ${liveRenderTime}ms)`;
        }
    }

    function guessStreamFormat(url) {
        const clean = (url || '').split('?')[0].toLowerCase();
        if (clean.includes('.m3u8')) return 'HLS (.m3u8)';
        if (clean.includes('.mpd')) return 'DASH (.mpd)';
        if (clean.endsWith('.mp4')) return 'MP4';
        if (clean.endsWith('.webm')) return 'WebM';
        if (clean.endsWith('.mkv')) return 'MKV';
        return 'Stream';
    }

    function addDetectedStream(url, format, transport) {
        if (!url || typeof url !== 'string' || url.startsWith('blob:') || url.startsWith('data:') || url.startsWith('chrome-extension:')) {
            return;
        }
        const existing = detectedStreams.find((s) => s.url === url);
        if (!existing) {
            detectedStreams.unshift({
                url,
                format: format || guessStreamFormat(url),
                transport: transport || 'detected',
                timestamp: Date.now()
            });
            if (detectedStreams.length > 20) {
                detectedStreams.length = 20;
            }
        }
    }

    function inspectPageForStreamUrls() {
        const videos = Array.from(document.querySelectorAll('video'));
        videos.forEach((v) => {
            const src = v.currentSrc || v.src;
            if (src && !src.startsWith('blob:') && !src.startsWith('data:')) {
                addDetectedStream(src, guessStreamFormat(src), 'dom-video');
            }
            v.querySelectorAll('source').forEach((s) => {
                if (s.src && !s.src.startsWith('blob:') && !s.src.startsWith('data:')) {
                    addDetectedStream(s.src, guessStreamFormat(s.src), 'dom-source');
                }
            });
            if (v.dataset) {
                for (const key of Object.keys(v.dataset)) {
                    const val = v.dataset[key];
                    if (typeof val === 'string' && (val.includes('.m3u8') || val.includes('.mpd') || val.includes('.mp4') || val.includes('.webm'))) {
                        addDetectedStream(val, guessStreamFormat(val), 'dom-dataset');
                    }
                }
            }
        });
    }

    async function getBestVideoStream() {
        inspectPageForStreamUrls();

        try {
            const resp = await chrome.runtime.sendMessage({ action: 'getVideoStreams' });
            if (resp?.success && Array.isArray(resp.streams)) {
                resp.streams.forEach((s) => addDetectedStream(s.url, s.format, s.transport));
            }
        } catch (e) {
            // Background may not be reachable
        }

        if (!detectedStreams.length) {
            const vid = activeVideo || document.querySelector('video');
            if (vid) {
                const current = vid.currentSrc || vid.src;
                if (current && !current.startsWith('blob:') && !current.startsWith('data:')) {
                    return { url: current, format: guessStreamFormat(current) };
                }
            }
            return null;
        }

        // Prefer the master playlist (all qualities) over a single-variant playlist
        const hlsStreams = detectedStreams.filter((s) => s.url.includes('.m3u8'));
        const hls = hlsStreams.find((s) => /master|playlist\.m3u8/i.test(s.url)) || hlsStreams[0];
        if (hls) return hls;

        const dash = detectedStreams.find((s) => s.url.includes('.mpd'));
        if (dash) return dash;

        const direct = detectedStreams.find((s) => /\.(mp4|webm|mkv|mov)(\?|$)/i.test(s.url));
        if (direct) return direct;

        return detectedStreams[0];
    }

    // -------------------------------------------------------------------
    // Quick translate card: shows the captured subtitle above the dock.
    // "Translate" runs it through Gemini with the AI Translate Studio's saved
    // settings (key, language, model) in the background and loads the result
    // here; "Advanced" opens the studio page with this subtitle.
    // -------------------------------------------------------------------
    function buildQuickCard() {
        const root = document.createElement('div');
        root.className = 'qt';
        root.hidden = true;
        root.innerHTML = `
            <div class="qt-bar"><div class="qt-fill"></div></div>
            <div class="qt-row">
                <span class="qt-ico">${iconSubtitles()}</span>
                <div class="qt-meta">
                    <div class="qt-label">Captured subtitle</div>
                    <div class="qt-name"></div>
                    <div class="qt-sub"></div>
                </div>
                <button class="qt-x" type="button" title="Hide" aria-label="Hide">×</button>
            </div>
            <div class="qt-actions">
                <button class="qt-btn primary" type="button"></button>
                <button class="qt-btn" type="button" hidden></button>
                <button class="qt-btn" type="button"></button>
            </div>`;
        const [primary, load, advanced] = root.querySelectorAll('.qt-btn');
        quickCard = {
            root,
            fill: root.querySelector('.qt-fill'),
            label: root.querySelector('.qt-label'),
            name: root.querySelector('.qt-name'),
            sub: root.querySelector('.qt-sub'),
            primary,
            load,
            advanced
        };

        // Keep clicks inside the card from closing panels / reaching the page
        root.addEventListener('click', (event) => event.stopPropagation());
        root.querySelector('.qt-x').addEventListener('click', () => {
            if (isCaptureMode()) {
                void dismissTemporaryCapture();
                return;
            }
            if (quickPhase === 'running') stopQuickTranslate(true);
            if (quickInfo?.subtitle) quickDismissed.add(quickInfo.subtitle.id);
            quickPhase = 'idle';
            renderQuickCard();
        });
        primary.addEventListener('click', () => {
            if (isCaptureMode()) {
                const phase = quickInfo.temporaryCapture.phase;
                if (phase === 'offer') {
                    void startTemporaryCapture();
                } else if (phase === 'failed') {
                    void dismissTemporaryCapture();
                }
                return;
            }
            if (quickPhase === 'running') {
                stopQuickTranslate(true);
            } else if (quickPhase === 'done') {
                if (quickInfo?.subtitle) quickDismissed.add(quickInfo.subtitle.id);
                quickPhase = 'idle';
                renderQuickCard();
            } else {
                void startQuickTranslate();
            }
        });
        load.addEventListener('click', () => void loadLastTranslation());
        advanced.addEventListener('click', () => {
            if (isCaptureMode()) {
                void dismissTemporaryCapture(); // "Cancel" while the reload is offered
                return;
            }
            openQuickAdvanced();
        });
        if (window.MS) {
            [primary, load, advanced].forEach((el) => window.MS.pressable(el, 0.97));
        }
        return root;
    }

    // -------------------------------------------------------------------
    // Temporary elevated capture, shown on the quick card when no subtitle on
    // this page could be read. The background offers it; the card counts down
    // and starts it unless cancelled; the page reloads once while the debugger
    // listens, and the card then asks to translate what was captured.
    // -------------------------------------------------------------------
    function isCaptureMode() {
        const phase = quickInfo?.temporaryCapture?.phase;
        return !quickInfo?.subtitle && (phase === 'offer' || phase === 'running' || phase === 'failed');
    }

    /** The countdown and the capture keep the dock on screen. */
    function isCaptureInProgress() {
        const phase = quickInfo?.temporaryCapture?.phase;
        return isCaptureMode() && (phase === 'offer' || phase === 'running');
    }

    function syncCaptureCountdown(active) {
        if (!active) {
            clearInterval(captureCountdownTimer);
            captureCountdownTimer = null;
            captureCountdownEnd = 0;
            return;
        }
        if (captureCountdownTimer) {
            return;
        }
        captureCountdownEnd = Date.now() + CAPTURE_COUNTDOWN_MS;
        captureCountdownTimer = setInterval(() => {
            if (!isCaptureMode() || quickInfo.temporaryCapture.phase !== 'offer') {
                syncCaptureCountdown(false);
                return;
            }
            if (Date.now() >= captureCountdownEnd) {
                syncCaptureCountdown(false);
                void startTemporaryCapture();
                return;
            }
            renderQuickCard();
        }, 250);
    }

    async function startTemporaryCapture() {
        syncCaptureCountdown(false);
        if (quickInfo?.temporaryCapture) {
            quickInfo.temporaryCapture.phase = 'running';
        }
        renderQuickCard();
        try {
            const response = await chrome.runtime.sendMessage({ action: 'startTemporaryCapture' });
            if (!response?.success && quickInfo?.temporaryCapture) {
                quickInfo.temporaryCapture = {
                    ...quickInfo.temporaryCapture,
                    phase: 'failed',
                    error: response?.error || 'Elevated capture could not start.'
                };
                renderQuickCard();
            }
        } catch (error) {
            // The page is reloading, or the extension went away
        }
    }

    async function dismissTemporaryCapture() {
        syncCaptureCountdown(false);
        if (quickInfo) {
            quickInfo.temporaryCapture = null;
        }
        renderQuickCard();
        scheduleHide();
        try {
            await chrome.runtime.sendMessage({ action: 'cancelTemporaryCapture' });
        } catch (error) {
            // Nothing to undo
        }
    }

    /** "Load" beside "Translate": the newest translation made in this tab. */
    async function loadLastTranslation() {
        const last = quickInfo?.lastTranslation;
        if (!last) return;
        await applyStoredTranslation(last.id);
        if (lastApplied) {
            finishQuick(`${last.languageName || 'Translated'} subtitles from ${last.sourceFileName || 'the last translation'} are on the video.`);
        }
    }

    function iconTune() {
        return '<svg viewBox="0 0 24 24"><path d="M3 17v2h6v-2H3ZM3 5v2h10V5H3Zm10 16v-2h8v-2h-8v-2h-2v6h2ZM7 9v2H3v2h4v2h2V9H7Zm14 4v-2H11v2h10Zm-6-4h2V7h4V5h-4V3h-2v6Z"/></svg>';
    }

    async function refreshQuickCard() {
        if (!quickCard || quickPhase === 'running' || quickPhase === 'done') return;
        try {
            const response = await chrome.runtime.sendMessage({ action: 'getQuickTranslateState' });
            if (response?.success) {
                const changed = response.subtitle?.id !== quickInfo?.subtitle?.id;
                quickInfo = response;
                if (changed && quickPhase === 'error') quickPhase = 'idle';
            }
        } catch (error) {
            // Background unreachable (extension reloaded): keep what we have
        }
        renderQuickCard();
    }

    function setQuickProgress(percent) {
        if (!quickCard) return;
        const indeterminate = percent == null;
        quickCard.fill.classList.toggle('indeterminate', indeterminate);
        quickCard.fill.style.width = indeterminate ? '' : `${Math.max(3, Math.min(100, percent))}%`;
    }

    function renderQuickCard() {
        if (!quickCard) return;
        const { root, label, name, sub, primary, load, advanced } = quickCard;
        const subtitle = quickInfo?.subtitle;
        const captureMode = isCaptureMode();
        const visible = (captureMode || Boolean(subtitle))
            && !panelOpen && !anime4kPanelOpen
            && (captureMode || quickPhase !== 'idle' || !quickDismissed.has(subtitle.id));

        if (root.hidden === visible) {
            root.hidden = !visible;
            requestAnimationFrame(applyPosition);
        }
        // The reload countdown only runs while the card shows it
        syncCaptureCountdown(visible && captureMode && quickInfo.temporaryCapture.phase === 'offer');
        if (!visible) return;

        if (captureMode) {
            if (isCaptureInProgress()) {
                showButton();
                clearTimeout(hideTimer);
            }
            renderCaptureCard();
            return;
        }

        // Elevated capture just read it: bring the dock up once to ask about translating
        if (quickInfo.temporaryCapture?.phase === 'done' && quickPhase === 'idle' && announcedSubtitleId !== subtitle.id) {
            announcedSubtitleId = subtitle.id;
            showButton();
            clearTimeout(hideTimer);
            hideTimer = setTimeout(scheduleHide, CAPTURE_ANNOUNCE_MS);
        }

        root.classList.toggle('running', quickPhase === 'running');
        root.classList.toggle('done', quickPhase === 'done');
        root.classList.toggle('error', quickPhase === 'error');
        name.textContent = subtitle.fileName || 'Subtitle';
        name.title = subtitle.fileName || '';
        primary.disabled = false;
        advanced.hidden = false;
        advanced.title = 'Open AI Translate Studio with this subtitle';
        advanced.innerHTML = `${iconTune()}<span>Advanced</span>`;

        // Loading the newest translation stays one click away while a new subtitle asks to be translated
        const last = quickPhase === 'idle' && !quickInfo.existingTranslationId ? quickInfo.lastTranslation : null;
        load.hidden = !last;
        if (last) {
            load.innerHTML = '<span>Load</span>';
            load.title = `Load the ${last.languageName || 'last'} translation of ${last.sourceFileName || 'the last subtitle'}`;
        }

        const lang = quickInfo.languageName || 'your language';
        if (quickPhase === 'idle') {
            label.textContent = 'Captured subtitle';
            sub.textContent = quickInfo.existingTranslationId
                ? `Already translated to ${lang} on this page`
                : `Translate to ${lang} · ${quickInfo.model || 'Gemini'}`;
            primary.innerHTML = `${iconGlobe()}<span>${quickInfo.existingTranslationId ? `Load ${escapeHtml(lang)}` : 'Translate'}</span>`;
        } else if (quickPhase === 'running') {
            label.textContent = `Translating to ${lang}`;
            primary.innerHTML = '<span>Cancel</span>';
        } else if (quickPhase === 'done') {
            label.textContent = 'Subtitles loaded';
            primary.innerHTML = '<span>Done</span>';
        } else {
            label.textContent = 'Translation stopped';
            primary.innerHTML = `${iconGlobe()}<span>Retry</span>`;
        }
    }

    function renderCaptureCard() {
        const { root, label, name, sub, primary, load, advanced } = quickCard;
        const capture = quickInfo.temporaryCapture;
        const phase = capture.phase;

        root.classList.toggle('running', phase === 'running');
        root.classList.remove('done');
        root.classList.toggle('error', phase === 'failed');
        name.textContent = capture.fileName || 'Subtitle';
        name.title = capture.fileName || '';
        load.hidden = true;
        primary.disabled = false;

        if (phase === 'offer') {
            const seconds = Math.max(1, Math.ceil((captureCountdownEnd - Date.now()) / 1000));
            label.textContent = 'Subtitle could not be read';
            sub.textContent = `Retrying with elevated capture: the page reloads once in ${seconds}s.`;
            primary.innerHTML = '<span>Reload now</span>';
            advanced.hidden = false;
            advanced.title = 'Leave the subtitle unread on this page';
            advanced.innerHTML = '<span>Cancel</span>';
        } else if (phase === 'running') {
            label.textContent = 'Elevated capture';
            sub.textContent = 'Reading the subtitle while the page reloads…';
            primary.innerHTML = '<span>Working…</span>';
            primary.disabled = true;
            advanced.hidden = true;
            setQuickProgress(null);
        } else {
            label.textContent = 'Capture failed';
            sub.textContent = capture.error || 'Elevated capture could not read the subtitle.';
            primary.innerHTML = '<span>Dismiss</span>';
            advanced.hidden = true;
        }
    }

    function escapeHtml(text) {
        return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function openQuickAdvanced() {
        chrome.runtime.sendMessage({
            action: 'openTranslator',
            subtitleId: quickInfo?.subtitle?.id || undefined
        }).catch(() => showToast('Could not reach the extension. Reload the page and try again.', true));
    }

    async function startQuickTranslate() {
        await refreshQuickCard();
        const subtitle = quickInfo?.subtitle;
        if (!subtitle || !quickCard) return;

        // Already translated with these settings: just load it
        if (quickInfo.existingTranslationId) {
            await applyStoredTranslation(quickInfo.existingTranslationId);
            if (lastApplied) {
                finishQuick(`${quickInfo.languageName} subtitles are on the video.`);
            }
            return;
        }

        if (!quickInfo.hasKey) {
            showToast('Add your Gemini API key in AI Translate Studio first.', true);
            openQuickAdvanced();
            return;
        }

        stopQuickTranslate(false);
        quickPhase = 'running';
        renderQuickCard();
        setQuickProgress(null);
        quickCard.sub.textContent = 'Starting…';
        showButton();
        clearTimeout(hideTimer);

        try {
            quickPort = chrome.runtime.connect({ name: 'ss-quick-translate' });
        } catch (error) {
            failQuick('Could not reach the extension. Reload the page and try again.');
            return;
        }
        quickPort.onMessage.addListener(onQuickMessage);
        quickPort.onDisconnect.addListener(() => {
            quickPort = null;
            clearInterval(quickPingTimer);
            if (quickPhase === 'running') {
                failQuick('The extension stopped responding. Press Retry.');
            }
        });
        quickPort.postMessage({ type: 'start', subtitleId: subtitle.id });
        // Each message wakes the service worker's idle timer during long batches
        quickPingTimer = setInterval(() => {
            try { quickPort?.postMessage({ type: 'ping' }); } catch (error) { /* closed */ }
        }, QUICK_PING_MS);
    }

    function onQuickMessage(message) {
        if (!quickCard || quickPhase !== 'running') return;
        if (message.type === 'progress') {
            const percent = message.total > 0 ? Math.round((message.completed / message.total) * 100) : 0;
            setQuickProgress(message.completed > 0 ? percent : null);
            const batches = message.total > 1 ? ` · batch ${Math.min(message.completed + 1, message.total)}/${message.total}` : '';
            quickCard.sub.textContent = message.completed >= message.total
                ? 'Finishing…'
                : message.completed === 0
                ? `Sending to Gemini${batches}…`
                : `${percent}%${batches}${message.status && /wait/i.test(message.status) ? ' · waiting for rate limit' : ''}`;
        } else if (message.type === 'done') {
            const label = `${message.languageName} (AI translated)`;
            const applied = applySubtitleText(message.vttText, label);
            stopQuickTranslate(false);
            if (applied > 0) {
                finishQuick(`${message.lines} lines in ${message.languageName} — loaded on the video.`);
            } else {
                failQuick('Translated, but no video was found here. Load it from the Subtitles menu.');
            }
        } else if (message.type === 'error') {
            stopQuickTranslate(false);
            if (message.code === 'no-key') {
                openQuickAdvanced();
            }
            failQuick(message.message || 'Translation failed.');
        }
    }

    function finishQuick(text) {
        quickPhase = 'done';
        renderQuickCard();
        setQuickProgress(100);
        if (quickCard) quickCard.sub.textContent = text;
        clearTimeout(quickDoneTimer);
        // Fold the card away once the subtitles are showing
        quickDoneTimer = setTimeout(() => {
            if (quickPhase !== 'done') return;
            if (quickInfo?.subtitle) quickDismissed.add(quickInfo.subtitle.id);
            quickPhase = 'idle';
            renderQuickCard();
            scheduleHide();
        }, 6000);
    }

    function failQuick(text) {
        quickPhase = 'error';
        renderQuickCard();
        setQuickProgress(0);
        if (quickCard) quickCard.sub.textContent = text;
        scheduleHide();
    }

    /** Closes the port; `cancel` tells the background to abort the translation. */
    function stopQuickTranslate(cancel) {
        clearInterval(quickPingTimer);
        clearTimeout(quickDoneTimer);
        if (quickPort) {
            const port = quickPort;
            quickPort = null;
            try {
                if (cancel) port.postMessage({ type: 'cancel' });
                port.disconnect();
            } catch (error) {
                // Already closed
            }
        }
        if (cancel && quickPhase === 'running') {
            failQuick('Cancelled.');
        }
    }

    // -------------------------------------------------------------------
    // AI Subtitles (ElevenLabs transcription -> Gemini translation)
    // -------------------------------------------------------------------
    async function videoHasSubtitles() {
        if (lastApplied || document.querySelector(`track.${TRACK_CLASS}`)) {
            return true;
        }
        const hasTrack = Array.from(document.querySelectorAll('video')).some((video) =>
            Array.from(video.textTracks || []).some((t) => t.kind === 'subtitles' || t.kind === 'captions'));
        if (hasTrack) {
            return true;
        }
        try {
            const response = await chrome.runtime.sendMessage({ action: 'getSubtitles', origin: location.origin });
            return Boolean(response?.subtitles?.length);
        } catch (error) {
            return true; // background unreachable: don't nag
        }
    }

    async function refreshAiSubsButton() {
        if (!buttonAiSubs) return;
        const show = !(await videoHasSubtitles());
        if (buttonAiSubs && buttonAiSubs.hidden === show) {
            buttonAiSubs.hidden = !show;
            applyPosition();
        }
    }

    async function startAiSubtitles() {
        const stream = await getBestVideoStream();
        if (!stream?.url || /^(blob|data):/.test(stream.url)) {
            showToast('Play the video for a few seconds so its stream is detected, then try again.', true);
            return;
        }
        if (/\.mpd(\?|$)/i.test(stream.url)) {
            showToast('This site streams DASH (.mpd), which AI subtitles do not support yet.', true);
            return;
        }

        showToast('Opening AI subtitles (ElevenLabs → Gemini)…');
        try {
            await chrome.runtime.sendMessage({
                action: 'openTranslator',
                mediaSrc: stream.url,
                referer: location.href,
                title: document.title || ''
            });
        } catch (error) {
            showToast('Could not reach the extension. Reload the page and try again.', true);
        }
    }

    async function launchExclusivePlayerWithBestStream() {
        const stream = await getBestVideoStream();
        const title = document.title || 'Video Stream';
        const query = new URLSearchParams();

        if (stream && stream.url) {
            query.set('src', stream.url);
            query.set('title', title);
            showToast(`Launching Exclusive Player (${stream.format || 'Stream'})…`);
        } else {
            query.set('title', title);
            showToast('Launching Exclusive Player (no direct stream URL found)');
        }

        // This frame (e.g. the embed iframe) is what requested the stream, so its URL
        // is the Referer the CDN expects; background prefers the captured headers.
        query.set('referer', location.href);

        chrome.runtime.sendMessage({
            action: 'openExclusivePlayer',
            query: query.toString(),
            referer: location.href
        });
    }

    // -------------------------------------------------------------------
    // In-Page Anime4K Overlay Attachment
    // -------------------------------------------------------------------
    function syncAnime4kOverlay() {
        if (!anime4kEnabled || !window.Anime4KEngine) {
            detachAnime4kFromPageVideo();
            return;
        }

        const videos = Array.from(document.querySelectorAll('video'));
        if (!videos.length) {
            detachAnime4kFromPageVideo();
            return;
        }

        // Target currently playing or largest video
        let targetVideo = videos.find(v => !v.paused && v.currentTime > 0) || videos[0];
        if (videos.length > 1) {
            targetVideo = videos.reduce((best, v) => {
                const bArea = (best.offsetWidth || 1) * (best.offsetHeight || 1);
                const vArea = (v.offsetWidth || 1) * (v.offsetHeight || 1);
                return vArea > bArea ? v : best;
            }, videos[0]);
        }

        if (activeVideo === targetVideo && activeAnime4kEngine) {
            activeAnime4kEngine.setConfig(anime4kConfig);
            return;
        }

        detachAnime4kFromPageVideo();
        activeVideo = targetVideo;

        overlayCanvas = document.createElement('canvas');
        overlayCanvas.className = 'anime4k-webgl-overlay';
        overlayCanvas.style.cssText = 'position:absolute;pointer-events:none;object-fit:contain;transition:opacity .2s ease;';

        // Stack the canvas directly above the <video> and below everything the player
        // draws on top of it (controls, captions, menus): insert it right after the video
        // and reuse the video's own z-index, so later siblings keep painting over us.
        // A fixed high z-index here hid the player's control bar.
        const videoZ = window.getComputedStyle(activeVideo).zIndex;
        overlayCanvas.style.zIndex = /^-?\d+$/.test(videoZ) ? videoZ : 'auto';

        const parent = activeVideo.parentElement || document.body;
        const computed = window.getComputedStyle(parent);
        if (computed.position === 'static') {
            parent.style.position = 'relative';
        }
        if (activeVideo.parentElement) {
            activeVideo.after(overlayCanvas);
        } else {
            parent.appendChild(overlayCanvas);
        }

        function syncBounds() {
            if (!activeVideo || !overlayCanvas) return;
            const vRect = activeVideo.getBoundingClientRect();
            const pRect = parent.getBoundingClientRect();
            overlayCanvas.style.left = `${Math.round(vRect.left - pRect.left)}px`;
            overlayCanvas.style.top = `${Math.round(vRect.top - pRect.top)}px`;
            overlayCanvas.style.width = `${Math.round(vRect.width)}px`;
            overlayCanvas.style.height = `${Math.round(vRect.height)}px`;
            overlayCanvas.style.borderRadius = window.getComputedStyle(activeVideo).borderRadius;
            if (cueOverlay) {
                cueOverlay.style.left = overlayCanvas.style.left;
                cueOverlay.style.top = overlayCanvas.style.top;
                cueOverlay.style.width = overlayCanvas.style.width;
                cueOverlay.style.height = overlayCanvas.style.height;
                cueOverlay.style.fontSize = `${Math.max(14, Math.round(vRect.height * 0.048))}px`;
            }
        }
        startCueOverlay(activeVideo);
        syncBounds();

        videoResizeObserver = new ResizeObserver(syncBounds);
        videoResizeObserver.observe(activeVideo);
        window.addEventListener('resize', syncBounds);
        overlayResizeHandler = syncBounds;
        bindNativeControlsReveal(activeVideo);

        try {
            activeAnime4kEngine = new window.Anime4KEngine(overlayCanvas, {
                ...anime4kConfig,
                enabled: anime4kEnabled,
                onCorsError: () => {
                    isCorsRestricted = true;
                    if (overlayCanvas) overlayCanvas.style.display = 'none';
                    stopCueOverlay();
                    updateBadge();
                    showToast('Video stream is CORS protected. Open in Exclusive Player for full Anime4K!', true);
                    if (anime4kPanelOpen) renderAnime4kPanel();
                },
                onHdrStatus: (status, text) => {
                    hdrState = { status, text };
                    if (status === 'unsupported' || status === 'error') {
                        // Keep the saved preference, but show why it isn't active
                        if (anime4kPanelOpen && text) showToast(`HDR unavailable: ${text}`, true);
                    }
                    updateHdrStatusUI();
                },
                onStatsUpdate: (stats) => {
                    liveFps = stats.fps;
                    liveRenderTime = stats.renderTimeMs;
                    if (anime4kPanelOpen) updateAnime4kStatsUI();
                }
            });
            activeAnime4kEngine.attachVideo(activeVideo);
            isCorsRestricted = false;
            updateBadge();
        } catch (e) {
            console.warn('Anime4K Engine attach error:', e);
            stopCueOverlay();
            isCorsRestricted = true;
            updateBadge();
        }
    }

    // Native text-track cues are painted inside the <video>, so the canvas covers them.
    // While the overlay is active, switch visible tracks to 'hidden' (cues still fire,
    // the browser just doesn't draw them) and render the cues in a layer above the canvas.
    function startCueOverlay(video) {
        stopCueOverlay();
        if (!video.textTracks || !overlayCanvas) return;

        cueOverlay = document.createElement('div');
        cueOverlay.className = 'anime4k-cue-overlay';
        cueOverlay.style.cssText = [
            'position:absolute', 'pointer-events:none', 'display:flex', 'flex-direction:column',
            'justify-content:flex-end', 'align-items:center', 'box-sizing:border-box',
            'padding:0 5% 5.5%', 'text-align:center', 'line-height:1.3',
            'font-family:SS Geist,Arial,Helvetica,sans-serif', 'font-weight:600'
        ].join(';');
        cueOverlay.style.zIndex = overlayCanvas.style.zIndex;
        overlayCanvas.after(cueOverlay);

        const tracks = video.textTracks;
        const managed = new Set(); // tracks we switched from 'showing' to 'hidden'

        const render = () => {
            if (!cueOverlay) return;
            const lines = [];
            managed.forEach((track) => {
                if (track.mode !== 'hidden' || !track.activeCues) return;
                for (let i = 0; i < track.activeCues.length; i++) {
                    const text = track.activeCues[i].text || '';
                    lines.push(text.replace(/<[^>]+>/g, '').trim());
                }
            });
            cueOverlay.replaceChildren(...lines.filter(Boolean).map((text) => {
                const line = document.createElement('div');
                line.style.cssText = 'white-space:pre-line;color:#fff;background:rgba(0,0,0,.45);'
                    + 'padding:.08em .4em;margin-top:.15em;border-radius:.2em;'
                    + 'text-shadow:0 0 .12em #000,0 0 .12em #000,0 .05em .1em #000;';
                line.textContent = text;
                return line;
            }));
        };

        const claimTracks = () => {
            for (let i = 0; i < tracks.length; i++) {
                const track = tracks[i];
                if (track.mode === 'showing') {
                    track.mode = 'hidden';
                    if (!managed.has(track)) {
                        managed.add(track);
                        track.addEventListener('cuechange', render);
                    }
                } else if (track.mode === 'disabled' && managed.has(track)) {
                    // Turned off by the user / player / attachTrack
                    managed.delete(track);
                    track.removeEventListener('cuechange', render);
                }
            }
            render();
        };

        tracks.addEventListener('change', claimTracks);
        tracks.addEventListener('addtrack', claimTracks);
        // 'change' isn't fired for every mode change in all browsers; poll lightly too
        const pollTimer = setInterval(claimTracks, 1000);
        claimTracks();

        cueOverlayCleanup = () => {
            clearInterval(pollTimer);
            tracks.removeEventListener('change', claimTracks);
            tracks.removeEventListener('addtrack', claimTracks);
            managed.forEach((track) => {
                track.removeEventListener('cuechange', render);
                if (track.mode === 'hidden') track.mode = 'showing';
            });
            managed.clear();
        };
    }

    function stopCueOverlay() {
        if (cueOverlayCleanup) {
            cueOverlayCleanup();
            cueOverlayCleanup = null;
        }
        if (cueOverlay) {
            cueOverlay.remove();
            cueOverlay = null;
        }
    }

    // Native <video controls> are painted inside the video element, so any overlay hides
    // them. Fade the canvas out while the pointer is over the video or it is paused,
    // mirroring how the browser shows/hides its own controls.
    function bindNativeControlsReveal(video) {
        unbindNativeControlsReveal();
        let hideTimer = null;

        const update = (revealNow) => {
            if (!overlayCanvas) return;
            if (!video.controls) {
                overlayCanvas.style.opacity = '';
                return;
            }
            clearTimeout(hideTimer);
            if (video.paused || revealNow) {
                overlayCanvas.style.opacity = '0';
                if (!video.paused) {
                    hideTimer = setTimeout(() => update(false), NATIVE_CONTROLS_REVEAL_MS);
                }
            } else {
                overlayCanvas.style.opacity = '';
            }
        };

        const onPointer = (event) => {
            if (!video.controls) return;
            const r = video.getBoundingClientRect();
            if (event.clientX >= r.left && event.clientX <= r.right &&
                event.clientY >= r.top && event.clientY <= r.bottom) {
                update(true);
            }
        };
        const onState = () => update(false);

        document.addEventListener('pointermove', onPointer, { passive: true });
        document.addEventListener('pointerdown', onPointer, { passive: true });
        video.addEventListener('play', onState);
        video.addEventListener('pause', onState);
        update(false);

        nativeControlsCleanup = () => {
            clearTimeout(hideTimer);
            document.removeEventListener('pointermove', onPointer);
            document.removeEventListener('pointerdown', onPointer);
            video.removeEventListener('play', onState);
            video.removeEventListener('pause', onState);
        };
    }

    function unbindNativeControlsReveal() {
        if (nativeControlsCleanup) {
            nativeControlsCleanup();
            nativeControlsCleanup = null;
        }
    }

    function detachAnime4kFromPageVideo() {
        unbindNativeControlsReveal();
        stopCueOverlay();
        if (activeAnime4kEngine) {
            activeAnime4kEngine.destroy();
            activeAnime4kEngine = null;
        }
        if (overlayCanvas) {
            overlayCanvas.remove();
            overlayCanvas = null;
        }
        if (videoResizeObserver) {
            videoResizeObserver.disconnect();
            videoResizeObserver = null;
        }
        if (overlayResizeHandler) {
            window.removeEventListener('resize', overlayResizeHandler);
            overlayResizeHandler = null;
        }
        activeVideo = null;
        isCorsRestricted = false;
        updateBadge();
    }

    // -------------------------------------------------------------------
    // Subtitles Panel Rendering
    // -------------------------------------------------------------------
    async function renderSubtitlesPanel() {
        panel.innerHTML = '';

        const title = document.createElement('div');
        title.className = 'panel-title';
        title.textContent = 'Subtitle Studio';
        panel.appendChild(title);

        panel.appendChild(makeItem(iconUpload(), 'Load subtitle file…', '.srt or .vtt from this device', () => {
            fileInput.click();
            closeSubtitlesPanel();
        }));

        const aiItem = makeItem(iconMic(), 'Generate AI subtitles', 'Transcribe with ElevenLabs, translate with Gemini', () => {
            closeSubtitlesPanel();
            void startAiSubtitles();
        });
        if (buttonAiSubs && !buttonAiSubs.hidden) {
            aiItem.classList.add('highlight');
        }
        panel.appendChild(aiItem);

        let translations = [];
        try {
            const response = await chrome.runtime.sendMessage({ action: 'getTranslations' });
            translations = response?.translations || [];
        } catch (error) {
            translations = [];
        }

        panel.appendChild(divider());

        const transTitle = document.createElement('div');
        transTitle.className = 'panel-title';
        transTitle.textContent = 'AI translations';
        panel.appendChild(transTitle);

        if (!translations.length) {
            const empty = document.createElement('div');
            empty.className = 'empty';
            empty.textContent = 'No translations yet. Use the extension icon to download & translate a subtitle.';
            panel.appendChild(empty);
        } else {
            translations.forEach((item) => {
                const label = item.languageName || item.language || 'Translated';
                const row = makeItem(iconGlobe(), label, item.fileName, async () => {
                    closeSubtitlesPanel();
                    await applyStoredTranslation(item.id);
                });
                const del = document.createElement('span');
                del.className = 'item-del';
                del.setAttribute('role', 'button');
                del.tabIndex = 0;
                del.title = 'Delete this translation';
                del.setAttribute('aria-label', `Delete ${label} translation`);
                del.textContent = '×';
                const onDelete = async (event) => {
                    event.stopPropagation();
                    event.preventDefault();
                    // First press arms, second press deletes
                    if (!del.classList.contains('armed')) {
                        del.classList.add('armed');
                        del.textContent = 'Delete?';
                        setTimeout(() => {
                            del.classList.remove('armed');
                            del.textContent = '×';
                        }, 3000);
                        return;
                    }
                    try {
                        const response = await chrome.runtime.sendMessage({ action: 'deleteTranslation', translationId: item.id });
                        if (!response?.success) throw new Error(response?.error);
                        showToast(`Deleted ${label} translation`);
                        quickInfo = null;
                        void refreshQuickCard();
                        void renderSubtitlesPanel();
                    } catch (error) {
                        showToast('Could not delete the translation.', true);
                    }
                };
                del.addEventListener('click', onDelete);
                del.addEventListener('keydown', (event) => {
                    if (event.key === 'Enter' || event.key === ' ') onDelete(event);
                });
                row.appendChild(del);
                panel.appendChild(row);
            });
        }

        if (lastApplied || document.querySelector(`track.${TRACK_CLASS}`)) {
            panel.appendChild(divider());
            panel.appendChild(makeItem(iconOff(), 'Turn off subtitles', '', () => {
                removeCustomTracks();
                showToast('Subtitles turned off');
                closeSubtitlesPanel();
            }));
        }
    }

    // -------------------------------------------------------------------
    // HDR ("Auto HDR") controls in the Anime4K panel
    // -------------------------------------------------------------------
    function saveAnime4kPartial(partial) {
        Object.assign(anime4kConfig, partial);
        if (activeAnime4kEngine) activeAnime4kEngine.setConfig(anime4kConfig);
        chrome.runtime.sendMessage({ action: 'setAnime4kConfig', config: partial }).catch(() => {});
    }

    function makeRangeRow(label, min, max, step, value, format, onInput) {
        const row = document.createElement('div');
        row.className = 'config-row';
        const labelEl = document.createElement('span');
        labelEl.className = 'row-label';
        labelEl.textContent = label;
        const valEl = document.createElement('span');
        valEl.className = 'row-val';
        valEl.textContent = format(value);
        const range = document.createElement('input');
        range.type = 'range';
        range.className = 'styled-range';
        range.min = String(min);
        range.max = String(max);
        range.step = String(step);
        range.value = String(value);
        range.addEventListener('input', () => {
            valEl.textContent = format(Number(range.value));
            onInput(Number(range.value), false);
        });
        range.addEventListener('change', () => onInput(Number(range.value), true));
        row.append(labelEl, range, valEl);
        return row;
    }

    function renderHdrControls() {
        const title = document.createElement('div');
        title.className = 'panel-title';
        title.textContent = 'HDR (Auto HDR)';
        anime4kPanel.appendChild(title);

        const row = document.createElement('div');
        row.className = 'config-row';
        const label = document.createElement('span');
        label.className = 'row-label';
        label.textContent = 'HDR Output';
        const sw = document.createElement('label');
        sw.className = 'switch';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = Boolean(anime4kConfig.hdr) && hdrState.status !== 'unsupported';
        input.addEventListener('change', () => {
            if (input.checked && window.Anime4KEngine?.checkHdrSupport) {
                const support = window.Anime4KEngine.checkHdrSupport();
                if (!support.supported) {
                    input.checked = false;
                    hdrState = { status: 'unsupported', text: support.reason };
                    updateHdrStatusUI();
                    return;
                }
            }
            saveAnime4kPartial({ hdr: input.checked });
        });
        const slider = document.createElement('span');
        slider.className = 'slider';
        sw.append(input, slider);
        row.append(label, sw);
        anime4kPanel.appendChild(row);

        anime4kPanel.appendChild(makeRangeRow('Highlights', 1.2, 5, 0.1, anime4kConfig.hdrPeak ?? 2.5,
            (v) => `${v.toFixed(1)}x`,
            (v, commit) => {
                if (commit) saveAnime4kPartial({ hdrPeak: v });
                else {
                    anime4kConfig.hdrPeak = v;
                    if (activeAnime4kEngine) activeAnime4kEngine.setConfig(anime4kConfig);
                }
            }));

        anime4kPanel.appendChild(makeRangeRow('Color Pop', 0, 1, 0.05, anime4kConfig.hdrGamut ?? 0.4,
            (v) => `${Math.round(v * 100)}%`,
            (v, commit) => {
                const partial = { hdrSaturation: Math.round(v * 0.4 * 100) / 100, hdrGamut: v };
                if (commit) saveAnime4kPartial(partial);
                else {
                    Object.assign(anime4kConfig, partial);
                    if (activeAnime4kEngine) activeAnime4kEngine.setConfig(anime4kConfig);
                }
            }));

        const status = document.createElement('div');
        status.className = 'hdr-status';
        anime4kPanel.appendChild(status);
        updateHdrStatusUI();
    }

    function updateHdrStatusUI() {
        const el = anime4kPanel?.querySelector('.hdr-status');
        if (!el) return;
        const { status, text } = hdrState;
        el.textContent = text || HDR_STATUS_TEXT[status] || '';
        el.style.color = status === 'on' ? '#4ADE80' : (status === 'unsupported' || status === 'error') ? '#FBBF24' : '#8C8C8C';
    }

    function makeItem(iconSvg, text, subText, onClick) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'item';

        const grow = document.createElement('span');
        grow.className = 'grow';
        grow.textContent = text;

        if (subText) {
            const small = document.createElement('small');
            small.textContent = subText;
            grow.appendChild(small);
        }

        item.innerHTML = iconSvg;
        item.appendChild(grow);
        item.addEventListener('click', (event) => {
            event.stopPropagation();
            onClick();
        });

        return item;
    }

    function divider() {
        const el = document.createElement('div');
        el.className = 'divider';
        return el;
    }

    // -------------------------------------------------------------------
    // Applying Subtitles
    // -------------------------------------------------------------------
    async function applyStoredTranslation(translationId) {
        try {
            const response = await chrome.runtime.sendMessage({
                action: 'getTranslationPayload',
                translationId
            });

            if (!response?.success) {
                showToast(response?.error || 'Translation is no longer available.', true);
                return;
            }

            const label = response.translation.languageName
                ? `${response.translation.languageName} (AI translated)`
                : 'AI translated subtitles';
            const applied = applySubtitleText(response.translation.vttText, label);

            if (applied > 0) {
                showToast(`Subtitles loaded on ${applied === 1 ? 'the video' : `${applied} videos`}`);
            } else {
                showToast('No video element found in this frame.', true);
            }
        } catch (error) {
            showToast('Could not load the translation.', true);
        }
    }

    function onFileChosen(event) {
        const file = event.target.files[0];
        fileInput.value = '';
        if (!file) {
            return;
        }

        const reader = new FileReader();
        reader.onload = () => {
            const applied = applySubtitleText(String(reader.result || ''), file.name);
            if (applied > 0) {
                showToast(`Loaded ${file.name}`);
            } else {
                showToast('No video element found on this page.', true);
            }
        };
        reader.readAsText(file);
    }

    function applySubtitleText(rawText, label) {
        if (!rawText) {
            return 0;
        }

        const videos = Array.from(document.querySelectorAll('video'));
        if (!videos.length) {
            return 0;
        }

        let content = rawText.replace(/^\uFEFF/, '');
        if (!/^WEBVTT/.test(content.trim())) {
            content = srtToVtt(content);
        }

        const blob = new Blob([content], { type: 'text/vtt' });
        const url = URL.createObjectURL(blob);

        videos.forEach((video) => attachTrack(video, url, label || TRACK_LABEL_FALLBACK));
        lastApplied = { label: label || TRACK_LABEL_FALLBACK };

        return videos.length;
    }

    function attachTrack(video, url, label) {
        if (video.textTracks) {
            for (let i = 0; i < video.textTracks.length; i++) {
                video.textTracks[i].mode = 'disabled';
            }
        }

        const existing = video.querySelector(`track.${TRACK_CLASS}`);
        if (existing) {
            existing.remove();
        }

        const track = document.createElement('track');
        track.className = TRACK_CLASS;
        track.kind = 'subtitles';
        track.label = label;
        track.srclang = 'xx';
        track.src = url;
        track.default = true;

        video.appendChild(track);

        const activate = () => {
            if (!video.textTracks) {
                return;
            }
            for (let i = 0; i < video.textTracks.length; i++) {
                if (video.textTracks[i].label === label) {
                    video.textTracks[i].mode = 'showing';
                } else {
                    video.textTracks[i].mode = 'disabled';
                }
            }
        };

        track.addEventListener('load', activate);
        setTimeout(activate, 250);
    }

    function removeCustomTracks() {
        document.querySelectorAll(`track.${TRACK_CLASS}`).forEach((track) => track.remove());
        document.querySelectorAll('video').forEach((video) => {
            if (!video.textTracks) {
                return;
            }
            for (let i = 0; i < video.textTracks.length; i++) {
                video.textTracks[i].mode = 'disabled';
            }
        });
        lastApplied = null;
    }

    function srtToVtt(srtText) {
        return 'WEBVTT\n\n' + srtText
            .replace(/\r\n|\r/g, '\n')
            .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
    }

    // -------------------------------------------------------------------
    // Toast Notification
    // -------------------------------------------------------------------
    function showToast(message, isError = false) {
        if (!isWidgetActive()) {
            return;
        }

        ensureUi();
        showButton();
        toast.textContent = message;
        toast.classList.toggle('error', Boolean(isError));
        toast.classList.add('show');

        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => {
            toast.classList.remove('show');
            scheduleHide();
        }, 3000);
    }

})();
