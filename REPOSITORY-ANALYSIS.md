# UI comp videos — repository analysis

## What this is

A standalone Node.js rendering kit for recording UI component walkthroughs. It drives a real Chromium page through a declarative JSON script of human-like actions (move, click, drag, type, zoom, sign, orbit), captures every frame, and encodes a crisp video. Default outputs are square `2160x2160` and standard `2880x2160`; `--res 4k` gives `2880x2880` / `3840x2880`, `--size 1200` gives `1200x1200` / `1600x1200`.

It is not the app being recorded. 48 of the 49 scripts target a separate component registry site at `/preview/<slug>` (with optional `?props=...`); `50-landing-footer` records the landing page at `/`. The folder is a reusable recording harness plus a curated demo library.

Quick facts:

- 49 scripts, 462 steps, 44 unique route strings (41 distinct paths), 32 light / 17 dark.
- 1,131 lines of JS across `render.mjs` (690), `thumbnails.mjs` (261), `encode.mjs` (76), `add-audio.mjs` (56), `cursors.mjs` (48).
- Dependencies: `playwright-core ^1.50.0` (installed 1.63.0), `ffmpeg-static ^5.2.0` (installed 5.3.0). No build step, no test suite, no lint config.
- No `.git`, no `videos/` output, no `registry/` app in this folder. `.gitignore` contains only `node_modules`.

## Repo map

| Path | Role |
|---|---|
| `render.mjs` | Orchestrator, CDP page driver, virtual clock, cursor/camera engine, all step types, frame loop, output naming. |
| `encode.mjs` | Size-capped final encode (`compress`, `probeDuration`, `DEFAULTS`) plus a CLI. |
| `add-audio.mjs` | Synthesizes the paper-shredder motor sound and muxes it into a rendered video. |
| `thumbnails.mjs` | Generates catalog thumbnails for a registry app (`registry/<slug>/meta.ts`, `/preview/<slug>`), light/dark. Not part of the video render path. |
| `cursors.mjs` | Loads 39 macOS cursor SVGs, measures hotspots, maps the page's CSS `cursor` to a cursor file. |
| `video.config.json` | Dev server reuse/start command, theme storage key, global hide selectors, squircle fix, cursor scale. |
| `scripts/*.json` | The 49 demo scripts: route, theme, viewport, camera start/end, and ordered steps. |
| `cursors/*.svg` | 39 macOS cursor artworks (32x32 canvas), including resize, text, hand, busy, and copy variants. |
| `README.md` | Full usage, script-format, cursor, speed, and codec documentation. |
| `package.json` | `"type": "module"`, one script `demo` (`node render.mjs`), two runtime dependencies. |

## Pipeline

```
scripts/<name>.json
   |
   v
render.mjs <name> [--preview] [--theme both] [--format square,standard]
   |
   |- ensureServer(): check reuse URLs + route; else spawn configured dev server
   |- per script x theme x format:
   |    launch Chromium (channel chromium, compositor/vsync/font flags)
   |    context viewport = script.view (default 720x720) scaled by format ratio
   |    dsf = output CSS pixels * supersample (2x max, 4/3x high)
   |    inject theme/localStorage, devicePixelRatio, storage, CLOCK_SCRIPT, script.init
   |    inject hide/squircle/extra CSS, #__cur cursor layer, optional #__title
   |    freeze page clock; CDP virtual-time pause
   |- step loop: update camera/cursor, __tick(dt) + __stepAnims(dt), advance dt,
   |    capture PNG (optimizeForSpeed) via Page.captureScreenshot, pipe to ffmpeg
   |- encode: default intermediate libx264 crf10 yuv444p10le -> final AV1/HEVC/H.264
   |            under --max-mb budget; or direct preview H.264; or ProRes master
   |- delete .src.mkv; write .motor.json when motorLight is set
   |
   v
videos/Square/<name>.mp4, videos/Standard/<name>.mp4
   |
   +--> add-audio.mjs (only 33-paper-shredder) -> muxes generated motor track
```

Formats and sizes:

| Format | Folder | Default output | Ratio |
|---|---|---|---|
| square | `videos/Square` | 2160x2160 | 1:1 |
| standard | `videos/Standard` | 2880x2160 | 4:3 |
| wide | `videos/Wide` | 3840x2160 | 16:9, opt-in via `--format wide` |

`--size N` sets output height: square becomes NxN, standard becomes 4N/3 x N, wide becomes 16N/9 x N. `--res 4k` multiplies the default by 4/3. `--preview` is one third (720p square, 960x720 standard) and skips the size-capped encoder.

