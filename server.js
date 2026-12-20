'use strict';

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns').promises;
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DOWNLOADS_DIR = path.join(ROOT_DIR, 'downloads');
const LOCAL_BIN_DIR = path.join(ROOT_DIR, 'bin');
const CERTS_DIR = path.join(ROOT_DIR, 'certs');
const CA_BUNDLE_PATH = path.join(CERTS_DIR, 'ca-bundle.pem');
const tls = require('node:tls');

const MAX_BODY_BYTES = 16 * 1024;
const MAX_JSON_STDOUT_BYTES = 15 * 1024 * 1024;
const MAX_DIRECT_DOWNLOAD_BYTES = 1024 * 1024 * 1024; // 1 GB
const MAX_CONCURRENT_JOBS = 4;
const JOB_TTL_MS = 30 * 60 * 1000; // 30 min
const POST_DOWNLOAD_TTL_MS = 5 * 60 * 1000; // 5 min
const INSPECT_TIMEOUT_MS = 45 * 1000;
const INSPECT_CACHE_TTL_MS = 10 * 60 * 1000; // 10 min
const INSPECT_CACHE_MAX = 60;

/** @type {Map<string, { at: number, payload: any }>} */
const inspectCache = new Map();
/** @type {Map<string, Promise<any>>} */
const inFlightInspects = new Map();

function getCachedInspect(url) {
  const hit = inspectCache.get(url);
  if (!hit) return null;
  if (Date.now() - hit.at > INSPECT_CACHE_TTL_MS) {
    inspectCache.delete(url);
    return null;
  }
  return hit.payload;
}

function setCachedInspect(url, payload) {
  if (inspectCache.size >= INSPECT_CACHE_MAX) {
    const oldestKey = inspectCache.keys().next().value;
    if (oldestKey) inspectCache.delete(oldestKey);
  }
  inspectCache.set(url, { at: Date.now(), payload });
}

