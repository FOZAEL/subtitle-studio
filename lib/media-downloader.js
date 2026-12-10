/**
 * Media Downloader
 * Fetches a page's video stream so its audio can be transcribed.
 *
 * - HLS (.m3u8): picks the cheapest rendition that still carries the audio
 *   (an audio-only EXT-X-MEDIA rendition if the master lists one, otherwise the
 *   lowest-bandwidth variant), downloads its segments in parallel, decrypts
 *   AES-128 segments with WebCrypto, and joins them (plus EXT-X-MAP init) into one file.
 * - Anything else: plain download with progress.
 *
 * Requests run from an extension page, so the caller must first install the
 * Referer/Origin replay rule (background `prepareStreamAccess`).
 */
(function (g) {
    'use strict';

    const MAX_CONCURRENCY = 4;
    const RETRIES = 3;               // network / 5xx errors
    const THROTTLE_RETRIES = 12;     // 429 / 503: the server asked us to slow down
    const MAX_BACKOFF_MS = 60000;

    // Segments already downloaded, so a retry resumes instead of starting over.
    // Keyed by segment URL (+ byte range); cleared once a download completes.
    const segmentCache = new Map();
    // One limiter per server, so a retry keeps the slowed-down rate it learned
    const limitersByHost = new Map();

    function limiterFor(url) {
        let host = '';
        try { host = new URL(url).host; } catch (e) { /* keep '' */ }
        if (!limitersByHost.has(host)) limitersByHost.set(host, new Limiter());
        return limitersByHost.get(host);
    }

    function sleep(ms, signal) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, ms);
            signal?.addEventListener('abort', () => {
                clearTimeout(timer);
                reject(new DOMException('Aborted', 'AbortError'));
            }, { once: true });
        });
    }

    /**
     * Adaptive rate limiter shared by all segment workers: starts at MAX_CONCURRENCY
     * with a small gap between request starts; every throttle response halves the
     * concurrency and widens the gap, and a run of successes slowly restores them.
     */
    class Limiter {
        constructor() {
            this.concurrency = MAX_CONCURRENCY;
            this.gapMs = 80;
            this.active = 0;
            this.nextStart = 0;
            this.successStreak = 0;
            this.pausedUntil = 0;
            this.waiters = [];
        }

        async acquire(signal) {
            while (this.active >= this.concurrency) {
                await new Promise((r) => this.waiters.push(r));
                if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            }
            this.active++;
            const now = Date.now();
            const start = Math.max(now, this.nextStart, this.pausedUntil);
            this.nextStart = start + this.gapMs;
            if (start > now) {
                try {
                    await sleep(start - now, signal);
                } catch (err) {
                    this.release(); // aborted while spacing out: give the slot back
                    throw err;
                }
            }
        }

        release() {
            this.active--;
            const next = this.waiters.shift();
            if (next) next();
        }

        throttled(waitMs) {
            this.successStreak = 0;
            this.concurrency = Math.max(1, Math.floor(this.concurrency / 2));
            this.gapMs = Math.min(2000, Math.max(250, this.gapMs * 2));
            // Pause everyone, not just the worker that got the 429
            this.pausedUntil = Math.max(this.pausedUntil, Date.now() + waitMs);
        }

        succeeded() {
            if (++this.successStreak >= 20) {
                this.successStreak = 0;
                if (this.concurrency < MAX_CONCURRENCY) this.concurrency++;
                this.gapMs = Math.max(80, Math.round(this.gapMs * 0.75));
                const next = this.waiters.shift();
                if (next) next();
            }
        }
    }

    function retryAfterMs(res) {
        const header = res?.headers?.get('retry-after');
        if (!header) return 0;
        const seconds = Number(header);
        if (Number.isFinite(seconds)) return seconds * 1000;
        const date = Date.parse(header);
        return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
    }

    function resolveUrl(uri, base) {
        try { return new URL(uri, base).href; } catch (e) { return uri; }
    }

    function parseAttributes(line) {
        const attrs = {};
        const body = line.slice(line.indexOf(':') + 1);
        const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
        let m;
        while ((m = re.exec(body))) {
            attrs[m[1]] = m[2].replace(/^"|"$/g, '');
        }
        return attrs;
    }

    async function fetchWithRetry(url, { signal, range, as = 'arrayBuffer', limiter, onWait } = {}) {
        let lastError;
        let errors = 0;
        let throttles = 0;
        for (;;) {
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            if (limiter) await limiter.acquire(signal);
            let res;
            try {
                const headers = range ? { Range: `bytes=${range.start}-${range.start + range.length - 1}` } : undefined;
                res = await fetch(url, { signal, headers, credentials: 'omit' });
                if (!res.ok) {
                    const err = new Error(`HTTP ${res.status} for ${url.split('?')[0].split('/').pop()}`);
                    err.status = res.status;
                    throw err;
                }
                const body = as === 'text' ? await res.text() : await res.arrayBuffer();
                limiter?.succeeded();
                return body;
            } catch (err) {
                if (err.name === 'AbortError') throw err;
                lastError = err;

                if (err.status === 429 || err.status === 503) {
                    // Rate limited: back off (honouring Retry-After) and slow every worker down
                    if (++throttles > THROTTLE_RETRIES) break;
                    const backoff = Math.min(MAX_BACKOFF_MS, 2000 * 2 ** (throttles - 1));
                    const waitMs = Math.max(retryAfterMs(res), backoff) + Math.random() * 1000;
                    limiter?.throttled(waitMs);
                    onWait?.(`Server is rate limiting (HTTP ${err.status}) — slowing down, retrying in ${Math.ceil(waitMs / 1000)} s…`);
                    if (!limiter) await sleep(waitMs, signal);
                    continue;
                }
                // Other 4xx won't fix themselves
                if (err.status && err.status >= 400 && err.status < 500) break;
                if (++errors > RETRIES) break;
                await sleep(1000 * errors, signal);
            } finally {
                limiter?.release();
            }
        }
        throw lastError;
    }

    function pickRendition(masterText, masterUrl) {
        const lines = masterText.split(/\r?\n/).map((l) => l.trim());

        // Audio-only rendition: smallest possible download
        const audios = lines
            .filter((l) => l.startsWith('#EXT-X-MEDIA:'))
            .map(parseAttributes)
            .filter((a) => a.TYPE === 'AUDIO' && a.URI);
        if (audios.length) {
            const audio = audios.find((a) => a.DEFAULT === 'YES') || audios[0];
            return { url: resolveUrl(audio.URI, masterUrl), kind: 'audio rendition' };
        }

        const variants = [];
        for (let i = 0; i < lines.length; i++) {
            if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
            const attrs = parseAttributes(lines[i]);
            const uri = lines.slice(i + 1).find((l) => l && !l.startsWith('#'));
            if (uri) {
                variants.push({
                    url: resolveUrl(uri, masterUrl),
                    bandwidth: Number(attrs['AVERAGE-BANDWIDTH'] || attrs.BANDWIDTH) || Infinity,
                    resolution: attrs.RESOLUTION || ''
                });
            }
        }
        if (!variants.length) {
            throw new Error('The HLS master playlist lists no streams.');
        }
        variants.sort((a, b) => a.bandwidth - b.bandwidth);
        const v = variants[0];
        return { url: v.url, kind: `lowest quality variant${v.resolution ? ` (${v.resolution})` : ''}` };
    }

    function parseMediaPlaylist(text, playlistUrl) {
        const lines = text.split(/\r?\n/).map((l) => l.trim());
        let mediaSequence = 0;
        let key = null;
        let map = null;
        let pendingRange = null;
        let lastRangeEnd = 0;
        const segments = [];

        for (const line of lines) {
            if (!line) continue;
            if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
                mediaSequence = Number(line.split(':')[1]) || 0;
            } else if (line.startsWith('#EXT-X-KEY:')) {
                const a = parseAttributes(line);
                if (!a.METHOD || a.METHOD === 'NONE') {
                    key = null;
                } else if (a.METHOD === 'AES-128') {
                    key = { uri: resolveUrl(a.URI, playlistUrl), iv: a.IV || null };
                } else {
                    throw new Error(`This stream is DRM-protected (${a.METHOD}) and can't be transcribed.`);
                }
            } else if (line.startsWith('#EXT-X-MAP:')) {
                const a = parseAttributes(line);
                map = { url: resolveUrl(a.URI, playlistUrl) };
                if (a.BYTERANGE) {
                    const [len, off] = a.BYTERANGE.split('@').map(Number);
                    map.range = { start: off || 0, length: len };
                }
            } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
                const [len, off] = line.split(':')[1].split('@').map(Number);
                const start = Number.isFinite(off) ? off : lastRangeEnd;
                pendingRange = { start, length: len };
                lastRangeEnd = start + len;
            } else if (!line.startsWith('#')) {
                segments.push({
                    url: resolveUrl(line, playlistUrl),
                    seq: mediaSequence + segments.length,
                    key,
                    range: pendingRange
                });
                pendingRange = null;
            }
        }
        return { segments, map };
    }

    function ivFromSequence(seq) {
        const iv = new Uint8Array(16);
        new DataView(iv.buffer).setUint32(12, seq);
        return iv;
    }

    function ivFromHex(hex) {
        const clean = hex.replace(/^0x/i, '').padStart(32, '0');
        return Uint8Array.from(clean.match(/.{2}/g).map((b) => parseInt(b, 16)));
    }

    // Some CDNs disguise TS segments as images by prepending a fake header.
    // Strip everything before the first run of MPEG-TS sync bytes.
    function stripFakeHeader(buf) {
        const bytes = new Uint8Array(buf);
        if (bytes[0] === 0x47) return buf;
        const limit = Math.min(bytes.length - 376, 64 * 1024);
        for (let i = 1; i < limit; i++) {
            if (bytes[i] === 0x47 && bytes[i + 188] === 0x47 && bytes[i + 376] === 0x47) {
                return buf.slice(i);
            }
        }
        return buf;
    }

    async function downloadHls(url, text, { signal, onProgress }) {
        let playlistUrl = url;
        let playlistText = text;
        let kind = 'stream';

        if (/#EXT-X-STREAM-INF/.test(playlistText)) {
            const rendition = pickRendition(playlistText, url);
            kind = rendition.kind;
            playlistUrl = rendition.url;
            onProgress?.(`Using ${kind}…`);
            playlistText = await fetchWithRetry(playlistUrl, { signal, as: 'text' });
        }

        const { segments, map } = parseMediaPlaylist(playlistText, playlistUrl);
        if (!segments.length) {
            throw new Error('The stream playlist has no segments (is it a live stream?).');
        }

        const keyCache = new Map();
        const getKey = (uri) => {
            if (!keyCache.has(uri)) {
                keyCache.set(uri, fetchWithRetry(uri, { signal }).then((raw) =>
                    crypto.subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, ['decrypt'])));
            }
            return keyCache.get(uri);
        };

        const firstPath = segments[0].url.split('?')[0].toLowerCase();
        const isAac = /\.(aac|adts)$/.test(firstPath);
        const isFmp4 = Boolean(map) || /\.(m4s|mp4|m4a|cmfa|cmfv)$/.test(firstPath);

        const parts = new Array(segments.length);
        const limiter = limiterFor(segments[0].url);
        const cacheKey = (seg) => `${seg.url}#${seg.range ? `${seg.range.start}-${seg.range.length}` : ''}`;
        let done = 0;
        let bytes = 0;
        let next = 0;
        let waitNote = '';

        // Resume: reuse segments fetched by a previous attempt
        segments.forEach((seg, i) => {
            const cached = segmentCache.get(cacheKey(seg));
            if (cached) {
                parts[i] = cached;
                done++;
                bytes += cached.byteLength;
            }
        });
        if (done) {
            onProgress?.(`Resuming: ${done}/${segments.length} segments already downloaded`, done / segments.length);
        }

        const report = () => onProgress?.(
            `Downloading ${kind}: ${done}/${segments.length} segments (${(bytes / 1048576).toFixed(1)} MB)${waitNote ? ` — ${waitNote}` : ''}`,
            done / segments.length
        );

        const worker = async () => {
            while (next < segments.length) {
                const index = next++;
                if (parts[index]) continue;
                const seg = segments[index];
                let data = await fetchWithRetry(seg.url, {
                    signal,
                    range: seg.range,
                    limiter,
                    onWait: (note) => { waitNote = note; report(); }
                });
                waitNote = '';
                if (seg.key) {
                    const cryptoKey = await getKey(seg.key.uri);
                    const iv = seg.key.iv ? ivFromHex(seg.key.iv) : ivFromSequence(seg.seq);
                    data = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, data);
                }
                if (!isFmp4 && !isAac) {
                    data = stripFakeHeader(data);
                }
                parts[index] = data;
                segmentCache.set(cacheKey(seg), data);
                done++;
                bytes += data.byteLength;
                report();
            }
        };
        await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENCY, segments.length) }, worker));
        segments.forEach((seg) => segmentCache.delete(cacheKey(seg)));

        if (map) {
            parts.unshift(await fetchWithRetry(map.url, { signal, range: map.range }));
        }

        if (isAac) return { blob: new Blob(parts, { type: 'audio/aac' }), ext: 'aac' };
        if (isFmp4) return { blob: new Blob(parts, { type: 'video/mp4' }), ext: 'mp4' };
        return { blob: new Blob(parts, { type: 'video/mp2t' }), ext: 'ts' };
    }

    async function downloadDirect(url, { signal, onProgress }) {
        const res = await fetch(url, { signal, credentials: 'omit' });
        if (!res.ok) throw new Error(`HTTP ${res.status} while downloading the video`);
        const total = Number(res.headers.get('content-length')) || 0;
        const reader = res.body.getReader();
        const chunks = [];
        let received = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            received += value.byteLength;
            onProgress?.(`Downloading video: ${(received / 1048576).toFixed(1)}${total ? ` / ${(total / 1048576).toFixed(1)}` : ''} MB`,
                total ? received / total : undefined);
        }
        const type = res.headers.get('content-type') || 'video/mp4';
        const ext = (url.split('?')[0].match(/\.(\w{2,4})$/) || [])[1] || 'mp4';
        return { blob: new Blob(chunks, { type }), ext };
    }

    /**
     * @param {string} url - stream URL detected on the page
     * @param {Object} opts - { signal, onProgress(text, fraction), title }
     * @returns {Promise<File>}
     */
    async function downloadMedia(url, opts = {}) {
        const safeTitle = (opts.title || 'video').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80) || 'video';
        const looksHls = /\.m3u8(\?|$)/i.test(url);

        let result;
        if (looksHls) {
            opts.onProgress?.('Reading stream playlist…');
            const text = await fetchWithRetry(url, { signal: opts.signal, as: 'text' });
            if (!text.trimStart().startsWith('#EXTM3U')) {
                throw new Error('The stream URL did not return an HLS playlist (it may have expired — replay the video and try again).');
            }
            result = await downloadHls(url, text, opts);
        } else if (/\.mpd(\?|$)/i.test(url)) {
            throw new Error('DASH (.mpd) streams are not supported yet.');
        } else {
            result = await downloadDirect(url, opts);
        }

        return new File([result.blob], `${safeTitle}.${result.ext}`, { type: result.blob.type });
    }

    const ns = g.ST = g.ST || {};
    Object.assign(ns, { downloadMedia });
})(typeof globalThis !== 'undefined' ? globalThis : window);
