(function installSubtitleInterceptors() {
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

    let captureEnabled = false;

    window.addEventListener('message', (event) => {
        if (event.source !== window || !event.data || event.data.source !== 'raw-subtitle-downloader-extension') {
            return;
        }

        if (event.data.type === 'set-capture-mode') {
            captureEnabled = Boolean(event.data.enabled);
        }
    });

    const originalFetch = window.fetch;
    window.fetch = async function interceptedFetch(input) {
        const response = await originalFetch.apply(this, arguments);

        const sourceUrl = resolveRequestUrl(input);
        const contentType = response.headers.get('content-type') || '';

        // Detect video stream requests
        if (isVideoStreamLike(sourceUrl, contentType)) {
            postVideoStream({
                sourceUrl,
                format: guessVideoFormat(sourceUrl, contentType),
                transport: 'fetch'
            });
        }

        if (captureEnabled && isSubtitleLike(sourceUrl, contentType)) {
            captureFetchResponse(response, sourceUrl, contentType).catch((error) => {
                console.error('Failed to capture subtitle fetch response', error);
            });
            return response;
        }

        if (shouldSniff(sourceUrl, contentType, response.status, response.headers.get('content-length'))
            && response.type !== 'opaque' && response.type !== 'opaqueredirect') {
            sniffFetchResponse(response, sourceUrl, contentType).catch(() => {});
        }

        return response;
    };

    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function interceptedOpen(method, url) {
        this.__rawSubtitleDownloaderUrl = resolveRequestUrl(url);
        return originalOpen.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function interceptedSend() {
        this.addEventListener('load', () => {
            const sourceUrl = this.__rawSubtitleDownloaderUrl || '';
            const contentType = this.getResponseHeader('content-type') || '';

            // Detect video stream requests
            if (this.status >= 200 && this.status < 300 && isVideoStreamLike(sourceUrl, contentType)) {
                postVideoStream({
                    sourceUrl,
                    format: guessVideoFormat(sourceUrl, contentType),
                    transport: 'xhr'
                });
            }

            if (captureEnabled && this.status === 200 && isSubtitleLike(sourceUrl, contentType)) {
                captureXhrResponse(this, sourceUrl, contentType).catch((error) => {
                    console.error('Failed to capture subtitle XHR response', error);
                });
                return;
            }

            if (shouldSniff(sourceUrl, contentType, this.status, this.getResponseHeader('content-length'))) {
                sniffXhrResponse(this, sourceUrl, contentType).catch(() => {});
            }
        });

        return originalSend.apply(this, arguments);
    };

    async function captureFetchResponse(response, sourceUrl, contentType) {
        const clone = response.clone();
        const buffer = await clone.arrayBuffer();
        if (!buffer.byteLength) {
            return;
        }

        postSubtitle({
            sourceUrl,
            fileName: getFileNameFromUrl(sourceUrl),
            extension: getExtensionFromUrl(sourceUrl),
            mimeType: contentType || guessMimeType(getExtensionFromUrl(sourceUrl)),
            blobBytes: arrayBufferToBase64(buffer),
            transport: 'fetch'
        });
    }

    async function captureXhrResponse(xhr, sourceUrl, contentType) {
        const responseType = xhr.responseType || 'text';
        let buffer;

        if (responseType === '' || responseType === 'text') {
            buffer = textToArrayBuffer(xhr.responseText || '');
        } else if (responseType === 'arraybuffer') {
            buffer = xhr.response;
        } else if (responseType === 'blob') {
            buffer = await xhr.response.arrayBuffer();
        } else {
            return;
        }

        if (!buffer || !buffer.byteLength) {
            return;
        }

        postSubtitle({
            sourceUrl,
            fileName: getFileNameFromUrl(sourceUrl),
            extension: getExtensionFromUrl(sourceUrl),
            mimeType: contentType || guessMimeType(getExtensionFromUrl(sourceUrl)),
            blobBytes: arrayBufferToBase64(buffer),
            transport: 'xhr'
        });
    }

    // -------------------------------------------------------------------
    // Content sniffing: a response whose URL names no subtitle file is read far
    // enough to tell whether it is one anyway (an API endpoint, a JSON or XML
    // caption format). Only text-like responses under a size cap are read, and a
    // response that doesn't start like a subtitle is dropped after its first
    // few kilobytes. The background reads the whole of any match again before
    // keeping it, and converts the formats the translator can't read.
    // -------------------------------------------------------------------
    const SNIFF_HEAD_BYTES = 4096;
    const SNIFF_DECIDE_BYTES = 1024;    // decide early: a streamed response may never reach 4 KB
    const SNIFF_MAX_BYTES = 8 * 1024 * 1024;
    const SNIFF_SKIPPED_TEXT_TYPES = ['text/html', 'text/css', 'text/javascript', 'text/event-stream'];
    const SNIFF_TYPES = [
        '',
        'application/json',
        'application/octet-stream',
        'application/xml',
        'binary/octet-stream',
        'text/json'
    ].concat(subtitleContentTypeHints);
    const sniffedLengths = new Map();

    function shouldSniff(url, contentType, status, contentLength) {
        if (status !== 200 || !/^https?:/i.test(url || '') || hasSubtitleExtension(url) || isVideoStreamLike(url, contentType)) {
            return false;
        }
        const length = Number(contentLength);
        if (contentLength && Number.isFinite(length) && length > SNIFF_MAX_BYTES) {
            return false;
        }
        const type = normalizeContentType(contentType);
        return SNIFF_TYPES.includes(type)
            || (type.startsWith('text/') && !SNIFF_SKIPPED_TEXT_TYPES.includes(type));
    }

    // Mirrors recogniseSubtitleText in lib/subtitle-formats.js, which this page script can't load
    function sniffSubtitleFormat(head) {
        const text = (head.charCodeAt(0) === 0xFEFF ? head.slice(1) : head).trimStart();
        if (/^WEBVTT(?:[ \t\r\n]|$)/.test(text)) return 'vtt';
        if (/^\d+[ \t]*\r?\n[ \t]*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}[ \t]*-->/.test(text)) return 'srt';
        if (/^\[Script Info\]/i.test(text)) return 'ass';
        if (text.startsWith('{')) {
            return /"wireMagic"\s*:\s*"pb3"/.test(text) || (/"events"\s*:/.test(text) && /"tStartMs"\s*:/.test(text))
                ? 'json3'
                : '';
        }
        if (text.startsWith('<')) {
            const root = text.replace(/^(?:<\?xml[^>]*\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>|\s)+/i, '');
            if (/^<(?:[\w-]+:)?tt[\s>]/.test(root) && /ttml|ttaf1/i.test(text)) return 'ttml';
            if (/^<(?:timedtext|transcript)[\s>]/.test(root)) return 'timedtext';
        }
        return '';
    }

    function decodeHead(bytes) {
        return new TextDecoder('utf-8').decode(bytes.subarray(0, SNIFF_HEAD_BYTES));
    }

    async function sniffFetchResponse(response, sourceUrl, contentType) {
        const reader = response.clone().body?.getReader();
        if (!reader) {
            return;
        }

        const chunks = [];
        let size = 0;
        let format = null;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) {
                break;
            }
            chunks.push(value);
            size += value.byteLength;
            if (size > SNIFF_MAX_BYTES) {
                await reader.cancel();
                return;
            }
            if (format === null && size >= SNIFF_DECIDE_BYTES) {
                format = sniffSubtitleFormat(decodeHead(joinChunks(chunks, size)));
                if (!format) {
                    await reader.cancel();
                    return;
                }
            }
        }

        const bytes = joinChunks(chunks, size);
        if (format === null) {
            format = sniffSubtitleFormat(decodeHead(bytes));
        }
        if (format) {
            postSniffedSubtitle(sourceUrl, contentType, bytes, format, 'fetch');
        }
    }

    async function sniffXhrResponse(xhr, sourceUrl, contentType) {
        const responseType = xhr.responseType || 'text';
        let buffer = null;
        let format = '';

        if (responseType === 'text') {
            const text = xhr.responseText || '';
            format = sniffSubtitleFormat(text.slice(0, SNIFF_HEAD_BYTES));
            buffer = format ? textToArrayBuffer(text) : null;
        } else if (responseType === 'json') {
            const data = xhr.response;
            if (data && typeof data === 'object' && (data.wireMagic === 'pb3' || Array.isArray(data.events))) {
                const text = JSON.stringify(data);
                format = sniffSubtitleFormat(text.slice(0, SNIFF_HEAD_BYTES));
                buffer = format ? textToArrayBuffer(text) : null;
            }
        } else if (responseType === 'arraybuffer' && xhr.response) {
            format = sniffSubtitleFormat(decodeHead(new Uint8Array(xhr.response)));
            buffer = format ? xhr.response : null;
        } else if (responseType === 'blob' && xhr.response) {
            format = sniffSubtitleFormat(await xhr.response.slice(0, SNIFF_HEAD_BYTES).text());
            buffer = format ? await xhr.response.arrayBuffer() : null;
        } else if (responseType === 'document' && xhr.response?.documentElement) {
            if (['tt', 'timedtext', 'transcript'].includes(xhr.response.documentElement.localName)) {
                const text = new XMLSerializer().serializeToString(xhr.response);
                format = sniffSubtitleFormat(text.slice(0, SNIFF_HEAD_BYTES));
                buffer = format ? textToArrayBuffer(text) : null;
            }
        }

        if (format && buffer && buffer.byteLength && buffer.byteLength <= SNIFF_MAX_BYTES) {
            postSniffedSubtitle(sourceUrl, contentType, buffer, format, 'xhr');
        }
    }

    function joinChunks(chunks, size) {
        if (chunks.length === 1) {
            return chunks[0];
        }
        const joined = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
            joined.set(chunk, offset);
            offset += chunk.byteLength;
        }
        chunks.length = 0;
        chunks.push(joined);
        return joined;
    }

    function postSniffedSubtitle(sourceUrl, contentType, buffer, format, transport) {
        // A player that polls the same URL sends the same subtitle again: pass it on once
        if (sniffedLengths.get(sourceUrl) === buffer.byteLength) {
            return;
        }
        sniffedLengths.set(sourceUrl, buffer.byteLength);

        postSubtitle({
            sourceUrl,
            fileName: getFileNameFromUrl(sourceUrl),
            extension: '',
            mimeType: contentType || 'text/plain',
            blobBytes: arrayBufferToBase64(buffer),
            transport,
            sniffed: format
        });
    }

    function postSubtitle(payload) {
        window.postMessage({
            source: 'raw-subtitle-downloader-page',
            type: 'subtitle-captured',
            ...payload
        }, '*');
    }

    function isSubtitleLike(url, contentType) {
        const normalizedContentType = normalizeContentType(contentType);
        return hasSubtitleExtension(url)
            || subtitleContentTypeHints.includes(normalizedContentType);
    }

    function resolveRequestUrl(input) {
        const value = typeof input === 'string' ? input : input?.url;
        if (!value) {
            return '';
        }

        try {
            return new URL(value, window.location.href).href;
        } catch (error) {
            return value;
        }
    }

    function getFileNameFromUrl(url) {
        try {
            const pathname = new URL(url, window.location.href).pathname;
            const segments = pathname.split('/');
            const lastSegment = segments[segments.length - 1];
            return lastSegment || `subtitle${getExtensionFromUrl(url) || '.vtt'}`;
        } catch (error) {
            return `subtitle${getExtensionFromUrl(url) || '.vtt'}`;
        }
    }

    function getExtensionFromUrl(url) {
        try {
            const pathname = new URL(url, window.location.href).pathname.toLowerCase();
            return subtitleExtensions.find((extension) => pathname.endsWith(extension)) || '';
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

    function textToArrayBuffer(text) {
        return new TextEncoder().encode(text).buffer;
    }

    function arrayBufferToBase64(buffer) {
        const bytes = new Uint8Array(buffer);
        const chunkSize = 0x8000;
        let binary = '';

        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
            const chunk = bytes.subarray(offset, offset + chunkSize);
            binary += String.fromCharCode(...chunk);
        }

        return window.btoa(binary);
    }

    // -------------------------------------------------------------------
    // Video Stream Detection Helpers & Hooks
    // -------------------------------------------------------------------
    const videoStreamExtensions = ['.m3u8', '.mpd', '.mp4', '.webm', '.mkv', '.m4v', '.mov'];
    const videoStreamMimeHints = [
        'application/vnd.apple.mpegurl',
        'application/x-mpegurl',
        'application/dash+xml',
        'video/mp4',
        'video/webm',
        'video/ogg',
        'video/x-matroska',
        'video/mp2t'
    ];

    const reportedVideoUrls = new Set();

    function isVideoStreamLike(url, contentType) {
        if (!url || typeof url !== 'string') return false;
        const clean = url.split('?')[0].toLowerCase();
        const hasExt = videoStreamExtensions.some(ext => clean.endsWith(ext) || clean.includes(ext + '/'));
        if (hasExt) return true;
        const normalized = normalizeContentType(contentType);
        return videoStreamMimeHints.includes(normalized);
    }

    function guessVideoFormat(url, contentType) {
        const clean = (url || '').split('?')[0].toLowerCase();
        if (clean.includes('.m3u8') || (contentType || '').includes('mpegurl')) return 'HLS (.m3u8)';
        if (clean.includes('.mpd') || (contentType || '').includes('dash+xml')) return 'DASH (.mpd)';
        if (clean.endsWith('.mp4') || (contentType || '').includes('mp4')) return 'MP4';
        if (clean.endsWith('.webm') || (contentType || '').includes('webm')) return 'WebM';
        if (clean.endsWith('.mkv')) return 'MKV';
        return 'Video Stream';
    }

    function postVideoStream(payload) {
        const url = payload.sourceUrl;
        if (!url || url.startsWith('blob:') || reportedVideoUrls.has(url)) {
            return;
        }
        reportedVideoUrls.add(url);

        window.postMessage({
            source: 'raw-subtitle-downloader-page',
            type: 'video-stream-detected',
            ...payload
        }, '*');
    }

    // Hook Hls.js instance loading (used across anime streaming sites)
    function hookHls() {
        try {
            if (window.Hls && window.Hls.prototype && !window.Hls.prototype.__subStudioHooked) {
                window.Hls.prototype.__subStudioHooked = true;
                const originalLoad = window.Hls.prototype.loadSource;
                window.Hls.prototype.loadSource = function interceptedLoadSource(url) {
                    if (url) {
                        postVideoStream({
                            sourceUrl: resolveRequestUrl(url),
                            format: 'HLS (.m3u8)',
                            transport: 'hlsjs'
                        });
                    }
                    return originalLoad.apply(this, arguments);
                };
            }
        } catch (e) {}
    }

    hookHls();
    let _hlsRef = window.Hls;
    try {
        Object.defineProperty(window, 'Hls', {
            configurable: true,
            enumerable: true,
            get() { return _hlsRef; },
            set(val) {
                _hlsRef = val;
                hookHls();
            }
        });
    } catch (e) {}

    // Hook HTMLMediaElement.src assignment
    try {
        const srcDescriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
        if (srcDescriptor && srcDescriptor.set) {
            const originalSetSrc = srcDescriptor.set;
            Object.defineProperty(HTMLMediaElement.prototype, 'src', {
                configurable: true,
                enumerable: true,
                get: srcDescriptor.get,
                set: function (val) {
                    if (val && typeof val === 'string' && !val.startsWith('blob:')) {
                        const resolved = resolveRequestUrl(val);
                        if (isVideoStreamLike(resolved, '')) {
                            postVideoStream({
                                sourceUrl: resolved,
                                format: guessVideoFormat(resolved, ''),
                                transport: 'dom-src'
                            });
                        }
                    }
                    return originalSetSrc.call(this, val);
                }
            });
        }
    } catch (e) {}

    // Initial check for existing video elements
    setTimeout(() => {
        document.querySelectorAll('video').forEach((v) => {
            const current = v.currentSrc || v.src;
            if (current && !current.startsWith('blob:')) {
                const resolved = resolveRequestUrl(current);
                postVideoStream({
                    sourceUrl: resolved,
                    format: guessVideoFormat(resolved, ''),
                    transport: 'dom-existing'
                });
            }
        });
    }, 1000);
})();
