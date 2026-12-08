import { chromium } from "playwright-core";
import fs from "node:fs";

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1920, height: 1080 },
  deviceScaleFactor: 1,
});
const page = await context.newPage();
page.on("pageerror", (e) => console.error("pageerror", e.message));
page.on("console", (m) => { if (m.type() === "error") console.error("console", m.text()); });

await page.goto("http://127.0.0.1:8124/glyph-bento.html", { waitUntil: "load" });
await page.waitForFunction(() => {
  const c = document.querySelector("canvas");
  return c && c.width > 0 && c.height > 0 && document.fonts.status === "loaded";
}, null, { timeout: 15000 });
await page.waitForTimeout(800);

const data = await page.evaluate(() => {
  const box = (el) => {
    const b = el.getBoundingClientRect();
    return { x: +b.x.toFixed(1), y: +b.y.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) };
  };
  const cards = [...document.querySelectorAll(".card")].map((el) => {
    const cv = el.querySelector("canvas");
    return {
      id: el.id,
      title: el.querySelector("h2")?.innerText,
      card: box(el),
      canvas: box(cv),
      canvasAttr: { w: cv.width, h: cv.height },
      bg: getComputedStyle(el).backgroundColor,
    };
  });
  return {
    viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
    body: box(document.body),
    bento: box(document.querySelector(".bento")),
    note: box(document.querySelector(".note")),
    cards,
    fontStatus: document.fonts.status,
  };
});
console.log(JSON.stringify(data, null, 2));

await page.screenshot({ path: "inspect-bento-full.png" });
for (const card of data.cards) {
  await page.locator(`#${card.id}`).screenshot({ path: `inspect-bento-${card.id}.png` });
}
await browser.close();