'use strict';

(() => {
  const HISTORY_KEY = 'clearfetch_history_v1';
  const THEME_KEY = 'clearfetch_theme_v1';
  const DIRECT_EXTS = ['.mp4', '.webm', '.mov', '.m4v', '.mkv', '.mp3', '.m4a', '.wav'];

  const state = {
    engine: null,
    selectedOs: 'windows',
    currentVideo: null,
    currentPlatform: null,
    currentMode: 'video', // 'video' | 'audio'
    selectedContainer: 'mp4',
    selectedOptionKey: null,
    isDirect: false,
    activeJobId: null,
    eventSource: null,
    setupDismissed: false,
    preferredPreset: 'auto' // 'auto' | '2160' | '1080' | 'audio'
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  const els = {
    enginePill: $('enginePill'),
    enginePillText: $('enginePillText'),
    navSetupBtn: $('navSetupBtn'),
    pasteKbd: $('pasteKbd'),
    themeToggle: $('themeToggle'),
    fetchForm: $('fetchForm'),
    urlInput: $('urlInput'),
    leadingIcon: $('leadingIcon'),
    detectedBadge: $('detectedBadge'),
    clearBtn: $('clearBtn'),
    pasteBtn: $('pasteBtn'),
    fetchBtn: $('fetchBtn'),
    fetchBtnLabel: document.querySelector('.fetch-btn-label'),
    fetchSpinner: document.querySelector('.fetch-btn .spinner'),
    formError: $('formError'),
    localHandoff: $('localHandoff'),
    localHandoffLink: $('localHandoffLink'),

    setupCard: $('setupCard'),
    setupTitle: $('setupTitle'),
    recheckBtn: $('recheckBtn'),
    closeSetupBtn: $('closeSetupBtn'),
    ytdlpStatusRow: $('ytdlpStatusRow'),
    ytdlpStatusText: $('ytdlpStatusText'),
    ffmpegStatusRow: $('ffmpegStatusRow'),
    ffmpegStatusText: $('ffmpegStatusText'),
    installCmd: $('installCmd'),
    copyCmdBtn: $('copyCmdBtn'),

    resultCard: $('resultCard'),
    previewThumb: $('previewThumb'),
    thumbFallback: $('thumbFallback'),
    durationBadge: $('durationBadge'),
    resultPlatformBadge: $('resultPlatformBadge'),
    liveBadge: $('liveBadge'),
    dismissResultBtn: $('dismissResultBtn'),
    videoTitle: $('videoTitle'),
    videoSubmeta: $('videoSubmeta'),
    modeVideoBtn: $('modeVideoBtn'),
    modeAudioBtn: $('modeAudioBtn'),
    containerGroup: $('containerGroup'),
    qualityHeading: $('qualityHeading'),
    mergeHint: $('mergeHint'),
    qualityGrid: $('qualityGrid'),
    downloadBtn: $('downloadBtn'),
    downloadBtnLabel: $('downloadBtnLabel'),

    progressPanel: $('progressPanel'),
    progressStage: $('progressStage'),
    progressDetail: $('progressDetail'),
    progressPct: $('progressPct'),
    progressFill: $('progressFill'),
    cancelBtn: $('cancelBtn'),
    readyActions: $('readyActions'),
    readyFilename: $('readyFilename'),
    newLinkBtn: $('newLinkBtn'),
    nextHint: $('nextHint'),
    saveFileLink: $('saveFileLink'),

    historySection: $('historySection'),
    historyList: $('historyList'),
    clearHistoryBtn: $('clearHistoryBtn')
  };

  // Theme initialization (defaults to dark to match studio mockup)
  function initTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'dark' || saved === 'light') {
      document.documentElement.setAttribute('data-theme', saved);
    } else {
      document.documentElement.setAttribute('data-theme', 'dark');
    }
    if (els.pasteKbd && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)) {
      els.pasteKbd.textContent = '⌘ V';
    }
  }

  function toggleTheme() {
    const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem(THEME_KEY, next);
  }

  // Platform detection (client preview)
  function detectPlatformClient(raw) {
    try {
      const u = new URL(raw.trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      const host = u.hostname.toLowerCase().replace(/^www\.|^m\.|^mobile\./, '');
      const pathLower = u.pathname.toLowerCase();
      if (host === 'youtube.com' || host === 'youtu.be' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
        return { id: 'youtube', name: 'YouTube' };
      }
      if (host === 'x.com' || host === 'twitter.com' || host === 't.co') {
        return { id: 'x', name: 'X' };
      }
      if (host === 'instagram.com' || host === 'instagr.am') {
        return { id: 'instagram', name: 'Instagram' };
      }
      if (host === 'tiktok.com' || host === 'vm.tiktok.com' || host === 'vt.tiktok.com') {
        return { id: 'tiktok', name: 'TikTok' };
      }
      if (host === 'reddit.com' || host === 'redd.it' || host === 'v.redd.it') {
        return { id: 'reddit', name: 'Reddit' };
      }
      if (host === 'vimeo.com' || host === 'player.vimeo.com') {
        return { id: 'vimeo', name: 'Vimeo' };
      }
      if (host === 'facebook.com' || host === 'fb.watch' || host === 'fb.com') {
        return { id: 'facebook', name: 'Facebook' };
      }
      if (host === 'twitch.tv' || host === 'clips.twitch.tv') {
        return { id: 'twitch', name: 'Twitch' };
      }
      if (DIRECT_EXTS.some((ext) => pathLower.endsWith(ext))) {
        return { id: 'direct', name: 'Direct link' };
      }
      return { id: 'other', name: host };
    } catch {
      return null;
    }
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    const units = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    let val = bytes;
    while (val >= 1024 && i < units.length - 1) {
      val /= 1024;
      i++;
    }
    return `${val >= 100 || i === 0 ? Math.round(val) : val.toFixed(1)} ${units[i]}`;
  }

  function formatViews(n) {
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B views`;
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M views`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K views`;
    return `${n} views`;
  }

  function showError(msg) {
    if (els.localHandoff) els.localHandoff.classList.add('hidden');
    if (!msg) {
      els.formError.textContent = '';
      els.formError.classList.add('hidden');
      return;
    }
    els.formError.textContent = msg;
    els.formError.classList.remove('hidden');
  }

  function updateInputUI() {
    const val = els.urlInput.value.trim();
    els.clearBtn.classList.toggle('hidden', !val);
    const plat = val ? detectPlatformClient(val) : null;
    if (plat) {
      els.detectedBadge.textContent = plat.name;
      els.detectedBadge.setAttribute('data-platform', plat.id);
      els.detectedBadge.classList.remove('hidden');
      if (els.leadingIcon) els.leadingIcon.classList.add('hidden');
    } else {
      els.detectedBadge.classList.add('hidden');
      if (els.leadingIcon) els.leadingIcon.classList.remove('hidden');
    }
  }

  // Engine health check
  async function checkHealth(refresh = false) {
    if (refresh) {
      els.recheckBtn.textContent = 'Checking…';
      els.recheckBtn.disabled = true;
    }
    try {
      const res = await fetch(refresh ? '/api/health?refresh=1' : '/api/health');
      const data = await res.json();
      state.engine = data;

      if (data.os === 'darwin') state.selectedOs = 'macos';
      else if (data.os === 'linux') state.selectedOs = 'linux';
      else state.selectedOs = 'windows';
      renderSetupTabs();

      const hasYt = Boolean(data.ytdlp && data.ytdlp.available);
      const hasFf = Boolean(data.ffmpeg && data.ffmpeg.available);

      els.ytdlpStatusRow.classList.toggle('ok', hasYt);
      els.ytdlpStatusText.textContent = hasYt
        ? `Installed (${data.ytdlp.version})`
        : 'Not detected (required for social media links)';

      els.ffmpegStatusRow.classList.toggle('ok', hasFf);
      els.ffmpegStatusText.textContent = hasFf
        ? `Installed (${data.ffmpeg.version})`
        : 'Not detected (needed to merge 4K / MP3)';

      els.enginePill.classList.remove('status-checking', 'status-ready', 'status-partial', 'status-missing');
      if (hasYt && hasFf) {
        els.enginePill.classList.add('status-ready');
        els.enginePillText.textContent = '4K Ready';
        els.setupTitle.textContent = 'Local engine ready';
        if (!state.setupDismissed) els.setupCard.classList.add('hidden');
      } else if (hasYt && !hasFf) {
        els.enginePill.classList.add('status-partial');
        els.enginePillText.textContent = 'Add ffmpeg for 4K';
        els.setupTitle.textContent = 'Add ffmpeg for full 4K & MP3';
        if (!state.setupDismissed) els.setupCard.classList.remove('hidden');
      } else {
        els.enginePill.classList.add('status-missing');
        els.enginePillText.textContent = 'Setup needed';
        els.setupTitle.textContent = 'One-time local setup';
        if (!state.setupDismissed) els.setupCard.classList.remove('hidden');
      }
    } catch {
      els.enginePill.classList.remove('status-checking', 'status-ready', 'status-partial');
      els.enginePill.classList.add('status-missing');
      els.enginePillText.textContent = 'Offline';
    } finally {
      if (refresh) {
        els.recheckBtn.textContent = 'Re-check';
        els.recheckBtn.disabled = false;
      }
    }
  }

  function renderSetupTabs() {
    document.querySelectorAll('.os-tab').forEach((tab) => {
      tab.classList.toggle('active', tab.dataset.os === state.selectedOs);
    });
    const hints = (state.engine && state.engine.install) || {
      windows: 'winget install yt-dlp.yt-dlp Gyan.FFmpeg',
      macos: 'brew install yt-dlp ffmpeg',
      linux: 'pip install -U yt-dlp && sudo apt install ffmpeg'
    };
    els.installCmd.textContent = hints[state.selectedOs] || hints.windows;
  }

  // Fetch video details
  function setFetching(loading) {
    els.fetchBtn.disabled = loading;
    els.fetchBtnLabel.textContent = loading ? 'Fetching…' : 'Fetch Video';
    els.fetchSpinner.classList.toggle('hidden', !loading);
  }

  async function handleInspect(urlOverride) {
    const raw = (typeof urlOverride === 'string' ? urlOverride : els.urlInput.value).trim();
    if (!raw) {
      showError('Paste a video link first.');
      els.urlInput.focus();
      return;
    }
    if (!/^https?:\/\//i.test(raw)) {
      showError('Please paste a full link starting with https://.');
      return;
    }

    showError('');
    const sourceHost = window.location.hostname.toLowerCase();
    const isLocalApp = sourceHost === 'localhost' || sourceHost === '127.0.0.1' || sourceHost === '[::1]';
    const requestedPlatform = detectPlatformClient(raw);
    if (!isLocalApp && requestedPlatform && ['youtube', 'instagram'].includes(requestedPlatform.id)) {
      const localUrl = new URL('http://127.0.0.1:3000/');
      localUrl.searchParams.set('url', raw);
      els.localHandoffLink.href = localUrl.toString();
      els.localHandoff.classList.remove('hidden');
      return;
    }
    setFetching(true);
    closeActiveStream();

    try {
      const res = await fetch('/api/inspect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: raw })
      });
      const data = await res.json();

      if (!res.ok || !data.ok) {
        if (data.code === 'ENGINE_MISSING') {
          state.setupDismissed = false;
          els.setupCard.classList.remove('hidden');
          els.setupCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
        showError(data.error || 'Could not fetch this video.');
        return;
      }

      state.currentVideo = data.video;
      state.currentPlatform = data.platform;
      state.isDirect = data.mode === 'direct';
      applyPresetSelection(data.video);

      renderResult();
      saveHistory({
        url: raw,
        title: data.video.title,
        platform: data.platform.name,
        at: Date.now()
      });
      els.resultCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch {
      showError('Could not reach the local server. Make sure server.js is running.');
    } finally {
      setFetching(false);
    }
  }

  function applyPresetSelection(video) {
    const preset = state.preferredPreset || 'auto';
    if (preset === 'audio' && video.audioOptions.length > 0) {
      state.currentMode = 'audio';
      const mp3 = video.audioOptions.find((o) => o.key === 'mp3-320' && !o.requiresFfmpeg) || video.audioOptions[0];
      state.selectedOptionKey = mp3 ? mp3.key : null;
      return;
    }
    state.currentMode = video.videoOptions.length > 0 ? 'video' : 'audio';
    if (state.currentMode === 'video') {
      if (preset === '2160') {
        const opt = video.videoOptions.find((o) => (o.nominalHeight || o.height) >= 2160 && !o.requiresFfmpeg)
          || video.videoOptions.find((o) => !o.requiresFfmpeg)
          || video.videoOptions[0];
        state.selectedOptionKey = opt ? opt.key : null;
      } else if (preset === '1080') {
        const opt = video.videoOptions.find((o) => (o.nominalHeight || o.height) === 1080 && !o.requiresFfmpeg)
          || video.videoOptions.find((o) => (o.nominalHeight || o.height) <= 1080 && !o.requiresFfmpeg)
          || video.videoOptions[0];
        state.selectedOptionKey = opt ? opt.key : null;
      } else {
        const opt = video.videoOptions.find((o) => !o.requiresFfmpeg) || video.videoOptions[0];
        state.selectedOptionKey = opt ? opt.key : null;
      }
    } else if (video.audioOptions.length > 0) {
      state.selectedOptionKey = video.audioOptions[0].key;
    }
  }

  function renderResult() {
    const v = state.currentVideo;
    if (!v) return;

    els.resultCard.classList.remove('hidden');
    els.progressPanel.classList.add('hidden');
    els.readyActions.classList.add('hidden');
    els.nextHint.classList.add('hidden');

    if (v.thumbnail) {
      els.previewThumb.src = v.thumbnail;
      els.previewThumb.classList.remove('hidden');
      els.thumbFallback.classList.add('hidden');
    } else {
      els.previewThumb.removeAttribute('src');
      els.previewThumb.classList.add('hidden');
      els.thumbFallback.classList.remove('hidden');
    }

    if (v.durationText) {
      els.durationBadge.textContent = v.durationText;
      els.durationBadge.classList.remove('hidden');
    } else {
      els.durationBadge.classList.add('hidden');
    }

    els.resultPlatformBadge.textContent = state.currentPlatform ? state.currentPlatform.name : 'Video';
    els.liveBadge.classList.toggle('hidden', !v.isLive);
    els.videoTitle.textContent = v.title;

    const parts = [];
    if (v.uploader) parts.push(v.uploader);
    const views = formatViews(v.viewCount);
    if (views) parts.push(views);
    if (v.uploadDate) parts.push(v.uploadDate);
    els.videoSubmeta.textContent = parts.join(' · ');

    // Mode toggle visibility
    const hasVideo = v.videoOptions.length > 0;
    const hasAudio = v.audioOptions.length > 0;
    els.modeVideoBtn.disabled = !hasVideo;
    els.modeAudioBtn.disabled = !hasAudio;

    renderOptions();
  }

  function renderOptions() {
    const v = state.currentVideo;
    if (!v) return;

    const isVideo = state.currentMode === 'video';
    els.modeVideoBtn.classList.toggle('active', isVideo);
    els.modeVideoBtn.setAttribute('aria-selected', String(isVideo));
    els.modeAudioBtn.classList.toggle('active', !isVideo);
    els.modeAudioBtn.setAttribute('aria-selected', String(!isVideo));

    els.containerGroup.classList.toggle('hidden', !isVideo || state.isDirect);
    els.qualityHeading.textContent = isVideo ? 'Choose resolution' : 'Choose audio quality';

    const list = isVideo ? v.videoOptions : v.audioOptions;
    const anyRequiresFfmpeg = list.some((opt) => opt.requiresFfmpeg);
    els.mergeHint.classList.toggle('hidden', !anyRequiresFfmpeg);

    // Ensure a valid selection exists
    if (!list.some((o) => o.key === state.selectedOptionKey)) {
      const preferred = list.find((o) => !o.requiresFfmpeg) || list[0];
      state.selectedOptionKey = preferred ? preferred.key : null;
    }

    els.qualityGrid.innerHTML = '';
    for (const opt of list) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'quality-option';
      if (opt.key === state.selectedOptionKey) btn.classList.add('selected');
      if (opt.requiresFfmpeg) btn.classList.add('needs-ffmpeg');
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', String(opt.key === state.selectedOptionKey));

      const top = document.createElement('div');
      top.className = 'q-top';

      const label = document.createElement('span');
      label.className = 'q-label';
      label.textContent = opt.label;
      top.appendChild(label);

      const pill = document.createElement('span');
      pill.className = 'q-pill';
      if (isVideo && (opt.label === '4K' || opt.label === '8K')) {
        pill.classList.add('uhd');
      } else if (opt.requiresFfmpeg) {
        pill.classList.add('warn');
      }
      pill.textContent = opt.requiresFfmpeg ? 'ffmpeg' : opt.tag;
      top.appendChild(pill);

      const meta = document.createElement('span');
      meta.className = 'q-meta';
      const metaBits = [];
      if (isVideo && (opt.label === '4K' || opt.label === '8K') && opt.tag) metaBits.push(opt.tag);
      if (isVideo && opt.fps >= 50) metaBits.push(`${opt.fps}fps`);
      if (opt.filesize > 0) metaBits.push(`~${formatBytes(opt.filesize)}`);
      if (!metaBits.length && opt.ext) metaBits.push(opt.ext.toUpperCase());
      meta.textContent = metaBits.join(' · ');

      btn.appendChild(top);
      btn.appendChild(meta);

      btn.addEventListener('click', () => {
        state.selectedOptionKey = opt.key;
        renderOptions();
      });

      els.qualityGrid.appendChild(btn);
    }

    updateDownloadButton();
  }

  function getSelectedOption() {
    if (!state.currentVideo) return null;
    const list = state.currentMode === 'video' ? state.currentVideo.videoOptions : state.currentVideo.audioOptions;
    return list.find((o) => o.key === state.selectedOptionKey) || list[0] || null;
  }

  function updateDownloadButton() {
    const opt = getSelectedOption();
    if (!opt) {
      els.downloadBtn.disabled = true;
      els.downloadBtnLabel.textContent = 'No formats available';
      return;
    }

    els.downloadBtn.disabled = false;
    if (state.isDirect) {
      els.downloadBtnLabel.textContent = `Download ${opt.ext ? opt.ext.toUpperCase() : 'file'}`;
      return;
    }

    if (state.currentMode === 'audio') {
      els.downloadBtnLabel.textContent = opt.requiresFfmpeg
        ? `Download ${opt.label} (needs ffmpeg)`
        : `Download ${opt.label} · ${opt.tag}`;
    } else {
      const fmt = state.selectedContainer === 'best' ? 'Best' : state.selectedContainer.toUpperCase();
      els.downloadBtnLabel.textContent = opt.requiresFfmpeg
        ? `Download ${opt.label} (needs ffmpeg for merge)`
        : `Download ${opt.label} · ${fmt}`;
    }
  }

  // Download lifecycle
  function closeActiveStream() {
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
  }

  async function startDownload() {
    const v = state.currentVideo;
    const opt = getSelectedOption();
    if (!v || !opt) return;

    if (opt.requiresFfmpeg) {
      state.setupDismissed = false;
      els.setupCard.classList.remove('hidden');
      showError('Install ffmpeg for 4K video+audio merging or MP3 conversion, then click Re-check.');
      els.setupCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      return;
    }

    showError('');
    closeActiveStream();
    els.downloadBtn.disabled = true;
    els.progressPanel.classList.remove('hidden');
    els.readyActions.classList.add('hidden');
    els.nextHint.classList.add('hidden');
    els.progressStage.className = 'progress-stage';
    els.progressStage.textContent = 'Starting…';
    els.progressDetail.textContent = '';
    els.progressPct.textContent = '0%';
    els.progressFill.className = 'progress-fill';
    els.progressFill.style.width = '2%';
    els.cancelBtn.classList.remove('hidden');

    const payload = {
      url: v.url,
      mode: state.currentMode,
      height: opt.height || 0,
      container: state.selectedContainer,
      audioFormat: opt.key,
      title: v.title,
      qualityLabel: opt.label,
      direct: state.isDirect
    };

    try {
      const res = await fetch('/api/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        els.progressStage.className = 'progress-stage error';
        els.progressStage.textContent = data.error || 'Could not start download.';
        els.progressFill.className = 'progress-fill error';
        els.cancelBtn.classList.add('hidden');
        els.downloadBtn.disabled = false;
        return;
      }

      state.activeJobId = data.job.id;
      listenProgress(data.job.id);
    } catch {
      els.progressStage.className = 'progress-stage error';
      els.progressStage.textContent = 'Connection failed while starting download.';
      els.progressFill.className = 'progress-fill error';
      els.cancelBtn.classList.add('hidden');
      els.downloadBtn.disabled = false;
    }
  }

  function listenProgress(jobId) {
    const es = new EventSource(`/api/progress/${jobId}`);
    state.eventSource = es;

    es.onmessage = (event) => {
      let job;
      try { job = JSON.parse(event.data); } catch { return; }

      const pct = Math.max(0, Math.min(100, Number(job.progress) || 0));
      els.progressPct.textContent = `${Math.round(pct)}%`;
      els.progressFill.style.width = `${Math.max(2, pct)}%`;

      if (job.status === 'queued') {
        els.progressStage.textContent = 'Preparing…';
        els.progressDetail.textContent = '';
      } else if (job.status === 'downloading') {
        els.progressStage.textContent = 'Downloading…';
        const bits = [];
        if (job.speed) bits.push(job.speed);
        if (job.eta) bits.push(`ETA ${job.eta}`);
        if (job.totalBytes > 0) bits.push(`${formatBytes(job.downloadedBytes)} / ${formatBytes(job.totalBytes)}`);
        els.progressDetail.textContent = bits.join(' · ');
      } else if (job.status === 'merging') {
        els.progressStage.textContent = 'Merging audio & video…';
        els.progressDetail.textContent = 'Almost done';
        els.progressFill.style.width = '99%';
        els.progressPct.textContent = '99%';
      } else if (job.status === 'ready') {
        closeActiveStream();
        els.progressStage.className = 'progress-stage ready';
        els.progressStage.textContent = 'Ready to save';
        els.progressDetail.textContent = job.filesize ? formatBytes(job.filesize) : '';
        els.progressFill.className = 'progress-fill ready';
        els.progressFill.style.width = '100%';
        els.progressPct.textContent = '100%';
        els.cancelBtn.classList.add('hidden');
        els.downloadBtn.disabled = false;

        if (job.downloadUrl) {
          els.readyFilename.textContent = job.filename || 'video';
          els.saveFileLink.href = job.downloadUrl;
          els.saveFileLink.setAttribute('download', job.filename || 'video');
          els.readyActions.classList.remove('hidden');
          els.nextHint.classList.remove('hidden');

          // Trigger browser download automatically
          const a = document.createElement('a');
          a.href = job.downloadUrl;
          a.download = job.filename || '';
          document.body.appendChild(a);
          a.click();
          a.remove();
        }
      } else if (job.status === 'error' || job.status === 'cancelled') {
        closeActiveStream();
        els.progressStage.className = 'progress-stage error';
        els.progressStage.textContent = job.error || (job.status === 'cancelled' ? 'Cancelled.' : 'Download failed.');
        els.progressDetail.textContent = '';
        els.progressFill.className = 'progress-fill error';
        els.cancelBtn.classList.add('hidden');
        els.downloadBtn.disabled = false;
      }
    };

    es.onerror = () => {
      closeActiveStream();
    };
  }

  async function cancelActiveDownload() {
    if (!state.activeJobId) return;
    try {
      await fetch(`/api/cancel/${state.activeJobId}`, { method: 'POST' });
    } catch {
      // ignore
    }
  }

  // Local history
  function loadHistory() {
    try {
      const raw = localStorage.getItem(HISTORY_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  function saveHistory(entry) {
    const existing = loadHistory().filter((item) => item.url !== entry.url);
    existing.unshift(entry);
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(existing.slice(0, 6)));
    } catch {
      // ignore storage quota errors
    }
    renderHistory();
  }

  function resetForNewLink() {
    closeActiveStream();
    state.currentVideo = null;
    state.currentPlatform = null;
    state.selectedOptionKey = null;
    state.activeJobId = null;
    els.resultCard.classList.add('hidden');
    els.progressPanel.classList.add('hidden');
    els.readyActions.classList.add('hidden');
    els.nextHint.classList.add('hidden');
    els.urlInput.value = '';
    updateInputUI();
    showError('');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    els.urlInput.focus();
  }

  function removeHistoryItem(url) {
    const remaining = loadHistory().filter((item) => item.url !== url);
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(remaining));
    } catch {
      // ignore
    }
    renderHistory();
  }

  function renderHistory() {
    const items = loadHistory();
    els.historySection.classList.toggle('hidden', items.length === 0);
    els.historyList.innerHTML = '';

    for (const item of items) {
      const li = document.createElement('li');
      li.className = 'history-item';

      const info = document.createElement('div');
      info.className = 'history-info';

      const title = document.createElement('div');
      title.className = 'history-title';
      title.textContent = item.title || item.url;

      const sub = document.createElement('div');
      sub.className = 'history-sub';
      sub.textContent = item.platform || '';

      info.appendChild(title);
      info.appendChild(sub);

      const actions = document.createElement('div');
      actions.className = 'history-actions';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'secondary-btn';
      btn.textContent = 'Load';
      btn.addEventListener('click', () => {
        els.urlInput.value = item.url;
        updateInputUI();
        handleInspect(item.url);
      });

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'inline-icon-btn';
      removeBtn.title = 'Remove from history';
      removeBtn.setAttribute('aria-label', 'Remove from history');
      removeBtn.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';
      removeBtn.addEventListener('click', () => removeHistoryItem(item.url));

      actions.appendChild(btn);
      actions.appendChild(removeBtn);

      li.appendChild(info);
      li.appendChild(actions);
      els.historyList.appendChild(li);
    }
  }

  // Wire events
  els.themeToggle.addEventListener('click', toggleTheme);

  function toggleSetupCard() {
    const isHidden = els.setupCard.classList.contains('hidden');
    els.setupCard.classList.toggle('hidden', !isHidden);
    if (isHidden) {
      els.setupCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  els.enginePill.addEventListener('click', toggleSetupCard);
  if (els.navSetupBtn) els.navSetupBtn.addEventListener('click', toggleSetupCard);

  document.querySelectorAll('.preset-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.preferredPreset = chip.dataset.preset || 'auto';
      document.querySelectorAll('.preset-chip').forEach((c) => c.classList.toggle('active', c === chip));
      if (state.currentVideo) {
        applyPresetSelection(state.currentVideo);
        renderOptions();
      }
    });
  });

  els.closeSetupBtn.addEventListener('click', () => {
    state.setupDismissed = true;
    els.setupCard.classList.add('hidden');
  });

  els.recheckBtn.addEventListener('click', () => checkHealth(true));

  document.querySelectorAll('.os-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      state.selectedOs = tab.dataset.os;
      renderSetupTabs();
    });
  });

  els.copyCmdBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(els.installCmd.textContent);
      els.copyCmdBtn.textContent = 'Copied';
      setTimeout(() => { els.copyCmdBtn.textContent = 'Copy'; }, 1500);
    } catch {
      els.copyCmdBtn.textContent = 'Select text';
      setTimeout(() => { els.copyCmdBtn.textContent = 'Copy'; }, 1500);
    }
  });

  els.urlInput.addEventListener('input', () => {
    updateInputUI();
    showError('');
  });

  els.clearBtn.addEventListener('click', () => {
    els.urlInput.value = '';
    updateInputUI();
    showError('');
    els.urlInput.focus();
  });

  els.pasteBtn.addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        els.urlInput.value = text.trim();
        updateInputUI();
        showError('');
        els.urlInput.focus();
      }
    } catch {
      showError('Clipboard access was blocked. Press Ctrl+V inside the box to paste.');
      els.urlInput.focus();
    }
  });

  document.querySelectorAll('.platform-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      if (!els.urlInput.value.trim()) {
        els.urlInput.placeholder = `Paste a link like ${chip.dataset.example}…`;
      }
      els.urlInput.focus();
    });
  });

  els.fetchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    handleInspect();
  });

  els.modeVideoBtn.addEventListener('click', () => {
    if (state.currentVideo && state.currentVideo.videoOptions.length > 0) {
      state.currentMode = 'video';
      renderOptions();
    }
  });

  els.modeAudioBtn.addEventListener('click', () => {
    if (state.currentVideo && state.currentVideo.audioOptions.length > 0) {
      state.currentMode = 'audio';
      renderOptions();
    }
  });

  document.querySelectorAll('.fmt-pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      state.selectedContainer = pill.dataset.container;
      document.querySelectorAll('.fmt-pill').forEach((p) => p.classList.toggle('active', p === pill));
      updateDownloadButton();
    });
  });

  els.downloadBtn.addEventListener('click', startDownload);
  els.cancelBtn.addEventListener('click', cancelActiveDownload);
  els.newLinkBtn.addEventListener('click', resetForNewLink);
  els.dismissResultBtn.addEventListener('click', resetForNewLink);

  els.clearHistoryBtn.addEventListener('click', () => {
    localStorage.removeItem(HISTORY_KEY);
    renderHistory();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !els.resultCard.classList.contains('hidden')) {
      resetForNewLink();
    }
  });

  els.previewThumb.addEventListener('error', () => {
    els.previewThumb.classList.add('hidden');
    els.thumbFallback.classList.remove('hidden');
  });

  // Boot
  initTheme();
  updateInputUI();
  renderHistory();
  checkHealth(false);
  const handoffUrl = new URL(window.location.href).searchParams.get('url');
  if (handoffUrl && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1' || window.location.hostname === '[::1]')) {
    els.urlInput.value = handoffUrl;
    updateInputUI();
    handleInspect(handoffUrl);
  }
})();
