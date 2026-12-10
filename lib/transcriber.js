/**
 * ElevenLabs Transcriber Module
 * Sends audio (or a whole video file) to the ElevenLabs Speech-to-Text (Scribe)
 * API and returns subtitles in SRT format.
 *
 * Adapted from Poor-Mans-Toolkits ai-subtitle-translator (MIT).
 * The key is sent only to api.elevenlabs.io in the xi-api-key header.
 */
(function (g) {
    'use strict';

    const ELEVENLABS_STT_URL = 'https://api.elevenlabs.io/v1/speech-to-text';

    const STT_MODELS = [
        { id: 'scribe_v2', label: 'Scribe v2 (Recommended)' },
        { id: 'scribe_v1', label: 'Scribe v1 (Legacy)' }
    ];

    function pad2(n) { return String(n).padStart(2, '0'); }
    function pad3(n) { return String(n).padStart(3, '0'); }

    /** Seconds (float) -> SRT timestamp HH:MM:SS,mmm */
    function secondsToSrtTime(totalSeconds) {
        let ms = Math.round(Math.max(0, Number(totalSeconds) || 0) * 1000);
        const h = Math.floor(ms / 3600000); ms -= h * 3600000;
        const m = Math.floor(ms / 60000); ms -= m * 60000;
        const s = Math.floor(ms / 1000); ms -= s * 1000;
        return `${pad2(h)}:${pad2(m)}:${pad2(s)},${pad3(ms)}`;
    }

    function decodeBase64Utf8(str) {
        try {
            const bytes = Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
            return new TextDecoder('utf-8').decode(bytes);
        } catch (e) {
            return str;
        }
    }

    /** Fallback: group word-level timestamps into readable cues. */
    function buildSrtFromWords(words, maxDuration = 4, maxChars = 84) {
        const cues = [];
        let current = null;

        for (const w of (words || [])) {
            if (!w || (w.type && w.type !== 'word')) continue;
            const text = (w.text || '').trim();
            if (!text) continue;

            const start = typeof w.start === 'number' ? w.start : (current ? current.end : 0);
            const end = typeof w.end === 'number' ? w.end : start;

            if (!current) {
                current = { start, end, text };
                continue;
            }

            const candidate = `${current.text} ${text}`;
            if (candidate.length > maxChars || end - current.start > maxDuration) {
                cues.push(current);
                current = { start, end, text };
            } else {
                current.text = candidate;
                current.end = end;
            }
        }
        if (current) cues.push(current);

        return cues
            .map((c, i) => `${i + 1}\n${secondsToSrtTime(c.start)} --> ${secondsToSrtTime(c.end)}\n${c.text}`)
            .join('\n\n');
    }

    async function readError(response) {
        try {
            const data = await response.json();
            let detail = data && (data.detail || data.message || data.error);
            if (detail && typeof detail === 'object') {
                detail = detail.message || JSON.stringify(detail);
            }
            return detail ? String(detail) : JSON.stringify(data);
        } catch (e) {
            try { return await response.text(); } catch (e2) { return ''; }
        }
    }

    /**
     * Transcribe an audio/video blob to SRT using ElevenLabs Scribe.
     * @param {string} apiKey
     * @param {Blob} mediaBlob - extracted audio, or the original video file
     * @param {Object} [opts] - { model, fileName, languageCode, signal }
     * @param {Function} [onLog] - (type, message, details)
     * @returns {Promise<{ srt: string, languageCode: string }>}
     */
    async function transcribeToSRT(apiKey, mediaBlob, opts = {}, onLog) {
        if (!apiKey || !apiKey.trim()) {
            throw new Error('ElevenLabs API key is required. Add it in Settings.');
        }
        if (!mediaBlob || !mediaBlob.size) {
            throw new Error('No audio to transcribe.');
        }

        const model = opts.model || 'scribe_v2';
        const form = new FormData();
        form.append('file', mediaBlob, opts.fileName || 'audio.wav');
        form.append('model_id', model);
        form.append('tag_audio_events', 'false');
        // ElevenLabs requires diarization + word timestamps whenever additional_formats
        // is requested; the exported SRT has no speaker labels.
        form.append('diarize', 'true');
        form.append('timestamps_granularity', 'word');
        form.append('additional_formats', JSON.stringify([{ format: 'srt' }]));
        if (opts.languageCode) form.append('language_code', opts.languageCode);

        if (onLog) {
            onLog('request', 'Sending audio to ElevenLabs Scribe',
                `Model: ${model}\nSize: ${(mediaBlob.size / (1024 * 1024)).toFixed(1)} MB`);
        }

        let response;
        try {
            response = await fetch(ELEVENLABS_STT_URL, {
                method: 'POST',
                headers: { 'xi-api-key': apiKey.trim() },
                body: form,
                signal: opts.signal
            });
        } catch (err) {
            if (err.name === 'AbortError') throw new Error('Transcription cancelled');
            throw new Error(`Network error contacting ElevenLabs (${err.message}).`);
        }

        if (!response.ok) {
            const detail = String(await readError(response)).slice(0, 300);
            if (response.status === 401) throw new Error('Invalid ElevenLabs API key. Check it in Settings.');
            if (response.status === 422) throw new Error(`ElevenLabs could not process the audio: ${detail}`);
            if (response.status === 429) throw new Error('ElevenLabs rate limit or quota exceeded. Try again later.');
            throw new Error(`ElevenLabs error ${response.status}: ${detail}`);
        }

        const data = await response.json();
        const formats = Array.isArray(data.additional_formats) ? data.additional_formats : [];
        const srtFormat = formats.find((f) => f && (f.requested_format === 'srt' || f.file_extension === 'srt')) || formats[0];

        let srt = '';
        if (srtFormat && srtFormat.content) {
            srt = srtFormat.is_base64_encoded ? decodeBase64Utf8(srtFormat.content) : srtFormat.content;
        } else if (data.words && data.words.length) {
            srt = buildSrtFromWords(data.words);
        } else if (data.text) {
            srt = `1\n00:00:00,000 --> 00:00:05,000\n${data.text}`;
        }

        if (!srt.trim()) {
            throw new Error('ElevenLabs returned no transcription. The audio may be silent or unsupported.');
        }

        if (onLog) {
            const lang = data.language_code ? ` (detected language: ${data.language_code})` : '';
            onLog('response', `Transcription received${lang}`, `${(srt.match(/-->/g) || []).length} subtitle cues generated`);
        }

        return { srt, languageCode: data.language_code || '' };
    }

    const ns = g.ST = g.ST || {};
    Object.assign(ns, { transcribeToSRT, buildSrtFromWords, STT_MODELS });
})(typeof globalThis !== 'undefined' ? globalThis : window);
