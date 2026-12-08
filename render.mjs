#!/usr/bin/env node
// Renders a demo script (scripts/*.json) into a crisp square/wide/tall video.
// Usage: node render.mjs <name|all> [--preview] [--theme light|dark|both] [--fps 60]
import { chromium } from "playwright-core";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ffmpegPath from "ffmpeg-static";
import { compress, DEFAULTS } from "./encode.mjs";
import { buildCursors, DETECT } from "./cursors.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CFG = (() => {
  const base = {
    server: { reuse: ["http://localhost:3000"], command: null, url: null, cwd: ".." },
    theme: { storageKey: "theme", htmlClass: null },
    hide: [],
    squircleFix: false,
    squircleScale: 1, // radius multiplier for the Chrome squircle fix; Safari's smoothing reads rounder than Chrome's corner-shape at the same radius
    css: "",
    cursor: { scale: 1.6 },
  };
  const file = path.join(ROOT, "video.config.json");
  const user = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  return { ...base, ...user, server: { ...base.server, ...user.server }, theme: { ...base.theme, ...user.theme }, cursor: { ...base.cursor, ...user.cursor } };
})();
const SCRIPTS = path.join(ROOT, "scripts");
const VIDEOS = path.join(ROOT, "videos");

// Every script renders in both formats. A script may set "view": [w, h] (the square viewport in css px):
// a smaller view makes the component bigger in frame (true zoom, no blur). Standard keeps the height
// and widens to 4:3.
const FORMATS = {
  square: { folder: "Square", ratio: 1, out: [2160, 2160] },
  standard: { folder: "Standard", ratio: 4 / 3, out: [2880, 2160] },
  // opt-in only (--format wide): 16:9 for wide subjects such as page sections; --size 1080 gives 1920x1080 for X
  wide: { folder: "Wide", ratio: 16 / 9, out: [3840, 2160], optIn: true },
};

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : true;
};
const PREVIEW = argv.includes("--preview");
const MASTER = argv.includes("--master"); // ProRes 4444 10-bit, full chroma: for editing / best possible source
const QUALITY = flag("quality", "max"); // max = capture at 2x the output size; high = 1.33x (faster)
// capture above the output size, then downscale with lanczos: the extra samples give cleaner text and edges
const supersample = (q) => (q === "high" ? 4 / 3 : 2);
const FPS = Number(flag("fps", PREVIEW ? 30 : 60));
const THEME_FLAG = flag("theme", null);
const URL_FLAG = flag("url", null); // use an already-running server: --url http://localhost:5173
const FORMAT_FLAG = flag("format", null); // square | standard | wide, or a comma list (default: square and standard)
const SIZE = Number(flag("size", 0)); // output height in px, e.g. --size 1200 for X: Square 1200x1200, Standard 1600x1200 (default: the format's own size)
const RES_4K = flag("res", null) === "4k"; // 4K: Standard 3840x2880, Square 2880x2880 (use with --quality high to keep capture size sane)
const CODEC = String(flag("codec", DEFAULTS.codec)); // av1 (default, smallest) | hevc | h264 (plays everywhere)
const MAX_MB = Number(flag("max-mb", DEFAULTS.maxMB)); // size budget per video in MB; 0 = no cap
let CONCURRENT = false; // several renders at once: print progress on separate lines
const PROFILE = argv.includes("--profile"); // print where the time goes (per-frame phase timings)
const CRF = flag("crf", null);
const PRESET = flag("preset", null);
const VALUE_FLAGS = ["--theme", "--fps", "--url", "--quality", "--format", "--res", "--codec", "--max-mb", "--crf", "--preset", "--size"];
const names = argv.filter((a, i) => !a.startsWith("--") && !VALUE_FLAGS.includes(argv[i - 1]));

if (!names.length) {
  console.log("usage: node render.mjs <name|all> [--preview] [--theme light|dark|both] [--fps 60]");
  console.log("scripts:", fs.readdirSync(SCRIPTS).filter((f) => f.endsWith(".json")).map((f) => f.replace(".json", "")).join(", ") || "(none)");
  process.exit(1);
}

const all = fs.readdirSync(SCRIPTS).filter((f) => f.endsWith(".json")).map((f) => f.replace(".json", ""));
const picked = names.includes("all")
  ? all
  : names.flatMap((n) => {
      const exact = all.filter((f) => f === n); // an exact script name wins over prefix matches
      const hit = exact.length ? exact : all.filter((f) => f.startsWith(`${n}-`));
      if (!hit.length) throw new Error(`no script matches "${n}" in scripts/`);
      return hit;
    });

/* ------------------------------------------------------------------ */
/* Dev server                                                          */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = async (url) => {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(2500) })).ok; // the route must really render: a 404 means some other app owns the port
  } catch {
    return false;
  }
};

