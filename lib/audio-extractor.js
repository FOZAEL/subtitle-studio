/**
 * Audio Extractor
 * Pulls a mono 16 kHz WAV out of a video file using the browser's own decoders
 * (no ffmpeg.wasm: MV3 extensions can't load remote code, and bundling the core
 * would add ~31 MB). Decoding into a 16 kHz AudioContext resamples during decode,
 * which keeps memory at ~4 bytes/sample/channel instead of the source rate.
 *
 * If the container/codec can't be decoded (e.g. some MKV/AC3 files) or the file is
 * too large to decode in memory, the original file is returned and uploaded as-is:
 * ElevenLabs accepts video files directly, it is just a bigger upload.
 */
(function (g) {
    'use strict';

    const TARGET_RATE = 16000;
    const MAX_DECODE_BYTES = 1024 * 1024 * 1024;   // 1 GB file read into memory
    const MAX_DECODE_SECONDS = 3 * 60 * 60;        // 3 h of 16 kHz audio ≈ 1.4 GB float

    function getMediaDuration(file) {
        return new Promise((resolve) => {
            const url = URL.createObjectURL(file);
            const el = document.createElement('video');
            el.preload = 'metadata';
            const done = (value) => {
                URL.revokeObjectURL(url);
                el.removeAttribute('src');
                resolve(value);
            };
            el.onloadedmetadata = () => done(isFinite(el.duration) ? el.duration : 0);
            el.onerror = () => done(0);
            setTimeout(() => done(0), 15000);
            el.src = url;
        });
    }

    function encodeWavMono16(samples, sampleRate) {
        const buffer = new ArrayBuffer(44 + samples.length * 2);
        const view = new DataView(buffer);
        const writeStr = (offset, str) => {
            for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
        };
        writeStr(0, 'RIFF');
        view.setUint32(4, 36 + samples.length * 2, true);
        writeStr(8, 'WAVE');
        writeStr(12, 'fmt ');
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true);              // PCM
        view.setUint16(22, 1, true);              // mono
        view.setUint32(24, sampleRate, true);
        view.setUint32(28, sampleRate * 2, true); // byte rate
        view.setUint16(32, 2, true);              // block align
        view.setUint16(34, 16, true);             // bits per sample
        writeStr(36, 'data');
        view.setUint32(40, samples.length * 2, true);

        const pcm = new Int16Array(buffer, 44, samples.length);
        for (let i = 0; i < samples.length; i++) {
            const s = Math.max(-1, Math.min(1, samples[i]));
            pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        return new Blob([buffer], { type: 'audio/wav' });
    }

    /**
     * @param {File} file - video or audio file
     * @param {Function} [onStatus] - (message) progress text
     * @returns {Promise<{ blob: Blob, fileName: string, extracted: boolean, duration: number }>}
     */
    async function extractAudio(file, onStatus) {
        const baseName = file.name.replace(/\.[^.]+$/, '') || 'audio';
        const passthrough = (reason, duration) => {
            if (onStatus) onStatus(`${reason} Uploading the original file instead.`);
            return { blob: file, fileName: file.name, extracted: false, duration };
        };

        if (onStatus) onStatus('Reading media info…');
        const duration = await getMediaDuration(file);

        if (file.size > MAX_DECODE_BYTES || duration > MAX_DECODE_SECONDS) {
            return passthrough('File is too large to extract audio in the browser.', duration);
        }

        const Ctx = g.AudioContext || g.webkitAudioContext;
        if (!Ctx) {
            return passthrough('Audio decoding is unavailable.', duration);
        }

        let ctx;
        try {
            if (onStatus) onStatus('Loading video into memory…');
            const data = await file.arrayBuffer();

            if (onStatus) onStatus('Decoding audio track…');
            ctx = new Ctx({ sampleRate: TARGET_RATE });
            const audio = await ctx.decodeAudioData(data);

            if (onStatus) onStatus('Encoding mono 16 kHz audio…');
            let mono;
            if (audio.numberOfChannels === 1) {
                mono = audio.getChannelData(0);
            } else {
                mono = new Float32Array(audio.length);
                const gain = 1 / audio.numberOfChannels;
                for (let c = 0; c < audio.numberOfChannels; c++) {
                    const ch = audio.getChannelData(c);
                    for (let i = 0; i < ch.length; i++) mono[i] += ch[i] * gain;
                }
            }

            const blob = encodeWavMono16(mono, audio.sampleRate);
            return { blob, fileName: `${baseName}.wav`, extracted: true, duration: duration || audio.duration };
        } catch (err) {
            console.warn('Audio extraction failed:', err);
            return passthrough('This format could not be decoded in the browser.', duration);
        } finally {
            if (ctx) ctx.close().catch(() => {});
        }
    }

    function isMediaFile(file) {
        if (!file) return false;
        if (/^(video|audio)\//.test(file.type)) return true;
        return /\.(mp4|m4v|mkv|mov|webm|avi|wmv|flv|ts|m2ts|mp3|m4a|aac|wav|flac|ogg|opus)$/i.test(file.name);
    }

    const ns = g.ST = g.ST || {};
    Object.assign(ns, { extractAudio, isMediaFile });
})(typeof globalThis !== 'undefined' ? globalThis : window);
