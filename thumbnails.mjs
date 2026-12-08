// Captures catalog thumbnails for every registry component, light and dark:
//
//   npm run thumbnails                       all components
//   npm run thumbnails -- search otp-input   only these
//
// Writes public/registry/<slug>/thumb-{light,dark}.jpg (1280x960, og:image) and
// thumb-{light,dark}-sm.webp (720px, what the catalog cards load). Needs the dev
// server on :3000 (or pass --url). Also reports any page errors, so it doubles
// as a smoke test of every demo.
//
// Each demo renders in the same box the component page gives it (FRAME_WIDTH x
// meta.preview.height), so tall and wide components lay out as designed instead
// of being squeezed into a 4:3 viewport. The capture then waits until the frame
// stops changing (no mid-animation shots), finds the component against the plain
// canvas and crops a 4:3 window around it. Per-component staging (props, clicks
// to open a menu, fixed waits, still frames, full-frame crops) lives in
// meta.thumbnail.

import { chromium } from "playwright-core";
import sharp from "sharp";
import fs from "node:fs";
import path from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const urlFlag = args.indexOf("--url");
const BASE = urlFlag >= 0 ? args[urlFlag + 1] : "http://localhost:3000";
const only = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--url");

const FRAME_WIDTH = 1000; // about the component page's preview frame on a laptop
const DPR = 3; // lets small components zoom in and stay sharp
const OUT = { width: 1280, height: 960 }; // 4:3, matches the card
const MIN_CROP = { width: 400, height: 300 }; // in CSS px: about life size on a catalog card
const STILL = { min: 1200, poll: 350, max: 5000 }; // ms
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, "UI comp videos", "video.config.json"), "utf8"));
const SCALE = CONFIG.squircleScale ?? 1;

// Same fix the video renderer uses: in Chrome, @squircle/tailwindcss utilities
// without the base class fall back to square corners, so draw real squircles.
const CSS = `
  nextjs-portal { display: none !important; }
  [class*="squircle-"]:not(.squircle):not(.squircle-mask) {
    border-top-left-radius: calc(var(--squircle-border-top-left-radius, 0px) * ${SCALE});
    border-top-right-radius: calc(var(--squircle-border-top-right-radius, 0px) * ${SCALE});
    border-bottom-right-radius: calc(var(--squircle-border-bottom-right-radius, 0px) * ${SCALE});
    border-bottom-left-radius: calc(var(--squircle-border-bottom-left-radius, 0px) * ${SCALE});
    corner-shape: squircle;
  }
`;

// meta.ts files import "../types" without an extension; Node strips the types
// but needs the file name spelled out (same hook as scripts/build-registry.mjs).
registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith(".") && ctx.parentURL?.endsWith(".ts")) {
      const url = new URL(spec + ".ts", ctx.parentURL);
      if (fs.existsSync(fileURLToPath(url))) return next(url.href, ctx);
    }
    return next(spec, ctx);
  },
});

const metas = [];
for (const d of fs.readdirSync(path.join(ROOT, "registry"), { withFileTypes: true })) {
  const file = path.join(ROOT, "registry", d.name, "meta.ts");
  if (!d.isDirectory() || !fs.existsSync(file) || (only.length && !only.includes(d.name))) continue;
  metas.push((await import(pathToFileURL(file).href)).default);
}

try {
  await fetch(BASE, { signal: AbortSignal.timeout(5000) });
} catch {
  console.error(`nothing answering at ${BASE}. Start it with \`npm run dev\` first.`);
  process.exit(1);
}

function previewUrl(meta) {
  const q = new URLSearchParams(meta.preview?.query ?? "");
  if (meta.thumbnail?.props) q.set("props", JSON.stringify(meta.thumbnail.props));
  const s = q.toString();
  return `${BASE}/preview/${meta.slug}${s ? `?${s}` : ""}`;
}