async function ensureServer(route) {
  const { reuse, command, url, cwd } = CFG.server;
  for (const base of URL_FLAG ? [URL_FLAG] : reuse) {
    if (await alive(`${base}${route}`)) return { base, stop() {} };
  }
  if (URL_FLAG) throw new Error(`nothing answering at ${URL_FLAG}${route}`);
  if (!command || !url) throw new Error("no server running and no server.command in video.config.json");
  console.log(`starting dev server: ${command}`);
  const child = spawn(command, { cwd: path.resolve(ROOT, cwd), shell: true, stdio: "ignore", detached: true });
  const kill = () => { try { process.kill(-child.pid); } catch {} };
  for (let i = 0; i < 90; i++) {
    await sleep(1000);
    if (await alive(`${url}${route}`)) return { base: url, stop: kill };
  }
  kill();
  throw new Error("dev server did not come up");
}

/* ------------------------------------------------------------------ */
/* Math                                                                */
/* ------------------------------------------------------------------ */

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const lerp = (a, b, t) => a + (b - a) * t;
/** Quintic ease: zero velocity and acceleration at both ends. */
const ease = (u) => u * u * u * (u * (u * 6 - 15) + 10);

const KEYS = {
  Enter: { code: "Enter", vk: 13, text: "\r" },
  Escape: { code: "Escape", vk: 27 },
  Tab: { code: "Tab", vk: 9 },
  Backspace: { code: "Backspace", vk: 8 },
  Space: { key: " ", code: "Space", vk: 32, text: " " },
  ArrowLeft: { code: "ArrowLeft", vk: 37 },
  ArrowUp: { code: "ArrowUp", vk: 38 },
  ArrowRight: { code: "ArrowRight", vk: 39 },
  ArrowDown: { code: "ArrowDown", vk: 40 },
};

/* ------------------------------------------------------------------ */
/* Render one script in one theme                                      */
/* ------------------------------------------------------------------ */

// Deterministic page clock. Under virtual time, performance.now() and requestAnimationFrame timestamps drift
// apart when frames are heavy (high resolution / WebGL), which makes time-based animations snap to their
// end. After __freeze(), both are driven only by __tick(ms), once per rendered frame.
const CLOCK_SCRIPT = () => {
  const real = performance.now.bind(performance);
  const raf = window.requestAnimationFrame.bind(window);
  let frozen = false, t = 0;
  performance.now = () => (frozen ? t : real());
  // After the freeze, rAF callbacks are queued and run exactly once per video frame from __tick. Left on the
  // browser's own frame clock, its phase drifts against the virtual-time budget: some video frames get no
  // rAF and the next gets two, so JS-driven animation (motion springs, height morphs) stalls then jumps.
  let queue = [], rafId = 1e9;
  const caf = window.cancelAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => {
    if (frozen) { const id = ++rafId; queue.push({ id, cb }); return id; }
    return raf((ts) => cb(frozen ? t : ts));
  };
  window.cancelAnimationFrame = (id) => { if (id > 1e9) queue = queue.filter((q) => q.id !== id); else caf(id); };
  window.__freeze = () => { t = real(); frozen = true; };
  window.__tick = (ms) => {
    t += ms;
    const run = queue; queue = [];
    for (const q of run) { try { q.cb(t); } catch (e) { console.error(e); } }
  };
  // Web Animations started after the freeze are taken over the moment they are created. Left on the fast
  // timeline until the next frame, a short one (a delayed fade) can run to its end and be cleaned up
  // before __stepAnims ever sees it, so it shows early.
  // Kept in our own set too: document.getAnimations() misses those inside shadow roots (NumberFlow digits).
  // Their own timing writes are kept on our clock as well: motion sets `startTime` right after creating an
  // animation (frameloop time, i.e. our clock), and the browser would read that against the fast timeline,
  // unpause it and jump it ahead. play() is ignored for the same reason; __stepAnims drives them.
  const animate = Element.prototype.animate;
  const CT = Object.getOwnPropertyDescriptor(Animation.prototype, "currentTime");
  const taken = new Set();
  Element.prototype.animate = function (...args) {
    const a = animate.apply(this, args);
    if (!frozen) return a;
    a.__ct = 0;
    a.pause();
    CT.set.call(a, 0);
    Object.defineProperty(a, "startTime", { configurable: true, get: () => t - a.__ct, set: (v) => { if (v != null) a.__ct = Math.max(0, t - v); } });
    Object.defineProperty(a, "currentTime", { configurable: true, get: () => CT.get.call(a), set: (v) => { a.__ct = Number(v) || 0; CT.set.call(a, v); } });
    a.play = () => {};
    taken.add(a);
    return a;
  };
  // CSS transitions and Web Animations (what motion uses for opacity, caret blinks, hovers) run on the
  // document timeline, which under virtual time advances faster than one frame per frame. Take them off
  // that timeline and step each one by exactly one frame of our own clock, so they run at true speed.
  window.__stepAnims = (ms) => {
    for (const a of new Set([...document.getAnimations(), ...taken])) {
      if (a.playState === "finished" || a.playState === "idle") { taken.delete(a); continue; }
      // First seen: it began within the last frame, but the fast timeline may already have run it far
      // ahead (eating a delay, so a delayed fade shows early). Cap it to the one frame it really had.
      if (a.__ct === undefined) { a.__ct = Math.min(Number(a.currentTime) || 0, ms); a.pause(); }
      a.__ct += ms;
      // a paused animation never finishes on its own, and code awaiting `finished` (number rolls) would stall
      const end = a.effect?.getComputedTiming().endTime;
      if (Number.isFinite(end) && a.__ct >= end) a.finish();
      else a.currentTime = a.__ct;
    }
  };
};

