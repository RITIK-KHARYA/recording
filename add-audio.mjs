// Adds the paper shredder's motor sound to a rendered video.
// Usage: node add-audio.mjs <video.mp4>   (needs the <video>.motor.json that render.mjs writes for scripts with "motorLight")
// Same recipe as createMotor() in registry/paper-shredder: band-passed noise plus a 92 Hz sawtooth hum through a low-pass,
// switched on and off by the status light, with the cut wandering in pitch while it runs.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import ffmpegPath from "ffmpeg-static";

const video = process.argv[2];
if (!video) { console.log("usage: node add-audio.mjs <video.mp4>"); process.exit(1); }
const { fps, on } = JSON.parse(fs.readFileSync(video.replace(/\.mp4$/, ".motor.json"), "utf8"));

const SR = 48000;
const n = Math.round((on.length / fps) * SR);
const pcm = new Int16Array(n);

const biquad = (type, f, q) => {
  const w = (2 * Math.PI * f) / SR, a = Math.sin(w) / (2 * q), c = Math.cos(w);
  const [b0, b1, b2] = type === "bp" ? [a, 0, -a] : [(1 - c) / 2, 1 - c, (1 - c) / 2];
  const a0 = 1 + a, a1 = -2 * c, a2 = 1 - a;
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0, x1: 0, x2: 0, y1: 0, y2: 0 };
};
const run = (f, x) => {
  const y = f.b0 * x + f.b1 * f.x1 + f.b2 * f.x2 - f.a1 * f.y1 - f.a2 * f.y2;
  f.x2 = f.x1; f.x1 = x; f.y2 = f.y1; f.y1 = y;
  return y;
};

let band = biquad("bp", 1400, 0.9);
const low = biquad("lp", 380, 0.707);
let gain = 0, phase = 0, nextChew = 0;
for (let i = 0; i < n; i++) {
  const t = i / SR;
  const target = on[Math.min(on.length - 1, Math.floor(t * fps))] === "1" ? 0.16 : 0;
  const tau = target ? 0.03 : 0.09;
  gain += (target - gain) * (1 - Math.exp(-1 / (SR * tau)));
  if (t >= nextChew) { band = { ...biquad("bp", 1000 + Math.random() * 1200, 0.9), x1: band.x1, x2: band.x2, y1: band.y1, y2: band.y2 }; nextChew = t + 0.04; }
  phase = (phase + 92 / SR) % 1;
  const sample = (run(band, Math.random() * 2 - 1) * 2.2 + run(low, phase * 2 - 1) * 0.5 * 2) * gain;
  pcm[i] = Math.max(-1, Math.min(1, sample)) * 32767;
}

const wav = video.replace(/\.mp4$/, ".motor.wav");
const header = Buffer.alloc(44);
header.write("RIFF", 0); header.writeUInt32LE(36 + pcm.byteLength, 4); header.write("WAVEfmt ", 8);
header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
header.writeUInt32LE(SR, 24); header.writeUInt32LE(SR * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
header.write("data", 36); header.writeUInt32LE(pcm.byteLength, 40);
fs.writeFileSync(wav, Buffer.concat([header, Buffer.from(pcm.buffer)]));

const tmp = video.replace(/\.mp4$/, ".audio.mp4");
const r = spawnSync(ffmpegPath, ["-y", "-loglevel", "error", "-i", video, "-i", wav, "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-shortest", "-movflags", "+faststart", tmp], { stdio: "inherit" });
if (r.status !== 0) process.exit(1);
fs.renameSync(tmp, video);
fs.rmSync(wav);
console.log(`${video}: audio added`);