## Render engine internals

### Virtual clock

This is the core trick. A normal `page.waitForTimeout` or real-time playback cannot produce deterministic 60 fps frames when screenshots take 100-700 ms and animations are driven by `performance.now()`/rAF.

`CLOCK_SCRIPT` runs before page load and:

- replaces `performance.now` with a virtual `t` after `__freeze()`;
- replaces `requestAnimationFrame` with a queue while frozen, so exactly one callback runs per `__tick(dt)`;
- replaces `cancelAnimationFrame` for queued callbacks;
- wraps `Element.prototype.animate` after freeze, pausing animations and exposing virtual `startTime`/`currentTime` so Web Animations/motion run on the video clock; `play()` is ignored because `__stepAnims` drives them;
- exposes `__stepAnims(ms)` which steps `document.getAnimations()` plus those taken-over animations by exactly one frame, finishes animations at their end, and caps a first-seen animation to one frame so delayed fades do not run ahead.

`__freeze()` captures the real time as `t`; `__tick(dt)` advances `t` and runs the queued rAF callbacks. Each video frame calls `__tick(dt)` then `__stepAnims(dt)`, then advances the CDP virtual-time budget by `dt`. That keeps CSS transitions, WAAPI, timers, and app animation frames in lockstep with the recorded frames.

Per-script `init` runs after the clock script, so it can wrap `__freeze` to rebind `setTimeout`/`setInterval` to the video clock (used by OTP, voice note, scrub number, agent island, stock chart, etc.) or add a camera-follow loop (agent island).

### Cursor

- All 39 SVGs are preloaded into a single fixed `#__cur` layer appended to `document.documentElement`, outside `<body>` so camera zoom never scales the cursor.
- Each frame, `DETECT(x, y)` uses `document.elementFromPoint` and the computed CSS `cursor` value, then maps it to a file: `pointer` -> handpointing, `grab` -> handopen, `grabbing` -> handgrabbing, `text` -> textcursor, resize axes -> resize*.svg, `progress`/`wait` -> busy/beachball, etc. `auto` on input/textarea/contenteditable becomes textcursor.
- `cursors.mjs` defines hotspots in the 32x32 art (arrow tips, hand anchors, text caret) and scales them with `cursor.scale` (default 1.6).
- Press feedback: the selected cursor is squashed to 0.9 with a 90 ms ease-in and eases back over 200 ms on release. `pressKind` remembers the cursor at press time, so grab becomes grabbing and drag shows the copy cursor.
- `cursor: false` in a script hides the layer entirely (used by `23-image-generate`, where the cursor would distract from generation).

### Camera / zoom

Camera state is `cam = { s, tx, ty }`; `screen = s * layout + t`. `zoomTo(focus, scale)` centers the focus point and clamps pan so the view does not show empty space when zoomed in. `logScale: true` interpolates scale in log space and moves the focus along a straight screen path, which reads as an even zoom with soft ends. Reset is `s=1, tx=ty=0`.

Camera zoom scales the page, so drag distances no longer match cursor travel; the README warns to shrink `view` instead for drag demos. `48-pricing-glow` is the main zoom demo.

### Step engine

All coordinates in a script are CSS pixels in `script.view`; selectors are CSS or `text:Label` (first leaf element whose trimmed text exactly equals the label). `find` returns the point at the `at` fraction inside the element's bounding box. Motion uses a quintic ease (`u^3(6u^2-15u+10)`) with an optional arc bulge; default is 14 px, or `script.curve` with `fraction` of travel distance capped by `max`, flipping side on every move when `alternate` is true.

