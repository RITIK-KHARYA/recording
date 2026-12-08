# UI comp videos

Renders component walkthroughs as crisp videos with an Apple-style cursor. Every render makes
both formats: `videos/Square/` (1:1, 2160x2160) and `videos/Standard/` (4:3, 2880x2160), with
`--res 4k` bumping them to 2880x2880 and 3840x2880. Output is a small AV1 file by default
(see "Output size and codec").

    cd "UI comp videos"
    node render.mjs 19                      # full quality -> videos/Square/ and videos/Standard/
    node render.mjs 19 --preview            # fast 720p check (about 2 minutes for both formats)
    node render.mjs 19 --res 4k             # 4K: Standard 3840x2880, Square 2880x2880
    node render.mjs 19 --res 4k --quality high   # 4K at 1.33x capture: the sensible 4K setting
    node render.mjs 19 --format square      # one format only (square | standard)
    node render.mjs 50 --format wide --size 1080 --codec h264 --max-mb 0 --crf 12   # opt-in 16:9 (videos/Wide/): 1920x1080 for X, for wide subjects such as page sections
    node render.mjs 19 --size 1200 --codec h264 --max-mb 0 --crf 12   # X: Square 1200x1200, Standard 1600x1200, H.264 High, 60 fps
    node render.mjs 19 --max-mb 7           # size budget per video (default 5 MB, 0 = no cap)
    node render.mjs 19 --codec h264         # plays everywhere (default av1; hevc also works)
    node render.mjs 19 --master             # ProRes 4444 10-bit .mov, best source for editing
    node render.mjs 19 --quality high       # faster capture (default is max: 2x supersampling)
    node render.mjs 19 --theme both         # light + dark
    node render.mjs all                     # every script
    node render.mjs 19 --profile            # print where the time goes, per frame

A script name matches exactly first: `node render.mjs 20-merge-gallery` renders only that script, while
a bare id such as `20` renders every script that starts with `20-`.

Starts the dev server itself if it is not already running. A server is only reused when the route
really loads (HTTP 200), so another project that happens to own port 3000 is never recorded by mistake.

## Output size and codec

Rendering captures frames to a near-lossless temporary file (10-bit 4:4:4), then `encode.mjs` makes the
final video under a size budget. The budget becomes a bitrate ceiling from the video's length, so
quality stays as high as the codec allows and the file can never grow past the budget. The temporary
file is deleted afterwards.

| flag | meaning |
|------|---------|
| `--max-mb N` | size budget in MB (1 MB = 1,000,000 bytes). Default `5`. `0` removes the cap. |
| `--codec av1\|hevc\|h264` | default `av1`: smallest for the same quality. `hevc` encodes much faster. `h264` plays everywhere. |
| `--crf N` | codec quality target (lower = better). Defaults: av1 32, hevc 24, h264 20. |
| `--preset X` | encoder effort. av1 default 10 (0-13, lower = slower and slightly better), hevc/h264 default `slow` / `veryslow`. |

Measured on a 4K Standard video (VMAF against the 4K master, 95 or more looks identical):

| setting | about size at 20 s | VMAF |
|---------|--------------------|------|
| H.264 crf 22 | 17 MB | 99.1 |
| HEVC crf 24 | 7.5 MB | 98.9 |
| HEVC crf 28 | 5.2 MB | 97.5 |
| AV1 crf 36 | 6.3 MB | 99.6 |
| AV1 crf 42 | 4.5 MB | 99.2 |

A full 15-second 4K video lands at about 3.3 to 3.6 MB with the defaults (VMAF about 99). AV1 preset 10 is
about 10x faster than preset 7 for roughly half a VMAF point. Notes:

- AV1 plays in current Chrome, Edge, Firefox and Safari (newer devices). For X and LinkedIn, or older
  devices, render with `--codec h264`: they want H.264 and recompress to about 1080p anyway.
- The footage inside a video is only as sharp as its source; the 4K frame keeps the interface, text and
  cursor crisp but cannot add detail the clips never had.
- The final encode can be run on its own: `node encode.mjs some.mp4 --max-mb 5 --codec av1`.

## Speed

The profile (`--profile`) shows the capture dominates: about 5 ms to update the page and 1 ms to move the
clock per frame, against several hundred ms for the screenshot. Three things keep it fast, none of which
lower quality:

- Screenshots use Chrome's fast PNG setting (`optimizeForSpeed`). Still lossless: it only changes how hard
  the compressor works. At 4K this took a frame from about 680 ms to about 150 ms.
- Formats and themes render side by side, in separate browsers, instead of one after the other.
- The final encode runs asynchronously, so one render's compression never stalls another's capture.

Both 4K formats of a 15-second video take about 6 to 7 minutes together. Before these changes one 4K format took
about 18 minutes. `--preview` is the quick check while editing a script.

## Script format (`scripts/<id>-<name>.json`)

