/**
 * Subtitle formats recognised by content, whatever the URL or Content-Type says.
 *
 * SRT, WebVTT and ASS/SSA pass through as they are. Formats the translator can't
 * read convert to WebVTT: TTML/DFXP, and the JSON and XML caption formats some
 * players fetch from an API (json3 events, <timedtext> and <transcript> XML).
 *
 * Runs in the service worker, which has no DOMParser, so the XML formats are read
 * with a tolerant scan of their <p> or <text> elements rather than a full parser.
 * Everything stays inside one function, so no helper name lands on the worker's
 * global scope, where background.js declares its own.
 */
(function installSubtitleFormats(g) {

const SNIFF_HEAD_CHARS = 4096;

function stripBom(text) {
    return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
}

/**
 * The subtitle format a text starts like, from its first few kilobytes.
 * @param {string} text
 * @returns {'vtt'|'srt'|'ass'|'ttml'|'timedtext'|'json3'|''}
 */
function recogniseSubtitleText(text) {
    const head = stripBom(String(text || '').slice(0, SNIFF_HEAD_CHARS)).trimStart();
    if (/^WEBVTT(?:[ \t\r\n]|$)/.test(head)) {
        return 'vtt';
    }
    if (/^\d+[ \t]*\r?\n[ \t]*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}[ \t]*-->/.test(head)) {
        return 'srt';
    }
    if (/^\[Script Info\]/i.test(head)) {
        return 'ass';
    }
    if (head.startsWith('{')) {
        if (/"wireMagic"\s*:\s*"pb3"/.test(head) || (/"events"\s*:/.test(head) && /"tStartMs"\s*:/.test(head))) {
            return 'json3';
        }
        return '';
    }
    if (head.startsWith('<')) {
        const root = head.replace(/^(?:<\?xml[^>]*\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>|\s)+/i, '');
        if (/^<(?:[\w-]+:)?tt[\s>]/.test(root) && /ttml|ttaf1/i.test(head)) {
            return 'ttml';
        }
        if (/^<(?:timedtext|transcript)[\s>]/.test(root)) {
            return 'timedtext';
        }
    }
    return '';
}

/**
 * Checks a whole response and gets it ready for the rest of the extension.
 * @param {string} text
 * @returns {{format: string, extension: string, text: string, converted: boolean} | null}
 *   null when the text isn't a subtitle, or holds no cues.
 */
function prepareSubtitleText(text) {
    const clean = stripBom(String(text || ''));
    const format = recogniseSubtitleText(clean);
    switch (format) {
        case 'vtt':
        case 'srt':
            if (!/\d{1,2}:\d{2}[.,]\d{1,3}[ \t]*-->/.test(clean)) {
                return null;
            }
            return { format, extension: `.${format}`, text: clean, converted: false };
        case 'ass':
            if (!/^Dialogue:/m.test(clean)) {
                return null;
            }
            return { format, extension: '.ass', text: clean, converted: false };
        case 'json3':
        case 'timedtext':
        case 'ttml': {
            const cues = format === 'json3' ? readJson3(clean)
                : format === 'timedtext' ? readTimedText(clean)
                : readTtml(clean);
            if (!cues.length) {
                return null;
            }
            return { format, extension: '.vtt', text: cuesToVtt(cues), converted: true };
        }
        default:
            return null;
    }
}

function readJson3(text) {
    let data;
    try {
        data = JSON.parse(text);
    } catch (error) {
        return [];
    }
    const events = Array.isArray(data?.events) ? data.events : [];
    const cues = [];
    events.forEach((event, index) => {
        if (!Array.isArray(event?.segs) || typeof event.tStartMs !== 'number') {
            return;
        }
        const cueText = event.segs.map((seg) => (typeof seg?.utf8 === 'string' ? seg.utf8 : '')).join('');
        if (!cueText.trim()) {
            return;
        }
        let duration = Number(event.dDurationMs);
        if (!(duration > 0)) {
            const next = events.slice(index + 1).find((item) => typeof item?.tStartMs === 'number');
            duration = next ? next.tStartMs - event.tStartMs : 2000;
        }
        cues.push({ start: event.tStartMs / 1000, end: (event.tStartMs + duration) / 1000, text: cueText });
    });
    return cues;
}

// <timedtext> with <p t="ms" d="ms">, and <transcript> with <text start="s" dur="s">
function readTimedText(text) {
    const cues = [];
    const pattern = /<(p|text)\b([^>]*)>([\s\S]*?)<\/\1>/g;
    let match;
    while ((match = pattern.exec(text))) {
        const attrs = readAttributes(match[2]);
        let start;
        let duration;
        if (attrs.t !== undefined) {
            start = Number(attrs.t) / 1000;
            duration = Number(attrs.d) / 1000;
        } else if (attrs.start !== undefined) {
            start = Number(attrs.start);
            duration = Number(attrs.dur);
        } else {
            continue;
        }
        if (!Number.isFinite(start)) {
            continue;
        }
        // These formats often encode their text twice ("&amp;#39;"), so it decodes twice
        const cueText = decodeEntities(readMarkupText(match[3], false));
        if (!cueText) {
            continue;
        }
        cues.push({ start, end: start + (duration > 0 ? duration : 2), text: cueText });
    }
    return cues;
}

function readTtml(text) {
    const rootMatch = text.match(/<(?:[\w-]+:)?tt\b([^>]*)>/);
    const rootAttrs = readAttributes(rootMatch ? rootMatch[1] : '');
    const frameRate = Number(rootAttrs.frameRate) || 30;
    const multiplier = String(rootAttrs.frameRateMultiplier || '').split(/\s+/).map(Number);
    const effectiveFrameRate = multiplier.length === 2 && multiplier[0] > 0 && multiplier[1] > 0
        ? frameRate * multiplier[0] / multiplier[1]
        : frameRate;
    const subFrameRate = Number(rootAttrs.subFrameRate) || 1;
    const tickRate = Number(rootAttrs.tickRate) || (rootAttrs.frameRate ? frameRate * subFrameRate : 1);
    const rates = { frameRate: effectiveFrameRate, tickRate };

    const cues = [];
    const pattern = /<((?:[\w-]+:)?p)\b([^>]*)>([\s\S]*?)<\/\1>/g;
    let match;
    while ((match = pattern.exec(text))) {
        const attrs = readAttributes(match[2]);
        const start = parseTtmlTime(attrs.begin, rates);
        if (start === null) {
            continue;
        }
        let end = parseTtmlTime(attrs.end, rates);
        if (end === null) {
            const duration = parseTtmlTime(attrs.dur, rates);
            end = duration === null ? start + 2 : start + duration;
        }
        const cueText = readMarkupText(match[3], true);
        if (!cueText) {
            continue;
        }
        cues.push({ start, end, text: cueText });
    }
    return cues;
}

/**
 * TTML time expressions: clock time ("00:01:02.500", "00:01:02:12" with frames)
 * or an offset ("62.5s", "1500ms", "625000000t").
 */
function parseTtmlTime(value, rates) {
    if (typeof value !== 'string' || !value.trim()) {
        return null;
    }
    const raw = value.trim();
    let match = raw.match(/^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/);
    if (match) {
        return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    }
    match = raw.match(/^(\d+):(\d{2}):(\d{2}):(\d+(?:\.\d+)?)$/);
    if (match) {
        return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / rates.frameRate;
    }
    match = raw.match(/^(\d+(?:\.\d+)?)(h|ms|m|s|f|t)$/);
    if (match) {
        const amount = Number(match[1]);
        switch (match[2]) {
            case 'h': return amount * 3600;
            case 'm': return amount * 60;
            case 's': return amount;
            case 'ms': return amount / 1000;
            case 'f': return amount / rates.frameRate;
            case 't': return amount / rates.tickRate;
            default: return null;
        }
    }
    return null;
}

// Attributes by local name: "ttp:tickRate" and "tickRate" both read as tickRate
function readAttributes(source) {
    const attrs = {};
    const pattern = /([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
    let match;
    while ((match = pattern.exec(source || ''))) {
        const name = match[1].includes(':') ? match[1].split(':').pop() : match[1];
        attrs[name] = decodeEntities(match[3] !== undefined ? match[3] : match[4]);
    }
    return attrs;
}

// The text of an element's content: line breaks kept, tags dropped, entities decoded.
// TTML collapses its whitespace the XML way; the YouTube formats keep their newlines.
function readMarkupText(markup, collapseWhitespace) {
    const BREAK = '\u0000';
    let value = String(markup || '').replace(/<(?:[\w-]+:)?br\b[^>]*\/?>/gi, BREAK);
    if (collapseWhitespace) {
        value = value.replace(/[ \t\r\n]+/g, ' ');
    }
    value = value.replace(/<[^>]*>/g, '');
    value = decodeEntities(value);
    return value
        .split(new RegExp(`${BREAK}|\\r?\\n`))
        .map((line) => line.replace(/[ \t]+/g, ' ').trim())
        .filter(Boolean)
        .join('\n');
}

function decodeEntities(value) {
    return String(value || '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (whole, name) => {
        const lower = name.toLowerCase();
        if (lower[0] === '#') {
            const code = lower[1] === 'x' ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
            return Number.isFinite(code) && code > 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : whole;
        }
        return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }[lower];
    });
}

function cuesToVtt(cues) {
    const sorted = cues
        .filter((cue) => Number.isFinite(cue.start) && Number.isFinite(cue.end))
        .sort((a, b) => a.start - b.start);
    const blocks = sorted.map((cue, index) => {
        const end = cue.end > cue.start ? cue.end : cue.start + 0.5;
        return `${index + 1}\n${formatVttTime(cue.start)} --> ${formatVttTime(end)}\n${escapeVttText(cue.text)}`;
    });
    return `WEBVTT\n\n${blocks.join('\n\n')}\n`;
}

function formatVttTime(seconds) {
    const totalMs = Math.max(0, Math.round(seconds * 1000));
    const hours = Math.floor(totalMs / 3600000);
    const minutes = Math.floor((totalMs % 3600000) / 60000);
    const secs = Math.floor((totalMs % 60000) / 1000);
    const ms = totalMs % 1000;
    const pad = (number, width) => String(number).padStart(width, '0');
    return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(secs, 2)}.${pad(ms, 3)}`;
}

// Only what WebVTT can't hold as it is: a tag start, an entity-like "&...;", and "-->".
// Blank lines would end the cue, so lines are joined without them.
function escapeVttText(text) {
    return String(text)
        .replace(/&(?=#?[a-zA-Z0-9]+;)/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/-->/g, '--&gt;')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .join('\n');
}

// A cue whose whole text is one image reference: "sprite.jpg#xywh=0,0,160,90",
// "https://cdn/thumbs/12.webp?sig=..", or any reference carrying a media fragment
const IMAGE_CUE_PATTERN = /^\S+\.(?:jpe?g|png|webp|gif|avif|bmp)(?:[?#]\S*)?$|^\S*#xywh=\S+$/i;
const THUMBNAIL_CUES_CHECKED = 50;

/**
 * A WebVTT thumbnail-preview track: cues that map time ranges to images for the
 * seek bar, with no dialogue. True only when every cue read holds an image reference.
 * @param {string} text
 * @returns {boolean}
 */
function isThumbnailTrackText(text) {
    const clean = stripBom(String(text || ''));
    if (recogniseSubtitleText(clean) !== 'vtt') {
        return false;
    }
    const blocks = clean.split(/\r?\n[ \t]*\r?\n/);
    let imageCues = 0;
    for (const block of blocks) {
        const lines = block.split(/\r?\n/);
        const timing = lines.findIndex((line) => line.includes('-->'));
        if (timing < 0) {
            continue;
        }
        const payload = lines.slice(timing + 1).map((line) => line.trim()).filter(Boolean);
        if (!payload.length) {
            continue;
        }
        if (payload.length > 1 || !IMAGE_CUE_PATTERN.test(payload[0])) {
            return false;
        }
        imageCues += 1;
        if (imageCues >= THUMBNAIL_CUES_CHECKED) {
            break;
        }
    }
    return imageCues > 0;
}

const ns = g.ST = g.ST || {};
Object.assign(ns, {
    recogniseSubtitleText,
    prepareSubtitleText,
    isThumbnailTrackText
});

})(typeof globalThis !== 'undefined' ? globalThis : window);