| Step | Shape and defaults |
|---|---|
| `wait` | `{ wait: seconds }` |
| `click` | `{ click: selector, at?, dur?, pre?, after?, modifiers? }`; travel auto-duration `0.6 + distance*0.0025`, clamped 0.7-1.6, times `pace`; optional `pre` rest (default 0.25 when hover is enabled); hold 0.18; after 0.15. `modifiers` can be `"shift"` / `"meta"` / `"ctrl"` / `"alt"` or an array; bitmask Alt=1, Ctrl=2, Meta=4, Shift=8. |
| `hover` | `{ hover: selector, at?, dur?, hold? }`; always dispatches real hover events; hold default 0.6. |
| `move` | `{ move: selector, at?, dur?, straight? }`; travel only. |
| `orbit` | `{ orbit: selector, radius 90, from 0, turns 1, ccw?, enter?, dur 2.4*turns, after? }`; glides onto a circle then sweeps with an eased angle `a0 + sweep*(u - sin(2*pi*u)/(2*pi))` so it starts and ends at rest. |
| `type` | `{ type: text, into?, cps 12, after 0.2 }`; clicks `into` if given, then `Input.insertText` per character. |
| `hold` | `{ hold: selector, for 1, at?, dur?, after 0.3 }`; press and keep down. |
| `press` | `{ press: key, repeat 1, gap 0.05, after 0.3 }`; keys Enter, Escape, Tab, Backspace, Space, arrows are mapped; letter/digit fallback derives `code` and virtual key code. |
| `scroll` | `{ scroll: px, dur 1, in?, after 0.2 }`; window scroll or an element's `scrollTop`, eased; `extra` is re-applied every frame. |
| `drag` | `{ drag: { from, to?, toAt?, by?, via? }, dur, dragDur 1, after 0.3, hoverDrop 0.25 }`; supports offset (`by`) or target (`to`/`toAt`), waypoints that pause on drop slots. Uses HTML5 drag interception (`Input.setInterceptDrags` + `Input.dragIntercepted`) because raw mouse events do not reach drop targets; replays the DataTransfer with `dragEnter`/`drop`. |
| `sign` | `{ sign: canvas, strokes: [[[x,y],...]], speed 320, substeps 4, lift 0.22, dur, after 0.4 }`; points are fractions of the element box; Catmull-Rom densifies 16 samples per segment; speed drops up to 60% into turns; every mouse move carries a timestamp on the video clock so ink thins correctly. |
| `zoom` | `{ zoom: { to, scale 1.5, dur 1.1, logScale? } }` or `{ zoom: "reset", logScale? }`. |
| unknown | Throws with the script name and step JSON. |

Other script behavior:

- `start` defaults to `[0.9, 0.1]`; after the steps, `end` (if present) glides the cursor to that fraction with `endDur` (default 1.4), then `tail` (default 0.4) is recorded.
- `title` renders an opaque full-screen card (`text`, optional `sub`, `dur` 1.8, `fade` 0.5) before the steps.
- `hide` adds selectors to `video.config.hide` and sets `display:none !important`.
- `storage` seeds `localStorage` before page load; values are stored as given, so JSON state must include its JSON quotes (e.g. `"Siri"`).
- `cursor: false` hides the cursor layer but does not disable clicks.

### Formats, supersampling, capture

- `view` is the square CSS viewport. Standard keeps that height and widens to 4:3; wide widens to 16:9.
- Capture is `Page.captureScreenshot` with `clip` in CSS pixels and `scale: dsf`; `devicePixelRatio` is pinned to `dsf` so canvases/WebGL rasterize at the capture scale instead of dropping to 1.
- `dsf = output CSS pixels / CSS viewport * supersample`; `max` (default) is 2x, `high` is 4/3x. A 720x720 script at default square output is captured at 6 device pixels per CSS pixel.
- Screenshots use `optimizeForSpeed` (fast PNG, still lossless) and are piped to ffmpeg as `image2pipe` at the output FPS.
- `--preview` uses 30 fps and direct x264 CRF 22, no intermediate/encode stage.
- `--master` writes ProRes 4444 10-bit (`yuv444p10le`, vendor `apl0`) directly, no compression stage.

### Naming and outputs

Suffix logic: `-<theme>` when the theme differs from the script default and `--theme` was not given; `-4k` for 4K; `-<size>` when `--size` is used; `-preview`; `-master.mov` for ProRes. Intermediate `<name>...src.mkv` is deleted after compression. `.motor.json` is written next to the video when `motorLight` is set.

## Encoder

`encode.mjs` is both a module and a CLI. `compress(src, out, { codec, maxMB, crf, preset })`:

1. Probes duration with ffmpeg.
2. If `maxMB > 0`, computes `kbps = maxMB * 8000 / duration * 0.95` (5% headroom) and passes it as a bitrate ceiling: AV1 `mbr`, HEVC/H.264 `maxrate` + `bufsize`.
3. Encodes with the selected codec, tags BT.709, and writes `+faststart`.

| Codec | Pixels | Defaults |
|---|---|---|
| av1 | yuv420p10le | libsvtav1, preset 10, CRF 32, `tune=0`, `mbr` when capped |
| hevc | yuv420p10le | libx265, preset slow, CRF 24, `aq-mode=3`, `hvc1` tag |
| h264 | yuv420p | libx264, preset veryslow, CRF 20, `aq-mode=3`, `deblock=-1,-1` |