async function stage(page, meta) {
  for (const step of meta.thumbnail?.actions ?? []) {
    if ("click" in step) await page.click(step.click, { timeout: 5000 });
    else if ("hover" in step) await page.hover(step.hover, { timeout: 5000 });
    else if ("press" in step) await page.keyboard.press(step.press);
    else await page.waitForTimeout(step.wait);
  }
}

/** Waits until two cheap screenshots in a row match, so entrances and counters have landed. */
async function settle(page, wait) {
  if (wait !== undefined) return page.waitForTimeout(wait);
  await page.waitForTimeout(STILL.min);
  let last = null;
  let still = 0;
  for (let t = STILL.min; t < STILL.max && still < 2; t += STILL.poll) {
    const shot = await page.screenshot({ type: "png", scale: "css", animations: "allow" });
    still = last && shot.equals(last) ? still + 1 : 0;
    last = shot;
    if (still < 2) await page.waitForTimeout(STILL.poll);
  }
}

/** Raw RGB pixels of a screenshot, plus the canvas colour: the most common one around the edge. */
async function pixels(png) {
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  const px = (x, y) => (y * w + x) * 3;

  const counts = new Map();
  for (let x = 0; x < w; x += 8) for (const y of [2, h - 3]) bump(x, y);
  for (let y = 0; y < h; y += 8) for (const x of [2, w - 3]) bump(x, y);
  function bump(x, y) {
    const i = px(x, y);
    const k = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const bgKey = [...counts].sort((a, b) => b[1] - a[1])[0][0];
  const bg = [(bgKey >> 16) & 255, (bgKey >> 8) & 255, bgKey & 255];
  return { data, w, h, bg };
}

/**
 * The 4:3 window to keep, in device pixels. The canvas is one flat colour, so
 * anything else is the component: take its bounding box, pad it, grow it to 4:3
 * and centre it. The window may run past the frame (a tall component in a short
 * frame); `crop` fills that with the canvas colour.
 */
function window43({ data, w, h, bg }, fit, anchor) {
  const px = (x, y) => (y * w + x) * 3;
  const rows = new Uint32Array(h);
  const cols = new Uint32Array(w);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = px(x, y);
      if (Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]) > 18) {
        rows[y]++;
        cols[x]++;
      }
    }
  }
  // a line counts once a few pixels differ, so grain and stray antialiasing don't
  const first = (arr, n) => arr.findIndex((c) => c >= n);
  const last = (arr, n) => arr.findLastIndex((c) => c >= n);
  const minRow = Math.max(2, w * 0.002);
  const minCol = Math.max(2, h * 0.002);
  let box = { x0: first(cols, minCol), x1: last(cols, minCol), y0: first(rows, minRow), y1: last(rows, minRow) };

  const full = { x0: 0, x1: w - 1, y0: 0, y1: h - 1 };
  if (box.x0 < 0 || box.y0 < 0) box = full;
  const bw = box.x1 - box.x0 + 1;
  const bh = box.y1 - box.y0 + 1;
  const bleed = bw > w * 0.9 && bh > h * 0.9;

  let cw, ch, cx, cy;
  if (fit === "frame" || bleed) {
    // full-bleed demo. Backgrounds: the largest centred 4:3 window. Pages
    // (dashboards, sidebars, navbars): the whole frame, grown to 4:3 with canvas,
    // since cutting either side loses a sidebar or a heading
    if (anchor === "center") {
      cw = Math.min(w, (h * 4) / 3);
      ch = (cw * 3) / 4;
    } else {
      cw = Math.max(w, (h * 4) / 3);
      ch = (cw * 3) / 4;
    }
    cx = w / 2;
    cy = anchor === "center" ? h / 2 : ch / 2;
  } else {
    const pad = Math.max(24 * DPR, Math.max(bw, bh) * 0.12);
    cw = Math.max(bw + pad * 2, MIN_CROP.width * DPR);
    ch = Math.max(bh + pad * 2, MIN_CROP.height * DPR);
    if (cw / ch > 4 / 3) ch = (cw * 3) / 4;
    else cw = (ch * 4) / 3;
    cx = (box.x0 + box.x1) / 2;
    cy = (box.y0 + box.y1) / 2;
    // keep inside the frame where it fits, so a window never shows empty margin it doesn't need
    if (cw <= w) cx = Math.min(Math.max(cx, cw / 2), w - cw / 2);
    if (ch <= h) cy = Math.min(Math.max(cy, ch / 2), h - ch / 2);
  }
  const left = Math.round(cx - cw / 2);
  const top = Math.round(cy - ch / 2);
  return { left, top, width: Math.round(cw), height: Math.round(ch) };
}

