# Subtitle Studio

One Chrome extension that combines three tools into a single flow:

**Detect & download subtitles → translate them with Gemini AI → load them onto the video.**

Built from:
- `raw-subtitle-downloader` — network subtitle detection & capture (webRequest, page interception, elevated DevTools capture)
- `ai-subtitle-translator` — Gemini-powered SRT/VTT translation (parser, batcher, translator modules)
- the "Local Subtitle Injector" userscript — now a content script behind the on-page dock

## Install

### From GitHub Releases
1. Download `subtitle-studio-vX.Y.Z.zip` from the [Releases](../../releases) page and unzip it.
2. Open `chrome://extensions`
3. Enable **Developer mode** (top right)
4. Click **Load unpacked** and select the unzipped folder

### From source
1. Clone this repository
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the repository folder

## Building & releasing

Run the release build locally (requires Node.js 20+):

```bash
node scripts/build-release.mjs
```

This validates `manifest.json` and every JS file, then builds two ZIP packages in `dist/` along with `SHA256SUMS.txt`:
- `dist/subtitle-studio-v<version>.zip` — full extension for unpacked installation (includes Elevated capture)
- `dist/subtitle-studio-store-v<version>.zip` — Chrome Web Store package (without `debugger` or `downloads` permissions)

To publish a GitHub Release automatically:
1. Update `"version"` in `manifest.json` and commit on `main`.
2. Create and push a matching tag (for example `v1.0.0`):
   ```bash
   git tag v1.0.0
   git push origin v1.0.0
   ```
3. The [Release workflow](.github/workflows/release.yml) verifies the tag matches `manifest.json`, builds and checks both ZIPs, and attaches them with `SHA256SUMS.txt` to a new GitHub Release.

## The flow

1. **Open a video page** and start the video (or turn on its captions) so the site fetches its subtitle file. The extension badge shows how many subtitle files were detected.
2. **Click the extension icon.** Detected subtitles are listed:
   - **Download** — save the original file.
   - **Translate with AI** — opens the translator page with the subtitle preloaded.
   - If a subtitle can't be fetched directly, tick **Capture on refresh** and hit **Refresh**. On an added site, [elevated capture](#elevated-capture) also retries by itself.
3. **On the translator page**: enter your Gemini API key (free at [aistudio.google.com/apikey](https://aistudio.google.com/apikey)), pick the target language and model, then **Start translation**. Progress, retries, and an activity log are shown; failed/cancelled runs can be **resumed** from the last finished batch.
4. **Load on video** — pushes the translated subtitles straight onto the `<video>` element in the original tab, if that site is [added](#sites). You can also download the result as `.srt` or `.vtt`.

## Detection

Detection watches the page's network traffic, so it works the same on every site and with any player. A response counts as a subtitle when any of these holds:

- its URL ends in a subtitle file extension (`.srt`, `.vtt`, `.ass`, `.ttml` and others);
- the server sends it with a subtitle Content-Type (`text/vtt`, `application/x-subrip`, …);
- the page fetches it and it reads as a subtitle, whatever its URL or type: WebVTT, SRT, ASS/SSA, TTML/DFXP, or the JSON (`json3`) and XML (`<timedtext>`, `<transcript>`) caption formats some players fetch from an API. Only text-like responses up to 8 MB are read, and only their start unless they look like a subtitle.

TTML and the JSON and XML caption formats found this way become WebVTT, so they translate and load like any `.vtt`. A file whose URL names it, such as `episode1.ttml`, downloads exactly as the site sent it.

Thumbnail-preview tracks are skipped: WebVTT files whose cues are only images for the seek bar (`sprite.jpg#xywh=…`, `…/12.webp`), with no dialogue. They aren't listed or counted in the badge, and the dock doesn't offer to translate them. The content decides once it's read. Until then, a name such as `thumbnails.vtt`, `thumbs.vtt`, `sprite….vtt` or `storyboard….vtt` does, so a real subtitle with one of those names appears once its text is read.

Not covered: captions carried inside the video stream, subtitles burned into the picture, and subtitles split into HLS/DASH segments (each segment shows up on its own).

## Sites

Everything the extension does *on a page* runs only on sites you add: the floating dock and its translate card, Anime4K, HDR, and loading subtitles onto the video. Detecting, downloading and translating subtitles from the popup work on every site.

- **The list starts empty.** The first time a site plays a video, a small card asks once: **Add site** or **No thanks**. Both answers are remembered.
- A site is its hostname without `www.`. A player embedded from another domain follows the page it's embedded in.
- In the popup, **Use on \<site\>** turns the current site on or off, and **Added sites** lists the rest; **×** removes one. A site turned off or removed stays off and doesn't ask again; flip its switch back on to add it.
- **Reset** (popup header) clears the list, so every site asks again.

## The dock

On an added site with a video, a small dock appears (**Anime4K · Exclusive · AI Subtitles · Subtitles**):

- It **auto-hides after ~3 seconds** of mouse inactivity and **reappears when you move the mouse**.
- **Drag it anywhere** to reposition it — the position is remembered per site (stored as a viewport percentage, so it survives window resizes and applies to all tabs of that site).
- **Subtitles** opens:
  - **Load subtitle file…** — load a local `.srt`/`.vtt` onto the video (SRT is converted to VTT automatically).
  - **AI translations** — re-apply any translation made for this tab.
  - **Turn off subtitles**.
- **Translate card**, above the dock, for the subtitle captured on this page. It uses the translator page's saved key, language and model:
  - Not translated on this page yet: **Translate**, **Load** (puts this tab's newest translation on the video, e.g. the same episode on another server), and **Advanced** (opens the translator page).
  - Already translated on this page: **Load \<language\>**.
  - "This page" means the page's URL and the subtitle file, so the next episode asks to translate even when its subtitle file has the same name.

## Elevated capture

Reads subtitle responses through Chrome's debugger, for sites that won't hand the file to a plain download. Chrome shows its "started debugging this browser" bar while it's attached.

- **Off by default.** While off, it steps in by itself on added sites: when no `.srt`/`.vtt` subtitle on the page can be read, the translate card counts down and reloads the page once with the debugger attached to that tab (**Reload now** or **Cancel**). As soon as the subtitle is read, or after 30 seconds, the debugger detaches and the card asks to translate. Each page gets one attempt.
- The popup's **Elevated capture** switch keeps it on for every tab. Updating to this version turns that switch off once.

## Notes

- Your Gemini API key, target language, model, and the site list are stored locally via `chrome.storage.local`.
- Translations are kept per-tab in session storage (up to 5 per tab) and are cleared when the tab closes.
- Only SRT and VTT can be translated. Caption formats [found by their content](#detection) are converted to VTT first; other detected files (`.ass`, a `.ttml` file named in its URL, …) can still be downloaded.
- Translation runs on the translator page — keep that tab open while it works. Long files are sent in batches with a delay to respect Gemini free-tier rate limits.