The AV1/HEVC 10-bit paths preserve more headroom for text/gradients; H.264 is 8-bit for compatibility. The default is AV1 (smallest for the same quality); HEVC encodes much faster; H.264 plays everywhere.

README measurements on a 4K standard video (VMAF against the 4K master):

| Setting | ~Size at 20 s | VMAF |
|---|---|---|
| H.264 CRF 22 | 17 MB | 99.1 |
| HEVC CRF 24 | 7.5 MB | 98.9 |
| HEVC CRF 28 | 5.2 MB | 97.5 |
| AV1 CRF 36 | 6.3 MB | 99.6 |
| AV1 CRF 42 | 4.5 MB | 99.2 |

A full 15-second 4K video lands around 3.3-3.6 MB with defaults (VMAF ~99). AV1 preset 10 is about 10x faster than preset 7 for roughly half a VMAF point. The final encode is async, so parallel jobs keep capturing while one compresses.

`add-audio.mjs` reads the `<video.mp4>.motor.json` timeline (`fps`, `on` string of 1/0 per frame), synthesizes 48 kHz mono sound with a band-passed noise source (swept 1-2.2 kHz every 40 ms) plus a 92 Hz sawtooth through a 380 Hz low-pass, envelopes by the motor-light state, writes a temporary WAV, and muxes AAC 192k into the video. It is specific to `33-paper-shredder` (`motorLight: "[class*='bg-emerald-500']"`).

## Script inventory

49 scripts / 462 steps / 41 distinct route paths (44 route strings). Step-type counts: click 161, wait 93, hover 69, move 57, drag 44, type 11, press 11, hold 9, scroll 2, orbit 2, zoom 2, sign 1. 45 set a `curve` object (4 use the default slight arc); 47 set a `view`; 48 set `start`; 22 have `end`; 12 use `init`; 4 use `pace`; 5 set `quality: "high"` (8, 22, 46, 50, 51); 1 uses `cursor: false` (23); 2 use `storage` (24 light/dark); 4 use `hide` (23, 24 light/dark, 50); 1 uses `motorLight` (33).

Notable combinations:

- `33-paper-shredder` is the only audio script: three shred drags plus a long tail; `add-audio.mjs` generates the motor.
- `55-wax-seal` is the only sign step: two strokes on a canvas, then a click.
- `48-pricing-glow` is the only zoom script pair (zoom in with `logScale`, then reset).
- `34-ferrofluid-menu` and `46-thermal-logo` use `orbit`.
- `23-image-generate` disables the cursor and hover, presses `r`, and waits 7.3 s for generation.
- `24-light-badge(-dark)` seeds a localStorage preset and presses `r` to change it.
- `50-landing-footer` records `/` (not `/preview/...`) with a large 1050x1050 view.
- Many `init` scripts rebind timers to the video clock so scramble/hold/reset timing matches the footage.

