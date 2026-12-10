#!/usr/bin/env node
/**
 * Builds release packages for Subtitle Studio:
 *   1. dist/subtitle-studio-v<version>.zip       (full extension for manual/sideloaded install)
 *   2. dist/subtitle-studio-store-v<version>.zip (Chrome Web Store build, no debugger/downloads)
 *   3. dist/SHA256SUMS.txt
 *
 * Usage:
 *   node scripts/build-release.mjs
 *   node scripts/build-release.mjs --tag v1.0.0
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

const EXCLUDED_TOP_LEVEL = new Set([
  '.git',
  '.github',
  '.gitignore',
  '.gitattributes',
  '.githooks',
  'assets',
  'dist',
  'docs',
  'privacy-policy.html',
  'publish-ready',
  'scripts',
  'AGENTS.md',
  'CLAUDE.md',
]);

// ---- Pure-Node ZIP writer (DEFLATE, POSIX forward-slash entry names) ----
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function collectFiles(dir, baseDir = dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (dir === baseDir && EXCLUDED_TOP_LEVEL.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(full, baseDir));
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, full).split(path.sep).join('/');
      results.push({ full, rel });
    }
  }
  return results;
}

function createZip(sourceDir, outZipPath) {
  const entries = collectFiles(sourceDir);
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  // Deterministic DOS timestamp (2026-01-01 00:00:00) for reproducible zips
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  for (const { full, rel } of entries) {
    const raw = fs.readFileSync(full);
    const compressed = zlib.deflateRawSync(raw, { level: 9 });
    const crc = crc32(raw);
    const nameBuf = Buffer.from(rel, 'utf8');

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
    localHeader.writeUInt16LE(20, 4);         // version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6);     // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8);          // deflate
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central file header signature
    centralHeader.writeUInt16LE(0x0314, 4);     // version made by (Unix, 2.0)
    centralHeader.writeUInt16LE(20, 6);         // version needed
    centralHeader.writeUInt16LE(0x0800, 8);     // UTF-8 filename flag
    centralHeader.writeUInt16LE(8, 10);         // deflate
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.writeFileSync(outZipPath, Buffer.concat([...localParts, ...centralParts, eocd]));
  return entries.map((e) => e.rel);
}

// ---- Validation helpers ----
function validateExtensionDir(dir, { isStore }) {
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.manifest_version !== 3) {
    throw new Error(`${dir}: manifest_version must be 3`);
  }
  if (!/^\d+(\.\d+){1,3}$/.test(manifest.version)) {
    throw new Error(`${dir}: invalid manifest version "${manifest.version}"`);
  }
  if (isStore) {
    for (const forbidden of ['debugger', 'downloads']) {
      if ((manifest.permissions || []).includes(forbidden)) {
        throw new Error(`Store manifest must not include "${forbidden}" permission`);
      }
    }
    if (manifest.description.length > 132 || manifest.name.length > 75) {
      throw new Error('Store manifest name or description exceeds Chrome Web Store limits');
    }
  }

  const referenced = new Set();
  for (const icon of Object.values(manifest.icons || {})) referenced.add(icon);
  for (const icon of Object.values(manifest.action?.default_icon || {})) referenced.add(icon);
  if (manifest.action?.default_popup) referenced.add(manifest.action.default_popup);
  if (manifest.background?.service_worker) referenced.add(manifest.background.service_worker);
  for (const cs of manifest.content_scripts || []) {
    for (const js of cs.js || []) referenced.add(js);
  }
  for (const war of manifest.web_accessible_resources || []) {
    for (const r of war.resources || []) referenced.add(r);
  }
  for (const rel of referenced) {
    if (!fs.existsSync(path.join(dir, rel))) {
      throw new Error(`${dir}: manifest references missing file "${rel}"`);
    }
  }

  // Syntax-check every JS file
  for (const { full, rel } of collectFiles(dir)) {
    if (rel.endsWith('.js')) {
      execFileSync(process.execPath, ['--check', full], { stdio: 'inherit' });
    }
  }
  return manifest;
}

function copyDirClean(src, dst) {
  fs.rmSync(dst, { recursive: true, force: true });
  fs.mkdirSync(dst, { recursive: true });
  for (const { full, rel } of collectFiles(src)) {
    const out = path.join(dst, rel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.copyFileSync(full, out);
  }
}

function buildStoreCopy(fullDir, storeDir) {
  copyDirClean(fullDir, storeDir);
  fs.rmSync(path.join(storeDir, 'README.md'), { force: true });

  const read = (file) => fs.readFileSync(path.join(storeDir, file), 'utf8').replace(/\r\n/g, '\n');
  const write = (file, text) => fs.writeFileSync(path.join(storeDir, file), text);

  function patch(file, edits) {
    let text = read(file);
    for (const [from, to, count = 1] of edits) {
      const found = from instanceof RegExp
        ? (text.match(new RegExp(from.source, `${from.flags.replace('g', '')}g`)) || []).length
        : text.split(from).length - 1;
      if (found !== count) {
        throw new Error(`${file}: expected ${count} of ${from}, found ${found}`);
      }
      text = from instanceof RegExp ? text.replace(from, to) : text.split(from).join(to);
    }
    write(file, text);
  }

  // Manifest
  const manifest = JSON.parse(read('manifest.json'));
  manifest.name = 'Subtitle Studio — AI Subtitle Translator for Any Video';
  manifest.short_name = 'Subtitle Studio';
  manifest.description = 'Any video, your language: capture subtitles, translate them with AI and put them on the player in one click.';
  manifest.permissions = (manifest.permissions || []).filter((p) => p !== 'debugger' && p !== 'downloads');
  write('manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);

  // Background
  patch('background.js', [
    ["chrome.debugger.onEvent.addListener((source, method, params) => {\n    void handleDebuggerEvent(source, method, params);\n});",
      "chrome.debugger?.onEvent.addListener((source, method, params) => {\n    void handleDebuggerEvent(source, method, params);\n});"],
    ['chrome.debugger.onDetach.addListener((source) => {', 'chrome.debugger?.onDetach.addListener((source) => {'],
    ['    return elevatedPermissionsEnabled || tempElevatedTabs.has(tabId);\n',
      '    return Boolean(chrome.debugger) && (elevatedPermissionsEnabled || tempElevatedTabs.has(tabId));\n'],
    ['    elevatedPermissionsEnabled = Boolean(enabled);\n    await chrome.storage.local.set({ [ELEVATED_MODE_KEY]',
      '    elevatedPermissionsEnabled = Boolean(enabled) && Boolean(chrome.debugger);\n    await chrome.storage.local.set({ [ELEVATED_MODE_KEY]'],
    ["            if (preservedReload) {\n                temporaryCapture.reloaded = true;",
      "            if (preservedReload || (!chrome.debugger && getPageUrl(changeInfo.url || tab?.url || '') === temporaryCapture.pageUrl)) {\n                temporaryCapture.reloaded = true;"],
    ['            await chrome.debugger.detach({ tabId });\n        } catch (detachError) {',
      '            await chrome.debugger?.detach({ tabId });\n        } catch (detachError) {', 2],
    ['                await chrome.debugger.detach({ tabId });\n            } catch (error) {\n                // Not attached',
      '                await chrome.debugger?.detach({ tabId });\n            } catch (error) {\n                // Not attached'],
    ["(error || 'Elevated capture could not read the subtitle.')", "(error || 'The subtitle could not be read from this page.')"],
  ]);

  // On-page dock
  patch('loader.js', [
    ["'Elevated capture could not start.'", "'The retry could not start.'"],
    ['`Retrying with elevated capture: the page reloads once in ${seconds}s.`', '`Retrying: the page reloads once in ${seconds}s.`'],
    ["label.textContent = 'Elevated capture';", "label.textContent = 'Reading subtitle';"],
    ["capture.error || 'Elevated capture could not read the subtitle.'", "capture.error || 'The subtitle could not be read from this page.'"],
    ['Use the extension icon to download & translate a subtitle.', 'Use the extension icon to translate a subtitle.'],
    ["Adds the subtitle dock, Anime4K and HDR to this site's videos.", "Adds the subtitle dock, upscaling and HDR to this site's videos."],
    ["buttonAnime4k.title = 'Anime4K GPU Upscaler — click for configs, drag to move';", "buttonAnime4k.title = 'Anime4K-based upscaling — click for settings, drag to move';"],
    ['<span>Anime4K</span><span class="badge badge-off" id="a4k-badge">', '<span>Upscale</span><span class="badge badge-off" id="a4k-badge">'],
    ['<div class="head-title">Anime4K Shader</div>', '<div class="head-title">Upscaling</div>'],
    ['    async function videoHasSubtitles() {\n',
      "    async function videoHasSubtitles() {\n        if (/(^|\\.)(youtube\\.com|youtube-nocookie\\.com)$/i.test(location.hostname)) {\n            return true;\n        }\n"],
  ]);

  // Popup
  patch('popup.html', [
    ['title="Open Anime4K Exclusive Player"', 'title="Open Exclusive Player"'],
    ["Runs the subtitle dock, Anime4K and HDR on this site's videos.", "Runs the subtitle dock, upscaling and HDR on this site's videos."],
    ['<div class="elevated-title">Anime4K GPU Upscaler</div>', '<div class="elevated-title">Upscaling (Anime4K-based)</div>'],
    [', and the elevated capture state.', '.'],
  ]);
  patch('popup.js', [
    ["  const elevatedToggle = document.getElementById('elevated-toggle');\n",
      "  const elevatedToggle = document.getElementById('elevated-toggle');\n  if (!chrome.debugger) {\n    elevatedToggle.closest('section').style.display = 'none';\n  }\n"],
    ["downloadBtn.textContent = 'Download';", "downloadBtn.textContent = 'Save';"],
    ['Ready — download it or translate it with AI.', 'Ready — save it or translate it with AI.'],
    ['in the on-video Anime4K panel.', 'in the on-video upscaling panel.'],
    ['The subtitle dock, Anime4K and HDR run on its videos.', 'The subtitle dock, upscaling and HDR run on its videos.'],
    ['Turn on to run the subtitle dock, Anime4K and HDR here.', 'Turn on to run the subtitle dock, upscaling and HDR here.'],
  ]);

  // Translator
  patch('translator.html', [
    ['</span>Download stream</li>', '</span>Read audio</li>'],
    ['>Download .srt</button>', '>Save .srt</button>'],
    ['>Download .vtt</button>', '>Save .vtt</button>'],
    ['aistudio.google.com/apikey</a></div>', 'aistudio.google.com/apikey</a>. Stored only on this device and sent only to Google.</div>'],
    [/(elevenlabs\.io\/app\/settings\/api-keys<\/a>[^\n]*)<\/div>/,
      '$1 Stored only on this device. Audio for AI subtitles stays in memory and goes only to ElevenLabs; the video is never saved.</div>'],
    ['lib/media-downloader.js', 'lib/stream-audio-reader.js'],
  ]);
  patch('translator-app.js', [
    ['window.ST.downloadMedia(remoteMedia.src, {\n                title: remoteMedia.title,',
      'window.ST.readMedia(remoteMedia.src, {\n                title: remoteMedia.title,\n                referer: remoteMedia.referer,'],
    ['`Downloaded stream (', '`Read stream ('],
    ["cancelled ? 'Download paused' : error.message", "cancelled ? 'Paused' : error.message"],
    ["mediaCancelBtn.textContent = 'Retry download';", "mediaCancelBtn.textContent = 'Retry';"],
    ['Download paused. Press Retry to continue where it stopped.', 'Paused. Press Retry to continue where it stopped.'],
    ['`Download failed: ${error.message}.', '`Reading the audio failed: ${error.message}.'],
  ]);
  fs.renameSync(path.join(storeDir, 'lib/media-downloader.js'), path.join(storeDir, 'lib/stream-audio-reader.js'));
  patch('lib/stream-audio-reader.js', [
    [' * Media Downloader\n', ' * Stream audio reader: fetches a stream into memory so its audio can be transcribed.\n * Nothing is written to disk, and YouTube streams are refused.\n'],
    ['already downloaded`', 'already read`'],
    ['`Downloading ${kind}:', '`Reading ${kind}:'],
    ['while downloading the video', 'while reading the video'],
    ['`Downloading video:', '`Reading video:'],
    ['    async function downloadMedia(url, opts = {}) {\n',
      "    function isYouTube(address) {\n        try {\n            return /(^|\\.)(youtube\\.com|youtu\\.be|youtube-nocookie\\.com|googlevideo\\.com)$/i.test(new URL(address).hostname);\n        } catch (error) {\n            return false;\n        }\n    }\n\n    async function readMedia(url, opts = {}) {\n        if (isYouTube(url) || isYouTube(opts.referer || '')) {\n            throw new Error('AI subtitles from audio are not available for YouTube videos.');\n        }\n"],
    ['Object.assign(ns, { downloadMedia });', 'Object.assign(ns, { readMedia });'],
    ['downloadHls', 'readHls', 2],
    ['downloadDirect', 'readDirect', 2],
  ]);

  // Exclusive Player
  patch('exclusive-player.html', [
    ['<title>Subtitle Studio — Anime4K Exclusive Player</title>', '<title>Subtitle Studio — Exclusive Player</title>'],
    ['title="Subtitle Studio Anime4K"', 'title="Subtitle Studio"'],
    ['<span class="brand-badge">Anime4K Exclusive</span>', '<span class="brand-badge">Exclusive Player</span>'],
    ['title="Anime4K Shader Mode"', 'title="Upscaling mode"'],
    ['<div class="split-label right">Anime4K</div>', '<div class="split-label right">Upscaled</div>'],
    ['id="hud-mode">Anime4K ', 'id="hud-mode">Upscale '],
    ['title="Anime4K Settings"', 'title="Upscaling settings"'],
    ['<div class="popover-title">Anime4K Settings</div>', '<div class="popover-title">Upscaling settings</div>'],
  ]);
  patch('exclusive-player.js', [
    ['`${title} — Anime4K Exclusive Player`', '`${title} — Exclusive Player`'],
    ['hudMode.textContent = `Anime4K ${mode.toUpperCase()}`;', 'hudMode.textContent = `Upscale ${mode.toUpperCase()}`;'],
  ]);
}

// ---- Main ----
const args = process.argv.slice(2);
const tagIdx = args.indexOf('--tag');
const tagArg = tagIdx !== -1 ? args[tagIdx + 1] : '';

const rootManifest = validateExtensionDir(ROOT, { isStore: false });
const version = rootManifest.version;
const releaseTag = tagArg || `v${version}`;

if (tagArg) {
  const baseTag = tagArg.replace(/-.+$/, '');
  if (baseTag !== `v${version}`) {
    throw new Error(`Tag "${tagArg}" does not match manifest.json version "${version}" (expected "v${version}" or "v${version}-<prerelease>").`);
  }
}

fs.rmSync(DIST, { recursive: true, force: true });
const fullDir = path.join(DIST, 'full');
const storeDir = path.join(DIST, 'store');

copyDirClean(ROOT, fullDir);
buildStoreCopy(fullDir, storeDir);

validateExtensionDir(fullDir, { isStore: false });
validateExtensionDir(storeDir, { isStore: true });

const fullZipName = `subtitle-studio-${releaseTag}.zip`;
const storeZipName = `subtitle-studio-store-${releaseTag}.zip`;
const fullZipPath = path.join(DIST, fullZipName);
const storeZipPath = path.join(DIST, storeZipName);

const fullEntries = createZip(fullDir, fullZipPath);
const storeEntries = createZip(storeDir, storeZipPath);

const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const sums = [
  `${sha256(fullZipPath)}  ${fullZipName}`,
  `${sha256(storeZipPath)}  ${storeZipName}`,
  '',
].join('\n');
fs.writeFileSync(path.join(DIST, 'SHA256SUMS.txt'), sums);

console.log(`Built ${fullZipName} (${fullEntries.length} files, ${fs.statSync(fullZipPath).size} bytes)`);
console.log(`Built ${storeZipName} (${storeEntries.length} files, ${fs.statSync(storeZipPath).size} bytes)`);
console.log('SHA256SUMS.txt written.');
