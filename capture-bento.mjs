import { chromium } from "playwright-core";
import fs from "node:fs";
import path from "node:path";

const [kindArg, outArg, countArg, offsetArg] = process.argv.slice(2);
const kind = kindArg || "wheel";
const outDir = outArg || path.join("E:/animation-stuff/capture-bento", kind);
const count = Number(countArg ?? 48);
const offsetFrames = Number(offsetArg ?? 0);
const URL = "http://127.0.0.1:8124/glyph-bento-record.html";

fs.mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1920, height: 1080 },
  deviceScaleFactor: 2,
});
const page = await context.newPage();
page.on("pageerror", (e) => console.error("pageerror", e.message));
page.on("console", (m) => { if (m.type() === "error") console.error("console", m.text()); });

await page.goto(URL, { waitUntil: "load" });
await page.waitForFunction(() =>
  window.__cards && Object.keys(window.__cards).length === 3 && document.fonts.status === "loaded",
  null,
  { timeout: 20000 }
);
await page.waitForTimeout(400);

const isAll = kind === "all";
const selector = isAll ? ".bento" : `#c-${kind}`;
await page.evaluate((k) => {
  document.body.dataset.layout = k === "all" ? "all" : `single-${k}`;
}, kind);

await page.waitForFunction(
  (sel) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    const b = el.getBoundingClientRect();
    return b.width > 300 && b.height > 300 && el.querySelector("canvas")?.width > 0;
  },
  selector,
  { timeout: 10000 }
);
await page.waitForTimeout(600);

if (offsetFrames > 0) {
  await page.evaluate((n) => window.__stepAll(1 / 30, n), offsetFrames);
}

const t0 = Date.now();
for (let i = 0; i < count; i++) {
  const out = path.join(outDir, `frame_${String(i).padStart(4, "0")}.png`);
  if (fs.existsSync(out) && fs.statSync(out).size > 1000) continue;
  await page.evaluate(() => window.__stepAll(1 / 30, 1));
  await page.locator(selector).screenshot({ path: out });
  if (i % 10 === 0 || i === count - 1) {
    console.log(kind, i, fs.statSync(out).size, `${Math.round((Date.now() - t0) / 1000)}s`);
  }
}

await browser.close();
console.log("done", kind, count, offsetFrames, outDir);