| Script | Route path | Theme | View | Steps | Flags |
|---|---|---|---|---|---|
| 11-date-picker | `/preview/date-picker` | light | 440x440 | 4 | end |
| 14-type-fighter | `/preview/type-fighter` | light | 480x480 | 7 | — |
| 19-morph-chart | `/preview/morph-chart` | light | 720x720 | 4 | end |
| 20-merge-gallery-standard | `/preview/merge-gallery` | light | 470x470 | 5 | — |
| 20-merge-gallery | `/preview/merge-gallery` | light | 600x600 | 5 | — |
| 21-page-indicator-x | `/preview/page-indicator` | light | 440x440 | 9 | — |
| 21-page-indicator-x2 | `/preview/page-indicator` | light | 440x440 | 9 | — |
| 21-page-indicator-x3 | `/preview/page-indicator` | light | 440x440 | 9 | — |
| 21-page-indicator | `/preview/page-indicator` | light | 440x440 | 9 | — |
| 22-fire-todo | `/preview/flaming-todos` | light | 520x520 | 12 | q-high |
| 23-image-generate | `/preview/image-generation` | light | 700x700 | 2 | no-cursor, hide:1 |
| 24-light-badge-dark | `/preview/light-badge` | dark | 300x300 | 9 | storage, hide:1 |
| 24-light-badge | `/preview/light-badge` | light | 300x300 | 9 | storage, hide:1 |
| 25-balloon-button-get-started | `/preview/balloon-button` | light | 250x250 | 6 | — |
| 25-balloon-button | `/preview/balloon-button` | light | 250x250 | 6 | — |
| 26-on-this-page | `/preview/on-this-page` | light | 570x570 | 8 | — |
| 27-company-card-violet | `/preview/company-card` | light | 560x560 | 8 | — |
| 27-company-card | `/preview/company-card` | light | 560x560 | 9 | — |
| 28-folder-peek | `/preview/folder-peek` | light | 620x620 | 16 | pace:0.8 |
| 29-scrub-timeline | `/preview/scrub-timeline` | light | 640x640 | 13 | pace:0.85 |
| 30-pricing-receipt-standard | `/preview/pricing-receipt` | light | 742x742 | 4 | pace:0.85 |
| 30-pricing-receipt | `/preview/pricing-receipt` | light | 940x940 | 4 | pace:0.85 |
| 31-boarding-pass | `/preview/boarding-pass` | light | 560x560 | 5 | — |
| 32-pulse-calendar | `/preview/pulse-calendar` | light | 720x720 | 11 | — |
| 33-paper-shredder | `/preview/paper-shredder` | light | 520x520 | 4 | motor |
| 34-ferrofluid-menu | `/preview/ferrofluid-menu` | dark | 460x460 | 7 | — |
| 35-prism-button | `/preview/prism-button` | dark | 210x210 | 6 | — |
| 36-murmuration-grid | `/preview/murmuration-grid` | light | 672x672 | 6 | — |
| 37-mesh-button | `/preview/mesh-button` | dark | 210x210 | 9 | — |
| 38-table-chart | `/preview/table-chart` | dark | 620x620 | 14 | end |
| 39-fold-toolbar | `/preview/fold-toolbar` | light | 560x560 | 13 | end |
| 40-context-meter | `/preview/context-meter` | light | 440x440 | 13 | init, end |
| 41-reaction-bar | `/preview/reaction-bar` | light | 380x380 | 16 | end |
| 42-voice-note | `/preview/voice-note` | light | 360x360 | 14 | init, end |
| 43-swatch-picker | `/preview/swatch-picker` | light | 560x560 | 24 | init, end |
| 44-otp-input | `/preview/otp-input` | dark | 420x420 | 7 | init, end |
| 45-heatmap-rank | `/preview/heatmap-rank` | dark | 600x600 | 7 | end |
| 46-thermal-logo | `/preview/thermal-logo` | dark | 440x440 | 6 | q-high, end |
| 47-scrub-number | `/preview/scrub-number` | dark | 420x420 | 12 | init, end |
| 48-pricing-glow | `/preview/pricing-glow` | dark | 1080x1080 | 11 | init, end |
| 49-agent-island | `/preview/agent-island` | dark | 560x560 | 14 | init, end |
| 50-landing-footer | `/` | dark | 1050x1050 | 12 | hide:1, q-high, init, end |
| 51-black-hole-delete | `/preview/black-hole-delete` | dark | 540x540 | 13 | q-high, init, end |
| 52-morph-tab-bar | `/preview/morph-tab-bar` | dark | 380x380 | 13 | end |
| 53-origami-grid | `/preview/origami-grid` | light | 640x640 | 25 | end |
| 54-stock-chart | `/preview/stock-chart` | dark | 980x980 | 11 | init, end |
| 55-wax-seal | `/preview/wax-seal` | dark | 560x560 | 3 | init, end |
| 56-kanban-board | `/preview/kanban-board` | dark | 660x660 | 12 | init, end |
| 8-genie-effect | `/preview/genie-effect` | light | 720x720 | 7 | q-high, end |

Many scripts pass component props through the route query string (for example `?props=%7B...%7D`); the table shows only the path. The four `21-page-indicator-*` variants share a route and differ only in script details/view; `20-merge-gallery` and `20-merge-gallery-standard` differ in view; `24-light-badge(-dark)` and `25/27/30` variants differ by theme or props.

## `thumbnails.mjs` (separate helper)

A catalog-thumbnail generator for the registry app, not used by `render.mjs`:

- Scans `registry/<slug>/meta.ts` (via a custom `registerHooks` resolver for extensionless `.ts` imports), imports each default meta, and visits `/preview/<slug>` with `meta.preview.query` and `meta.thumbnail.props`.
- Uses a 1000 px-wide frame at DPR 3, waits for the frame to stop changing (two identical screenshots, 1.2-5 s), or honors `meta.thumbnail.wait` / `still`.
- Detects the background color from edge pixels, finds the non-background content box, and computes a centered 4:3 window (padded, grown to 4:3, clamped to the frame). Full-bleed components use the whole frame; pages/sidebars use the full frame grown to 4:3.
- Reuses the light-pass crop window for the dark pass so the card does not jump; writes `thumb-{light,dark}.jpg` (1280x960, quality 82, mozjpeg) and `thumb-{light,dark}-sm.webp` (720 px, quality 78) to `public/registry/<slug>/`.
- Collects page errors and exits 1 if any component fails, so it doubles as a smoke test.

