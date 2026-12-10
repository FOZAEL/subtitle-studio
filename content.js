// injected.js runs in the page's own world as a manifest content script
// ("world": "MAIN"), before any page script, so it wraps fetch and XHR in time
// for a player's first requests. This script relays between it and the background.
(function bootstrapContentScript() {
    wirePageMessages();
    syncInitialCaptureState();
})();

function wirePageMessages() {
    window.addEventListener('message', (event) => {
        if (event.source !== window || !event.data || event.data.source !== 'raw-subtitle-downloader-page') {
            return;
        }

        if (event.data.type === 'video-stream-detected') {
            chrome.runtime.sendMessage({
                action: 'recordVideoStream',
                sourceUrl: event.data.sourceUrl,
                format: event.data.format,
                transport: event.data.transport
            });
            window.dispatchEvent(new CustomEvent('subtitle-studio-video-stream', {
                detail: event.data
            }));
            return;
        }

        if (event.data.type !== 'subtitle-captured') {
            return;
        }

        chrome.runtime.sendMessage({
            action: 'captureSubtitle',
            sourceUrl: event.data.sourceUrl,
            fileName: event.data.fileName,
            extension: event.data.extension,
            mimeType: event.data.mimeType,
            blobBytes: event.data.blobBytes,
            transport: event.data.transport,
            sniffed: event.data.sniffed || ''
        });
    });

    chrome.runtime.onMessage.addListener((message) => {
        if (message.action !== 'setPageCaptureMode') {
            return;
        }

        postCaptureMode(message.enabled);
    });
}

async function syncInitialCaptureState() {
    const origin = window.location.origin;

    try {
        const response = await chrome.runtime.sendMessage({
            action: 'getCaptureConfig',
            origin
        });

        if (response?.success) {
            postCaptureMode(Boolean(response.enabled));
        }
    } catch (error) {
        console.error('Failed to sync capture configuration', error);
    }
}

function postCaptureMode(enabled) {
    window.postMessage({
        source: 'raw-subtitle-downloader-extension',
        type: 'set-capture-mode',
        enabled
    }, '*');
}
