// Real macOS cursors, from https://mac-cursors.netlify.app (github.com/daviddarnes/mac-cursors).
// SVG artwork lives in ./cursors/<name>.svg (32x32 canvas). Hotspots are not part of the art, so they are
// measured from it here: arrow-style cursors click at the tip of the arrow, everything else at its center.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "cursors");

// hotspot in the 32x32 art, for cursors that do not click at their center
const HOTSPOTS = {
  default: [10.5, 8], busy: [7.5, 1], copy: [7.5, 1], notallowed: [7.5, 1], poof: [7.5, 1], contextualmenu: [8.5, 8],
  handpointing: [13.2, 8.8], handopen: [15, 14.5], handgrabbing: [15.2, 15.6],
  textcursor: [16.4, 16], zoomin: [15, 15], zoomout: [15, 15],
};

export function buildCursors(scale = 1.6) {
  const out = {};
  for (const file of fs.readdirSync(DIR)) {
    if (!file.endsWith(".svg")) continue;
    const name = file.replace(".svg", "");
    const [hx, hy] = HOTSPOTS[name] ?? [16, 16];
    const size = 32 * scale;
    const svg = fs.readFileSync(path.join(DIR, file), "utf8").replace('height="32"', `height="${size}"`).replace('width="32"', `width="${size}"`);
    out[name] = { w: size, h: size, hx: hx * scale, hy: hy * scale, svg };
  }
  return out;
}

/** Page-side: which cursor shows at (x, y), from the page's own CSS `cursor`, named after its file in ./cursors. */
export const DETECT = `(x, y) => {
  const el = document.elementFromPoint(x, y);
  let c = el ? getComputedStyle(el).cursor : "auto";
  c = c.split(",").pop().trim();
  const map = {
    pointer: "handpointing", grab: "handopen", grabbing: "handgrabbing", text: "textcursor", "vertical-text": "textcursorvertical",
    crosshair: "cross", cell: "cell", copy: "copy", "no-drop": "notallowed", "not-allowed": "notallowed", help: "help",
    alias: "makealias", "context-menu": "contextualmenu", "all-scroll": "move", move: "move", "zoom-in": "zoomin", "zoom-out": "zoomout",
    progress: "busy", wait: "beachball",
    "col-resize": "resizeleftright", "ew-resize": "resizewesteast", "row-resize": "resizeupdown", "ns-resize": "resizenorthsouth",
    "e-resize": "resizeeast", "w-resize": "resizewest", "n-resize": "resizenorth", "s-resize": "resizesouth",
    "ne-resize": "resizenortheast", "nw-resize": "resizenorthwest", "se-resize": "resizesoutheast", "sw-resize": "resizesouthwest",
    "nesw-resize": "resizenortheastsouthwest", "nwse-resize": "resizenorthwestsoutheast",
  };
  let t = map[c] || "default";
  if (c === "auto" && el && el.matches('input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=button]):not([type=submit]),textarea,[contenteditable=""],[contenteditable="true"]')) t = "textcursor";
  return t;
}`;
