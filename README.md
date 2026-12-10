<div align="center">

<img src="assets/banner.png" alt="Subtitle Studio" width="100%" />

<br />
<br />

**Any video, your language.**  
Detect the subtitles a video page already uses, translate them with AI, and load them straight onto the player in one click.

<p>
  <a href="https://github.com/FOZAEL/subtitle-studio/releases/latest">
    <img src="https://img.shields.io/github/v/release/FOZAEL/subtitle-studio?style=flat-square&color=4F46E5&label=Release" alt="Latest Release" />
  </a>
  <a href="https://github.com/FOZAEL/subtitle-studio/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/FOZAEL/subtitle-studio/ci.yml?style=flat-square&label=CI" alt="CI Status" />
  </a>
  <img src="https://img.shields.io/badge/Chrome-Manifest%20V3-0A0A0A?style=flat-square" alt="Chrome Manifest V3" />
  <img src="https://img.shields.io/badge/API%20Keys-Local%20Only-1A1A1A?style=flat-square" alt="Local API Keys Only" />
</p>

<p>
  <a href="#install">Install</a> ·
  <a href="#showcase">Showcase</a> ·
  <a href="#how-it-works">How It Works</a> ·
  <a href="#privacy--per-site-control">Privacy</a> ·
  <a href="#building--releasing">Build &amp; Release</a>
</p>

</div>

---

<p align="center">
  <img src="assets/screenshot-1.png" alt="Any video, your language — translated Spanish subtitles loaded on the video player alongside the on-video card" width="100%" />
</p>

## Why Subtitle Studio

Subtitle Studio brings subtitle detection, context-aware AI translation, and direct video playback tools into one quiet, minimalist Chrome extension—working on the page's own `<video>` player rather than a fixed list of websites.

- **Automatic subtitle detection** — inspects network subtitle requests by URL, `Content-Type`, or file content (WebVTT, SRT, ASS/SSA, TTML/DFXP, JSON/XML caption APIs), including inside embedded players, while automatically skipping seek-bar thumbnail preview tracks.
- **One-click on-video translation** — translate captured subtitles directly from a floating card above the player with live batch progress, or open the full Translator Studio for fine-grained control.
- **Context-aware AI batches** — carries previous lines across batches to keep character names, tone, and phrasing consistent from start to finish; supports resumable runs and automatic rate-limit retries.
- **Audio-to-subtitles fallback** — no subtitle file on the video? Generate captions from audio with your own ElevenLabs key, then translate and load them automatically.
- **Better viewing for the same video** — optional real-time GPU upscaling (Anime4K-based WebGL shaders), HDR-style output, and a distraction-free Exclusive Player.
- **Private & opt-in by site** — on-page tools run **only on sites you explicitly add**. API keys stay in local browser storage with no accounts, analytics, or intermediary servers.

---

## Showcase

<table>
  <tr>
    <td width="50%">
      <img src="assets/screenshot-2.png" alt="Finds the page's own subtitles" width="100%" />
      <p align="center"><sub><strong>Finds the page’s own subtitles</strong> — lists detected VTT/SRT tracks and saved AI translations right in the popup.</sub></p>
    </td>
    <td width="50%">
      <img src="assets/screenshot-3.png" alt="Translate in one click" width="100%" />
      <p align="center"><sub><strong>Translate in one click</strong> — start translation directly on the player and track batch progress live.</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="assets/screenshot-4.png" alt="Tune every translation" width="100%" />
      <p align="center"><sub><strong>Tune every translation</strong> — choose target language, AI model, batch size, or drop local files in Translator Studio.</sub></p>
    </td>
    <td width="50%">
      <img src="assets/screenshot-5.png" alt="Only on sites you add" width="100%" />
      <p align="center"><sub><strong>Only on sites you add</strong> — one-time per-site prompt, removable site list, and device-only API key storage.</sub></p>
    </td>
  </tr>
</table>

---

## Install