async function crop(png, { w, h, bg }, { left, top, width, height }) {
  const ext = {
    left: Math.max(0, -left),
    top: Math.max(0, -top),
    right: Math.max(0, left + width - w),
    bottom: Math.max(0, top + height - h),
  };
  // extend and extract in separate passes: sharp applies extract before extend in one pipeline
  const padded = await sharp(png)
    .extend({ ...ext, background: { r: bg[0], g: bg[1], b: bg[2] } })
    .png()
    .toBuffer();
  return sharp(padded)
    .extract({ left: left + ext.left, top: top + ext.top, width, height })
    .resize(OUT.width, OUT.height, { kernel: "lanczos3" })
    .png()
    .toBuffer();
}

const browser = await chromium.launch({ channel: "chromium" });
const failures = [];
// the light pass picks each crop and the dark pass reuses it, so a card doesn't
// jump when the theme flips (shadows and borders read differently on dark)
const windows = new Map();

for (const theme of ["light", "dark"]) {
  const ctx = await browser.newContext({ viewport: { width: FRAME_WIDTH, height: 520 }, deviceScaleFactor: DPR, colorScheme: theme });
  await ctx.addInitScript((t) => localStorage.setItem("theme", t), theme);

  for (const meta of metas) {
    const { slug } = meta;
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    try {
      await page.emulateMedia({ reducedMotion: meta.thumbnail?.still ? "reduce" : "no-preference" });
      await page.setViewportSize({ width: meta.thumbnail?.width ?? FRAME_WIDTH, height: meta.preview?.height ?? 520 });
      await page.goto(previewUrl(meta), { waitUntil: "networkidle", timeout: 60_000 });
      await page.addStyleTag({ content: CSS });
      await page.evaluate(() => document.fonts.ready);
      await stage(page, meta);
      await settle(page, meta.thumbnail?.wait ?? (meta.thumbnail?.still ? 600 : undefined));

      const png = await page.screenshot({ type: "png" });
      const bg = meta.category === "backgrounds";
      const shot = await pixels(png);
      const win = windows.get(slug) ?? window43(shot, meta.thumbnail?.fit ?? (bg ? "frame" : "content"), bg ? "center" : "page");
      windows.set(slug, win);
      const out = await crop(png, shot, win);
      const dir = path.join(ROOT, "public", "registry", slug);
      fs.mkdirSync(dir, { recursive: true });
      await sharp(out).jpeg({ quality: 82, mozjpeg: true }).toFile(path.join(dir, `thumb-${theme}.jpg`));
      await sharp(out).resize({ width: 720 }).webp({ quality: 78 }).toFile(path.join(dir, `thumb-${theme}-sm.webp`));
      process.stdout.write(`  ${theme.padEnd(5)} ${slug}${errors.length ? "  (page errors)" : ""}\n`);
    } catch (e) {
      errors.push(e.message);
      process.stdout.write(`  ${theme.padEnd(5)} ${slug}  FAILED\n`);
    }
    if (errors.length) failures.push({ slug, theme, errors });
    await page.close();
  }
  await ctx.close();
}

await browser.close();

if (failures.length) {
  console.log("\nPage errors:");
  for (const f of failures) console.log(`  ${f.slug} (${f.theme}): ${f.errors[0].split("\n")[0]}`);
  process.exitCode = 1;
}
