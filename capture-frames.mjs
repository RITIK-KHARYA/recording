import { chromium } from "playwright-core";
import fs from "node:fs";
import path from "node:path";

const [layer, kind, startArg, endArg, outArg] = process.argv.slice(2);
const layerName = layer || "globe";
const kindName = kind || "intro";
const start = Number(startArg ?? 0);
const end = Number(endArg ?? 48);
const outDir = outArg || path.join("E:/animation-stuff/capture", layerName, kindName);
const width = kindName === "grid" ? 640 : 1920;
const height = kindName === "grid" ? 360 : 1080;
const fps = 30;

fs.mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
const page = await context.newPage();
page.on("pageerror", (e) => console.error("pageerror", e.message));
page.on("console", (m) => { if (m.type() === "error") console.error("console", m.text()); });

const url = `http://127.0.0.1:8123/globe-glyph-record.html?layer=${layerName}`;
await page.goto(url, { waitUntil: "load" });
await page.waitForFunction(() => window.__ready === true, null, { timeout: 30000 });
await page.setViewportSize({ width, height });
await page.waitForTimeout(1000);

for (let i = start; i < end; i++) {
  const out = path.join(outDir, `frame_${String(i).padStart(4, "0")}.jpg`);
  if (fs.existsSync(out) && fs.statSync(out).size > 1000) continue;
  const t = i / fps;
  const dataUrl = await page.evaluate((tt) => {
    window.__setTime(tt);
    return document.getElementById("glyph").toDataURL("image/jpeg", 0.85);
  }, t);
  const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  fs.writeFileSync(out, Buffer.from(b64, "base64"));
  if (i % 10 === 0 || i === end - 1) console.log(kindName, i, fs.statSync(out).size, `${Math.round((Date.now() - (globalThis.__t0 ?? Date.now())) / 1000)}s`);
  globalThis.__t0 = globalThis.__t0 ?? Date.now();
}

await browser.close();
console.log("done", layerName, kindName, start, end, outDir);