Top level: `route`, `quality` (`"high"` = faster capture, for heavy WebGL pages), `theme`, `view` `[w, h]` (square css viewport; smaller = component bigger in frame; a separate script with a smaller `view` is how you zoom one format), `curve` `{ fraction, max, alternate }` (wide swooping cursor arcs: bend as a fraction of the distance, capped at `max` px, `alternate` flips the bend direction on every move; the default is a slight arc), `hover` (true/false: does the
cursor trigger hover states while travelling), `pace`, `start`/`end` (cursor position as 0-1
fractions), `tail`, `hide` (extra selectors to hide), `storage` (`{ "key": "value" }` written to localStorage before the page loads, for saved choices such as a preset; values are stored as given, so JSON-encoded state needs the JSON in the string, e.g. `"\"Siri\""`), `cursor` (`false` = no cursor in the video at all), `init` (JS run in the page before load, after the recording clock is installed, e.g. to seed `Math.random` or put a demo's `setInterval` on the video clock by wrapping `window.__freeze`), `title` `{text, sub, dur, fade}` (optional title card).

Steps (selectors are CSS, or `text:Label`):

| step | example |
|------|---------|
| click | `{ "click": "[data-view=line]", "dur": 1.2, "after": 1.4 }`; add `"modifiers": "shift"` (or `"meta"`, `"ctrl"`, `"alt"`, or a list) for a modifier click such as multi-select |
| hover | `{ "hover": ".card", "at": [0.5, 0.4], "hold": 0.6 }` (always triggers hover) |
| move | `{ "move": "#search" }` |
| orbit | `{ "orbit": ".drop", "radius": 95, "from": 30, "turns": 1.25, "enter": 1.4, "dur": 3.2 }` (glides onto a circle round the target, starting `from` degrees clockwise from the right, then circles it; `ccw` reverses) |
| type | `{ "type": "hello", "into": "#search", "cps": 12 }` |
| hold | `{ "hold": ".btn", "for": 1.2 }` (long press: cursor shows the pressed state) |
| press | `{ "press": "Enter" }` |
| scroll | `{ "scroll": 400, "dur": 1 }` (window scroll is captured correctly; set a start position in `init` by wrapping `__freeze`), or `{ "scroll": 400, "in": "[data-scroller]" }` to scroll an element |
| drag | `{ "drag": { "from": ".a", "by": [0, -112] }, "dragDur": 1.3 }` or `{ "drag": { "from": ".a", "to": ".b", "toAt": [0.5, 0.3] } }`; `"via": [{ "to": ".c", "at": [0.5, 0.4], "dur": 0.6, "hold": 0.25 }]` inside `drag` swings through waypoints (holding on each) before the drop, to show tilt and drop slots mid-drag |
| sign | `{ "sign": "canvas", "strokes": [[[0.1, 0.8], [0.2, 0.2], [0.3, 0.8]]], "speed": 520, "lift": 0.24 }` (freehand pen strokes; points are fractions of the element's box, smoothed, slower into turns, moves timestamped on the video clock so speed-sensitive ink thins) |
| zoom | `{ "zoom": { "to": ".card", "scale": 1.5 } }` then `{ "zoom": "reset" }`; add `"logScale": true` (inside `zoom`, or beside `"reset"`) for an evenly eased zoom with soft ends |
| wait | `{ "wait": 1 }` |

Note: camera `zoom` scales the page, so drag distances no longer match cursor movement. For drag
demos, shrink `view` instead.

Cursor: follows the page's own CSS `cursor` under the pointer, macOS style: arrow, pointing hand
(`cursor-pointer`), open hand (`cursor-grab`), closed hand while pressed/dragging, I-beam (`cursor-text`
and text inputs), crosshair, resize and move. Set the right `cursor-*` class on a component and the
video shows it. 

Cursors are the real macOS set, taken from https://mac-cursors.netlify.app (github.com/daviddarnes/mac-cursors):
all 39 SVGs are in `cursors/`. The cursor is chosen from the CSS `cursor` value under the pointer
(pointer = pointing hand, grab = open hand, text = I-beam, col-resize, zoom-in, not-allowed, copy and so on).
On press the cursor dips about 10% and eases back on release (a subtle click cue), and a held button keeps the cursor it had when pressed (open hand becomes
closed hand while dragging). Cursor size: `cursor.scale` in `video.config.json`.

## Using this in another project

1. Copy this whole folder into the other project (leave out `node_modules` and `videos/`), then `npm install` inside it.
2. Edit `video.config.json`:
   - `server.reuse`: URLs to check first for an already-running dev server.
   - `server.command` / `server.url` / `server.cwd`: how to start it if not running (for example `npm run dev`, `http://localhost:5173`, `..`).
   - `theme`: how the site stores light/dark (`storageKey` for localStorage, or `htmlClass` such as `"dark"`).
   - `hide`: selectors to hide in every video (back links, theme toggles, dev badges).
   - `squircleFix`: only for projects using `@squircle/tailwindcss`; set to `false` otherwise.
   - `css`: any extra CSS to inject.
3. Delete the example scripts and write new ones in `scripts/`. `route` is the page path to record.
4. Run `node render.mjs <name>`, or `node render.mjs <name> --url http://localhost:5173` to use a server you already started.

Works for any site Chromium can open (React, Vue, Svelte, plain HTML). Does not record native apps.
#   r e c o r d i n g  
 #   r e c o r d i n g  
 