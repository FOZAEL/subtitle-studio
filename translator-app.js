/**
 * Subtitle Studio — translator page logic.
 * Reuses lib/parser.js, lib/batcher.js and lib/translator.js (window.ST).
 */
document.addEventListener('DOMContentLoaded', () => {
    const dropzone = document.getElementById('dropzone');
    const browseBtn = document.getElementById('browse-btn');
    const fileInput = document.getElementById('file-input');
    const sourceInfo = document.getElementById('source-info');
    const sourceName = document.getElementById('source-name');
    const sourceDetail = document.getElementById('source-detail');
    const sourcePreview = document.getElementById('source-preview');
    const sourceError = document.getElementById('source-error');
    const replaceBtn = document.getElementById('replace-btn');

    const apiKeyInput = document.getElementById('api-key');
    const toggleKeyBtn = document.getElementById('toggle-key-btn');
    const languageSelect = document.getElementById('target-language');
    const modelSelect = document.getElementById('model-select');
    const refreshModelsBtn = document.getElementById('refresh-models-btn');
    const modelStatus = document.getElementById('model-status');
    const batchSizeSelect = document.getElementById('batch-size');

    const startBtn = document.getElementById('start-btn');
    const cancelBtn = document.getElementById('cancel-btn');
    const progressWrap = document.getElementById('progress-wrap');
    const progressFill = document.getElementById('progress-fill');
    const progressStatus = document.getElementById('progress-status');
    const progressPercent = document.getElementById('progress-percent');
    const translateError = document.getElementById('translate-error');
    const logDetails = document.getElementById('log-details');
    const logList = document.getElementById('log-list');

    const resultCard = document.getElementById('result-card');
    const resultSummary = document.getElementById('result-summary');
    const resultPreview = document.getElementById('result-preview');
    const loadVideoBtn = document.getElementById('load-video-btn');
    const downloadSrtBtn = document.getElementById('download-srt-btn');
    const downloadVttBtn = document.getElementById('download-vtt-btn');
    const loadFeedback = document.getElementById('load-feedback');

    const elevenLabsKeyInput = document.getElementById('elevenlabs-key');
    const toggleElevenLabsKeyBtn = document.getElementById('toggle-elevenlabs-key-btn');
    const sttModelSelect = document.getElementById('stt-model');
    const sttLanguageInput = document.getElementById('stt-language');
    const mediaProgress = document.getElementById('media-progress');
    const mediaName = document.getElementById('media-name');
    const mediaStatus = document.getElementById('media-status');
    const mediaCancelBtn = document.getElementById('media-cancel-btn');
    const mediaSteps = {
        download: document.getElementById('media-step-download'),
        extract: document.getElementById('media-step-extract'),
        transcribe: document.getElementById('media-step-transcribe'),
        ready: document.getElementById('media-step-ready')
    };

    const SETTINGS_KEYS = [
        'geminiApiKey', 'targetLanguage', 'geminiModel', 'batchSize', 'cachedGeminiModels',
        'elevenLabsApiKey', 'sttModel', 'sttLanguage'
    ];
    const MAX_LOG_ITEMS = 200;

    const params = new URLSearchParams(window.location.search);
    const sourceSubtitleId = params.get('subtitleId') || '';
    const sourceTabId = params.get('tabId') ? Number(params.get('tabId')) : null;
    // Opened from the on-video "AI Subtitles" button: transcribe this stream, then
    // translate and load the result back onto the video without further clicks.
    const remoteMedia = params.get('mediaSrc')
        ? { src: params.get('mediaSrc'), referer: params.get('referer') || '', title: params.get('title') || 'video' }
        : null;
    const autoFlow = params.get('auto') === '1';

    const state = {
        source: null,          // { fileName, parsed }
        running: false,
        controller: null,
        mediaController: null, // AbortController for an in-progress video import
        pendingRemote: false,  // waiting for an ElevenLabs key before starting remoteMedia
        remoteFailed: false,   // stream download failed; Retry resumes from cached segments
        resume: null,          // { key, batches, completedBatches, entries }
        result: null           // { entries, srtText, vttText, baseName, langCode, translationId }
    };


    // -----------------------------------------------------------------
    // Collapsible step cards (state remembered per step)
    // -----------------------------------------------------------------
    const STEP_KEYS = ['source', 'settings', 'translate', 'result'];
    const STEPS_STORE = 'ss.translator.collapsedSteps';
    const steps = {};
    const CHEVRON = '<svg viewBox="0 0 24 24"><path d="M7.4 8.6 12 13.2l4.6-4.6L18 10l-6 6-6-6z"/></svg>';

    function loadCollapsedSteps() {
        try { return JSON.parse(localStorage.getItem(STEPS_STORE) || '{}') || {}; } catch (e) { return {}; }
    }

    function initCollapsibleSteps() {
        const saved = loadCollapsedSteps();
        document.querySelectorAll('.main > section.card').forEach((card, i) => {
            const key = STEP_KEYS[i] || `step${i}`;
            const head = card.querySelector('.card-head');
            if (!head) return;

            const body = document.createElement('div');
            body.className = 'card-body';
            while (head.nextSibling) body.appendChild(head.nextSibling);
            card.appendChild(body);

            const mini = document.createElement('span');
            mini.className = 'step-mini';
            const chevron = document.createElement('span');
            chevron.className = 'step-chevron';
            chevron.innerHTML = CHEVRON;
            head.append(mini, chevron);
            head.classList.add('collapsible');
            head.setAttribute('role', 'button');
            head.setAttribute('aria-expanded', 'true');
            head.tabIndex = 0;

            const step = {
                key, card, head, body, mini, collapsed: false, animating: false,
                h: window.MS ? window.MS.spring(0, { k: 360 }) : null
            };
            steps[key] = step;

            head.addEventListener('click', (e) => {
                if (e.target.closest('a, button, input, select, textarea')) return;
                setStepCollapsed(key, !step.collapsed);
            });
            head.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setStepCollapsed(key, !step.collapsed);
                }
            });
            if (step.h) window.MS.onFrame(() => renderStep(step));
            if (saved[key]) setStepCollapsed(key, true, { instant: true, persist: false });
        });
        updateStepMinis();
    }

    function renderStep(step) {
        if (!step.animating) return;
        const v = Math.max(0, step.h.v);
        step.body.style.height = `${v}px`;
        step.body.style.opacity = String(Math.min(1, v / 80));
        if (step.h.settled) {
            step.animating = false;
            if (!step.collapsed) {
                // Back to natural height so dynamic content (progress, logs) can grow
                step.body.style.height = '';
                step.body.style.overflow = '';
                step.body.style.opacity = '';
            }
        }
    }

    function setStepCollapsed(key, collapsed, { instant = false, persist = true } = {}) {
        const step = steps[key];
        if (!step || step.collapsed === collapsed) return;
        step.collapsed = collapsed;
        step.card.classList.toggle('collapsed', collapsed);
        step.head.setAttribute('aria-expanded', String(!collapsed));
        updateStepMinis();

        if (persist) {
            const saved = loadCollapsedSteps();
            saved[key] = collapsed;
            try { localStorage.setItem(STEPS_STORE, JSON.stringify(saved)); } catch (e) { /* ignore */ }
        }

        if (!step.h || instant || window.MS.reduced()) {
            step.animating = false;
            step.body.style.height = collapsed ? '0px' : '';
            step.body.style.overflow = collapsed ? 'hidden' : '';
            step.body.style.opacity = collapsed ? '0' : '';
            return;
        }
        const from = step.body.offsetHeight;
        const to = collapsed ? 0 : step.body.scrollHeight;
        step.body.style.overflow = 'hidden';
        step.h.snap(from);
        step.h.to(to);
        step.animating = true;
    }

    /** Re-open a step that needs attention (an error, a missing key, a result). */
    function expandStep(key) {
        setStepCollapsed(key, false);
    }

    /** One-line summaries shown in a collapsed step's header. */
    function updateStepMinis() {
        if (steps.source) steps.source.mini.textContent = state.source ? state.source.fileName : '';
        if (steps.settings) {
            const lang = languageSelect.selectedOptions[0]?.textContent || '';
            steps.settings.mini.textContent = [lang, modelSelect.value].filter(Boolean).join(' · ');
        }
        if (steps.translate) {
            steps.translate.mini.textContent = progressWrap.classList.contains('hidden')
                ? ''
                : `${progressPercent.textContent}${state.running ? ' · running' : ''}`;
        }
        if (steps.result) {
            steps.result.mini.textContent = state.result
                ? `${state.result.entries.length} lines · ${state.result.languageName}`
                : '';
        }
    }

    // Start only after the step-collapsing constants above exist (TDZ)
    void boot();

    async function boot() {
        if (window.MS) {
            document.querySelectorAll('.btn').forEach((el) => window.MS.pressable(el, 0.97));
        }
        initCollapsibleSteps();
        populateLanguages();
        populateSttModels();
        await loadSettings();
        wireEvents();

        if (sourceSubtitleId) {
            await loadFromExtension(sourceSubtitleId);
        }

        if (remoteMedia) {
            void importRemoteMedia();
        }

        updateStartState();
    }

    function populateLanguages() {
        const names = window.ST.LANGUAGE_NAMES;
        Object.keys(names)
            .sort((a, b) => names[a].localeCompare(names[b]))
            .forEach((code) => {
                const option = document.createElement('option');
                option.value = code;
                option.textContent = names[code];
                languageSelect.appendChild(option);
            });
        languageSelect.value = 'persian';
    }

    function populateSttModels() {
        (window.ST.STT_MODELS || []).forEach((m) => {
            const option = document.createElement('option');
            option.value = m.id;
            option.textContent = m.label;
            sttModelSelect.appendChild(option);
        });
    }

    function populateModelOptions(models, preferredModel) {
        if (!Array.isArray(models) || models.length === 0) {
            return;
        }

        // Filter out non-translation models (embeddings, imagen, aqa, bison, thinking, etc.)
        const translationModels = models.filter((m) => {
            return window.ST.isTranslationModel ? window.ST.isTranslationModel(m) : true;
        });

        if (translationModels.length === 0) {
            return;
        }

        // Ensure all models are categorized, badged, and annotated (even if loaded from old cache)
        const enrichedModels = translationModels.map((m) => {
            const classification = window.ST.classifyModel ? window.ST.classifyModel(m) : {};
            return {
                ...m,
                ...classification
            };
        });

        const sortedModels = window.ST.sortModels ? window.ST.sortModels(enrichedModels) : enrichedModels;
        const currentVal = preferredModel || modelSelect.value;
        modelSelect.innerHTML = '';

        // Group models into optgroups
        const groups = {};
        sortedModels.forEach((m) => {
            const cat = m.categoryLabel || 'Available Models';
            if (!groups[cat]) {
                groups[cat] = [];
            }
            groups[cat].push(m);
        });

        Object.entries(groups).forEach(([groupLabel, groupModels]) => {
            const optgroup = document.createElement('optgroup');
            optgroup.label = groupLabel;
            groupModels.forEach((m) => {
                const opt = document.createElement('option');
                opt.value = m.id;
                const badge = m.badge ? ` ${m.badge}` : '';
                opt.textContent = `${m.displayName || m.id}${badge}`;
                if (m.disabled) {
                    opt.disabled = true;
                }
                if (m.description) {
                    opt.title = m.description;
                }
                optgroup.appendChild(opt);
            });
            modelSelect.appendChild(optgroup);
        });

        // Determine which model to select:
        // 1. If preferred model exists AND is not disabled, select it
        const preferredMatch = sortedModels.find((m) => m.id === currentVal && !m.disabled);
        if (preferredMatch) {
            modelSelect.value = preferredMatch.id;
        } else {
            // 2. Otherwise select the first recommended enabled model (prefer gemini-2.0-flash)
            const defaultModel =
                sortedModels.find((m) => !m.disabled && m.id === 'gemini-2.0-flash') ||
                sortedModels.find((m) => !m.disabled && m.category === 'recommended') ||
                sortedModels.find((m) => !m.disabled) ||
                sortedModels[0];

            if (defaultModel) {
                modelSelect.value = defaultModel.id;
                // If previous choice was invalid/disabled/deprecated, save updated model
                if (currentVal && currentVal !== defaultModel.id) {
                    void chrome.storage.local.set({ geminiModel: defaultModel.id });
                    setModelStatus(`Auto-selected ${defaultModel.displayName || defaultModel.id} (Recommended).`, 'success');
                }
            }
        }

        if (modelSelect.value) {
            window.ST.setModel(modelSelect.value);
        }
    }

    let modelStatusTimer = null;
    function setModelStatus(msg, type = '') {
        if (!modelStatus) return;
        clearTimeout(modelStatusTimer);
        modelStatus.textContent = msg;
        modelStatus.className = 'field-hint' + (type ? ` status-${type}` : '');
        if (type === 'success') {
            modelStatusTimer = setTimeout(() => {
                modelStatus.textContent = '';
                modelStatus.className = 'field-hint';
            }, 3500);
        }
    }

    async function refreshModels(options = {}) {
        const apiKey = apiKeyInput.value.trim();
        if (!apiKey) {
            if (!options.silent) {
                setModelStatus('Please enter an API key to fetch models.', 'warning');
            }
            return;
        }

        if (refreshModelsBtn) {
            refreshModelsBtn.disabled = true;
        }
        if (!options.silent) {
            setModelStatus('Fetching models from Google AI Studio…');
        }

        try {
            const models = await window.ST.fetchModels(apiKey);
            if (models && models.length > 0) {
                const prevModel = modelSelect.value;
                populateModelOptions(models, prevModel);
                await chrome.storage.local.set({
                    cachedGeminiModels: models,
                    geminiModel: modelSelect.value
                });
                if (!options.silent) {
                    setModelStatus(`Loaded ${models.length} current models.`, 'success');
                } else {
                    setModelStatus('');
                }
            } else if (!options.silent) {
                setModelStatus('No generative models found for this API key.', 'warning');
            }
        } catch (err) {
            console.warn('Failed to fetch Gemini models:', err);
            if (!options.silent) {
                setModelStatus(err.message || 'Failed to fetch models.', 'error');
            }
        } finally {
            if (refreshModelsBtn) {
                refreshModelsBtn.disabled = false;
            }
        }
    }

    async function loadSettings() {
        const stored = await chrome.storage.local.get(SETTINGS_KEYS);
        if (stored.geminiApiKey) {
            apiKeyInput.value = stored.geminiApiKey;
        }
        if (stored.targetLanguage && window.ST.LANGUAGE_NAMES[stored.targetLanguage]) {
            languageSelect.value = stored.targetLanguage;
        }
        if (stored.batchSize) {
            batchSizeSelect.value = String(stored.batchSize);
        }
        if (stored.elevenLabsApiKey) {
            elevenLabsKeyInput.value = stored.elevenLabsApiKey;
        }
        if (stored.sttModel && (window.ST.STT_MODELS || []).some((m) => m.id === stored.sttModel)) {
            sttModelSelect.value = stored.sttModel;
        }
        if (stored.sttLanguage) {
            sttLanguageInput.value = stored.sttLanguage;
        }

        const initialModels = Array.isArray(stored.cachedGeminiModels) && stored.cachedGeminiModels.length > 0
            ? stored.cachedGeminiModels
            : (window.ST.FALLBACK_MODELS || []);
        populateModelOptions(initialModels, stored.geminiModel);

        if (stored.geminiApiKey) {
            void refreshModels({ silent: true });
        }
    }

    function saveSettings() {
        void chrome.storage.local.set({
            geminiApiKey: apiKeyInput.value.trim(),
            targetLanguage: languageSelect.value,
            geminiModel: modelSelect.value,
            batchSize: Number(batchSizeSelect.value),
            elevenLabsApiKey: elevenLabsKeyInput.value.trim(),
            sttModel: sttModelSelect.value,
            sttLanguage: sttLanguageInput.value.trim()
        });
        updateStepMinis();
    }

    function wireEvents() {
        browseBtn.addEventListener('click', () => fileInput.click());
        replaceBtn.addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', () => {
            const file = fileInput.files[0];
            fileInput.value = '';
            if (file) {
                void loadFromFile(file);
            }
        });

        ['dragenter', 'dragover'].forEach((eventName) => {
            dropzone.addEventListener(eventName, (event) => {
                event.preventDefault();
                dropzone.classList.add('dragover');
            });
        });
        ['dragleave', 'drop'].forEach((eventName) => {
            dropzone.addEventListener(eventName, (event) => {
                event.preventDefault();
                dropzone.classList.remove('dragover');
            });
        });
        dropzone.addEventListener('drop', (event) => {
            const file = event.dataTransfer?.files?.[0];
            if (file) {
                void loadFromFile(file);
            }
        });
        dropzone.addEventListener('click', () => fileInput.click());

        toggleKeyBtn.addEventListener('click', () => {
            const hidden = apiKeyInput.type === 'password';
            apiKeyInput.type = hidden ? 'text' : 'password';
            toggleKeyBtn.textContent = hidden ? 'Hide' : 'Show';
        });

        apiKeyInput.addEventListener('input', updateStartState);
        apiKeyInput.addEventListener('change', () => {
            saveSettings();
            if (apiKeyInput.value.trim()) {
                void refreshModels({ silent: false });
            }
        });
        apiKeyInput.addEventListener('paste', () => {
            setTimeout(() => {
                saveSettings();
                if (apiKeyInput.value.trim()) {
                    void refreshModels({ silent: false });
                }
            }, 100);
        });

        toggleElevenLabsKeyBtn.addEventListener('click', () => {
            const hidden = elevenLabsKeyInput.type === 'password';
            elevenLabsKeyInput.type = hidden ? 'text' : 'password';
            toggleElevenLabsKeyBtn.textContent = hidden ? 'Hide' : 'Show';
        });
        [elevenLabsKeyInput, sttLanguageInput, sttModelSelect].forEach((el) => el.addEventListener('change', saveSettings));
        elevenLabsKeyInput.addEventListener('change', () => {
            if (state.pendingRemote && elevenLabsKeyInput.value.trim()) {
                void importRemoteMedia();
            }
        });
        mediaCancelBtn.addEventListener('click', () => {
            if (state.mediaController) {
                state.mediaController.abort();
            } else if (state.remoteFailed) {
                void importRemoteMedia();
            }
        });

        if (refreshModelsBtn) {
            refreshModelsBtn.addEventListener('click', () => {
                void refreshModels({ silent: false });
            });
        }

        [languageSelect, modelSelect, batchSizeSelect].forEach((el) => {
            el.addEventListener('change', () => {
                if (el === modelSelect) {
                    window.ST.setModel(modelSelect.value);
                }
                saveSettings();
                updateResumeAvailability();
            });
        });

        startBtn.addEventListener('click', () => void startTranslation());
        cancelBtn.addEventListener('click', () => {
            state.controller?.abort();
            cancelBtn.disabled = true;
            cancelBtn.textContent = 'Cancelling…';
        });

        loadVideoBtn.addEventListener('click', () => void loadOnVideo());
        downloadSrtBtn.addEventListener('click', () => downloadResult('srt'));
        downloadVttBtn.addEventListener('click', () => downloadResult('vtt'));
    }

    // -----------------------------------------------------------------
    // Source loading
    // -----------------------------------------------------------------
    async function loadFromExtension(subtitleId) {
        try {
            const response = await chrome.runtime.sendMessage({
                action: 'saveSubtitle',
                subtitleId
            });

            if (!response?.success) {
                showSourceError(
                    (response?.error || 'The captured subtitle is no longer available.')
                    + ' You can drop the file here manually instead.'
                );
                return;
            }

            const text = base64ToText(response.subtitle.blobBytes);
            setSource(response.subtitle.fileName, text);
            if (state.source) {
                // Lets the page's dock tell this episode's translation from the next one's
                state.source.sourceUrl = response.subtitle.sourceUrl || '';
                state.source.pageUrl = response.subtitle.pageUrl || '';
            }
        } catch (error) {
            showSourceError('Could not fetch the subtitle from the extension. Drop the file here manually instead.');
        }
    }

    function loadFromFile(file) {
        if (window.ST.isMediaFile(file)) {
            return importMedia(file);
        }
        return new Promise((resolve) => {
            const reader = new FileReader();
            reader.onload = () => {
                setSource(file.name, String(reader.result || ''));
                resolve();
            };
            reader.readAsText(file);
        });
    }

    function setSource(fileName, text) {
        hideSourceError();

        const content = text.replace(/^\uFEFF/, '');
        const parsed = window.ST.parseSubtitle(content);

        if (!parsed.entries.length) {
            showSourceError(`Could not read any subtitle lines from "${fileName}". Only SRT and VTT files are supported.`);
            return;
        }

        state.source = { fileName, parsed };
        state.resume = null;
        state.result = null;
        resultCard.classList.add('hidden');

        sourceName.textContent = fileName;
        sourceDetail.textContent = `${parsed.format.toUpperCase()} · ${parsed.entries.length} lines`;
        sourcePreview.textContent = window.ST.createPreview(parsed.entries, 8);

        dropzone.classList.add('hidden');
        sourceInfo.classList.remove('hidden');
        updateStartState();
        updateStepMinis();
    }

    // -----------------------------------------------------------------
    // Video import: extract audio -> ElevenLabs Scribe -> SRT source
    // -----------------------------------------------------------------
    function setMediaStep(step, status) {
        const el = mediaSteps[step];
        el.classList.remove('active', 'done', 'failed');
        if (status) el.classList.add(status);
    }

    function requireElevenLabsKey() {
        const apiKey = elevenLabsKeyInput.value.trim();
        if (!apiKey) {
            showSourceError('To generate subtitles from a video, add your ElevenLabs API key in Settings (step 2) — it starts automatically once the key is entered.');
            expandStep('settings');
            elevenLabsKeyInput.focus();
            elevenLabsKeyInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        return apiKey;
    }

    function showMediaProgress(name, withDownload) {
        dropzone.classList.add('hidden');
        sourceInfo.classList.add('hidden');
        mediaProgress.classList.remove('hidden');
        mediaName.textContent = name;
        mediaCancelBtn.textContent = 'Cancel';
        mediaSteps.download.hidden = !withDownload;
        Object.keys(mediaSteps).forEach((k) => setMediaStep(k, null));
        logDetails.classList.remove('hidden');
    }

    async function importRemoteMedia() {
        if (state.running || state.mediaController) {
            return;
        }
        hideSourceError();
        if (!requireElevenLabsKey()) {
            state.pendingRemote = true;
            return;
        }
        state.pendingRemote = false;
        saveSettings();

        const controller = new AbortController();
        state.mediaController = controller;
        state.remoteFailed = false;
        updateStartState();
        showMediaProgress(remoteMedia.title, true);
        setMediaStep('download', 'active');

        let file;
        try {
            // Replay the video page's Referer/Origin for this tab's requests
            await chrome.runtime.sendMessage({
                action: 'prepareStreamAccess',
                src: remoteMedia.src,
                referer: remoteMedia.referer
            }).catch(() => {});

            file = await window.ST.downloadMedia(remoteMedia.src, {
                title: remoteMedia.title,
                signal: controller.signal,
                onProgress: (text) => { mediaStatus.textContent = text; }
            });
            setMediaStep('download', 'done');
            addLog('info', `Downloaded stream (${(file.size / 1048576).toFixed(1)} MB)`, remoteMedia.src);
        } catch (error) {
            setMediaStep('download', 'failed');
            const cancelled = error.name === 'AbortError';
            addLog(cancelled ? 'waiting' : 'error', cancelled ? 'Download paused' : error.message);
            // Keep the panel: Retry resumes from the segments already downloaded
            state.remoteFailed = true;
            mediaCancelBtn.textContent = 'Retry download';
            mediaStatus.textContent = cancelled
                ? 'Download paused. Press Retry to continue where it stopped.'
                : (error.status === 429
                    ? `The video server is still rate limiting (${error.message}). Wait a minute, then press Retry — finished segments are kept.`
                    : `Download failed: ${error.message}. Press Retry to continue, or replay the video and press "AI Subtitles" again if the link expired.`);
            dropzone.classList.remove('hidden');
            state.mediaController = null;
            updateStartState();
            return;
        }

        state.remoteFailed = false;

        state.mediaController = null;
        await importMedia(file, { keepProgress: true });
    }

    async function importMedia(file, options = {}) {
        if (state.running || state.mediaController) {
            return;
        }
        hideSourceError();

        const apiKey = requireElevenLabsKey();
        if (!apiKey) {
            return;
        }
        saveSettings();

        const controller = new AbortController();
        state.mediaController = controller;
        updateStartState();

        if (!options.keepProgress) {
            showMediaProgress(file.name, false);
        }

        let step = 'extract';
        try {
            setMediaStep('extract', 'active');
            const audio = await window.ST.extractAudio(file, (msg) => { mediaStatus.textContent = msg; });
            if (controller.signal.aborted) throw new Error('Transcription cancelled');
            setMediaStep('extract', 'done');
            addLog('info', audio.extracted
                ? `Extracted audio (${(audio.blob.size / 1048576).toFixed(1)} MB WAV)`
                : `Using original file for transcription (${(file.size / 1048576).toFixed(1)} MB)`);

            step = 'transcribe';
            setMediaStep('transcribe', 'active');
            const minutes = audio.duration ? ` (~${Math.max(1, Math.round(audio.duration / 60))} min of audio)` : '';
            mediaStatus.textContent = `Uploading and transcribing${minutes}… this can take a few minutes.`;

            const languageCode = sttLanguageInput.value.trim().toLowerCase();
            const result = await window.ST.transcribeToSRT(apiKey, audio.blob, {
                model: sttModelSelect.value,
                fileName: audio.fileName,
                languageCode: languageCode || undefined,
                signal: controller.signal
            }, (type, message, details) => addLog(type, message, details));
            setMediaStep('transcribe', 'done');
            setMediaStep('ready', 'done');

            const baseName = file.name.replace(/\.[^.]+$/, '') || 'transcript';
            const langSuffix = result.languageCode ? `.${result.languageCode}` : '';
            mediaProgress.classList.add('hidden');
            setSource(`${baseName}${langSuffix}.srt`, result.srt);
            sourcePreview.closest('details').open = true;

            if (autoFlow && options.keepProgress) {
                if (apiKeyInput.value.trim()) {
                    queueMicrotask(() => void startTranslation());
                } else {
                    showSourceError('Subtitles generated. Add your Gemini API key in Settings, then press Start translation.');
                }
            }
        } catch (error) {
            setMediaStep(step, 'failed');
            const cancelled = error.name === 'AbortError' || error.message === 'Transcription cancelled';
            addLog(cancelled ? 'waiting' : 'error', cancelled ? 'Video import cancelled' : error.message);
            mediaProgress.classList.add('hidden');
            if (state.source) {
                sourceInfo.classList.remove('hidden');
            }
            showSourceError(cancelled ? 'Video import cancelled.' : error.message);
        } finally {
            state.mediaController = null;
            updateStartState();
        }
    }

    function showSourceError(message) {
        expandStep('source');
        sourceError.textContent = message;
        sourceError.classList.remove('hidden');
        dropzone.classList.remove('hidden');
    }

    function hideSourceError() {
        sourceError.textContent = '';
        sourceError.classList.add('hidden');
    }

    // -----------------------------------------------------------------
    // Translation
    // -----------------------------------------------------------------
    function updateStartState() {
        startBtn.disabled = state.running || Boolean(state.mediaController) || !state.source || !apiKeyInput.value.trim();
        updateResumeAvailability();
    }

    function resumeKey() {
        if (!state.source) {
            return '';
        }
        return [state.source.fileName, languageSelect.value, modelSelect.value, batchSizeSelect.value].join('|');
    }

    function updateResumeAvailability() {
        if (state.running) {
            return;
        }
        const canResume = state.resume && state.resume.key === resumeKey();
        startBtn.textContent = canResume
            ? `Resume translation (from batch ${state.resume.completedBatches + 1})`
            : 'Start translation';
    }

    async function startTranslation() {
        if (state.running || !state.source) {
            return;
        }

        const apiKey = apiKeyInput.value.trim();
        if (!apiKey) {
            return;
        }

        saveSettings();
        hideTranslateError();

        const langCode = languageSelect.value;
        const canResume = state.resume && state.resume.key === resumeKey();
        const batches = canResume
            ? state.resume.batches
            : window.ST.createBatches(state.source.parsed.entries, Number(batchSizeSelect.value));
        const startFromBatch = canResume ? state.resume.completedBatches : 0;
        const existingEntries = canResume ? state.resume.entries : [];

        window.ST.setModel(modelSelect.value);

        state.running = true;
        state.controller = new AbortController();
        startBtn.disabled = true;
        cancelBtn.classList.remove('hidden');
        cancelBtn.disabled = false;
        cancelBtn.textContent = 'Cancel';
        progressWrap.classList.remove('hidden');
        expandStep('translate');
        logDetails.classList.remove('hidden');
        if (!canResume) {
            logList.innerHTML = '';
        }
        setProgress(startFromBatch, batches.length, 'Starting…');

        try {
            const translatedEntries = await window.ST.translateAllBatches(
                apiKey,
                batches,
                langCode,
                (completed, total, entriesInBatch, statusText) => {
                    setProgress(completed, total, statusText);
                },
                state.controller.signal,
                (type, message, details, batchInfo) => addLog(type, message, details, batchInfo),
                (completedBatches, entriesSoFar) => {
                    state.resume = {
                        key: resumeKey(),
                        batches,
                        completedBatches,
                        entries: [...entriesSoFar]
                    };
                },
                startFromBatch,
                existingEntries
            );

            state.resume = null;
            await finishTranslation(translatedEntries, langCode);
        } catch (error) {
            const cancelled = error.message === 'Translation cancelled';
            addLog(cancelled ? 'waiting' : 'error', cancelled ? 'Translation cancelled' : error.message);
            const isOverloaded = error.message.includes('503') || error.message.includes('overloaded');
            const hint = isOverloaded
                ? ' Tip: The selected model is currently overloaded. You can select another model (e.g. Gemini 2.0 Flash) in Settings and click Resume.'
                : '';
            showTranslateError(
                cancelled
                    ? 'Translation cancelled. Your progress is kept — press Resume to continue.'
                    : `${error.message} — your progress is kept, press Resume to continue.${hint}`
            );
        } finally {
            state.running = false;
            state.controller = null;
            cancelBtn.classList.add('hidden');
            updateStartState();
        }
    }

    function setProgress(completed, total, statusText) {
        const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
        progressFill.style.width = `${percent}%`;
        progressPercent.textContent = `${percent}%`;
        if (statusText) {
            progressStatus.textContent = statusText;
        }
        updateStepMinis();
    }

    function addLog(type, message, details, batchInfo) {
        const item = document.createElement('div');
        item.className = `log-item ${type}`;

        const head = document.createElement('div');
        head.className = 'log-head';

        const typeEl = document.createElement('span');
        typeEl.className = 'log-type';
        typeEl.textContent = type;

        const messageEl = document.createElement('span');
        messageEl.textContent = batchInfo ? `[${batchInfo}] ${message}` : message;

        head.appendChild(typeEl);
        head.appendChild(messageEl);
        item.appendChild(head);

        if (details) {
            const pre = document.createElement('pre');
            pre.dir = 'auto';
            pre.textContent = details;
            item.appendChild(pre);
        }

        logList.prepend(item);
        while (logList.children.length > MAX_LOG_ITEMS) {
            logList.lastChild.remove();
        }
    }

    function showTranslateError(message) {
        translateError.textContent = message;
        translateError.classList.remove('hidden');
    }

    function hideTranslateError() {
        translateError.textContent = '';
        translateError.classList.add('hidden');
    }

    // -----------------------------------------------------------------
    // Result
    // -----------------------------------------------------------------
    async function finishTranslation(entries, langCode) {
        const parsed = state.source.parsed;
        const header = parsed.format === 'vtt' ? parsed.header : 'WEBVTT';
        const srtText = window.ST.generateSRT(entries);
        const vttText = window.ST.generateVTT(entries, header);
        const baseName = state.source.fileName.replace(/\.(srt|vtt)$/i, '');
        const languageName = window.ST.getLanguageName(langCode);

        state.result = {
            entries,
            srtText,
            vttText,
            baseName,
            langCode,
            languageName,
            translationId: ''
        };

        setProgress(1, 1, 'Translation complete');
        resultSummary.textContent = `${entries.length} lines translated to ${languageName}.`;
        resultPreview.textContent = window.ST.createPreview(entries, 8);
        resultCard.classList.remove('hidden');
        expandStep('result');
        updateStepMinis();
        loadFeedback.classList.add('hidden');

        // Hand the translation to the background so the popup and the
        // on-page loader button can use it, too.
        if (typeof sourceTabId === 'number' && Number.isFinite(sourceTabId)) {
            try {
                const response = await chrome.runtime.sendMessage({
                    action: 'storeTranslation',
                    tabId: sourceTabId,
                    fileName: `${baseName}.${langCode}.srt`,
                    language: langCode,
                    languageName,
                    sourceFileName: state.source.fileName,
                    sourceUrl: state.source.sourceUrl || '',
                    pageUrl: state.source.pageUrl || '',
                    vttText,
                    srtText
                });

                if (response?.success) {
                    state.result.translationId = response.translationId;
                }
            } catch (error) {
                // Storing is best-effort; downloads still work.
            }
            loadVideoBtn.classList.remove('hidden');
        } else {
            loadVideoBtn.classList.add('hidden');
        }

        resultCard.scrollIntoView({ behavior: 'smooth', block: 'start' });

        if (autoFlow && state.result.translationId) {
            void loadOnVideo();
        }
    }

    async function loadOnVideo() {
        if (!state.result) {
            return;
        }

        loadVideoBtn.disabled = true;
        loadVideoBtn.textContent = 'Loading…';

        const response = await chrome.runtime.sendMessage({
            action: 'applyTranslationToTab',
            tabId: sourceTabId,
            translationId: state.result.translationId || undefined
        });

        loadVideoBtn.disabled = false;
        loadVideoBtn.textContent = 'Load on video';
        loadFeedback.classList.remove('hidden');

        if (response?.success) {
            loadFeedback.className = 'alert alert-success';
            loadFeedback.textContent = 'Subtitles loaded — switch to the video tab. The dock\'s Subtitles menu on that page can re-apply them anytime.';
        } else {
            loadFeedback.className = 'alert alert-error';
            loadFeedback.textContent = response?.error || 'Could not load the subtitles on the video tab.';
        }
    }

    function downloadResult(format) {
        if (!state.result) {
            return;
        }

        const isSrt = format === 'srt';
        const content = isSrt ? state.result.srtText : state.result.vttText;
        const mime = isSrt ? 'application/x-subrip' : 'text/vtt';
        const fileName = `${state.result.baseName}.${state.result.langCode}.${format}`;

        const blob = new Blob(['\uFEFF' + content], { type: `${mime};charset=utf-8` });
        const blobUrl = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = blobUrl;
        anchor.download = fileName;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    }

    // -----------------------------------------------------------------
    // Helpers
    // -----------------------------------------------------------------
    function base64ToText(base64) {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) {
            bytes[index] = binary.charCodeAt(index);
        }
        return new TextDecoder('utf-8').decode(bytes);
    }
});