### Option 1 — Download from GitHub Releases (Recommended)
1. Download `subtitle-studio-vX.Y.Z.zip` from the [Releases](https://github.com/FOZAEL/subtitle-studio/releases/latest) page and unzip it.
2. Open `chrome://extensions` in Chrome (or any Chromium-based browser).
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the unzipped folder.

### Option 2 — Load from Source
```bash
git clone https://github.com/FOZAEL/subtitle-studio.git
```
Then open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the cloned `subtitle-studio` folder.

---

## How It Works

1. **Open a video page** and start playback (or toggle captions) so the page fetches its subtitle track. On a new site, a quiet card asks once whether to **Add site** or **No thanks**.
2. **Translate in one click** from the on-video card, or click the extension icon to inspect every detected subtitle file (**Download** or **Translate with AI**).
3. **Configure your key once** in Translator Studio using your own Google Gemini API key (free quota at [aistudio.google.com/apikey](https://aistudio.google.com/apikey)), pick your target language, model, and batch size.
4. **Watch with translated subtitles** loaded straight onto the `<video>` element, or save the translated `.srt` / `.vtt` file locally.

---

## Privacy & Per-Site Control

- **Empty site list by default:** On-page features (floating dock, quick-translate card, GPU upscaling, HDR output, and loading captions onto the video) run **only on sites you add**. Manage or remove sites anytime in the popup.
- **Your keys stay on your device:** Gemini and optional ElevenLabs API keys, settings, and your site list are stored locally in `chrome.storage.local`.
- **Direct requests only:** Subtitle text is sent only to Google's Gemini API when you start a translation (and audio only to ElevenLabs if you generate subtitles from audio). There is no account system, no telemetry, and no backend server of ours in between.
- **Session-scoped translations:** Up to 5 recent translations per tab are held in session storage and cleared automatically when the tab closes.

---

## Technical Reference

<details>
<summary><strong>Subtitle detection &amp; supported formats</strong></summary>

<br />

Detection observes network responses across the tab and embedded frames. A response is listed as a subtitle when any of the following matches:
- Its URL ends in a subtitle file extension (`.srt`, `.vtt`, `.ass`, `.ttml`, etc.).
- The server returns a subtitle `Content-Type` (`text/vtt`, `application/x-subrip`, …).
- The page fetches text content (up to 8 MB) that parses as WebVTT, SRT, ASS/SSA, TTML/DFXP, or JSON (`json3`) / XML (`<timedtext>`, `<transcript>`) captions.

TTML, JSON, and XML tracks detected by content are converted to WebVTT automatically so they can be translated and loaded like any `.vtt`. Seek-bar thumbnail preview tracks (`sprite.jpg#xywh=…`, `thumbnails.vtt`, `storyboard….vtt`) are skipped automatically.

*Not covered:* captions muxed inside the video stream, burned-in (hardsubbed) captions, or subtitles split across individual HLS/DASH segments.

</details>

<details>
<summary><strong>On-page dock &amp; translate card</strong></summary>

<br />

On an added site with a `<video>` element, a minimal black dock (**Anime4K · Exclusive · AI Subtitles · Subtitles**) appears in the corner:
- **Auto-hides** after ~3 seconds of mouse inactivity and reappears on movement.
- **Draggable** anywhere on screen—position is saved per site as a viewport percentage so it adapts to window resizes.
- **Subtitles menu:** load a local `.srt`/`.vtt` file (SRT converts to VTT automatically), re-apply any AI translation made for this tab, or turn subtitles off.
- **Quick translate card:** offers one-click **Translate**, **Load** (re-apply this tab's newest translation), or **Advanced** (open Translator Studio).

</details>

<details>
<summary><strong>Elevated capture (GitHub / unpacked build)</strong></summary>

<br />

For sites that refuse direct subtitle fetches, the unpacked build includes an optional Chrome debugger fallback (**off by default**):
- While off, if no `.srt`/`.vtt` can be read on an added site, the translate card offers a one-time page reload (**Reload now** or **Cancel**), reads the subtitle once, and detaches automatically.
- Turning on **Elevated capture** in the popup keeps network capture active across tabs. *(Note: the Chrome Web Store package omits the `debugger` permission and uses the standard page-request retry instead.)*

</details>

---

## Building & Releasing

Requires **Node.js 20+** (no `npm install` needed):

```bash
node scripts/build-release.mjs
```

The build script validates `manifest.json`, syntax-checks every `.js` file, and outputs deterministic ZIP archives plus checksums into `dist/`:

| Artifact | Purpose |
|---|---|
| `dist/subtitle-studio-v<version>.zip` | Full extension for unpacked GitHub installation (includes Elevated capture) |
| `dist/subtitle-studio-store-v<version>.zip` | Chrome Web Store package (without `debugger` or `downloads` permissions) |
| `dist/SHA256SUMS.txt` | SHA-256 verification checksums for both archives |

### Automated Tag Releases
Pushing a version tag matching `manifest.json` triggers [`.github/workflows/release.yml`](.github/workflows/release.yml):

```bash
git tag v1.0.0
git push origin v1.0.0
```

GitHub Actions validates the tag against `manifest.json`, builds and `unzip -t`-verifies both packages, and publishes a GitHub Release with both ZIPs and `SHA256SUMS.txt` attached.

---

## Credits & Licenses

Third-party libraries, fonts, and shader code used in this project are documented with SHA-256 hashes and licenses in [PROVENANCE.md](PROVENANCE.md):
- [hls.js](https://github.com/video-dev/hls.js) (Apache-2.0)
- [Geist &amp; Geist Mono](fonts/LICENSE-Geist.txt) by Vercel (SIL OFL 1.1)
- [Anime4K](lib/LICENSE-Anime4K.txt) shaders (MIT)
- [raw-subtitle-downloader](LICENSE-raw-subtitle-downloader.txt) (MIT)

*Subtitle Studio is not affiliated with Google, ElevenLabs, or any video hosting platform. Use only with content you have the right to watch.*