// Fast YouTube availability check via oEmbed: catches deleted/404 links in ~300ms
// instead of waiting 15-20s for yt-dlp to time out across multiple clients.
async function checkYouTubeOembed(url) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const res = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`,
      { signal: controller.signal, headers: { 'User-Agent': 'ClearFetch/1.0' } }
    );
    clearTimeout(timer);
    if (res.status === 404) {
      return { missing: true, message: 'This YouTube video is unavailable, deleted, or private. Check that the link opens in your browser.' };
    }
    return { missing: false };
  } catch {
    return { missing: false };
  }
}

fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
fs.mkdirSync(CERTS_DIR, { recursive: true });

// Build a combined CA bundle (Node/Mozilla roots + Windows trusted roots) so
// yt-dlp verifies TLS properly even behind local HTTPS-scanning antivirus roots
// like Avast Web/Mail Shield without disabling certificate validation.
let caBundleReady = fs.existsSync(CA_BUNDLE_PATH);

function ensureCaBundle() {
  if (caBundleReady && fs.existsSync(CA_BUNDLE_PATH)) return CA_BUNDLE_PATH;
  if (process.platform !== 'win32') return null;
  try {
    const { execFileSync } = require('node:child_process');
    const winPem = execFileSync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-ChildItem Cert:\\LocalMachine\\Root, Cert:\\CurrentUser\\Root | ForEach-Object { "-----BEGIN CERTIFICATE-----`n" + [Convert]::ToBase64String($_.RawData, "InsertLineBreaks") + "`n-----END CERTIFICATE-----" }'
    ], { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024, timeout: 15000, windowsHide: true });
    const combined = `${tls.rootCertificates.join('\n')}\n${winPem.trim()}\n`;
    fs.writeFileSync(CA_BUNDLE_PATH, combined, 'utf8');
    caBundleReady = true;
    return CA_BUNDLE_PATH;
  } catch {
    return fs.existsSync(CA_BUNDLE_PATH) ? CA_BUNDLE_PATH : null;
  }
}

function ytDlpEnv() {
  const bundle = ensureCaBundle();
  if (!bundle) return process.env;
  return {
    ...process.env,
    SSL_CERT_FILE: bundle,
    REQUESTS_CA_BUNDLE: bundle,
    CURL_CA_BUNDLE: bundle
  };
}

// Also ensure Deno (if installed) is visible on PATH for YouTube JS extraction
function ytDlpBaseArgs() {
  const args = [];
  if (fs.existsSync(CA_BUNDLE_PATH)) {
    // curl_cffi reliably honors CURL_CA_BUNDLE on Windows with local AV roots
    args.push('--impersonate', 'chrome');
  }
  return args;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg'
};

const DIRECT_MEDIA_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.mkv', '.mp3', '.m4a', '.wav']);

// ---------------------------------------------------------------------------
// In-memory job registry
// ---------------------------------------------------------------------------
/** @type {Map<string, any>} */
const jobs = new Map();

function createJob(meta) {
  const id = crypto.randomBytes(12).toString('hex');
  const dir = path.join(DOWNLOADS_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const job = {
    id,
    dir,
    status: 'queued', // queued | downloading | merging | ready | error | cancelled
    progress: 0,
    speed: '',
    eta: '',
    downloadedBytes: 0,
    totalBytes: 0,
    filename: '',
    filepath: '',
    filesize: 0,
    error: '',
    platform: meta.platform || 'other',
    title: meta.title || 'video',
    qualityLabel: meta.qualityLabel || '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    cleanupTimer: null,
    proc: null,
    directReq: null,
    clients: new Set()
  };
  jobs.set(id, job);
  return job;
}

function publicJobSnapshot(job) {
  return {
    id: job.id,
    status: job.status,
    progress: Number(job.progress.toFixed(1)),
    speed: job.speed,
    eta: job.eta,
    downloadedBytes: job.downloadedBytes,
    totalBytes: job.totalBytes,
    filename: job.filename,
    filesize: job.filesize,
    error: job.error,
    platform: job.platform,
    title: job.title,
    qualityLabel: job.qualityLabel,
    downloadUrl: job.status === 'ready' ? `/api/file/${job.id}` : null
  };
}

function broadcastJob(job) {
  job.updatedAt = Date.now();
  const payload = `data: ${JSON.stringify(publicJobSnapshot(job))}\n\n`;
  for (const res of job.clients) {
    try {
      res.write(payload);
      if (['ready', 'error', 'cancelled'].includes(job.status)) {
        res.end();
        job.clients.delete(res);
      }
    } catch {
      job.clients.delete(res);
    }
  }
}

function removeDirSafe(dirPath) {
  try {
    const resolved = path.resolve(dirPath);
    if (resolved.startsWith(path.resolve(DOWNLOADS_DIR) + path.sep)) {
      fs.rmSync(resolved, { recursive: true, force: true });
    }
  } catch {
    // ignore cleanup errors
  }
}

function scheduleJobCleanup(job, delayMs) {
  if (job.cleanupTimer) clearTimeout(job.cleanupTimer);
  job.cleanupTimer = setTimeout(() => {
    cancelJobProcess(job);
    removeDirSafe(job.dir);
    jobs.delete(job.id);
  }, delayMs);
  job.cleanupTimer.unref();
}

function cancelJobProcess(job) {
  if (job.proc && !job.proc.killed) {
    try {
      job.proc.kill('SIGTERM');
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        if (job.proc && !job.proc.killed) job.proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, 1500).unref();
  }
  if (job.directReq) {
    try {
      job.directReq.destroy();
    } catch {
      // ignore
    }
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs.entries()) {
    if (now - job.updatedAt > JOB_TTL_MS) {
      cancelJobProcess(job);
      removeDirSafe(job.dir);
      jobs.delete(id);
    }
  }
  // Remove orphaned download dirs
  try {
    for (const entry of fs.readdirSync(DOWNLOADS_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!jobs.has(entry.name)) {
        const full = path.join(DOWNLOADS_DIR, entry.name);
        const stat = fs.statSync(full);
        if (now - stat.mtimeMs > JOB_TTL_MS) {
          removeDirSafe(full);
        }
      }
    }
  } catch {
    // ignore
  }
}, 5 * 60 * 1000).unref();

// ---------------------------------------------------------------------------
// Binary detection (yt-dlp & ffmpeg)
// ---------------------------------------------------------------------------
let cachedBinaries = null;
let cachedAt = 0;

function runCapture(bin, args, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    let proc;
    try {
      proc = spawn(bin, args, { shell: false, windowsHide: true });
    } catch (err) {
      return resolve({ ok: false, stdout: '', stderr: String(err.message || err), code: -1 });
    }
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        try { proc.kill('SIGTERM'); } catch {}
        resolve({ ok: false, stdout, stderr: 'Timed out', code: -1 });
      }
    }, timeoutMs);
    timer.unref();

    proc.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    proc.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    proc.on('error', () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve({ ok: false, stdout: '', stderr: 'Not found', code: -1 });
      }
    });
    proc.on('close', (code) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve({ ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim(), code });
      }
    });
  });
}

async function findExecutable(name) {
  const candidates = process.platform === 'win32'
    ? [path.join(LOCAL_BIN_DIR, `${name}.exe`), path.join(LOCAL_BIN_DIR, name), name]
    : [path.join(LOCAL_BIN_DIR, name), name];

  for (const candidate of candidates) {
    if (path.isAbsolute(candidate) && !fs.existsSync(candidate)) continue;
    const versionArg = name === 'ffmpeg' ? ['-version'] : ['--version'];
    const res = await runCapture(candidate, versionArg, 15000);
    if (res.ok && res.stdout) {
      const firstLine = res.stdout.split(/\r?\n/)[0].trim();
      const versionMatch = name === 'ffmpeg'
        ? (firstLine.match(/ffmpeg version\s+([^\s]+)/i)?.[1] || firstLine.slice(0, 32))
        : firstLine.slice(0, 32);
      return { path: candidate, version: versionMatch, local: path.isAbsolute(candidate) };
    }
  }
  return null;
}

async function detectBinaries(force = false) {
  const now = Date.now();
  if (!force && cachedBinaries && now - cachedAt < 120000) {
    return cachedBinaries;
  }
  const [ytdlp, ffmpeg] = await Promise.all([
    findExecutable('yt-dlp'),
    findExecutable('ffmpeg')
  ]);
  cachedBinaries = {
    ytdlp,
    ffmpeg,
    os: process.platform,
    nodeVersion: process.version
  };
  cachedAt = now;
  return cachedBinaries;
}

// ---------------------------------------------------------------------------
// Security: URL validation & SSRF protection
// ---------------------------------------------------------------------------
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (net.isIPv6(ip)) {
    const normalized = ip.toLowerCase();
    if (normalized === '::1' || normalized === '::') return true;
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA
    if (normalized.startsWith('fe80')) return true; // link-local
    const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    return false;
  }
  return true;
}

function validatePublicHttpUrl(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'Please paste a valid video URL.' };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) {
    return { ok: false, error: 'Please paste a valid video URL.' };
  }
  if (trimmed.startsWith('-')) {
    return { ok: false, error: 'Invalid URL format.' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'That does not look like a valid link. Make sure it starts with https://.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only http:// and https:// links are supported.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'URLs containing login credentials are not allowed.' };
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    return { ok: false, error: 'Local network addresses cannot be fetched.' };
  }
  if (net.isIP(hostname) && isPrivateIp(hostname)) {
    return { ok: false, error: 'Private network addresses cannot be fetched.' };
  }
  return { ok: true, url: parsed.href, parsed, hostname };
}

async function assertPublicHost(hostname) {
  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) throw new Error('Private network addresses cannot be fetched.');
    return;
  }
  const results = await dns.lookup(hostname, { all: true, verbatim: true });
  if (!results || results.length === 0) {
    throw new Error('Could not resolve host address.');
  }
  for (const r of results) {
    if (isPrivateIp(r.address)) {
      throw new Error('Resolved address belongs to a private or local network.');
    }
  }
}

function detectPlatform(parsedUrl) {
  const host = parsedUrl.hostname.toLowerCase().replace(/^www\.|^m\.|^mobile\./, '');
  const ext = path.extname(parsedUrl.pathname.toLowerCase());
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
  if (DIRECT_MEDIA_EXTS.has(ext)) {
    return { id: 'direct', name: 'Direct link' };
  }
  return { id: 'other', name: host };
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------
function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function qualityBadgeForHeight(h) {
  if (h >= 4320) return { label: '8K', tag: `${h}p` };
  if (h >= 2160) return { label: '4K', tag: '2160p' };
  if (h >= 1440) return { label: '2K', tag: '1440p' };
  if (h >= 1080) return { label: 'Full HD', tag: '1080p' };
  if (h >= 720) return { label: 'HD', tag: '720p' };
  if (h >= 480) return { label: 'SD', tag: '480p' };
  if (h >= 360) return { label: '360p', tag: '360p' };
  return { label: `${h}p`, tag: `${h}p` };
}

function bucketHeight(h) {
  if (h >= 4000) return 4320;
  if (h >= 2000) return 2160;
  if (h >= 1350) return 1440;
  if (h >= 1000) return 1080;
  if (h >= 680) return 720;
  if (h >= 450) return 480;
  if (h >= 320) return 360;
  if (h >= 220) return 240;
  return h;
}

function estimateSize(fmt, duration) {
  if (Number.isFinite(fmt.filesize) && fmt.filesize > 0) return fmt.filesize;
  if (Number.isFinite(fmt.filesize_approx) && fmt.filesize_approx > 0) return fmt.filesize_approx;
  if (Number.isFinite(fmt.tbr) && fmt.tbr > 0 && Number.isFinite(duration) && duration > 0) {
    return Math.round((fmt.tbr * 1000 / 8) * duration);
  }
  return 0;
}

function sanitizeFilename(name) {
  const cleaned = String(name || 'video')
    .replace(/[\r\n\0<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 180) || 'video';
}

function buildQualityOptions(info, hasFfmpeg) {
  const formats = Array.isArray(info.formats) ? info.formats : [];
  const duration = Number(info.duration) || 0;

  // Estimate best audio size for merged video+audio totals
  let bestAudioBytes = 0;
  for (const f of formats) {
    if (f.vcodec === 'none' && f.acodec && f.acodec !== 'none') {
      const sz = estimateSize(f, duration);
      if (sz > bestAudioBytes) bestAudioBytes = sz;
    }
  }

  /** @type {Map<number, any>} */
  const buckets = new Map();

  for (const f of formats) {
    if (!f.vcodec || f.vcodec === 'none') continue;
    const height = Number(f.height) || 0;
    const width = Number(f.width) || 0;
    if (height < 144) continue;

    // For portrait/vertical videos (e.g. 720x1280 Reels/Shorts/X), classify by
    // the shorter dimension so 720x1280 is labeled HD 720p rather than 1080p,
    // while keeping actualHeight for yt-dlp's [height<=N] selector.
    const nominalRes = width > 0 && height > width ? width : height;
    const isProgressive = Boolean(f.acodec && f.acodec !== 'none');
    const bucket = bucketHeight(nominalRes);
    const fps = Number(f.fps) ? Math.round(Number(f.fps)) : 0;
    const ext = String(f.ext || 'mp4').toLowerCase();
    const rawSize = estimateSize(f, duration);
    const totalSize = isProgressive ? rawSize : (rawSize ? rawSize + bestAudioBytes : 0);

    // Scoring preference: progressive when no ffmpeg, else mp4/h264/higher fps/higher bitrate
    let score = 0;
    if (!hasFfmpeg && isProgressive) score += 10000;
    if (ext === 'mp4') score += 500;
    if (f.vcodec && /^avc1|h264/i.test(f.vcodec)) score += 200;
    if (fps >= 50) score += 100;
    score += (Number(f.tbr) || 0) / 100;
    score += isProgressive ? 50 : 0;

    const existing = buckets.get(bucket);
    if (!existing || score > existing.score) {
      const badge = qualityBadgeForHeight(bucket);
      buckets.set(bucket, {
        key: `${bucket}p`,
        height,
        nominalHeight: bucket,
        actualHeight: height,
        width,
        label: badge.label,
        tag: badge.tag,
        fps,
        ext,
        isProgressive,
        needsMerge: !isProgressive,
        requiresFfmpeg: !isProgressive && !hasFfmpeg,
        filesize: totalSize,
        vcodec: String(f.vcodec || '').split('.')[0],
        score
      });
    }
  }

  const videoOptions = Array.from(buckets.values())
    .sort((a, b) => (b.nominalHeight || b.height) - (a.nominalHeight || a.height))
    .map(({ score, ...rest }) => rest);

  // Fallback if extractor returned a single direct format without height metadata
  if (videoOptions.length === 0 && formats.length > 0) {
    videoOptions.push({
      key: 'best',
      height: 0,
      actualHeight: Number(info.height) || 0,
      width: Number(info.width) || 0,
      label: 'Best',
      tag: 'Original',
      fps: Number(info.fps) ? Math.round(Number(info.fps)) : 0,
      ext: String(info.ext || 'mp4').toLowerCase(),
      isProgressive: true,
      needsMerge: false,
      requiresFfmpeg: false,
      filesize: estimateSize(info, duration),
      vcodec: ''
    });
  }

  const audioOptions = [
    {
      key: 'mp3-320',
      label: 'MP3',
      tag: '320 kbps',
      ext: 'mp3',
      requiresFfmpeg: !hasFfmpeg,
      filesize: duration ? Math.round((320 * 1000 / 8) * duration) : 0
    },
    {
      key: 'mp3-192',
      label: 'MP3',
      tag: '192 kbps',
      ext: 'mp3',
      requiresFfmpeg: !hasFfmpeg,
      filesize: duration ? Math.round((192 * 1000 / 8) * duration) : 0
    },
    {
      key: 'm4a',
      label: 'M4A',
      tag: 'Original audio',
      ext: 'm4a',
      requiresFfmpeg: false,
      filesize: bestAudioBytes || (duration ? Math.round((128 * 1000 / 8) * duration) : 0)
    }
  ];

  return { videoOptions, audioOptions };
}

function installHints() {
  return {
    windows: 'winget install yt-dlp.yt-dlp Gyan.FFmpeg',
    macos: 'brew install yt-dlp ffmpeg',
    linux: 'pip install -U yt-dlp && sudo apt install ffmpeg',
    note: 'After installing, click "Re-check" — no server restart needed. You can also place yt-dlp and ffmpeg binaries inside the ./bin folder.'
  };
}

// ---------------------------------------------------------------------------
// Direct media inspection & streaming (no yt-dlp required)
// ---------------------------------------------------------------------------
async function headRequestWithRedirects(targetUrl, maxRedirects = 5) {
  let current = targetUrl;
  for (let i = 0; i <= maxRedirects; i++) {
    const check = validatePublicHttpUrl(current);
    if (!check.ok) throw new Error(check.error);
    await assertPublicHost(check.hostname);

    const client = check.parsed.protocol === 'https:' ? https : http;
    const res = await new Promise((resolve, reject) => {
      const req = client.request(check.url, {
        method: 'HEAD',
        timeout: 10000,
        headers: { 'User-Agent': 'ClearFetch/1.0' }
      }, resolve);
      req.on('timeout', () => req.destroy(new Error('Request timed out.')));
      req.on('error', reject);
      req.end();
    });

    if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
      res.resume();
      current = new URL(res.headers.location, check.url).href;
      continue;
    }
    res.resume();
    return { statusCode: res.statusCode, headers: res.headers, finalUrl: check.url };
  }
  throw new Error('Too many redirects.');
}

async function startDirectDownload(job, targetUrl, maxRedirects = 5) {
  let current = targetUrl;
  for (let i = 0; i <= maxRedirects; i++) {
    const check = validatePublicHttpUrl(current);
    if (!check.ok) throw new Error(check.error);
    await assertPublicHost(check.hostname);

    const client = check.parsed.protocol === 'https:' ? https : http;
    const res = await new Promise((resolve, reject) => {
      const req = client.request(check.url, {
        method: 'GET',
        timeout: 20000,
        headers: { 'User-Agent': 'ClearFetch/1.0' }
      }, resolve);
      job.directReq = req;
      req.on('timeout', () => req.destroy(new Error('Connection timed out.')));
      req.on('error', reject);
      req.end();
    });

    if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
      res.resume();
      current = new URL(res.headers.location, check.url).href;
      continue;
    }

    if (res.statusCode < 200 || res.statusCode >= 300) {
      res.resume();
      throw new Error(`Remote server returned HTTP ${res.statusCode}.`);
    }

    const total = Number(res.headers['content-length']) || 0;
    if (total > MAX_DIRECT_DOWNLOAD_BYTES) {
      res.resume();
      throw new Error('File exceeds the 1 GB direct-download limit.');
    }

    const urlBase = decodeURIComponent(path.basename(check.parsed.pathname) || 'video.mp4');
    const safeName = sanitizeFilename(urlBase);
    const dest = path.join(job.dir, safeName);
    const ws = fs.createWriteStream(dest);

    job.status = 'downloading';
    job.filename = safeName;
    job.totalBytes = total;
    broadcastJob(job);

    let downloaded = 0;
    let lastEmit = 0;
    const startedAt = Date.now();

    await new Promise((resolve, reject) => {
      res.on('data', (chunk) => {
        downloaded += chunk.length;
        if (downloaded > MAX_DIRECT_DOWNLOAD_BYTES) {
          reqCleanup();
          return reject(new Error('File exceeds the 1 GB direct-download limit.'));
        }
        const now = Date.now();
        if (now - lastEmit > 250) {
          lastEmit = now;
          const elapsed = Math.max(0.1, (now - startedAt) / 1000);
          const speedBps = downloaded / elapsed;
          job.downloadedBytes = downloaded;
          job.speed = `${(speedBps / (1024 * 1024)).toFixed(1)} MB/s`;
          if (total > 0) {
            job.progress = Math.min(99.5, (downloaded / total) * 100);
            const rem = Math.max(0, (total - downloaded) / Math.max(1, speedBps));
            job.eta = formatDuration(rem);
          } else {
            job.progress = 50;
          }
          broadcastJob(job);
        }
      });

      function reqCleanup() {
        try { res.destroy(); } catch {}
        try { ws.destroy(); } catch {}
      }

      res.on('error', (err) => {
        ws.destroy();
        reject(err);
      });
      ws.on('error', (err) => {
        res.destroy();
        reject(err);
      });
      ws.on('finish', resolve);
      res.pipe(ws);
    });

    if (job.status === 'cancelled') return;

    const stat = fs.statSync(dest);
    job.filepath = dest;
    job.filesize = stat.size;
    job.downloadedBytes = stat.size;
    job.totalBytes = stat.size;
    job.progress = 100;
    job.eta = '0:00';
    job.status = 'ready';
    broadcastJob(job);
    scheduleJobCleanup(job, POST_DOWNLOAD_TTL_MS);
    return;
  }
  throw new Error('Too many redirects.');
}

// ---------------------------------------------------------------------------
// yt-dlp metadata & download runners
// ---------------------------------------------------------------------------
function runYtDlpInspectOnce(ytdlpPath, url, extraArgs) {
  return new Promise((resolve, reject) => {
    const args = [
      ...ytDlpBaseArgs(),
      '--dump-single-json',
      '--no-playlist',
      '--no-warnings',
      '--skip-download',
      '--no-exec',
      '--no-check-formats',
      '--socket-timeout',
      '15',
      '--retries',
      '2',
      ...extraArgs,
      '--',
      url
    ];

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let settled = false;

    const proc = spawn(ytdlpPath, args, { shell: false, windowsHide: true, env: ytDlpEnv() });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { proc.kill('SIGTERM'); } catch {}
        reject(new Error('Fetching video details timed out. Please try again.'));
      }
    }, INSPECT_TIMEOUT_MS);
    timer.unref();

    proc.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_JSON_STDOUT_BYTES) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          try { proc.kill('SIGTERM'); } catch {}
          reject(new Error('Video metadata was unexpectedly large.'));
        }
        return;
      }
      stdout += chunk.toString('utf8');
    });

    proc.stderr.on('data', (chunk) => {
      if (stderr.length < 4000) stderr += chunk.toString('utf8');
    });

    proc.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });

    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const cleanErr = stderr
          .replace(/^ERROR:\s*/im, '')
          .split(/\r?\n/)
          .filter(Boolean)
          .pop() || 'Could not fetch video information for this link.';
        return reject(new Error(cleanErr));
      }
      try {
        const parsed = JSON.parse(stdout);
        const info = Array.isArray(parsed.entries) && parsed.entries[0] ? parsed.entries[0] : parsed;
        resolve(info);
      } catch {
        reject(new Error('Could not parse video details for this link.'));
      }
    });
  });
}

function isNonRetryableError(rawMsg) {
  const lower = String(rawMsg).toLowerCase();
  return (
    lower.includes('video unavailable') ||
    lower.includes('private video') ||
    lower.includes('has been removed') ||
    lower.includes('does not exist') ||
    lower.includes('drm') ||
    lower.includes('members-only') ||
    lower.includes('unsupported url') ||
    lower.includes('not found') ||
    lower.includes('404')
  );
}

async function inspectWithYtDlp(ytdlpPath, url, platformId) {
  try {
    return await runYtDlpInspectOnce(ytdlpPath, url, []);
  } catch (firstErr) {
    const raw = String(firstErr.message || firstErr);
    if (isNonRetryableError(raw)) {
      throw new Error(friendlyYtDlpError(raw));
    }
    // Smart fallback retry for transient player/client issues on YouTube or other platforms
    try {
      const fallbackArgs = platformId === 'youtube'
        ? ['--extractor-args', 'youtube:player_client=web,mweb,android']
        : ['--geo-bypass'];
      return await runYtDlpInspectOnce(ytdlpPath, url, fallbackArgs);
    } catch (secondErr) {
      throw new Error(friendlyYtDlpError(secondErr.message || raw));
    }
  }
}

function friendlyYtDlpError(msg) {
  const cleaned = String(msg || '')
    .replace(/;\s*please report this issue.*$/i, '')
    .replace(/Confirm you are on the latest version.*$/i, '')
    .replace(/https?:\/\/github\.com\/yt-dlp[^\s]*/gi, '')
    .trim();
  const lower = cleaned.toLowerCase();
  if (lower.includes('drm')) {
    return 'This video is DRM-protected and cannot be downloaded.';
  }
  if (lower.includes('failed to extract any player response')) {
    return 'Could not load this video — it may have been removed, made private, or temporarily blocked. Check that the link opens in your browser.';
  }
  if (lower.includes('private video') || lower.includes('members-only')) {
    return 'This video is private or members-only and cannot be downloaded.';
  }
  if (lower.includes('login required') || lower.includes('sign in to confirm') || lower.includes('cookies')) {
    const isCloud = Boolean(process.env.RENDER || process.env.NODE_ENV === 'production');
    if (isCloud) {
      return 'This platform is blocking unauthenticated requests from this cloud server\'s IP (common on Render for YouTube and Instagram, even on public videos). Run ClearFetch locally on your computer for reliable access.';
    }
    return 'This video is age/region restricted or requires signing in on the platform.';
  }
  if (lower.includes('429') || lower.includes('too many requests') || lower.includes('rate limit') || lower.includes('rate-limit')) {
    return 'This platform is temporarily rate-limiting requests from this server\'s IP (common on cloud hosts like Render). Try again shortly, or run ClearFetch locally on your home Wi-Fi.';
  }
  if (lower.includes('unsupported url')) {
    return 'This link is not supported yet. Try pasting the direct video post URL.';
  }
  if (lower.includes('video unavailable') || lower.includes('does not exist') || lower.includes('not found') || lower.includes('has been removed')) {
    return 'This video is unavailable, deleted, or private.';
  }
  if (lower.includes('ssl') || lower.includes('certificate')) {
    return 'Secure connection (SSL) check failed. Click Re-check or restart the server to refresh Windows root certificates.';
  }
  if (lower.includes('timed out') || lower.includes('timeout')) {
    return 'Connection timed out while contacting the platform. Please try again.';
  }
  return cleaned.slice(0, 240) || 'Could not fetch video details for this link.';
}

function startYtDlpDownload(job, binaries, options) {
  const { url, mode, height, container, audioFormat } = options;
  const hasFfmpeg = Boolean(binaries.ffmpeg);

  const args = [
    ...ytDlpBaseArgs(),
    '--newline',
    '--no-playlist',
    '--no-warnings',
    '--no-exec',
    '--no-mtime',
    '--no-check-formats',
    '--concurrent-fragments',
    '8',
    '--http-chunk-size',
    '10M',
    '--buffer-size',
    '16K',
    '--socket-timeout',
    '15',
    '--retries',
    '3',
    '--fragment-retries',
    '3',
    '--restrict-filenames',
    '--progress-template',
    'download:[CFPROG]%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s',
    '-o',
    path.join(job.dir, '%(title).120s.%(ext)s')
  ];

  if (hasFfmpeg && path.isAbsolute(binaries.ffmpeg.path)) {
    args.push('--ffmpeg-location', path.dirname(binaries.ffmpeg.path));
  }

  if (mode === 'audio') {
    if (audioFormat === 'm4a') {
      args.push('-f', 'bestaudio[ext=m4a]/bestaudio/best');
    } else {
      const bitrate = audioFormat === 'mp3-192' ? '192K' : '320K';
      args.push('-f', 'bestaudio/best', '-x', '--audio-format', 'mp3', '--audio-quality', bitrate);
    }
  } else {
    const h = Number(height) > 0 ? Math.min(4320, Math.max(144, Math.round(Number(height)))) : 0;
    if (hasFfmpeg) {
      if (container === 'mp4') {
        const selector = h > 0
          ? `bestvideo[height<=${h}][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=${h}]+bestaudio/best[height<=${h}]/best`
          : 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best';
        args.push('-f', selector, '--merge-output-format', 'mp4');
      } else if (container === 'mkv' || container === 'webm') {
        const selector = h > 0
          ? `bestvideo[height<=${h}]+bestaudio/best[height<=${h}]/best`
          : 'bestvideo+bestaudio/best';
        args.push('-f', selector, '--merge-output-format', container);
      } else {
        const selector = h > 0
          ? `bestvideo[height<=${h}]+bestaudio/best[height<=${h}]/best`
          : 'bestvideo+bestaudio/best';
        args.push('-f', selector);
      }
    } else {
      const selector = h > 0
        ? `best[height<=${h}][acodec!=none][vcodec!=none]/best[height<=${h}]/best`
        : 'best[acodec!=none][vcodec!=none]/best';
      args.push('-f', selector);
    }
  }

  args.push('--', url);

  job.status = 'downloading';
  broadcastJob(job);

  const proc = spawn(binaries.ytdlp.path, args, { shell: false, windowsHide: true, env: ytDlpEnv() });
  job.proc = proc;

  let stderr = '';
  let lastEmit = 0;

  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    if (trimmed.startsWith('[CFPROG]')) {
      const parts = trimmed.slice(8).split('|');
      const pct = parseFloat((parts[0] || '').replace('%', '').trim());
      const speed = (parts[1] || '').trim();
      const eta = (parts[2] || '').trim();
      const dl = parseInt(parts[3], 10);
      const tot = parseInt(parts[4], 10);

      if (Number.isFinite(pct)) job.progress = Math.max(job.progress, Math.min(99, pct));
      if (speed && speed !== 'NA' && speed !== 'Unknown B/s') job.speed = speed;
      if (eta && eta !== 'NA' && eta !== 'Unknown') job.eta = eta;
      if (Number.isFinite(dl) && dl > 0) job.downloadedBytes = dl;
      if (Number.isFinite(tot) && tot > 0) job.totalBytes = tot;

      const now = Date.now();
      if (now - lastEmit > 150) {
        lastEmit = now;
        broadcastJob(job);
      }
      return;
    }

    if (trimmed.startsWith('[Merger]') || trimmed.startsWith('[ExtractAudio]') || trimmed.startsWith('[VideoConvertor]') || trimmed.startsWith('[Fixup')) {
      job.status = 'merging';
      job.progress = 99;
      job.speed = '';
      job.eta = '';
      broadcastJob(job);
    }
  };

  let outBuf = '';
  proc.stdout.on('data', (chunk) => {
    outBuf += chunk.toString('utf8');
    const lines = outBuf.split(/\r?\n/);
    outBuf = lines.pop() || '';
    for (const line of lines) handleLine(line);
  });

  proc.stderr.on('data', (chunk) => {
    if (stderr.length < 4000) stderr += chunk.toString('utf8');
  });

  proc.on('error', (err) => {
    if (job.status === 'cancelled') return;
    job.status = 'error';
    job.error = String(err.message || err);
    broadcastJob(job);
    scheduleJobCleanup(job, POST_DOWNLOAD_TTL_MS);
  });

  proc.on('close', (code) => {
    if (outBuf) handleLine(outBuf);
    job.proc = null;
    if (job.status === 'cancelled') return;

    if (code !== 0) {
      const cleanErr = stderr
        .replace(/^ERROR:\s*/im, '')
        .split(/\r?\n/)
        .filter(Boolean)
        .pop() || 'Download failed. Please check the link and try again.';
      job.status = 'error';
      job.error = friendlyYtDlpError(cleanErr);
      broadcastJob(job);
      scheduleJobCleanup(job, POST_DOWNLOAD_TTL_MS);
      return;
    }

    // Locate the finished file inside job.dir
    let files = [];
    try {
      files = fs.readdirSync(job.dir)
        .filter((f) => !f.endsWith('.part') && !f.endsWith('.ytdl'))
        .map((f) => {
          const full = path.join(job.dir, f);
          const stat = fs.statSync(full);
          return { name: f, full, size: stat.size, mtime: stat.mtimeMs };
        })
        .filter((f) => f.size > 0)
        .sort((a, b) => b.size - a.size);
    } catch {
      files = [];
    }

    if (files.length === 0) {
      job.status = 'error';
      job.error = 'Download finished, but no output file was found.';
      broadcastJob(job);
      scheduleJobCleanup(job, POST_DOWNLOAD_TTL_MS);
      return;
    }

    const output = files[0];
    job.filename = sanitizeFilename(output.name);
    job.filepath = output.full;
    job.filesize = output.size;
    job.downloadedBytes = output.size;
    job.totalBytes = output.size;
    job.progress = 100;
    job.eta = '0:00';
    job.speed = '';
    job.status = 'ready';
    broadcastJob(job);
    scheduleJobCleanup(job, POST_DOWNLOAD_TTL_MS);
  });
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        req.destroy();
        return reject(new Error('Request body too large.'));
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Invalid JSON payload.'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  const safeRel = pathname === '/' ? '/index.html' : pathname;
  let decoded;
  try {
    decoded = decodeURIComponent(safeRel);
  } catch {
    return sendJson(res, 400, { ok: false, error: 'Bad request path.' });
  }
  const target = path.resolve(PUBLIC_DIR, '.' + decoded);
  if (!target.startsWith(path.resolve(PUBLIC_DIR) + path.sep)) {
    return sendJson(res, 403, { ok: false, error: 'Forbidden.' });
  }
  fs.stat(target, (err, stat) => {
    if (err || !stat.isFile()) {
      return sendJson(res, 404, { ok: false, error: 'Not found.' });
    }
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'
    });
    fs.createReadStream(target).pipe(res);
  });
}

// ---------------------------------------------------------------------------
// Request router
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;

  try {
    // Health & engine status
    if (req.method === 'GET' && pathname === '/api/health') {
      const refresh = parsedUrl.searchParams.get('refresh') === '1';
      const bins = await detectBinaries(refresh);
      return sendJson(res, 200, {
        ok: true,
        ytdlp: bins.ytdlp ? { available: true, version: bins.ytdlp.version, local: bins.ytdlp.local } : { available: false },
        ffmpeg: bins.ffmpeg ? { available: true, version: bins.ffmpeg.version, local: bins.ffmpeg.local } : { available: false },
        readyFor4k: Boolean(bins.ytdlp && bins.ffmpeg),
        os: bins.os,
        install: installHints()
      });
    }

    // Inspect video metadata & available resolutions
    if (req.method === 'POST' && pathname === '/api/inspect') {
      const body = await readJsonBody(req);
      const check = validatePublicHttpUrl(body.url);
      if (!check.ok) return sendJson(res, 400, { ok: false, error: check.error });

      const platform = detectPlatform(check.parsed);
      const bins = await detectBinaries(false);

      // Direct media link fallback (works even without yt-dlp)
      if (!bins.ytdlp && platform.id === 'direct') {
        try {
          const head = await headRequestWithRedirects(check.url);
          if (head.statusCode < 200 || head.statusCode >= 300) {
            return sendJson(res, 400, { ok: false, error: `Remote server returned HTTP ${head.statusCode}.` });
          }
          const size = Number(head.headers['content-length']) || 0;
          const ext = path.extname(new URL(head.finalUrl).pathname).replace('.', '').toLowerCase() || 'mp4';
          const title = sanitizeFilename(decodeURIComponent(path.basename(new URL(head.finalUrl).pathname, '.' + ext) || 'video'));
          const isAudio = ['mp3', 'm4a', 'wav', 'ogg'].includes(ext);

          return sendJson(res, 200, {
            ok: true,
            mode: 'direct',
            platform,
            video: {
              url: check.url,
              title,
              uploader: check.hostname,
              duration: 0,
              durationText: '',
              thumbnail: '',
              viewCount: 0,
              uploadDate: '',
              isLive: false,
              videoOptions: isAudio ? [] : [{
                key: 'direct',
                height: 0,
                actualHeight: 0,
                width: 0,
                label: 'Original',
                tag: ext.toUpperCase(),
                fps: 0,
                ext,
                isProgressive: true,
                needsMerge: false,
                requiresFfmpeg: false,
                filesize: size,
                vcodec: ''
              }],
              audioOptions: isAudio ? [{
                key: 'direct',
                label: ext.toUpperCase(),
                tag: 'Original audio',
                ext,
                requiresFfmpeg: false,
                filesize: size
              }] : []
            }
          });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message || 'Could not inspect direct media URL.' });
        }
      }

      if (!bins.ytdlp) {
        return sendJson(res, 503, {
          ok: false,
          code: 'ENGINE_MISSING',
          platform,
          error: `Install yt-dlp (and ffmpeg for 4K merging) to fetch videos from ${platform.name}. Direct .mp4 / .webm links already work right away.`,
          install: installHints()
        });
      }

      // Return cached inspection immediately (<5ms) for repeat fetches / history loads
      const cachedPayload = getCachedInspect(check.url);
      if (cachedPayload) {
        return sendJson(res, 200, { ...cachedPayload, cached: true });
      }

      try {
        let pending = inFlightInspects.get(check.url);
        if (!pending) {
          pending = (async () => {
            // Fast 300ms YouTube 404 check so deleted/private links never stall 15-20s
            if (platform.id === 'youtube') {
              const oembed = await checkYouTubeOembed(check.url);
              if (oembed.missing) {
                throw new Error(oembed.message);
              }
            }
            const info = await inspectWithYtDlp(bins.ytdlp.path, check.url, platform.id);
            const { videoOptions, audioOptions } = buildQualityOptions(info, Boolean(bins.ffmpeg));
            const duration = Number(info.duration) || 0;
            const payload = {
              ok: true,
              mode: 'ytdlp',
              platform,
              ffmpegAvailable: Boolean(bins.ffmpeg),
              video: {
                url: check.url,
                title: String(info.title || 'Untitled video').slice(0, 240),
                uploader: String(info.uploader || info.channel || info.creator || platform.name).slice(0, 120),
                duration,
                durationText: formatDuration(duration),
                thumbnail: typeof info.thumbnail === 'string' && /^https?:\/\//i.test(info.thumbnail) ? info.thumbnail : '',
                viewCount: Number(info.view_count) || 0,
                uploadDate: typeof info.upload_date === 'string' && /^\d{8}$/.test(info.upload_date)
                  ? `${info.upload_date.slice(0, 4)}-${info.upload_date.slice(4, 6)}-${info.upload_date.slice(6, 8)}`
                  : '',
                isLive: Boolean(info.is_live),
                videoOptions,
                audioOptions
              }
            };
            setCachedInspect(check.url, payload);
            return payload;
          })();
          inFlightInspects.set(check.url, pending);
          pending.finally(() => inFlightInspects.delete(check.url)).catch(() => {});
        }
        const resultPayload = await pending;
        return sendJson(res, 200, resultPayload);
      } catch (err) {
        return sendJson(res, 422, {
          ok: false,
          platform,
          error: err.message || 'Could not fetch details for this video.'
        });
      }
    }

    // Start a download job
    if (req.method === 'POST' && pathname === '/api/download') {
      const activeCount = Array.from(jobs.values()).filter((j) => ['queued', 'downloading', 'merging'].includes(j.status)).length;
      if (activeCount >= MAX_CONCURRENT_JOBS) {
        return sendJson(res, 429, { ok: false, error: 'Too many active downloads. Please wait for one to finish.' });
      }

      const body = await readJsonBody(req);
      const check = validatePublicHttpUrl(body.url);
      if (!check.ok) return sendJson(res, 400, { ok: false, error: check.error });

      const platform = detectPlatform(check.parsed);
      const mode = body.mode === 'audio' ? 'audio' : 'video';
      const height = Number(body.height) || 0;
      const container = ['mp4', 'mkv', 'webm', 'best'].includes(body.container) ? body.container : 'mp4';
      const audioFormat = ['mp3-320', 'mp3-192', 'm4a'].includes(body.audioFormat) ? body.audioFormat : 'mp3-320';
      const title = typeof body.title === 'string' ? body.title.slice(0, 120) : 'video';
      const qualityLabel = typeof body.qualityLabel === 'string' ? body.qualityLabel.slice(0, 40) : '';

      const bins = await detectBinaries(false);

      // Direct download path
      if (body.direct === true || (!bins.ytdlp && platform.id === 'direct')) {
        if (platform.id !== 'direct' && !bins.ytdlp) {
          return sendJson(res, 503, { ok: false, code: 'ENGINE_MISSING', error: 'yt-dlp is required to download from this platform.', install: installHints() });
        }
        const job = createJob({ platform: platform.id, title, qualityLabel });
        startDirectDownload(job, check.url).catch((err) => {
          if (job.status === 'cancelled') return;
          job.status = 'error';
          job.error = err.message || 'Direct download failed.';
          broadcastJob(job);
          scheduleJobCleanup(job, POST_DOWNLOAD_TTL_MS);
        });
        return sendJson(res, 202, { ok: true, job: publicJobSnapshot(job) });
      }

      if (!bins.ytdlp) {
        return sendJson(res, 503, {
          ok: false,
          code: 'ENGINE_MISSING',
          error: 'Install yt-dlp (and ffmpeg for 4K merging) to start downloads.',
          install: installHints()
        });
      }

      if (mode === 'audio' && audioFormat !== 'm4a' && !bins.ffmpeg) {
        return sendJson(res, 400, {
          ok: false,
          error: 'Converting to MP3 requires ffmpeg. Select M4A Original or install ffmpeg.'
        });
      }

      const job = createJob({ platform: platform.id, title, qualityLabel });
      startYtDlpDownload(job, bins, { url: check.url, mode, height, container, audioFormat });
      return sendJson(res, 202, { ok: true, job: publicJobSnapshot(job) });
    }

    // Live progress stream (SSE)
    const sseMatch = pathname.match(/^\/api\/progress\/([a-f0-9]{24})$/);
    if (req.method === 'GET' && sseMatch) {
      const job = jobs.get(sseMatch[1]);
      if (!job) return sendJson(res, 404, { ok: false, error: 'Download job not found or expired.' });

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write(`data: ${JSON.stringify(publicJobSnapshot(job))}\n\n`);

      if (['ready', 'error', 'cancelled'].includes(job.status)) {
        return res.end();
      }
      job.clients.add(res);
      req.on('close', () => job.clients.delete(res));
      return;
    }

    // JSON progress status
    const statusMatch = pathname.match(/^\/api\/status\/([a-f0-9]{24})$/);
    if (req.method === 'GET' && statusMatch) {
      const job = jobs.get(statusMatch[1]);
      if (!job) return sendJson(res, 404, { ok: false, error: 'Download job not found or expired.' });
      return sendJson(res, 200, { ok: true, job: publicJobSnapshot(job) });
    }

    // Cancel download job
    const cancelMatch = pathname.match(/^\/api\/cancel\/([a-f0-9]{24})$/);
    if (req.method === 'POST' && cancelMatch) {
      const job = jobs.get(cancelMatch[1]);
      if (!job) return sendJson(res, 404, { ok: false, error: 'Download job not found.' });
      job.status = 'cancelled';
      job.error = 'Download cancelled.';
      cancelJobProcess(job);
      broadcastJob(job);
      scheduleJobCleanup(job, 15 * 1000);
      return sendJson(res, 200, { ok: true });
    }

    // Download completed file
    const fileMatch = pathname.match(/^\/api\/file\/([a-f0-9]{24})$/);
    if (req.method === 'GET' && fileMatch) {
      const job = jobs.get(fileMatch[1]);
      if (!job || job.status !== 'ready' || !job.filepath) {
        return sendJson(res, 404, { ok: false, error: 'File is not ready or has expired.' });
      }
      const resolved = path.resolve(job.filepath);
      if (!resolved.startsWith(path.resolve(DOWNLOADS_DIR) + path.sep) || !fs.existsSync(resolved)) {
        return sendJson(res, 404, { ok: false, error: 'File not found.' });
      }
      const stat = fs.statSync(resolved);
      const ext = path.extname(resolved).toLowerCase();
      const asciiFallback = job.filename.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '_');
      const utf8Name = encodeURIComponent(job.filename).replace(/['()]/g, escape).replace(/\*/g, '%2A');

      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Content-Length': stat.size,
        'Content-Disposition': `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Name}`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store'
      });
      const stream = fs.createReadStream(resolved);
      stream.on('error', () => { if (!res.headersSent) res.end(); });
      stream.pipe(res);
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/api/')) {
      return sendJson(res, 404, { ok: false, error: 'API endpoint not found.' });
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      return serveStatic(req, res, pathname);
    }

    return sendJson(res, 405, { ok: false, error: 'Method not allowed.' });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message || 'Internal server error.' });
  }
});

function shutdown() {
  for (const job of jobs.values()) {
    cancelJobProcess(job);
    removeDirSafe(job.dir);
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (err) => {
  console.error('Unhandled promise rejection:', err && err.message ? err.message : err);
});

server.listen(PORT, HOST, () => {
  console.log(`\n  ClearFetch is running at http://${HOST}:${PORT}\n`);
  // Pre-warm CA bundle and yt-dlp/ffmpeg detection so /api/health returns instantaneously
  ensureCaBundle();
  detectBinaries(true).catch(() => {});
});
