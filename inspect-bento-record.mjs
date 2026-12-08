import { chromium } from "playwright-core";

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1920, height: 1080 },
  deviceScaleFactor: 1,
});
const page = await context.newPage();
page.on("pageerror", (e) => console.error("pageerror", e.message));
page.on("console", (m) => { if (m.type() === "error") console.error("console", m.text()); });

await page.goto("http://127.0.0.1:8124/glyph-bento-record.html", { waitUntil: "load" });
await page.waitForFunction(() =>
  window.__cards && Object.keys(window.__cards).length === 3 && document.fonts.status === "loaded",
  null,
  { timeout: 15000 }
);
await page.waitForTimeout(500);

const inspect = async (layout) => {
  await page.evaluate((l) => { document.body.dataset.layout = l; }, layout);
  await page.waitForTimeout(1200);
  const data = await page.evaluate(() => {
    const box = (el) => {
      const b = el.getBoundingClientRect();
      return { x: +b.x.toFixed(1), y: +b.y.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) };
    };
    const card = document.querySelector(".bento .card");
    const cv = card.querySelector("canvas");
    const h2 = card.querySelector("h2");
    return {
      layout: document.body.dataset.layout,
      paused: window.__paused,
      cards: Object.keys(window.__cards),
      bento: box(document.querySelector(".bento")),
      card: box(card),
      cardId: card.id,
      canvas: box(cv),
      canvasAttr: { w: cv.width, h: cv.height },
      titleFont: getComputedStyle(h2).fontSize,
      titleBox: box(h2),
      wheelT: window.__cards["c-wheel"].A.t,
      rainT: window.__cards["c-rain"].A.t,
      mapT: window.__cards["c-map"].A.t,
      stepAll: typeof window.__stepAll,
    };
  });
  console.log(layout, JSON.stringify(data));
  await page.locator(".bento").screenshot({ path: `inspect-record-${layout}.png` });
};

await inspect("single-wheel");
await inspect("single-rain");
await inspect("single-map");
await inspect("all");

const before = await page.evaluate(() => window.__cards["c-wheel"].A.t);
await page.evaluate(() => window.__stepAll(1 / 30, 30));
const after = await page.evaluate(() => window.__cards["c-wheel"].A.t);
console.log("step test", before, "->", after, "delta", after - before);

await browser.close();