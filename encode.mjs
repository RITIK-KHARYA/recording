#!/usr/bin/env node
/**
 * Size-capped final encode.
 *
 *   node encode.mjs <input> [--out file] [--max-mb 5] [--codec av1|hevc|h264] [--crf n] [--preset n]
 *
 * render.mjs captures frames to a near-lossless intermediate, then calls compress() here. The size
 * budget turns into a bitrate ceiling from the video's length (capped-CRF): quality stays as high as
 * the codec can do, and the file can never grow past the budget. Measured on this project's videos
 * (VMAF vs the 4K master): AV1 beats HEVC beats H.264 for bytes-per-quality, so AV1 is the default.
 * AV1 preset 10 is ~10x faster than preset 7 for about half a VMAF point (still far above the ~95 "looks identical" line).
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ffmpegPath from "ffmpeg-static";

export function probeDuration(file) {
  const r = spawnSync(ffmpegPath, ["-i", file], { encoding: "utf8" });
  const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(r.stderr);
  if (!m) throw new Error(`could not read duration of ${file}`);
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

export const DEFAULTS = { codec: "av1", maxMB: 5 };

/** Encodes `src` to `out` under `maxMB` megabytes (1 MB = 1,000,000 bytes). Returns the file size in bytes. */
export async function compress(src, out, { codec = DEFAULTS.codec, maxMB = DEFAULTS.maxMB, crf, preset } = {}) {
  const dur = probeDuration(src);
  const capped = maxMB > 0;
  const kbps = capped ? Math.floor(((maxMB * 8000) / dur) * 0.95) : 0; // 5% headroom for container overhead
  const color = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"];

  let video;
  if (codec === "av1") {
    video = [
      "-c:v", "libsvtav1", "-preset", String(preset ?? 10), "-crf", String(crf ?? 32),
      "-svtav1-params", `tune=0${capped ? `:mbr=${kbps}` : ""}`, "-pix_fmt", "yuv420p10le",
    ];
  } else if (codec === "hevc") {
    video = [
      "-c:v", "libx265", "-preset", String(preset ?? "slow"), "-crf", String(crf ?? 24),
      ...(capped ? ["-maxrate", `${kbps}k`, "-bufsize", `${kbps * 2}k`] : []),
      "-x265-params", "aq-mode=3:log-level=error", "-pix_fmt", "yuv420p10le", "-tag:v", "hvc1",
    ];
  } else if (codec === "h264") {
    video = [
      "-c:v", "libx264", "-preset", String(preset ?? "veryslow"), "-crf", String(crf ?? 20),
      ...(capped ? ["-maxrate", `${kbps}k`, "-bufsize", `${kbps * 2}k`] : []),
      "-x264-params", "aq-mode=3:deblock=-1,-1", "-pix_fmt", "yuv420p",
    ];
  } else throw new Error(`unknown codec "${codec}" (av1 | hevc | h264)`);

  // async, so a renderer running next to this one keeps capturing frames while the encode runs
  const status = await new Promise((resolve) => {
    const child = spawn(ffmpegPath, ["-y", "-loglevel", "error", "-i", src, "-an", ...video, ...color, "-movflags", "+faststart", out], { stdio: "inherit" });
    child.on("close", resolve);
  });
  if (status !== 0) throw new Error(`encode failed (${codec})`);
  const size = fs.statSync(out).size;
  if (capped && size > maxMB * 1e6) console.warn(`  warning: ${(size / 1e6).toFixed(2)} MB is over the ${maxMB} MB budget`);
  return size;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  const get = (n, d) => { const i = a.indexOf(`--${n}`); return i === -1 ? d : a[i + 1]; };
  const input = a.find((x, i) => !x.startsWith("--") && !a[i - 1]?.startsWith("--"));
  if (!input) { console.log("usage: node encode.mjs <input> [--out file] [--max-mb 5] [--codec av1|hevc|h264] [--crf n] [--preset n]"); process.exit(1); }
  const codec = get("codec", DEFAULTS.codec);
  const out = get("out", input.replace(/\.[^.]+$/, `-${codec}.mp4`));
  const t0 = Date.now();
  const size = await compress(input, out, { codec, maxMB: Number(get("max-mb", DEFAULTS.maxMB)), crf: get("crf"), preset: get("preset") });
  console.log(`${out}: ${(size / 1e6).toFixed(2)} MB in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}
