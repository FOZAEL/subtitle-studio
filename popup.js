document.addEventListener('DOMContentLoaded', async function () {
  const subtitlesList = document.getElementById('subtitles-list');
  const noSubtitlesMessage = document.getElementById('no-subtitles');
  const translationsList = document.getElementById('translations-list');
  const noTranslationsMessage = document.getElementById('no-translations');
  const clearBtn = document.getElementById('clear-btn');
  const refreshBar = document.getElementById('refresh-bar');
  const refreshBtn = document.getElementById('refresh-btn');
  const refreshSummary = document.getElementById('refresh-summary');
  const rememberDialog = document.getElementById('remember-dialog');
  const rememberSiteBtn = document.getElementById('remember-site-btn');
  const rememberLaterBtn = document.getElementById('remember-later-btn');
  const elevatedToggle = document.getElementById('elevated-toggle');
  const elevatedUnavailableNote = document.getElementById('elevated-unavailable-note');
  const siteToggle = document.getElementById('site-toggle');
  const siteTitle = document.getElementById('site-title');
  const siteCopy = document.getElementById('site-copy');
  const siteList = document.getElementById('site-list');
  const noSites = document.getElementById('no-sites');
  const openTranslatorBtn = document.getElementById('open-translator-btn');
  const resetExtensionBtn = document.getElementById('reset-extension-btn');
  const resetDialog = document.getElementById('reset-dialog');
  const resetConfirmBtn = document.getElementById('reset-confirm-btn');
  const resetCancelBtn = document.getElementById('reset-cancel-btn');

  const anime4kToggle = document.getElementById('anime4k-toggle');
  const anime4kPresetSelect = document.getElementById('anime4k-preset-select');
  const anime4kHdrToggle = document.getElementById('anime4k-hdr-toggle');
  const anime4kHdrStatus = document.getElementById('anime4k-hdr-status');
  const launchExclusiveBtn = document.getElementById('launch-exclusive-btn');
  const openExclusivePlayerBtn = document.getElementById('open-exclusive-player-btn');
  const detectedStreamContainer = document.getElementById('detected-stream-container');
  const detectedStreamBadge = document.getElementById('detected-stream-badge');
  const detectedStreamUrl = document.getElementById('detected-stream-url');
  const playStreamExclusiveBtn = document.getElementById('play-stream-exclusive-btn');
  const popupGpuBadge = document.getElementById('popup-gpu-badge');
  const popupGpuName = document.getElementById('popup-gpu-name');
  const popupGpuTip = document.getElementById('popup-gpu-tip');

  const TRANSLATABLE_EXTENSIONS = ['.srt', '.vtt'];

  if (window.MS) {
    document.querySelectorAll('.switch input[type="checkbox"]').forEach((input) => window.MS.enhanceToggle(input));
    if (anime4kPresetSelect) window.MS.segmentFromSelect(anime4kPresetSelect);
    document.querySelectorAll('.btn, .icon-btn').forEach((el) => window.MS.pressable(el));
  }

  let currentTab = null;
  let rememberOrigin = '';
  let elevatedPermissionsEnabled = false;
  let elevatedAvailableOnCurrentTab = true;
  let elevatedUnavailableReason = '';
  let elevatedTemporary = false;

  currentTab = await getCurrentTab();
  await syncElevatedPermissionsState();
  await syncSiteAccess();
  await syncAnime4kState();
  syncGpuInfo();
  await refreshAll();
  setInterval(refreshAll, 1000);

  function detectActiveGpu() {
    try {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl', { powerPreference: 'high-performance' })
              || c.getContext('experimental-webgl');
      if (!gl) return null;
      let rawRenderer = '';
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      if (ext) {
        rawRenderer = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '';
      }
      if (!rawRenderer) {
        rawRenderer = gl.getParameter(gl.RENDERER) || '';
      }

      let s = rawRenderer;
      if (s.startsWith('ANGLE (')) {
        let inner = s.slice(7);
        if (inner.endsWith(')')) inner = inner.slice(0, -1);
        const parts = inner.split(',');
        if (parts.length >= 2) s = parts[1].trim();
      }
      s = s.replace(/\/.*$/, '').trim();
      s = s.replace(/\s+(Direct3D\d*|vs_\S+|ps_\S+|D3D\d*-\S+|OpenGL\s*[\d\.]*|Vulkan\s*[\d\.]*).*/i, '').trim();

      const combined = `${s} ${rawRenderer}`.toLowerCase();
      const isNvidia = combined.includes('nvidia') || combined.includes('geforce') || combined.includes('rtx') || combined.includes('gtx');
      const isIntel = combined.includes('intel') || combined.includes('iris') || combined.includes('uhd') || combined.includes('hd graphics');
      const isAmd = combined.includes('amd') || combined.includes('radeon');

      let vendor = isNvidia ? 'NVIDIA' : (isIntel ? 'Intel' : (isAmd ? 'AMD' : 'GPU'));
      let isDedicated = isNvidia || (isAmd && !combined.includes('radeon graphics')) || combined.includes('arc');

      return {
        name: s || rawRenderer,
        vendor,
        isDedicated,
        isIntel,
        isNvidia,
        raw: rawRenderer
      };
    } catch (e) {
      return null;
    }
  }

  function syncGpuInfo() {
    const gpu = detectActiveGpu();
    if (gpu && popupGpuName && popupGpuBadge) {
      popupGpuName.textContent = gpu.name;
      popupGpuName.title = gpu.raw;
      popupGpuBadge.textContent = gpu.isDedicated ? `${gpu.vendor} · dedicated` : `${gpu.vendor} · integrated`;
      popupGpuBadge.classList.toggle('on', Boolean(gpu.isDedicated));
      if (popupGpuTip) {
        popupGpuTip.classList.toggle('hidden', !gpu.isIntel);
      }
    }
  }

  async function syncAnime4kState() {
    try {
      const response = await chrome.runtime.sendMessage({
        action: 'getAnime4kConfig',
        origin: getOrigin(currentTab?.url)
      });
      if (response?.success && response.config) {
        if (anime4kToggle) {
          anime4kToggle.checked = Boolean(response.config.enabled);
        }
        if (anime4kPresetSelect && response.config.mode) {
          anime4kPresetSelect.value = response.config.mode;
        }
        syncHdrUi(Boolean(response.config.hdr));
      }
    } catch (e) {
      // background not reachable
    }
  }

  if (anime4kToggle) {
    anime4kToggle.addEventListener('change', async function () {
      await chrome.runtime.sendMessage({
        action: 'setAnime4kConfig',
        config: { enabled: anime4kToggle.checked }
      });
    });
  }

  if (anime4kPresetSelect) {
    anime4kPresetSelect.addEventListener('change', async function () {
      await chrome.runtime.sendMessage({
        action: 'setAnime4kConfig',
        config: { mode: anime4kPresetSelect.value }
      });
    });
  }

  // Same checks as lib/hdr-presenter.js (the popup runs on the same display)
  function checkHdrSupport() {
    if (!navigator.gpu) {
      return { supported: false, reason: 'Needs Chrome 129+ with hardware acceleration (WebGPU).' };
    }
    if (!window.matchMedia('(dynamic-range: high)').matches) {
      return { supported: false, reason: 'No HDR display. Turn on Windows Settings > Display > "Use HDR".' };
    }
    return { supported: true, reason: '' };
  }

  function syncHdrUi(enabled) {
    if (!anime4kHdrToggle) return;
    const support = checkHdrSupport();
    anime4kHdrToggle.disabled = !support.supported && !enabled;
    anime4kHdrToggle.checked = enabled;
    if (anime4kHdrStatus) {
      anime4kHdrStatus.textContent = !support.supported
        ? support.reason
        : enabled
          ? 'On. Fine-tune Highlights / Color Pop in the on-video Anime4K panel.'
          : 'Brighter highlights on HDR displays.';
      anime4kHdrStatus.style.color = !support.supported ? 'var(--ms-warn)' : '';
    }
  }

  if (anime4kHdrToggle) {
    anime4kHdrToggle.addEventListener('change', async function () {
      const enabled = anime4kHdrToggle.checked;
      syncHdrUi(enabled);
      await chrome.runtime.sendMessage({
        action: 'setAnime4kConfig',
        config: { hdr: enabled }
      }).catch(() => {});
    });
  }

  function launchExclusivePlayer(streamUrl = '') {
    const query = new URLSearchParams();
    if (typeof streamUrl === 'string' && streamUrl) {
      query.set('src', streamUrl);
      if (currentTab?.title) query.set('title', currentTab.title);
    }
    chrome.runtime.sendMessage({
      action: 'openExclusivePlayer',
      query: query.toString()
    });
    window.close();
  }

  async function syncVideoStreams() {
    if (!currentTab || typeof currentTab.id !== 'number') return;
    try {
      const response = await chrome.runtime.sendMessage({
        action: 'getVideoStreams',
        tabId: currentTab.id
      });
      if (response?.success && Array.isArray(response.streams) && response.streams.length > 0) {
        const topStream = response.streams[0];
        if (detectedStreamContainer) {
          detectedStreamContainer.classList.remove('hidden');
          if (detectedStreamBadge) detectedStreamBadge.textContent = topStream.format || 'STREAM';
          if (detectedStreamUrl) {
            detectedStreamUrl.textContent = topStream.url;
            detectedStreamUrl.title = topStream.url;
          }
          if (playStreamExclusiveBtn) {
            playStreamExclusiveBtn.onclick = () => launchExclusivePlayer(topStream.url);
          }
        }
      } else if (detectedStreamContainer) {
        detectedStreamContainer.classList.add('hidden');
      }
    } catch (e) {}
  }

  if (launchExclusiveBtn) {
    launchExclusiveBtn.addEventListener('click', () => launchExclusivePlayer());
  }
  if (openExclusivePlayerBtn) {
    openExclusivePlayerBtn.addEventListener('click', () => launchExclusivePlayer());
  }

  // Off means "declined": the site stays quiet and doesn't ask again
  siteToggle.addEventListener('change', async function () {
    const response = await chrome.runtime.sendMessage({
      action: 'setSiteAccess',
      url: currentTab?.url || '',
      state: siteToggle.checked ? 'allowed' : 'declined'
    });

    applySiteAccess(response);
  });

  openTranslatorBtn.addEventListener('click', function () {
    chrome.runtime.sendMessage({
      action: 'openTranslator',
      tabId: currentTab?.id
    });
    window.close();
  });

  elevatedToggle.addEventListener('change', async function () {
    const response = await chrome.runtime.sendMessage({
      action: 'setElevatedPermissionsState',
      enabled: elevatedToggle.checked
    });

    if (response?.success) {
      elevatedPermissionsEnabled = Boolean(response.enabled);
      elevatedToggle.checked = elevatedPermissionsEnabled;

      if (elevatedPermissionsEnabled && currentTab?.id && elevatedAvailableOnCurrentTab) {
        const attachResponse = await chrome.runtime.sendMessage({
          action: 'attachDebuggerForActiveTab',
          tabId: currentTab.id
        });

        if (attachResponse?.success === false && attachResponse.error) {
          elevatedAvailableOnCurrentTab = false;
          elevatedUnavailableReason = attachResponse.error;
          renderElevatedAvailability();
        }
      }

      await refreshAll();
    }
  });

  clearBtn.addEventListener('click', async function () {
    if (!currentTab?.id) {
      return;
    }

    const response = await chrome.runtime.sendMessage({
      action: 'clearSubtitles',
      tabId: currentTab.id
    });

    if (response?.success) {
      refreshAll();
    }
  });

  refreshBtn.addEventListener('click', async function () {
    if (!currentTab?.id) {
      return;
    }

    const checkedIds = getCheckedSubtitleIds();
    if (!checkedIds.length) {
      return;
    }

    await chrome.runtime.sendMessage({
      action: 'setCaptureOnRefresh',
      tabId: currentTab.id,
      origin: getOrigin(currentTab.url),
      subtitleIds: checkedIds
    });

    const response = await chrome.runtime.sendMessage({
      action: 'refreshForCapture',
      tabId: currentTab.id,
      origin: getOrigin(currentTab.url)
    });

    if (response?.success && !elevatedPermissionsEnabled) {
      rememberOrigin = getOrigin(currentTab.url);
      rememberDialog.classList.remove('hidden');
    }
  });

  rememberSiteBtn.addEventListener('click', async function () {
    if (rememberOrigin) {
      await chrome.runtime.sendMessage({
        action: 'setOriginCaptureMode',
        origin: rememberOrigin,
        enabled: true
      });
    }

    rememberDialog.classList.add('hidden');
    refreshAll();
  });

  rememberLaterBtn.addEventListener('click', function () {
    rememberDialog.classList.add('hidden');
  });

  resetExtensionBtn.addEventListener('click', function () {
    resetDialog.classList.remove('hidden');
  });

  resetCancelBtn.addEventListener('click', function () {
    resetDialog.classList.add('hidden');
  });

  resetConfirmBtn.addEventListener('click', async function () {
    const response = await chrome.runtime.sendMessage({ action: 'resetExtensionData' });
    if (!response?.success) {
      return;
    }

    elevatedPermissionsEnabled = false;
    elevatedToggle.checked = false;
    rememberOrigin = '';
    rememberDialog.classList.add('hidden');
    resetDialog.classList.add('hidden');
    await syncElevatedPermissionsState();
    await syncSiteAccess();
    await refreshAll();
  });

  async function refreshAll() {
    await Promise.all([loadSubtitles(), loadTranslations(), syncVideoStreams()]);
  }

  async function syncSiteAccess() {
    const response = await chrome.runtime.sendMessage({
      action: 'getSiteAccess',
      url: currentTab?.url || ''
    });

    applySiteAccess(response);
  }

  function applySiteAccess(access) {
    if (!access?.success) {
      return;
    }

    renderSiteRow(access);
    renderSiteList(access.sites || [], access.site);
  }

  function renderSiteRow(access) {
    const siteRow = siteToggle.closest('.elevated-row');
    const site = access.site;

    if (!site) {
      siteTitle.textContent = 'Use on this site';
      siteCopy.textContent = 'Not available on this page.';
      siteToggle.checked = false;
      siteToggle.disabled = true;
      siteRow.classList.add('is-muted');
      return;
    }

    siteTitle.textContent = `Use on ${site}`;
    siteToggle.checked = Boolean(access.allowed);
    siteToggle.disabled = false;
    siteRow.classList.remove('is-muted');
    siteCopy.textContent = access.allowed
      ? 'The subtitle dock, Anime4K and HDR run on its videos. Drag the dock to move it.'
      : access.state === 'declined'
        ? "Off, and it won't ask again. Turn on to add it."
        : 'Not added yet. Turn on to run the subtitle dock, Anime4K and HDR here.';
  }

  function renderSiteList(sites, currentSite) {
    siteList.innerHTML = '';
    noSites.classList.toggle('hidden', sites.length > 0);

    sites.forEach((site) => {
      const row = document.createElement('div');
      row.className = 'site-row';

      const name = document.createElement('span');
      name.className = 'site-name';
      name.textContent = site;
      if (site === currentSite) {
        name.classList.add('current');
      }

      const removeBtn = document.createElement('button');
      removeBtn.className = 'site-remove';
      removeBtn.type = 'button';
      removeBtn.textContent = '×';
      removeBtn.title = `Remove ${site}. It stays off and won't ask again.`;
      removeBtn.setAttribute('aria-label', `Remove ${site}`);
      removeBtn.addEventListener('click', async () => {
        removeBtn.disabled = true;
        await chrome.runtime.sendMessage({ action: 'setSiteAccess', site, state: 'declined' });
        await syncSiteAccess();
      });

      row.appendChild(name);
      row.appendChild(removeBtn);
      siteList.appendChild(row);
    });
  }

  async function syncElevatedPermissionsState() {
    const response = await chrome.runtime.sendMessage({
      action: 'getCurrentTabState',
      tabId: currentTab?.id,
      origin: getOrigin(currentTab?.url),
      tabUrl: currentTab?.url || ''
    });

    elevatedPermissionsEnabled = Boolean(response?.elevatedPermissionsEnabled);
    elevatedToggle.checked = elevatedPermissionsEnabled;
    elevatedAvailableOnCurrentTab = response?.elevatedAvailableOnCurrentTab !== false;
    elevatedUnavailableReason = response?.elevatedUnavailableReason || '';
    elevatedTemporary = Boolean(response?.elevatedTemporary);
    renderElevatedAvailability();
  }

  async function loadSubtitles() {
    if (!currentTab?.id) {
      renderSubtitlesList([]);
      return;
    }

    const response = await chrome.runtime.sendMessage({
      action: 'getSubtitles',
      tabId: currentTab.id,
      origin: getOrigin(currentTab.url),
      tabUrl: currentTab.url || ''
    });

    elevatedPermissionsEnabled = Boolean(response?.elevatedPermissionsEnabled);
    elevatedToggle.checked = elevatedPermissionsEnabled;
    elevatedAvailableOnCurrentTab = response?.elevatedAvailableOnCurrentTab !== false;
    elevatedUnavailableReason = response?.elevatedUnavailableReason || '';
    elevatedTemporary = Boolean(response?.elevatedTemporary);
    renderElevatedAvailability();
    renderSubtitlesList(response?.subtitles || []);
    updateRefreshBar();
  }

  async function loadTranslations() {
    if (!currentTab?.id) {
      renderTranslationsList([]);
      return;
    }

    const response = await chrome.runtime.sendMessage({
      action: 'getTranslations',
      tabId: currentTab.id
    });

    renderTranslationsList(response?.translations || []);
  }

  function renderSubtitlesList(subtitles) {
    subtitlesList.innerHTML = '';

    if (!subtitles.length) {
      noSubtitlesMessage.classList.remove('hidden');
      return;
    }

    noSubtitlesMessage.classList.add('hidden');

    subtitles.forEach((subtitle) => {
      const item = document.createElement('div');
      item.className = 'subtitle-item';

      const top = document.createElement('div');
      top.className = 'subtitle-top';

      const name = document.createElement('div');
      name.className = 'subtitle-name';
      name.textContent = subtitle.fileName;
      name.title = subtitle.sourceUrl;

      const badge = document.createElement('span');
      badge.className = 'ext-badge';
      badge.textContent = (subtitle.extension || '?').replace('.', '');

      top.appendChild(name);
      top.appendChild(badge);

      const status = document.createElement('div');
      status.className = 'subtitle-status';
      if (subtitle.status === 'ready') {
        status.classList.add('ok');
      } else if (subtitle.status === 'capture_failed') {
        status.classList.add('fail');
      }
      status.textContent = buildStatusText(subtitle);

      const actions = document.createElement('div');
      actions.className = 'subtitle-actions';
      buildActionElements(subtitle).forEach((el) => actions.appendChild(el));

      item.appendChild(top);
      item.appendChild(status);
      item.appendChild(actions);
      subtitlesList.appendChild(item);
    });
  }

  function buildActionElements(subtitle) {
    if (subtitle.status === 'ready') {
      const downloadBtn = document.createElement('button');
      downloadBtn.className = 'btn btn-secondary btn-small';
      downloadBtn.textContent = 'Download';
      downloadBtn.addEventListener('click', () => saveSubtitle(subtitle.id));

      const translateBtn = document.createElement('button');
      translateBtn.className = 'btn btn-primary btn-small';
      translateBtn.textContent = 'Translate with AI';

      const translatable = TRANSLATABLE_EXTENSIONS.includes((subtitle.extension || '').toLowerCase());
      if (!translatable) {
        translateBtn.disabled = true;
        translateBtn.title = 'Only SRT and VTT files can be translated.';
      } else {
        translateBtn.addEventListener('click', () => {
          chrome.runtime.sendMessage({
            action: 'openTranslator',
            subtitleId: subtitle.id,
            tabId: currentTab?.id
          });
          window.close();
        });
      }

      return [downloadBtn, translateBtn];
    }

    if (
      subtitle.status === 'needs_refresh_capture'
      || subtitle.status === 'capture_armed'
      || subtitle.status === 'capture_failed'
      || subtitle.status === 'elevated_waiting_attach'
    ) {
      const label = document.createElement('label');
      label.className = 'capture-toggle';

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.dataset.subtitleId = subtitle.id;
      checkbox.checked = subtitle.status === 'capture_armed' || subtitle.status === 'elevated_waiting_attach';
      checkbox.addEventListener('change', onCaptureSelectionChanged);

      const text = document.createElement('span');
      text.textContent = elevatedPermissionsEnabled ? 'Retry on refresh' : 'Capture on refresh';

      label.appendChild(checkbox);
      label.appendChild(text);
      return [label];
    }

    const loading = document.createElement('span');
    loading.className = 'loading-pill';
    loading.textContent = elevatedPermissionsEnabled ? 'Watching network…' : 'Preparing…';
    return [loading];
  }

  function renderTranslationsList(translations) {
    translationsList.innerHTML = '';

    if (!translations.length) {
      noTranslationsMessage.classList.remove('hidden');
      return;
    }

    noTranslationsMessage.classList.add('hidden');

    translations.forEach((translation) => {
      const item = document.createElement('div');
      item.className = 'translation-item';

      const info = document.createElement('div');
      info.className = 'translation-info';

      const lang = document.createElement('div');
      lang.className = 'translation-lang';
      lang.textContent = translation.languageName || translation.language || 'Translated';

      const file = document.createElement('div');
      file.className = 'translation-file';
      file.textContent = translation.fileName;

      info.appendChild(lang);
      info.appendChild(file);

      const actions = document.createElement('div');
      actions.className = 'translation-actions';

      const loadBtn = document.createElement('button');
      loadBtn.className = 'btn btn-primary btn-small';
      loadBtn.textContent = 'Load on video';
      loadBtn.addEventListener('click', async () => {
        loadBtn.disabled = true;
        loadBtn.textContent = 'Loading…';
        const response = await chrome.runtime.sendMessage({
          action: 'applyTranslationToTab',
          tabId: currentTab?.id,
          translationId: translation.id
        });

        if (response?.success) {
          loadBtn.textContent = 'Loaded ✓';
          setTimeout(() => {
            loadBtn.textContent = 'Load on video';
            loadBtn.disabled = false;
          }, 1800);
        } else {
          loadBtn.textContent = 'Load on video';
          loadBtn.disabled = false;
          loadBtn.title = response?.error || 'Failed to load subtitles.';
          showInlineError(item, response?.error || 'Failed to load subtitles.');
        }
      });

      const saveBtn = document.createElement('button');
      saveBtn.className = 'btn btn-secondary btn-small';
      saveBtn.textContent = 'Save';
      saveBtn.addEventListener('click', () => saveTranslation(translation.id));

      const deleteBtn = document.createElement('button');
      deleteBtn.className = 'btn btn-ghost-danger btn-small';
      deleteBtn.textContent = 'Delete';
      deleteBtn.title = 'Delete this translated subtitle';
      deleteBtn.addEventListener('click', async () => {
        // Two-step: the first click arms, the second deletes
        if (deleteBtn.dataset.armed !== '1') {
          deleteBtn.dataset.armed = '1';
          deleteBtn.textContent = 'Confirm?';
          setTimeout(() => {
            deleteBtn.dataset.armed = '';
            deleteBtn.textContent = 'Delete';
          }, 3000);
          return;
        }
        deleteBtn.disabled = true;
        const response = await chrome.runtime.sendMessage({
          action: 'deleteTranslation',
          translationId: translation.id
        });
        if (response?.success) {
          await loadTranslations();
        } else {
          deleteBtn.disabled = false;
          showInlineError(item, response?.error || 'Could not delete the translation.');
        }
      });

      actions.appendChild(loadBtn);
      actions.appendChild(saveBtn);
      actions.appendChild(deleteBtn);

      item.appendChild(info);
      item.appendChild(actions);
      translationsList.appendChild(item);
    });
  }

  function showInlineError(item, message) {
    let errorEl = item.querySelector('.subtitle-status.fail');
    if (!errorEl) {
      errorEl = document.createElement('div');
      errorEl.className = 'subtitle-status fail';
      errorEl.style.width = '100%';
      item.appendChild(errorEl);
    }
    errorEl.textContent = message;
    setTimeout(() => errorEl.remove(), 4000);
  }

  async function saveSubtitle(subtitleId) {
    const response = await chrome.runtime.sendMessage({
      action: 'saveSubtitle',
      subtitleId
    });

    if (!response?.success) {
      return;
    }

    const subtitle = response.subtitle;
    downloadBlob(base64ToBlob(subtitle.blobBytes, subtitle.mimeType), subtitle.fileName);
  }

  async function saveTranslation(translationId) {
    const response = await chrome.runtime.sendMessage({
      action: 'getTranslationPayload',
      translationId
    });

    if (!response?.success) {
      return;
    }

    const translation = response.translation;
    const useSrt = Boolean(translation.srtText);
    const content = useSrt ? translation.srtText : translation.vttText;
    const mime = useSrt ? 'application/x-subrip' : 'text/vtt';
    downloadBlob(new Blob([content], { type: mime }), translation.fileName);
  }

  function downloadBlob(blob, fileName) {
    const blobUrl = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = blobUrl;
    anchor.download = fileName;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
  }

  function onCaptureSelectionChanged() {
    if (!currentTab?.id) {
      return;
    }

    chrome.runtime.sendMessage({
      action: 'setCaptureOnRefresh',
      tabId: currentTab.id,
      origin: getOrigin(currentTab.url),
      subtitleIds: getCheckedSubtitleIds()
    }).then(() => {
      updateRefreshBar();
      loadSubtitles();
    });
  }

  function updateRefreshBar() {
    const checkedCount = getCheckedSubtitleIds().length;

    if (checkedCount > 0) {
      refreshBar.classList.remove('hidden');
      refreshSummary.textContent = elevatedPermissionsEnabled
        ? 'Refresh to arm elevated capture.'
        : (checkedCount === 1
          ? '1 subtitle will be captured on refresh.'
          : `${checkedCount} subtitles will be captured on refresh.`);
    } else {
      refreshBar.classList.add('hidden');
    }
  }

  function renderElevatedAvailability() {
    if (elevatedTemporary && !elevatedPermissionsEnabled) {
      elevatedUnavailableNote.textContent = 'On for this tab for one reload, to read a subtitle the site would not hand over. It turns itself off.';
      elevatedUnavailableNote.classList.remove('hidden');
    } else if (elevatedPermissionsEnabled && !elevatedAvailableOnCurrentTab && elevatedUnavailableReason) {
      elevatedUnavailableNote.textContent = elevatedUnavailableReason;
      elevatedUnavailableNote.classList.remove('hidden');
    } else {
      elevatedUnavailableNote.textContent = '';
      elevatedUnavailableNote.classList.add('hidden');
    }
  }

  function getCheckedSubtitleIds() {
    return Array.from(document.querySelectorAll('input[data-subtitle-id]:checked'))
      .map((input) => input.dataset.subtitleId);
  }

  function buildStatusText(subtitle) {
    switch (subtitle.status) {
      case 'ready':
        return 'Ready — download it or translate it with AI.';
      case 'elevated_waiting_attach':
        return 'Waiting for the debugger before the refresh starts.';
      case 'elevated_armed':
        return 'Elevated capture armed — it stays active through the next refresh.';
      case 'elevated_tracking_request':
        return 'Watching the subtitle request in DevTools…';
      case 'capture_armed':
        return 'Capture armed. Refresh the page to grab the subtitle.';
      case 'capture_failed':
        return subtitle.captureError || 'Capture failed. Re-arm capture and refresh again.';
      case 'needs_refresh_capture':
        return 'Needs capture mode — tick the box and refresh.';
      default:
        return elevatedPermissionsEnabled
          ? 'Elevated capture was not armed for this request.'
          : 'Preparing the subtitle cache…';
    }
  }

  function base64ToBlob(base64, mimeType) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);

    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }

    return new Blob([bytes], { type: mimeType || 'text/plain' });
  }

  function getOrigin(url) {
    try {
      return new URL(url).origin;
    } catch (error) {
      return '';
    }
  }
});

async function getCurrentTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0] || null;
}
