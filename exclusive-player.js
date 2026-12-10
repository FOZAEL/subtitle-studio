(function initExclusivePlayer() {
    'use strict';

    // DOM Elements
    const container = document.getElementById('player-container');
    const stage = document.getElementById('stage');
    const glCanvas = document.getElementById('gl-canvas');
    const video = document.getElementById('video-source');
    const mediaTitle = document.getElementById('media-title');
    const dropzone = document.getElementById('dropzone-prompt');

    // Controls
    const btnPlay = document.getElementById('ctrl-play');
    const iconPlay = document.getElementById('icon-play');
    const iconPause = document.getElementById('icon-pause');
    const centerPlayBadge = document.getElementById('center-play-badge');
    const centerPlayIcon = document.getElementById('center-play-icon');

    const timelineContainer = document.getElementById('timeline-container');
    const timelineBuffer = document.getElementById('timeline-buffer');
    const timelinePlayed = document.getElementById('timeline-played');
    const timelineThumb = document.getElementById('timeline-thumb');
    const timelineTooltip = document.getElementById('timeline-tooltip');

    const timeCurrent = document.getElementById('time-current');
    const timeDuration = document.getElementById('time-duration');

    const btnVolume = document.getElementById('ctrl-volume');
    const iconVolHigh = document.getElementById('icon-vol-high');
    const iconVolMute = document.getElementById('icon-vol-mute');
    const volumeSlider = document.getElementById('ctrl-volume-slider');

    const btnFullscreen = document.getElementById('ctrl-fullscreen');
    const iconFsEnter = document.getElementById('icon-fs-enter');
    const iconFsExit = document.getElementById('icon-fs-exit');
    const btnPip = document.getElementById('ctrl-pip');

    // Speed
    const btnSpeed = document.getElementById('ctrl-speed-btn');
    const speedDisplay = document.getElementById('speed-display');
    const speedPopover = document.getElementById('speed-popover');

    // Subtitles
    const btnSubtitles = document.getElementById('ctrl-subtitles-btn');
    const subtitlesPopover = document.getElementById('subtitles-popover');
    const subtitlesList = document.getElementById('subtitles-list');
    const aiTranslationsList = document.getElementById('ai-translations-list');
    const popoverLoadSubFile = document.getElementById('popover-load-sub-file');
    const subtitlesOverlay = document.getElementById('subtitles-overlay');

    // Shader & Split-Screen
    const shaderPresetSelect = document.getElementById('shader-preset-select');
    const btnSplitScreen = document.getElementById('btn-split-screen');
    const splitSliderLine = document.getElementById('split-slider-line');
    const btnToggleHud = document.getElementById('btn-toggle-hud');
    const hudOverlay = document.getElementById('hud-overlay');
    const hudMode = document.getElementById('hud-mode');
    const hudGpu = document.getElementById('hud-gpu');
    const hudFps = document.getElementById('hud-fps');
    const hudTime = document.getElementById('hud-time');
    const hudInRes = document.getElementById('hud-in-res');
    const hudOutRes = document.getElementById('hud-out-res');

    const btnShader = document.getElementById('ctrl-shader-btn');
    const shaderPopover = document.getElementById('shader-popover');
    const shaderGpuBadge = document.getElementById('shader-gpu-badge');
    const shaderGpuName = document.getElementById('shader-gpu-name');
    const shaderGpuHint = document.getElementById('shader-gpu-hint');
    const sliderStrength = document.getElementById('slider-strength');
    const valStrength = document.getElementById('val-strength');
    const selectTargetRes = document.getElementById('select-target-res');
    const toggleFxaa = document.getElementById('toggle-fxaa');
    const toggleHdr = document.getElementById('toggle-hdr');
    const sliderHdrPeak = document.getElementById('slider-hdr-peak');
    const valHdrPeak = document.getElementById('val-hdr-peak');
    const sliderHdrColor = document.getElementById('slider-hdr-color');
    const valHdrColor = document.getElementById('val-hdr-color');
    const hdrStatus = document.getElementById('hdr-status');

    // Load Media Modals & Inputs
    const btnOpenFile = document.getElementById('btn-open-file');
    const btnBrowseFile = document.getElementById('btn-browse-file');
    const btnOpenUrl = document.getElementById('btn-open-url');
    const btnPromptUrl = document.getElementById('btn-prompt-url');
    const btnLoadSub = document.getElementById('btn-load-sub');

    const fileInputVideo = document.getElementById('file-input-video');
    const fileInputSubtitle = document.getElementById('file-input-subtitle');

    const modalUrl = document.getElementById('modal-url');
    const inputUrl = document.getElementById('input-stream-url');
    const btnConfirmUrl = document.getElementById('btn-confirm-url');
    const btnCancelUrl = document.getElementById('btn-cancel-url');
    const toastContainer = document.getElementById('toast-container');

    // State
    let engine = null;
    let isSplitActive = false;
    let splitPos = 0.5;
    let isDraggingSplit = false;
    let idleTimer = null;
    let activeSubtitles = []; // parsed cues: [{ start, end, text }]
    let loadedTracks = []; // [{ label, cues }]
    let activeTrackIndex = -1;
    let isSeeking = false;
    let hlsInstance = null;

    // -----------------------------------------------------------------------
    // Initialize WebGL Engine
    // -----------------------------------------------------------------------
    try {
        engine = new window.Anime4KEngine(glCanvas, {
            mode: 'balanced',
            strength: 1.0,
            scale: 'auto',
            fxaa: true,
            onHdrStatus: (status, text) => renderHdrStatus(status, text),
            splitMode: false,
            splitPos: 0.5,
            onStatsUpdate: (stats) => {
                hudFps.textContent = `${stats.fps} FPS`;
                hudTime.textContent = `${stats.renderTimeMs} ms`;
                hudInRes.textContent = `${stats.inputWidth}x${stats.inputHeight}`;
                hudOutRes.textContent = `${stats.outputWidth}x${stats.outputHeight}`;
            },
            onCorsError: () => {
                showToast('Video stream could not be read directly due to DRM or origin restrictions.', true);
            }
        });
        engine.attachVideo(video);

        const gpu = engine?.getGpuInfo() || (window.Anime4KEngine ? window.Anime4KEngine.getGpuInfo() : null);
        if (gpu) {
            if (hudGpu) {
                hudGpu.textContent = `${gpu.name} (${gpu.vendor})`;
                hudGpu.title = `${gpu.name} - ${gpu.tier}`;
            }
            if (shaderGpuName) {
                shaderGpuName.textContent = gpu.name;
                shaderGpuName.title = gpu.raw;
            }
            if (shaderGpuBadge) {
                shaderGpuBadge.textContent = gpu.isDedicated ? `${gpu.vendor} (DEDICATED)` : `${gpu.vendor} (INTEGRATED)`;
                shaderGpuBadge.style.background = gpu.isDedicated ? '#FAFAFA' : '#262626';
                shaderGpuBadge.style.color = gpu.isDedicated ? '#0A0A0A' : '#FBBF24';
            }
            if (shaderGpuHint && gpu.isIntel) {
                shaderGpuHint.classList.remove('hidden');
            }
        }
    } catch (err) {
        console.error('Failed to initialize Anime4K WebGL Engine:', err);
        showToast('WebGL initialization failed. Hardware acceleration required.', true);
    }

    // -----------------------------------------------------------------------
    // Media Loading
    // -----------------------------------------------------------------------
    // Ask the background to replay the source page's Referer/Origin for this tab's
    // requests (embed CDNs reject anything else). Must finish before the first request.
    async function prepareStreamAccess(url, referer) {
        if (!/^https?:/i.test(url)) return;
        try {
            await chrome.runtime.sendMessage({ action: 'prepareExclusivePlayback', src: url, referer });
        } catch (err) {
            console.warn('Stream header setup failed:', err);
        }
    }

    async function loadVideoSource(url, title = 'Video Stream', referer = '') {
        if (!url) return;
        await prepareStreamAccess(url, referer);
        dropzone.classList.add('hidden');
        mediaTitle.textContent = title;
        document.title = `${title} — Anime4K Exclusive Player`;

        const isHls = url.includes('.m3u8') || url.includes('application/x-mpegurl');

        if (isHls && window.Hls && window.Hls.isSupported()) {
            if (hlsInstance) {
                hlsInstance.destroy();
            }
            hlsInstance = new window.Hls({
                enableWorker: true,
                lowLatencyMode: false
            });
            let networkRetries = 0;
            hlsInstance.loadSource(url);
            hlsInstance.attachMedia(video);
            hlsInstance.on(window.Hls.Events.MANIFEST_PARSED, () => {
                video.play().catch(() => {});
                updatePlayPauseUI();
            });
            hlsInstance.on(window.Hls.Events.ERROR, (event, data) => {
                if (data.fatal) {
                    switch (data.type) {
                        case window.Hls.ErrorTypes.NETWORK_ERROR:
                            if (++networkRetries <= 3) {
                                hlsInstance.startLoad();
                            } else {
                                const status = data.response?.code ? ` (HTTP ${data.response.code})` : '';
                                showToast(`Stream blocked by the server${status}. Reopen it from the video page.`, true);
                                hlsInstance.destroy();
                            }
                            break;
                        case window.Hls.ErrorTypes.MEDIA_ERROR:
                            hlsInstance.recoverMediaError();
                            break;
                        default:
                            hlsInstance.destroy();
                            break;
                    }
                }
            });
        } else {
            if (hlsInstance) {
                hlsInstance.destroy();
                hlsInstance = null;
            }
            video.src = url;
            video.load();
            video.play().then(() => {
                updatePlayPauseUI();
            }).catch(() => {
                updatePlayPauseUI();
            });
        }

        showToast(`Loaded: ${title}`);
    }

    // Read URL search params (e.g. ?src=...&title=...)
    const params = new URLSearchParams(window.location.search);
    const initialSrc = params.get('src');
    const initialTitle = params.get('title') || 'Web Video';
    const initialReferer = params.get('referer') || '';
    if (initialSrc) {
        loadVideoSource(initialSrc, initialTitle, initialReferer);
    }

    // File Input Handlers
    btnOpenFile.addEventListener('click', () => fileInputVideo.click());
    btnBrowseFile.addEventListener('click', () => fileInputVideo.click());

    fileInputVideo.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const objectUrl = URL.createObjectURL(file);
        loadVideoSource(objectUrl, file.name);
        fileInputVideo.value = '';
    });

    // URL Modal
    function showUrlModal() {
        modalUrl.classList.remove('hidden');
        inputUrl.value = '';
        inputUrl.focus();
    }

    btnOpenUrl.addEventListener('click', showUrlModal);
    btnPromptUrl.addEventListener('click', showUrlModal);
    btnCancelUrl.addEventListener('click', () => modalUrl.classList.add('hidden'));

    btnConfirmUrl.addEventListener('click', () => {
        const url = inputUrl.value.trim();
        if (url) {
            loadVideoSource(url, url.split('/').pop().split('?')[0] || 'Stream');
            modalUrl.classList.add('hidden');
        }
    });

    inputUrl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            btnConfirmUrl.click();
        } else if (e.key === 'Escape') {
            modalUrl.classList.add('hidden');
        }
    });

    // Drag and Drop
    window.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
    });

    window.addEventListener('drop', (e) => {
        e.preventDefault();
        const files = Array.from(e.dataTransfer.files || []);
        if (!files.length) return;

        const videoFile = files.find(f => f.type.startsWith('video/') || /\.(mp4|mkv|webm|mov|ts)$/i.test(f.name));
        const subFile = files.find(f => /\.(vtt|srt)$/i.test(f.name));

        if (videoFile) {
            const objectUrl = URL.createObjectURL(videoFile);
            loadVideoSource(objectUrl, videoFile.name);
        }

        if (subFile) {
            loadSubtitleFromFile(subFile);
        }
    });

    // -----------------------------------------------------------------------
    // Playback Controls
    // -----------------------------------------------------------------------
    function togglePlay() {
        if (!video.src && !video.currentSrc) {
            showUrlModal();
            return;
        }

        if (video.paused || video.ended) {
            video.play();
        } else {
            video.pause();
        }
        flashCenterBadge(!video.paused);
    }

    function updatePlayPauseUI() {
        const isPaused = video.paused || video.ended;
        iconPlay.classList.toggle('hidden', !isPaused);
        iconPause.classList.toggle('hidden', isPaused);
    }

    function flashCenterBadge(playing) {
        centerPlayIcon.innerHTML = playing
            ? '<path d="M8 5v14l11-7z"/>'
            : '<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>';
        centerPlayBadge.classList.add('show');
        setTimeout(() => centerPlayBadge.classList.remove('show'), 400);
    }

    btnPlay.addEventListener('click', togglePlay);
    stage.addEventListener('click', (e) => {
        if (e.target === glCanvas || e.target === stage || e.target.classList?.contains('anime4k-hdr-canvas')) {
            togglePlay();
        }
    });

    video.addEventListener('play', () => {
        updatePlayPauseUI();
        if (engine) engine.start();
    });

    video.addEventListener('pause', () => {
        updatePlayPauseUI();
    });

    // Timeline / Progress
    video.addEventListener('timeupdate', () => {
        if (!isSeeking && video.duration) {
            const pct = (video.currentTime / video.duration) * 100;
            timelinePlayed.style.width = `${pct}%`;
            timelineThumb.style.left = `${pct}%`;
            timeCurrent.textContent = formatTime(video.currentTime);
        }
        renderCurrentSubtitles(video.currentTime);
    });

    video.addEventListener('durationchange', () => {
        timeDuration.textContent = formatTime(video.duration || 0);
    });

    video.addEventListener('progress', () => {
        if (video.duration && video.buffered.length > 0) {
            const bufferedEnd = video.buffered.end(video.buffered.length - 1);
            const pct = (bufferedEnd / video.duration) * 100;
            timelineBuffer.style.width = `${pct}%`;
        }
    });

    function seekFromEvent(e) {
        const rect = timelineContainer.getBoundingClientRect();
        const pos = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        if (video.duration) {
            video.currentTime = pos * video.duration;
            timelinePlayed.style.width = `${pos * 100}%`;
            timelineThumb.style.left = `${pos * 100}%`;
            timeCurrent.textContent = formatTime(video.currentTime);
        }
    }

    timelineContainer.addEventListener('mousedown', (e) => {
        isSeeking = true;
        seekFromEvent(e);
        const onMouseMove = (ev) => seekFromEvent(ev);
        const onMouseUp = () => {
            isSeeking = false;
            window.removeEventListener('mousemove', onMouseMove);
            window.removeEventListener('mouseup', onMouseUp);
        };
        window.addEventListener('mousemove', onMouseMove);
        window.addEventListener('mouseup', onMouseUp);
    });

    timelineContainer.addEventListener('mousemove', (e) => {
        const rect = timelineContainer.getBoundingClientRect();
        const pos = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        if (video.duration) {
            timelineTooltip.textContent = formatTime(pos * video.duration);
            timelineTooltip.style.left = `${pos * 100}%`;
        }
    });

    // Volume & Mute
    function updateVolumeUI() {
        const val = video.muted ? 0 : video.volume;
        volumeSlider.value = val;
        iconVolHigh.classList.toggle('hidden', val === 0);
        iconVolMute.classList.toggle('hidden', val > 0);
    }

    volumeSlider.addEventListener('input', (e) => {
        video.volume = Number(e.target.value);
        video.muted = video.volume === 0;
        updateVolumeUI();
    });

    btnVolume.addEventListener('click', () => {
        video.muted = !video.muted;
        updateVolumeUI();
    });

    // Fullscreen
    btnFullscreen.addEventListener('click', () => {
        if (!document.fullscreenElement) {
            container.requestFullscreen().catch(() => {});
        } else {
            document.exitFullscreen().catch(() => {});
        }
    });

    document.addEventListener('fullscreenchange', () => {
        const isFs = Boolean(document.fullscreenElement);
        iconFsEnter.classList.toggle('hidden', isFs);
        iconFsExit.classList.toggle('hidden', !isFs);
    });

    // Picture in Picture
    btnPip.addEventListener('click', () => {
        if (document.pictureInPictureElement) {
            document.exitPictureInPicture().catch(() => {});
        } else if (document.pictureInPictureEnabled && video.readyState >= 1) {
            video.requestPictureInPicture().catch(() => {});
        }
    });

    // -----------------------------------------------------------------------
    // Shader Presets & Configurations
    // -----------------------------------------------------------------------
    shaderPresetSelect.addEventListener('change', (e) => {
        const mode = e.target.value;
        if (engine) {
            engine.setConfig({ mode });
            hudMode.textContent = `Anime4K ${mode.toUpperCase()}`;
            showToast(`Preset: ${mode.toUpperCase()}`);
        }
    });

    // Split-Screen Comparison
    btnSplitScreen.addEventListener('click', () => {
        isSplitActive = !isSplitActive;
        btnSplitScreen.classList.toggle('active', isSplitActive);
        splitSliderLine.classList.toggle('hidden', !isSplitActive);
        if (engine) {
            engine.setConfig({ splitMode: isSplitActive, splitPos });
        }
        showToast(isSplitActive ? 'Split-Screen: Drag line to compare' : 'Split-Screen disabled');
    });

    // Dragging split handle
    splitSliderLine.addEventListener('mousedown', (e) => {
        isDraggingSplit = true;
        e.preventDefault();
        const onDrag = (ev) => {
            if (!isDraggingSplit) return;
            const rect = stage.getBoundingClientRect();
            splitPos = Math.max(0.05, Math.min(0.95, (ev.clientX - rect.left) / rect.width));
            splitSliderLine.style.left = `${splitPos * 100}%`;
            if (engine) {
                engine.setConfig({ splitPos });
            }
        };
        const onStop = () => {
            isDraggingSplit = false;
            window.removeEventListener('mousemove', onDrag);
            window.removeEventListener('mouseup', onStop);
        };
        window.addEventListener('mousemove', onDrag);
        window.addEventListener('mouseup', onStop);
    });

    // GPU info HUD: 'full' | 'compact' (FPS chip) | 'hidden', remembered across sessions
    const HUD_KEY = 'ss.exclusive.hud';
    const HUD_STATES = ['full', 'compact', 'hidden'];
    let hudState = 'full';
    try {
        const saved = localStorage.getItem(HUD_KEY);
        if (HUD_STATES.includes(saved)) hudState = saved;
    } catch (e) { /* storage unavailable: default to full */ }

    function setHudState(state) {
        hudState = state;
        hudOverlay.classList.toggle('hidden', state === 'hidden');
        hudOverlay.classList.toggle('compact', state === 'compact');
        btnToggleHud.classList.toggle('active', state !== 'hidden');
        btnToggleHud.title = state === 'hidden' ? 'Show GPU info (H)' : 'Hide GPU info (H)';
        try { localStorage.setItem(HUD_KEY, state); } catch (e) { /* ignore */ }
    }
    setHudState(hudState);

    // Top-bar button: show/hide
    btnToggleHud.addEventListener('click', () => setHudState(hudState === 'hidden' ? 'full' : 'hidden'));
    document.getElementById('hud-collapse').addEventListener('click', (e) => { e.stopPropagation(); setHudState('compact'); });
    document.getElementById('hud-close').addEventListener('click', (e) => { e.stopPropagation(); setHudState('hidden'); });
    hudOverlay.addEventListener('click', (e) => {
        e.stopPropagation(); // don't toggle playback
        if (hudState === 'compact') setHudState('full');
    });

    // Shader Detailed Settings Popover
    btnShader.addEventListener('click', (e) => {
        e.stopPropagation();
        closeAllPopovers(shaderPopover);
        shaderPopover.classList.toggle('hidden');
    });

    sliderStrength.addEventListener('input', (e) => {
        const val = Number(e.target.value);
        valStrength.textContent = `${val.toFixed(1)}x`;
        if (engine) engine.setConfig({ strength: val });
    });

    selectTargetRes.addEventListener('change', (e) => {
        const val = e.target.value;
        const scaleVal = val === '2.0' ? 2.0 : val;
        if (engine) engine.setConfig({ scale: scaleVal });
    });

    toggleFxaa.addEventListener('change', (e) => {
        if (engine) engine.setConfig({ fxaa: e.target.checked });
    });

    // -----------------------------------------------------------------------
    // HDR (shared with the on-page overlay through the background config)
    // -----------------------------------------------------------------------
    const HDR_STATUS_TEXT = {
        off: 'Expands highlights beyond SDR white on HDR displays (needs Windows "Use HDR").',
        starting: 'Starting HDR output…',
        on: 'HDR active — highlights are brighter than SDR white.'
    };

    function renderHdrStatus(status, text) {
        if (!hdrStatus) return;
        hdrStatus.textContent = text || HDR_STATUS_TEXT[status] || '';
        hdrStatus.style.color = status === 'on' ? '#4ADE80' : (status === 'unsupported' || status === 'error') ? '#FBBF24' : '#8C8C8C';
        if (status === 'unsupported' || status === 'error') toggleHdr.checked = false;
    }

    function hdrColorConfig(v) {
        return { hdrSaturation: Math.round(v * 0.4 * 100) / 100, hdrGamut: v };
    }

    function applyHdrUi(cfg) {
        toggleHdr.checked = Boolean(cfg.hdr);
        sliderHdrPeak.value = String(cfg.hdrPeak ?? 2.5);
        valHdrPeak.textContent = `${Number(sliderHdrPeak.value).toFixed(1)}x`;
        sliderHdrColor.value = String(cfg.hdrGamut ?? 0.4);
        valHdrColor.textContent = `${Math.round(Number(sliderHdrColor.value) * 100)}%`;
    }

    function saveHdrConfig(partial) {
        if (engine) engine.setConfig(partial);
        chrome.runtime.sendMessage({ action: 'setAnime4kConfig', config: partial }).catch(() => {});
    }

    toggleHdr.addEventListener('change', () => {
        if (toggleHdr.checked && window.Anime4KEngine?.checkHdrSupport) {
            const support = window.Anime4KEngine.checkHdrSupport();
            if (!support.supported) {
                renderHdrStatus('unsupported', support.reason);
                return;
            }
        }
        saveHdrConfig({ hdr: toggleHdr.checked });
    });
    sliderHdrPeak.addEventListener('input', () => {
        valHdrPeak.textContent = `${Number(sliderHdrPeak.value).toFixed(1)}x`;
        saveHdrConfig({ hdrPeak: Number(sliderHdrPeak.value) });
    });
    sliderHdrColor.addEventListener('input', () => {
        const v = Number(sliderHdrColor.value);
        valHdrColor.textContent = `${Math.round(v * 100)}%`;
        saveHdrConfig(hdrColorConfig(v));
    });

    if (window.MS) {
        document.querySelectorAll('.switch-sm input[type="checkbox"]').forEach((input) => window.MS.enhanceToggle(input));
        document.querySelectorAll('.ctrl-btn, .top-btn').forEach((el) => window.MS.pressable(el, 0.92));
    }

    renderHdrStatus('off');

    // Follow HDR changes made elsewhere (popup, on-page panel). Config broadcasts only
    // reach http(s) tabs, so watch the stored config instead.
    chrome.storage.onChanged.addListener((changes, area) => {
        const cfg = area === 'local' && changes.anime4kConfig?.newValue;
        if (!cfg) return;
        applyHdrUi(cfg);
        if (engine) {
            engine.setConfig({ hdr: Boolean(cfg.hdr), hdrPeak: cfg.hdrPeak ?? 2.5, hdrSaturation: cfg.hdrSaturation ?? 0.16, hdrGamut: cfg.hdrGamut ?? 0.4 });
        }
    });
    chrome.runtime.sendMessage({ action: 'getAnime4kConfig' }).then((resp) => {
        const cfg = resp?.config;
        if (!cfg) return;
        applyHdrUi(cfg);
        if (engine) {
            engine.setConfig({ hdr: Boolean(cfg.hdr), hdrPeak: cfg.hdrPeak ?? 2.5, hdrSaturation: cfg.hdrSaturation ?? 0.16, hdrGamut: cfg.hdrGamut ?? 0.4 });
        }
    }).catch(() => {});

    // Playback Speed Popover
    btnSpeed.addEventListener('click', (e) => {
        e.stopPropagation();
        closeAllPopovers(speedPopover);
        speedPopover.classList.toggle('hidden');
    });

    speedPopover.querySelectorAll('.popover-item').forEach((item) => {
        item.addEventListener('click', () => {
            const speed = Number(item.dataset.speed);
            video.playbackRate = speed;
            speedDisplay.textContent = `${speed}x`;
            speedPopover.querySelectorAll('.popover-item').forEach(i => i.classList.remove('active'));
            item.classList.add('active');
            speedPopover.classList.add('hidden');
        });
    });

    // -----------------------------------------------------------------------
    // Subtitles System & Subtitle Studio Integration
    // -----------------------------------------------------------------------
    btnSubtitles.addEventListener('click', (e) => {
        e.stopPropagation();
        closeAllPopovers(subtitlesPopover);
        subtitlesPopover.classList.toggle('hidden');
        loadAiTranslationsList();
    });

    btnLoadSub.addEventListener('click', () => fileInputSubtitle.click());
    popoverLoadSubFile.addEventListener('click', () => {
        subtitlesPopover.classList.add('hidden');
        fileInputSubtitle.click();
    });

    fileInputSubtitle.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (file) {
            loadSubtitleFromFile(file);
            fileInputSubtitle.value = '';
        }
    });

    function loadSubtitleFromFile(file) {
        const reader = new FileReader();
        reader.onload = () => {
            const cues = parseSubtitles(String(reader.result || ''));
            addSubtitleTrack(file.name, cues);
            showToast(`Loaded Subtitles: ${file.name}`);
        };
        reader.readAsText(file);
    }

    function addSubtitleTrack(label, cues) {
        loadedTracks.push({ label, cues });
        selectSubtitleTrack(loadedTracks.length - 1);
        updateSubtitlesListUI();
    }

    function selectSubtitleTrack(index) {
        activeTrackIndex = index;
        if (index >= 0 && loadedTracks[index]) {
            activeSubtitles = loadedTracks[index].cues;
            btnSubtitles.classList.add('active');
        } else {
            activeSubtitles = [];
            btnSubtitles.classList.remove('active');
            subtitlesOverlay.innerHTML = '';
        }
        updateSubtitlesListUI();
    }

    function updateSubtitlesListUI() {
        subtitlesList.innerHTML = '';

        // Off option
        const offBtn = document.createElement('button');
        offBtn.className = `popover-item ${activeTrackIndex === -1 ? 'active' : ''}`;
        offBtn.textContent = 'Off';
        offBtn.addEventListener('click', () => selectSubtitleTrack(-1));
        subtitlesList.appendChild(offBtn);

        loadedTracks.forEach((t, i) => {
            const btn = document.createElement('button');
            btn.className = `popover-item ${activeTrackIndex === i ? 'active' : ''}`;
            btn.textContent = t.label;
            btn.addEventListener('click', () => selectSubtitleTrack(i));
            subtitlesList.appendChild(btn);
        });
    }

    async function loadAiTranslationsList() {
        if (!chrome?.runtime?.sendMessage) return;
        try {
            const response = await chrome.runtime.sendMessage({ action: 'getTranslations' });
            const list = response?.translations || [];
            aiTranslationsList.innerHTML = '';

            if (!list.length) {
                aiTranslationsList.innerHTML = '<div class="popover-empty">No stored translations</div>';
                return;
            }

            list.forEach((t) => {
                const btn = document.createElement('button');
                btn.className = 'popover-item';
                btn.textContent = `${t.languageName || t.language} (${t.fileName})`;
                btn.addEventListener('click', async () => {
                    subtitlesPopover.classList.add('hidden');
                    const payload = await chrome.runtime.sendMessage({
                        action: 'getTranslationPayload',
                        translationId: t.id
                    });
                    if (payload?.success && payload.translation) {
                        const cues = parseSubtitles(payload.translation.vttText || payload.translation.srtText);
                        addSubtitleTrack(`${t.languageName || 'AI'} (Subtitle Studio)`, cues);
                        showToast(`Loaded AI translation: ${t.languageName}`);
                    }
                });
                aiTranslationsList.appendChild(btn);
            });
        } catch (e) {
            // Extension background not available
        }
    }

    function renderCurrentSubtitles(currentTime) {
        if (!activeSubtitles.length) {
            subtitlesOverlay.innerHTML = '';
            return;
        }

        const activeCues = activeSubtitles.filter(c => currentTime >= c.start && currentTime <= c.end);
        if (activeCues.length > 0) {
            subtitlesOverlay.innerHTML = activeCues
                .map(c => `<div class="sub-cue">${escapeHtml(c.text)}</div>`)
                .join('<br>');
        } else {
            subtitlesOverlay.innerHTML = '';
        }
    }

    // VTT & SRT Parser
    function parseSubtitles(raw) {
        const text = raw.replace(/^\uFEFF/, '').replace(/\r\n|\r/g, '\n');
        const blocks = text.split(/\n\s*\n/);
        const cues = [];

        blocks.forEach((block) => {
            const lines = block.trim().split('\n');
            let timeLine = null;
            let textStartIndex = -1;

            for (let i = 0; i < lines.length; i++) {
                if (lines[i].includes('-->')) {
                    timeLine = lines[i];
                    textStartIndex = i + 1;
                    break;
                }
            }

            if (timeLine && textStartIndex !== -1) {
                const parts = timeLine.split('-->');
                if (parts.length === 2) {
                    const start = parseTimestamp(parts[0].trim());
                    const end = parseTimestamp(parts[1].trim().split(' ')[0]);
                    const cueText = lines.slice(textStartIndex).join('\n').replace(/<[^>]+>/g, '').trim();
                    if (!isNaN(start) && !isNaN(end) && cueText) {
                        cues.push({ start, end, text: cueText });
                    }
                }
            }
        });

        return cues;
    }

    function parseTimestamp(str) {
        const parts = str.replace(',', '.').split(':');
        if (parts.length === 3) {
            return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
        } else if (parts.length === 2) {
            return Number(parts[0]) * 60 + Number(parts[1]);
        }
        return 0;
    }

    function escapeHtml(str) {
        return str.replace(/[&<>'"]/g, tag => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
        }[tag] || tag));
    }

    function formatTime(seconds) {
        const sec = Math.floor(seconds % 60);
        const min = Math.floor((seconds / 60) % 60);
        const hr = Math.floor(seconds / 3600);
        if (hr > 0) {
            return `${hr}:${min < 10 ? '0' : ''}${min}:${sec < 10 ? '0' : ''}${sec}`;
        }
        return `${min < 10 ? '0' : ''}${min}:${sec < 10 ? '0' : ''}${sec}`;
    }

    // -----------------------------------------------------------------------
    // Keyboard Shortcuts
    // -----------------------------------------------------------------------
    window.addEventListener('keydown', (e) => {
        if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;

        switch (e.code) {
            case 'Space':
                e.preventDefault();
                togglePlay();
                break;
            case 'ArrowLeft':
                e.preventDefault();
                video.currentTime = Math.max(0, video.currentTime - 5);
                break;
            case 'ArrowRight':
                e.preventDefault();
                video.currentTime = Math.min(video.duration || 0, video.currentTime + 5);
                break;
            case 'ArrowUp':
                e.preventDefault();
                video.volume = Math.min(1, video.volume + 0.1);
                video.muted = false;
                updateVolumeUI();
                break;
            case 'ArrowDown':
                e.preventDefault();
                video.volume = Math.max(0, video.volume - 0.1);
                updateVolumeUI();
                break;
            case 'KeyF':
                btnFullscreen.click();
                break;
            case 'KeyM':
                btnVolume.click();
                break;
            case 'KeyS':
                btnSplitScreen.click();
                break;
            case 'KeyH':
                // Cycle full -> compact -> hidden -> full
                setHudState(HUD_STATES[(HUD_STATES.indexOf(hudState) + 1) % HUD_STATES.length]);
                break;
            case 'KeyP':
                btnPip.click();
                break;
            case 'Digit1':
                shaderPresetSelect.value = 'ultra';
                shaderPresetSelect.dispatchEvent(new Event('change'));
                break;
            case 'Digit2':
                shaderPresetSelect.value = 'balanced';
                shaderPresetSelect.dispatchEvent(new Event('change'));
                break;
            case 'Digit3':
                shaderPresetSelect.value = 'fast';
                shaderPresetSelect.dispatchEvent(new Event('change'));
                break;
            case 'Digit4':
                shaderPresetSelect.value = 'off';
                shaderPresetSelect.dispatchEvent(new Event('change'));
                break;
        }
    });

    // -----------------------------------------------------------------------
    // UI Helpers (Auto-hide, Popovers, Toasts)
    // -----------------------------------------------------------------------
    function resetIdleTimer() {
        container.classList.remove('idle-cursor');
        clearTimeout(idleTimer);
        if (!video.paused && !video.ended) {
            idleTimer = setTimeout(() => {
                container.classList.add('idle-cursor');
            }, 3000);
        }
    }

    window.addEventListener('mousemove', resetIdleTimer);
    window.addEventListener('mousedown', resetIdleTimer);

    function closeAllPopovers(except = null) {
        [speedPopover, shaderPopover, subtitlesPopover].forEach((p) => {
            if (p !== except) p.classList.add('hidden');
        });
    }

    document.addEventListener('click', (e) => {
        if (!e.target.closest('.popover-wrapper')) {
            closeAllPopovers();
        }
    });

    function showToast(message, isError = false) {
        const toast = document.createElement('div');
        toast.className = `toast ${isError ? 'toast-error' : 'toast-success'}`;
        toast.textContent = message;
        toastContainer.appendChild(toast);
        setTimeout(() => {
            toast.style.opacity = '0';
            toast.style.transition = 'opacity 0.3s ease';
            setTimeout(() => toast.remove(), 300);
        }, 2800);
    }
})();
