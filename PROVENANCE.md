# Provenance

Code and assets that came from other projects. Retrieval dates and source commits weren't recorded when they were copied, and what can't be confirmed is marked.

## Copied files

| File | Source | License | Bytes | SHA-256 |
|---|---|---|---|---|
| `lib/hls.min.js` | [hls.js](https://github.com/video-dev/hls.js) 1.5.17 | Apache-2.0 | 413952 | `484054e8cd03d3f6d1781fb7f402bdc318d8a4c527f933a95c624e27cc9a9470` |
| `fonts/Geist-Variable.woff2` | Geist, by Vercel with basement.studio | SIL OFL 1.1, in `fonts/LICENSE-Geist.txt` | 56800 | `28258d0621216948416a859d32487ab6ad1c9effa0d08795698e70be3c917630` |
| `fonts/GeistMono-Variable.woff2` | Geist Mono, by Vercel with basement.studio | SIL OFL 1.1, in `fonts/LICENSE-Geist.txt` | 58048 | `5bc6413e82be410dc057feccee55160495b999d0fe212b7b6c6499b29b8b1e4a` |

## Code built on other projects

| Files here | Source | License |
|---|---|---|
| `lib/anime4k-engine.js` | [bloc97/Anime4K](https://github.com/bloc97/Anime4K) | MIT, in `lib/LICENSE-Anime4K.txt` |
| `background.js`, `content.js`, `injected.js`, `popup.js`, `popup.html` | [raw-subtitle-downloader](https://github.com/mahelbir/raw-subtitle-downloader) | MIT, in `LICENSE-raw-subtitle-downloader.txt` |
| `lib/parser.js`, `lib/batcher.js`, `lib/translator.js`, `lib/transcriber.js` | SubTranslator (`ai-subtitle-translator`), an earlier project by this extension's author | The author's own work |
| Subtitle-loading code in `loader.js` | Local Subtitle Injector userscript, an earlier work by this extension's author | The author's own work |

## hls.js notice

Copyright (c) 2017 Dailymotion (http://www.dailymotion.com). Its `src/remux/mp4-generator.js` and `src/demux/exp-golomb.ts` derive from videojs-contrib-hls, Copyright (c) 2013-2015 Brightcove. Licensed under the Apache License, Version 2.0: http://www.apache.org/licenses/LICENSE-2.0