async function render(name, theme, base, format) {
  const script = JSON.parse(fs.readFileSync(path.join(SCRIPTS, `${name}.json`), "utf8"));
  const fmt = FORMATS[format];
  const [baseW, VH] = script.view ?? [720, 720];
  const VW = Math.round(baseW * fmt.ratio);
  const [OW, OH] = SIZE && !PREVIEW ? [Math.round((SIZE * fmt.out[0]) / fmt.out[1] / 2) * 2, SIZE] : PREVIEW ? fmt.out.map((n) => n / 3) : RES_4K ? fmt.out.map((n) => Math.round((n * 4) / 3)) : fmt.out; // preview is 720p
  const dsf = PREVIEW ? OW / VW : (OW / VW) * supersample(script.quality ?? QUALITY); // a script may set "quality": "high" (heavy WebGL pages)
  const hoverDefault = script.hover ?? true;
  const pace = script.pace ?? 1;
  const dt = 1000 / FPS;

  const suffix = `${SIZE && !PREVIEW ? `-${SIZE}` : ""}${theme === (script.theme ?? "light") && !THEME_FLAG ? "" : `-${theme}`}${RES_4K && !PREVIEW ? "-4k" : ""}${PREVIEW ? "-preview" : ""}`;
  const outFile = path.join(VIDEOS, fmt.folder, `${name}${suffix}${MASTER && !PREVIEW ? "-master.mov" : ".mp4"}`);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });

  const browser = await chromium.launch({
    channel: "chromium",
    args: ["--run-all-compositor-stages-before-draw", "--disable-gpu-vsync", "--font-render-hinting=none"],
  });
  const ctx = await browser.newContext({ viewport: { width: VW, height: VH }, deviceScaleFactor: dsf, colorScheme: theme });
  await ctx.addInitScript(({ t, key, cls }) => {
    try { if (key) localStorage.setItem(key, t); } catch {}
    if (cls) document.addEventListener("DOMContentLoaded", () => document.documentElement.classList.toggle(cls, t === "dark"));
  }, { t: theme, key: CFG.theme.storageKey, cls: CFG.theme.htmlClass });
  // Page.captureScreenshot with clip.scale drops the page's devicePixelRatio to 1 after the first frame.
  // DOM text re-rasterises at the clip scale anyway, but canvases (WebGL, 2D) size their bitmaps from
  // devicePixelRatio and would be captured soft. Pin it to the capture scale.
  await ctx.addInitScript((ratio) => {
    Object.defineProperty(window, "devicePixelRatio", { get: () => ratio, configurable: true });
  }, dsf);
  // script "storage": { key: value } seeds localStorage before the page loads (saved choices, presets)
  if (script.storage) {
    await ctx.addInitScript((entries) => {
      try { for (const [k, v] of Object.entries(entries)) localStorage.setItem(k, v); } catch {}
    }, script.storage);
  }
  await ctx.addInitScript(CLOCK_SCRIPT);
  if (script.init) await ctx.addInitScript(script.init); // per-script JS, run after the clock script so it can wrap __freeze
  const page = await ctx.newPage();
  // VIDEO_DEBUG=1 prints the page's console and errors, for chasing glitches that only show up in a render.
  if (process.env.VIDEO_DEBUG) {
    page.on("console", (m) => console.log(`  [page] ${m.text()}`));
    page.on("pageerror", (e) => console.log(`  [page error] ${e.message}`));
  }
  await page.goto(`${base}${script.route}`, { waitUntil: "networkidle" });

  const hide = [...CFG.hide, ...(script.hide ?? [])];
  await page.addStyleTag({
    content: `
    ${hide.length ? `${hide.join(", ")} { display: none !important; }` : ""}
    ${CFG.squircleFix ? `/* @squircle/tailwindcss utilities without the base class fall back to square corners in Chrome: render true squircles */
    [class*="squircle-"]:not(.squircle):not(.squircle-mask) {
      border-top-left-radius: calc(var(--squircle-border-top-left-radius, 0px) * ${CFG.squircleScale});
      border-top-right-radius: calc(var(--squircle-border-top-right-radius, 0px) * ${CFG.squircleScale});
      border-bottom-right-radius: calc(var(--squircle-border-bottom-right-radius, 0px) * ${CFG.squircleScale});
      border-bottom-left-radius: calc(var(--squircle-border-bottom-left-radius, 0px) * ${CFG.squircleScale});
      corner-shape: squircle;
    }` : ""}
    ${CFG.css}
    html, body { overflow: hidden !important; }
    ${script.cursor === false ? "#__cur { display: none !important; }" : ""}
    #__cur { position: fixed; left: 0; top: 0; z-index: 99999; pointer-events: none; will-change: transform; filter: drop-shadow(0 1px 1.2px rgba(0,0,0,.3)); }
    #__cur > div { position: absolute; display: none; }
    #__title { position: fixed; inset: 0; z-index: 100000; pointer-events: none; display: flex; flex-direction: column;
      align-items: center; justify-content: center; gap: 10px; background: var(--background, #fff); text-align: center; }
    #__title b { font-size: 44px; font-weight: 600; letter-spacing: -0.02em; }
    #__title span { font-size: 18px; opacity: 0.55; font-weight: 500; }
    `,
  });
  await page.evaluate(({ title, cursors }) => {
    const c = document.createElement("div");
    c.id = "__cur";
    for (const [k, d] of Object.entries(cursors)) {
      const el = document.createElement("div");
      el.dataset.k = k;
      el.style.left = `${-d.hx}px`;
      el.style.top = `${-d.hy}px`;
      el.style.transformOrigin = `${d.hx}px ${d.hy}px`;
      el.innerHTML = d.svg;
      c.appendChild(el);
    }
    document.documentElement.appendChild(c); // outside <body> so camera zoom never scales it
    if (title) {
      const t = document.createElement("div");
      t.id = "__title";
      t.style.color = getComputedStyle(document.body).color;
      t.innerHTML = `<b>${title.text}</b>${title.sub ? `<span>${title.sub}</span>` : ""}`;
      document.documentElement.appendChild(t);
    }
  }, { title: script.title ?? null, cursors: buildCursors(CFG.cursor.scale) });
  await page.waitForTimeout(600);

  /* ---- virtual clock: the page only advances when we say so ---------- */
  const client = await ctx.newCDPSession(page);
  await page.evaluate(() => window.__freeze());
  await client.send("Emulation.setVirtualTimePolicy", { policy: "pause" });
  const advance = async (ms) => {
    const done = new Promise((r) => client.once("Emulation.virtualTimeBudgetExpired", r));
    await client.send("Emulation.setVirtualTimePolicy", { policy: "advance", budget: ms });
    await done;
  };
  const ev = async (expression) => {
    const r = await client.send("Runtime.evaluate", { expression, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "page eval failed");
    return r.result.value;
  };

  /* ---- encoder -------------------------------------------------------- */
  const scaleArg = ["-vf", `scale=${OW}:${OH}:flags=lanczos+accurate_rnd+full_chroma_int`];
  const color = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"];
  const codec = PREVIEW
    ? ["-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p", "-movflags", "+faststart"]
    : MASTER
      ? ["-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuv444p10le", "-vendor", "apl0"]
      // near-lossless 10-bit 4:4:4 intermediate: the final size-capped encode (encode.mjs) does the real compression
      : ["-c:v", "libx264", "-preset", "veryfast", "-crf", "10", "-pix_fmt", "yuv444p10le"];
  const intermediate = !PREVIEW && !MASTER;
  const captureFile = intermediate ? outFile.replace(/\.mp4$/, ".src.mkv") : outFile;
  const ff = spawn(ffmpegPath, [
    "-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", String(FPS), "-i", "-",
    ...scaleArg, ...codec, ...color, captureFile,
  ], { stdio: ["pipe", "inherit", "inherit"] });

  /* ---- state ---------------------------------------------------------- */
  const cam = { s: 1, tx: 0, ty: 0 }; // screen = s * layout + t
  const [sx0, sy0] = script.start ?? [0.9, 0.1];
  const cur = { x: sx0 * VW, y: sy0 * VH }; // layout space
  let down = false;
  let pressAmt = 0; // 0 = cursor at rest, 1 = fully pressed
  let dragData = null; // HTML5 drag in flight: replayed as drag events every frame
  let pressKind = null; // cursor shown while the button is held: whatever it was when pressed (grab -> grabbing)
  let titleOp = script.title ? 1 : 0;
  let extra = "";
  let frames = 0;
  const motorLog = []; // per frame: is the page's "running" light on (script.motorLight), to build the sound track afterwards

  const toScreen = (p) => [cam.s * p.x + cam.tx, cam.s * p.y + cam.ty];
  const toLayout = ([x, y]) => ({ x: (x - cam.tx) / cam.s, y: (y - cam.ty) / cam.s });

  let mods = 0; // held modifier keys for mouse events (CDP bitmask: Alt 1, Ctrl 2, Meta 4, Shift 8)
  const MODS = { alt: 1, ctrl: 2, meta: 4, shift: 8 };
  const mouse = (type, x, y, extra = {}) =>
    client.send("Input.dispatchMouseEvent", { type, x, y, button: down ? "left" : "none", buttons: down ? 1 : 0, clickCount: 1, modifiers: mods, ...extra });

  /** Renders one video frame from the current state. */
  const prof = { eval: 0, advance: 0, shot: 0, write: 0 };
  const now = () => performance.now();
  async function frame(real) {
    const [sx, sy] = toScreen(cur);
    let t0 = now();
    if (real) await mouse("mouseMoved", sx, sy);
    if (dragData && down) await client.send("Input.dispatchDragEvent", { type: "dragOver", x: sx, y: sy, data: dragData });
    // subtle press feedback: the cursor dips ~10% on press and eases back on release
    pressAmt = down ? Math.min(1, pressAmt + 1 / (FPS * 0.09)) : Math.max(0, pressAmt - 1 / (FPS * 0.2));
    const squash = (1 - 0.1 * ease(pressAmt)).toFixed(4);
    const camCss = cam.s === 1 && !cam.tx && !cam.ty ? "b.style.transform='';" : `b.style.transformOrigin=scrollX+'px '+scrollY+'px';b.style.transform='translate(${cam.tx}px,${cam.ty}px) scale(${cam.s})';`;
    // the page's scroll offset: Page.captureScreenshot clips in document coordinates, and the camera
    // scales about the viewport's top-left, so a scrolled window still records what is on screen
    const [scX, scY] = await ev(`(()=>{window.__tick(${dt});window.__stepAnims(${dt});const b=document.body;
      document.getElementById('__cur').style.transform='translate3d(${sx.toFixed(2)}px,${sy.toFixed(2)}px,0)';
      const cur=document.getElementById('__cur'), kind=${down && pressKind ? JSON.stringify(pressKind === "handopen" ? "handgrabbing" : pressKind) : `(${DETECT})(${sx.toFixed(2)},${sy.toFixed(2)})`};
      for(const c of cur.children){const on=c.dataset.k===kind;c.style.display=on?'block':'none';c.style.transform=on?'scale(${squash})':'';}
      ${camCss}
      const t=document.getElementById('__title'); if(t) t.style.opacity='${titleOp}';
      ${extra}return [scrollX,scrollY];})()`);
    let t1 = now(); prof.eval += t1 - t0;
    await advance(dt);
    let t2 = now(); prof.advance += t2 - t1;
    if (script.motorLight) motorLog.push(await ev(`!!document.querySelector(${JSON.stringify(script.motorLight)})`));
    const shot = await client.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true, captureBeyondViewport: false, clip: { x: scX, y: scY, width: VW, height: VH, scale: dsf } });
    const buf = Buffer.from(shot.data, "base64");
    let t3 = now(); prof.shot += t3 - t2;
    if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once("drain", r));
    prof.write += now() - t3;
    if (++frames % 60 === 0 && !(CONCURRENT && frames % 300)) process.stdout.write(`${CONCURRENT ? "\n" : "\r"}  ${name} ${theme} ${format}: ${(frames / FPS).toFixed(0)}s rendered`);
  }

  /** Runs `seconds` of frames; `fn(u)` updates state for u in (0, 1]. */
  async function play(seconds, fn = () => {}, real = false) {
    const n = Math.max(1, Math.round(seconds * FPS));
    for (let i = 1; i <= n; i++) {
      fn(i / n);
      await frame(real);
    }
  }

  /* ---- element lookup ------------------------------------------------- */
  // selector is CSS, or "text:Label" for the smallest element whose text is exactly Label
  async function find(sel, at = [0.5, 0.5]) {
    const r = await ev(`(()=>{
      const sel=${JSON.stringify(sel)}; let el;
      if(sel.startsWith('text:')){const want=sel.slice(5).trim();let best=null;
        for(const n of document.body.querySelectorAll('*')){if(n.children.length===0&&n.textContent.trim()===want){best=n;break}}
        el=best;}
      else el=document.querySelector(sel);
      if(!el) return null; const b=el.getBoundingClientRect(); return [b.left,b.top,b.width,b.height];})()`);
    if (!r) throw new Error(`[${name}] element not found: ${sel}`);
    return toLayout([r[0] + r[2] * at[0], r[1] + r[3] * at[1]]);
  }

  const autoDur = (target) => {
    const [sx, sy] = toScreen(cur), [tx, ty] = toScreen(target);
    return clamp(0.6 + Math.hypot(tx - sx, ty - sy) * 0.0025, 0.7, 1.6) * pace;
  };

  /** Cursor glides to a point on a rested-at-both-ends curve with a slight arc. */
  let curveSide = 1; // script.curve.alternate flips the bend direction on every move
  async function moveTo(target, dur, real, arcOn = true) {
    const a = { ...cur };
    const dx = target.x - a.x, dy = target.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    // default: slight arc. script "curve": { fraction, max, alternate } gives a wide, swooping arc
    const cv = script.curve;
    let bulge = arcOn ? Math.min(len * 0.12, 14) : 0;
    if (arcOn && cv) {
      bulge = Math.min(len * (cv.fraction ?? 0.3), cv.max ?? 100) * curveSide;
      if (cv.alternate) curveSide = -curveSide;
    }
    await play(dur ?? autoDur(target), (u) => {
      const e = ease(u), arc = bulge * Math.sin(Math.PI * e);
      cur.x = a.x + dx * e - (dy / len) * arc;
      cur.y = a.y + dy * e + (dx / len) * arc;
    }, real);
    cur.x = target.x; cur.y = target.y;
    if (!real) { const [sx, sy] = toScreen(cur); await mouse("mouseMoved", sx, sy); } // one event on arrival
  }

  async function click(target, hold = 0.18) {
    const [sx, sy] = toScreen(cur);
    pressKind = await ev(`(${DETECT})(${sx}, ${sy})`); down = true;
    await mouse("mousePressed", sx, sy);
    await play(hold);
    down = false; pressKind = null;
    await mouse("mouseReleased", sx, sy, { button: "left", buttons: 0 });
  }

  let lastFocus = null;
  async function zoomTo(focus, scale, dur, logScale = false) {
    const from = { ...cam };
    const s = scale;
    const W = VW, H = VH;
    const to = focus
      ? { s, tx: clamp(W / 2 - s * focus.x, W * (1 - s), 0), ty: clamp(H / 2 - s * focus.y, H * (1 - s), 0) }
      : { s: 1, tx: 0, ty: 0 };
    const F = focus ?? lastFocus;
    if (focus) lastFocus = focus;
    if (logScale && F) {
      // zoom reads as even when the scale moves in log space; the focus point glides on a straight
      // screen path, so both ends ease out instead of starting (in) or landing (out) abruptly
      const p0 = { x: from.s * F.x + from.tx, y: from.s * F.y + from.ty };
      const p1 = { x: to.s * F.x + to.tx, y: to.s * F.y + to.ty };
      await play(dur, (u) => {
        const e = ease(u);
        cam.s = Math.exp(lerp(Math.log(from.s), Math.log(to.s), e));
        cam.tx = lerp(p0.x, p1.x, e) - cam.s * F.x; cam.ty = lerp(p0.y, p1.y, e) - cam.s * F.y;
      });
      Object.assign(cam, to);
      return;
    }
    await play(dur, (u) => {
      const e = ease(u);
      cam.s = lerp(from.s, to.s, e); cam.tx = lerp(from.tx, to.tx, e); cam.ty = lerp(from.ty, to.ty, e);
    });
  }

  /* ---- title card ------------------------------------------------------ */
  if (script.title) {
    const { dur = 1.8, fade = 0.5 } = script.title;
    await play(Math.max(0, dur - fade));
    await play(fade, (u) => { titleOp = 1 - ease(u); });
    titleOp = 0;
  }

  /* ---- steps ------------------------------------------------------------ */
  for (const step of script.steps) {
    const real = step.hover ?? hoverDefault;
    if (step.wait !== undefined) await play(step.wait);
    else if (step.click) {
      await moveTo(await find(step.click, step.at), step.dur, real, !step.straight);
      if (real) await play(step.pre ?? 0.25); // rest on the target so its hover state is visible before the press
      // `modifiers`: "shift", "meta", "ctrl", "alt" or a list of them, held for this click only
      mods = [].concat(step.modifiers ?? []).reduce((m, k) => m | (MODS[k] ?? 0), 0);
      await click();
      mods = 0;
      await play(step.after ?? 0.15);
    } else if (step.hover !== undefined && typeof step.hover === "string") {
      await moveTo(await find(step.hover, step.at), step.dur, true, !step.straight);
      await play(step.hold ?? 0.6);
    } else if (step.move) {
      await moveTo(await find(step.move, step.at), step.dur, real, !step.straight);
    } else if (step.orbit) {
      // glides onto a circle round the target, then goes round it in one unbroken sweep
      const c = await find(step.orbit, step.at);
      const r = step.radius ?? 90, turns = step.turns ?? 1, dir = step.ccw ? -1 : 1;
      const a0 = ((step.from ?? 0) * Math.PI) / 180, sweep = dir * 2 * Math.PI * turns;
      await moveTo({ x: c.x + r * Math.cos(a0), y: c.y + r * Math.sin(a0) }, step.enter, real, !step.straight);
      // eases in and out of the sweep, so it starts and ends at rest without slowing on the way round
      await play(step.dur ?? 2.4 * turns, (u) => {
        const a = a0 + sweep * (u - Math.sin(2 * Math.PI * u) / (2 * Math.PI));
        cur.x = c.x + r * Math.cos(a);
        cur.y = c.y + r * Math.sin(a);
      }, real);
      await play(step.after ?? 0);
    } else if (step.type !== undefined) {
      if (step.into) { await moveTo(await find(step.into, step.at), step.dur, real); await click(); await play(0.15); }
      const cps = step.cps ?? 12;
      for (const ch of String(step.type)) {
        await client.send("Input.insertText", { text: ch });
        await play(1 / cps);
      }
      await play(step.after ?? 0.2);
    } else if (step.hold) {
      // long press: move there, press, keep the button down, release
      await moveTo(await find(step.hold, step.at), step.dur, real);
      await click(null, step.for ?? 1);
      await play(step.after ?? 0.3);
    } else if (step.press) {
      const k = KEYS[step.press] ?? { key: step.press, code: `Key${step.press.toUpperCase()}`, text: step.press };
      const common = { key: k.key ?? step.press, code: k.code, windowsVirtualKeyCode: k.vk ?? step.press.toUpperCase().charCodeAt(0) };
      const reps = step.repeat ?? 1; // e.g. { "press": "Backspace", "repeat": 15, "gap": 0.05 } clears a field the way a held key would
      for (let r = 0; r < reps; r++) {
        await client.send("Input.dispatchKeyEvent", { type: k.text ? "keyDown" : "rawKeyDown", ...common, ...(k.text ? { text: k.text } : {}) });
        await client.send("Input.dispatchKeyEvent", { type: "keyUp", ...common });
        await play(r < reps - 1 ? step.gap ?? 0.05 : step.after ?? 0.3);
      }
    } else if (step.scroll !== undefined) {
      // `in`: scroll this element instead of the window (pages whose demo has its own scroller)
      const el = step.in ? `document.querySelector(${JSON.stringify(step.in)})` : null;
      const y0 = await ev(el ? `${el}.scrollTop` : "window.scrollY");
      await play(step.dur ?? 1, (u) => {
        const y = y0 + step.scroll * ease(u);
        extra = el ? `${el}.scrollTop=${y};` : `window.scrollTo(0,${y});`;
      });
      extra = "";
      await play(step.after ?? 0.2);
    } else if (step.drag) {
      await moveTo(await find(step.drag.from, step.at), step.dur, real);
      const [sx, sy] = toScreen(cur);
      pressKind = await ev(`(${DETECT})(${sx}, ${sy})`); down = true;
      // HTML5 drag (draggable elements): raw mouse events never reach the drop target, so the
      // drag is intercepted and its data replayed onto the target as drag events on release
      const onDrag = (e) => {
        dragData = e.data;
        pressKind = "copy"; // macOS shows the arrow with the green plus while a file is dragged
        const [dx, dy] = toScreen(cur);
        client.send("Input.dispatchDragEvent", { type: "dragEnter", x: dx, y: dy, data: dragData });
      };
      client.on("Input.dragIntercepted", onDrag);
      await client.send("Input.setInterceptDrags", { enabled: true });
      await mouse("mousePressed", sx, sy);
      // `via`: waypoints held on the way, [{ to, at, by, dur, hold }], so a drop slot or lean can be seen mid-drag
      for (const w of step.drag.via ?? []) {
        const p = w.to ? await find(w.to, w.at) : { x: cur.x + w.by[0] / cam.s, y: cur.y + w.by[1] / cam.s };
        await moveTo(p, w.dur ?? 0.7, true, false);
        if (w.hold) await play(w.hold, () => {}, true);
      }
      const dest = step.drag.to
        ? await find(step.drag.to, step.drag.toAt)
        : { x: cur.x + step.drag.by[0] / cam.s, y: cur.y + step.drag.by[1] / cam.s };
      await moveTo(dest, step.dragDur ?? 1, true, false);
      const [ex, ey] = toScreen(cur);
      if (dragData) {
        await play(step.hoverDrop ?? 0.25, () => {}, true);
        await client.send("Input.dispatchDragEvent", { type: "drop", x: ex, y: ey, data: dragData });
        dragData = null;
      }
      client.off("Input.dragIntercepted", onDrag);
      await client.send("Input.setInterceptDrags", { enabled: false });
      down = false; pressKind = null;
      await mouse("mouseReleased", ex, ey, { button: "left", buttons: 0 });
      await play(step.after ?? 0.3);
    } else if (step.sign) {
      // freehand pen strokes over an element: `strokes` are lists of [x, y] fractions of its box, joined
      // by a Catmull-Rom curve. The pen slows into tight turns and speeds up on straight runs, and every
      // move carries a timestamp on the video clock, so speed-sensitive ink (signature pads) reacts to it
      const r = await ev(`(()=>{const b=document.querySelector(${JSON.stringify(step.sign)}).getBoundingClientRect();return [b.left,b.top,b.width,b.height]})()`);
      const P = ([fx, fy]) => toLayout([r[0] + r[2] * fx, r[1] + r[3] * fy]);
      const base = step.speed ?? 320; // px per second on a straight run
      const sub = step.substeps ?? 4; // pointer moves per frame
      const t0 = Date.now() / 1000;
      let vt = 0; // seconds on the video clock since the step started
      const mouseT = (type, x, y, extra = {}) => mouse(type, x, y, { timestamp: t0 + vt, ...extra });
      for (const [si, stroke] of step.strokes.entries()) {
        const pts = stroke.map(P);
        // dense polyline through the points
        const dense = [];
        for (let i = 0; i < pts.length - 1; i++) {
          const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
          for (let k = 0; k < 16; k++) {
            const t = k / 16, t2 = t * t, t3 = t2 * t;
            const c = (a, b, cc, d) => 0.5 * (2 * b + (-a + cc) * t + (2 * a - 5 * b + 4 * cc - d) * t2 + (-a + 3 * b - 3 * cc + d) * t3);
            dense.push({ x: c(p0.x, p1.x, p2.x, p3.x), y: c(p0.y, p1.y, p2.y, p3.y) });
          }
        }
        dense.push(pts[pts.length - 1]);
        // time at each dense point: speed drops with the turn angle there
        const times = [0];
        for (let i = 1; i < dense.length; i++) {
          const a = dense[i - 1], b = dense[i], n = dense[Math.min(dense.length - 1, i + 1)];
          const len = Math.hypot(b.x - a.x, b.y - a.y) * cam.s;
          const turn = Math.abs(Math.atan2(n.y - b.y, n.x - b.x) - Math.atan2(b.y - a.y, b.x - a.x)) % (2 * Math.PI);
          const bend = Math.min(1, Math.min(turn, 2 * Math.PI - turn) / 0.5);
          const ramp = Math.min(1, i / 10, (dense.length - i) / 8); // pen sets down and lifts off gently
          times.push(times[i - 1] + len / (base * (1 - 0.6 * bend) * (0.45 + 0.55 * ramp)));
        }
        const total = times[times.length - 1];
        const at = (t) => {
          let i = 1;
          while (i < times.length - 1 && times[i] < t) i++;
          const u = clamp((t - times[i - 1]) / (times[i] - times[i - 1] || 1), 0, 1);
          return { x: lerp(dense[i - 1].x, dense[i].x, u), y: lerp(dense[i - 1].y, dense[i].y, u) };
        };
        // pen up: glide to the start of the stroke
        const lift = si === 0 ? step.dur : (step.lift ?? 0.22);
        await moveTo(pts[0], lift, false, si === 0);
        vt += lift ?? 0;
        let [sx, sy] = toScreen(cur);
        pressKind = await ev(`(${DETECT})(${sx}, ${sy})`); down = true;
        await mouseT("mousePressed", sx, sy);
        const n = Math.max(1, Math.round(total * FPS));
        for (let f = 1; f <= n; f++) {
          for (let k = 1; k <= sub; k++) {
            const tt = ((f - 1 + k / sub) / n) * total;
            const p = at(tt);
            vt += total / n / sub;
            const [mx, my] = toScreen(p);
            await mouseT("mouseMoved", mx, my);
            cur.x = p.x; cur.y = p.y;
          }
          await frame(false);
        }
        [sx, sy] = toScreen(cur);
        down = false; pressKind = null;
        await mouseT("mouseReleased", sx, sy, { button: "left", buttons: 0 });
        vt += 0.05;
      }
      await play(step.after ?? 0.4);
    } else if (step.zoom) {
      if (step.zoom === "reset") await zoomTo(null, 1, step.dur ?? 1, step.logScale);
      else await zoomTo(await find(step.zoom.to, step.zoom.at), step.zoom.scale ?? 1.5, step.zoom.dur ?? 1.1, step.zoom.logScale);
      await play(step.after ?? 0.2);
    } else throw new Error(`[${name}] unknown step: ${JSON.stringify(step)}`);
  }

  if (script.end) {
    await moveTo({ x: script.end[0] * VW, y: script.end[1] * VH }, script.endDur ?? 1.4, hoverDefault);
  }
  await play(script.tail ?? 0.4);
  if (PROFILE) console.log(`\n  profile (${frames} frames, ms/frame): ` + Object.entries(prof).map(([k, v]) => `${k} ${(v / frames).toFixed(0)}`).join("  ") + `  | png ${(0).toFixed(0)}`);

  if (script.motorLight) fs.writeFileSync(outFile.replace(/\.mp4$/, ".motor.json"), JSON.stringify({ fps: FPS, on: motorLog.map(Number).join("") }));
  ff.stdin.end();
  await new Promise((r) => ff.on("close", r));
  await browser.close();
  let sizeNote = "";
  if (intermediate) {
    console.log(`\r  ${name} ${theme} ${format}: compressing (${CODEC}${MAX_MB > 0 ? `, max ${MAX_MB} MB` : ""})...`);
    const bytes = await compress(captureFile, outFile, { codec: CODEC, maxMB: MAX_MB, crf: CRF === null ? undefined : CRF, preset: PRESET === null ? undefined : PRESET });
    fs.rmSync(captureFile, { force: true });
    sizeNote = ` (${(bytes / 1e6).toFixed(2)} MB)`;
  }
  console.log(`\r  ${name} ${theme} ${format}: ${(frames / FPS).toFixed(1)}s -> ${path.relative(ROOT, outFile)}${sizeNote}`);
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

const first = JSON.parse(fs.readFileSync(path.join(SCRIPTS, `${picked[0]}.json`), "utf8"));
const server = await ensureServer(first.route);
const t0 = Date.now();
try {
  for (const n of picked) {
    const s = JSON.parse(fs.readFileSync(path.join(SCRIPTS, `${n}.json`), "utf8"));
    const themes = THEME_FLAG === "both" ? ["light", "dark"] : [THEME_FLAG || s.theme || "light"];
    // formats and themes are independent browsers: render them side by side (capture is mostly Chrome's work)
    const jobs = [];
    for (const theme of themes) for (const format of FORMAT_FLAG ? String(FORMAT_FLAG).split(",") : Object.keys(FORMATS).filter((f) => !FORMATS[f].optIn)) jobs.push([theme, format]);
    CONCURRENT = jobs.length > 1;
    await Promise.all(jobs.map(([theme, format]) => render(n, theme, server.base, format)));
  }
  console.log(`done in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
} finally {
  server.stop();
}