It expects the parent layout `<parent>/registry` + `<parent>/UI comp videos` and reads `<parent>/UI comp videos/video.config.json` for the squircle scale. It imports `sharp`, which is not in `package.json` dependencies, and has no `npm run thumbnails` script (the header comment says `npm run thumbnails`, but the CLI is `node thumbnails.mjs`).

## Gaps, quirks, and operational notes

1. **The target app is not in this repo.** All scripts are `/preview/<slug>` routes on a component registry (the thumbnail helper confirms `registry/<slug>/meta.ts` and `/preview/[slug]`). This folder has no `registry/` and no `/preview` route, and there is no component registry under `E:\` that matches (`/e/shadcncanvas/src/lib/registry` is an unrelated canvas node registry). `video.config.json` expects a Next.js dev server: `cwd: ".."` resolves to `E:\` and `command: "npx next dev -p 3100"`, but `E:\` has no `package.json`, so the renderer cannot start its own server here. Use `--url http://localhost:<port>` against the real app, or point `server.cwd`/`server.command` at it.
2. **Environment is not runnable as-is.** `playwright-core` 1.63.0 and `ffmpeg-static` 5.3.0 are installed, but the expected Playwright Chromium build (`ms-playwright/chromium-1243`) is absent and the `ffmpeg-static` binary is missing. `npx playwright install chromium` and a working ffmpeg are needed. `thumbnails.mjs` also needs `sharp`, which is neither installed nor declared.
3. **`thumbnails.mjs` is a leftover/unwired tool.** It is not mentioned in `README.md`, not in `package.json` scripts, and imports a missing dependency. It belongs to the original registry app layout (`<parent>/registry`, `<parent>/public/registry`), not to the video kit.
4. **No git history or tests.** There is no `.git`, no CI, no test files. The 49 scripts and README are the specification; changes are validated by rendering preview videos.
5. **Small code/documentation mismatches.**
   - `--profile` prints a `png 0` placeholder; it does not measure PNG cost separately.
   - The `render.mjs` comment says `text:Label` finds the "smallest" element, but the code takes the first leaf element with exact trimmed text in DOM order.
   - `--master` combined with `motorLight` writes `<name>-master.mov.motor.json` because the `.motor.json` rename only handles `.mp4`; `add-audio.mjs` happens to look for the same `.mov`-suffixed name, so it works, but it is undocumented.
   - `render.mjs` executes its CLI on import (no main guard), so importing it prints usage and exits.
   - Flag parsing is simple: `--size` with no value becomes `Number(true)` = 1 (a 1px-high output), and `--format` with no value becomes `["true"]` and then fails on an unknown format.
6. **Artifacts.** `.DS_Store` and `node_modules` are present; there are no generated `videos/` outputs. All source files share the same checkout timestamp, consistent with a copied snapshot rather than a live clone.

## Recommended workflow

1. Start the registry app on `:3000` or `:3100` (or pass `--url`).
2. Iterate cheaply: `node render.mjs <name> --preview` (720p, both formats, ~2 min per README).
3. Full quality: `node render.mjs <name>` (default AV1, 5 MB cap per video, both formats).
4. Theme pairs: `--theme both`. One format: `--format square` / `standard`.
5. Social/X size: `node render.mjs <name> --size 1200 --codec h264 --max-mb 0 --crf 12`.
6. 4K: `node render.mjs <name> --res 4k --quality high` (4K capture at 1.33x supersampling is the sensible setting).
7. Wide page sections: `node render.mjs <name> --format wide --size 1080 --codec h264 --max-mb 0 --crf 12`.
8. Master/editing source: `--master` (ProRes 4444 10-bit).
9. Add a script by copying an existing one, keeping `route`, `view`, `curve`, `hover`, and camera start/end consistent with the component's aspect ratio; use `text:` selectors for labels, `via` for drag waypoints, and `init` to rebind timers or follow a camera.
10. For the paper shredder only, run `node add-audio.mjs videos/Square/33-paper-shredder.mp4` after rendering.