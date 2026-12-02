// Mesure de vérité du lecteur : chaque note sonne-t-elle à l'instant où elle est affichée ?
//
//   npm run check:sync -- <id du morceau> [secondes]     (API sur 8000, web sur BASE, Chrome installé)
//
// Chrome (Playwright, channel « chrome ») ouvre le lecteur, un AudioWorklet copie tout ce qui
// part vers la sortie audio avec l'horodatage exact de l'horloge audio, puis on joue le niveau
// avancé avec décompte. Pour chaque note programmée (transportStart + début / vitesse), on
// cherche l'attaque dans la bande de fréquence de sa hauteur. Écrit synccheck.json et
// synccheck.wav dans le dossier courant. Code de sortie 1 si la médiane dépasse 5 ms ou le
// maximum 20 ms.
import { writeFileSync } from "node:fs";

import { chromium } from "playwright";

const BASE = process.env.BASE || "http://localhost:3000";
const TRACK = process.argv[2];
const SECONDS = Number(process.argv[3] || 12);
const MEDIAN_MAX_MS = 5;
const WORST_MAX_MS = 20;
if (!TRACK) throw new Error("usage : node synccheck.mjs <id du morceau> [secondes]");

const browser = await chromium.launch({
  channel: "chrome",
  headless: !process.env.HEADFUL,
  args: ["--autoplay-policy=no-user-gesture-required"],
});
const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale: "fr-FR" });
const page = await ctx.newPage();
await page.addInitScript(() => {
  const WORKLET = `class Tap extends AudioWorkletProcessor {
    process(inputs) {
      const inp = inputs[0]; const mono = new Float32Array(128);
      // Entrée inactive : bloc de silence, pour ne jamais comprimer la ligne de temps.
      if (inp && inp[0]) for (let c = 0; c < inp.length; c++) for (let i = 0; i < 128; i++) mono[i] += inp[c][i] / inp.length;
      this.port.postMessage({ t: currentTime, mono }, [mono.buffer]); return true;
    }
  }; registerProcessor("tap", Tap);`;
  const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
  const Orig = window.AudioContext;
  window.__caps = [];
  window.AudioContext = class extends Orig {
    constructor(...a) {
      super(...a);
      const cap = {
        chunks: [],
        firstTime: null,
        lastEnd: null,
        gapSeconds: 0,
        sr: this.sampleRate,
        node: null,
        pending: [],
      };
      this.__cap = cap;
      window.__caps.push(cap);
      this.audioWorklet.addModule(url).then(() => {
        const node = new AudioWorkletNode(this, "tap", {
          numberOfInputs: 1,
          numberOfOutputs: 0,
          channelCount: 2,
        });
        node.port.onmessage = (e) => {
          const { t, mono } = e.data;
          if (cap.firstTime === null) cap.firstTime = t;
          else cap.gapSeconds += Math.abs(t - cap.lastEnd);
          cap.lastEnd = t + mono.length / cap.sr;
          cap.chunks.push({ t, mono });
        };
        cap.node = node;
        for (const src of cap.pending)
          try {
            src.connect(node);
          } catch {}
        cap.pending = [];
      });
    }
  };
  const oc = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (target, ...rest) {
    const r = oc.call(this, target, ...rest);
    try {
      const cap = this.context.__cap;
      if (target instanceof AudioDestinationNode && cap) {
        if (cap.node) oc.call(this, cap.node);
        else cap.pending.push(this);
      }
    } catch {}
    return r;
  };
});
page.on("pageerror", (e) => console.log("PAGEERROR", e.message));

await page.goto(`${BASE}/tracks/${TRACK}/play`, { waitUntil: "networkidle" });
await page.waitForFunction(
  () => {
    const b = [...document.querySelectorAll("button")].find((x) =>
      /lecture/i.test(x.textContent || ""),
    );
    return b && !b.disabled && !/Chargement du piano/.test(document.body.innerText);
  },
  null,
  { timeout: 60000 },
);
await page.mouse.click(640, 300);
await page.keyboard.press("Digit3");
await page.waitForTimeout(800);
await page.keyboard.press("Space");
await page.waitForFunction(() => window.__pianoEngine?.transportStart() !== null, null, {
  timeout: 10000,
});
const sched = await page.evaluate(() => {
  const e = window.__pianoEngine;
  return {
    start: e.transportStart(),
    speed: e.playbackSpeed,
    notes: e.arrangement.notes.map((n) => [n.pitch, n.start, n.end]),
  };
});
await page.waitForTimeout(SECONDS * 1000);
await page.keyboard.press("Space");
await page.waitForTimeout(300);

const cap = await page.evaluate(() => {
  // Chaque bloc est posé à sa propre position d'horloge : un bloc manquant laisse un silence,
  // jamais une compression de la ligne de temps.
  const cap = window.__caps[window.__caps.length - 1];
  const sr = cap.sr;
  const total = Math.round((cap.lastEnd - cap.firstTime) * sr);
  const pcm = new Int16Array(total);
  for (const c of cap.chunks) {
    const at = Math.round((c.t - cap.firstTime) * sr);
    for (let k = 0; k < c.mono.length && at + k < total; k++)
      pcm[at + k] = Math.max(-32768, Math.min(32767, Math.round(c.mono[k] * 32767)));
  }
  cap.chunks = [];
  const u = new Uint8Array(pcm.buffer);
  let str = "";
  for (let k = 0; k < u.length; k += 0x8000)
    str += String.fromCharCode.apply(null, u.subarray(k, k + 0x8000));
  return { firstTime: cap.firstTime, sr, gapSeconds: cap.gapSeconds, b64: btoa(str) };
});
await browser.close();

const pcm = new Int16Array(Buffer.from(cap.b64, "base64").buffer);
const sr = cap.sr;

/** Attaque d'une hauteur près de l'instant attendu : enveloppe de la bande autour de f0,
 * premier passage au-dessus de 30 % du maximum local après un creux sous 15 %. */
function bandOnset(f0, expected) {
  const WIN = 1024,
    HOP = 32;
  const lo = Math.max(0, Math.floor((expected - 0.12) * sr));
  const hi = Math.min(pcm.length, Math.floor((expected + 0.15) * sr));
  const n = Math.floor((hi - lo - WIN) / HOP);
  if (n <= 0) return { onset: null, reason: "hors capture" };
  const cos = new Float32Array(WIN),
    sin = new Float32Array(WIN);
  for (let i = 0; i < WIN; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN - 1));
    const ph = (2 * Math.PI * f0 * i) / sr;
    cos[i] = w * Math.cos(ph);
    sin[i] = w * Math.sin(ph);
  }
  const env = new Float32Array(n);
  let max = 0;
  for (let k = 0; k < n; k++) {
    let re = 0,
      im = 0;
    const off = lo + k * HOP;
    for (let i = 0; i < WIN; i++) {
      const v = pcm[off + i] / 32768;
      re += v * cos[i];
      im += v * sin[i];
    }
    env[k] = Math.hypot(re, im);
    if (env[k] > max) max = env[k];
  }
  if (max === 0) return { onset: null, reason: "silence" };
  let start = -1;
  for (let k = 0; k < n; k++)
    if (env[k] < 0.15 * max) {
      start = k;
      break;
    }
  if (start < 0) return { onset: null, reason: "hauteur déjà en cours (note répétée)" };
  for (let k = start; k < n; k++)
    if (env[k] > 0.3 * max) return { onset: lo / sr + (k * HOP + WIN / 2) / sr };
  return { onset: null, reason: "pas d'attaque" };
}

const results = [],
  skipped = [];
const lastEnd = new Map(); // fin de la dernière note de chaque hauteur (une note répétée sonne encore)
for (const [pitch, start, end] of sched.notes.sort((a, b) => a[1] - b[1])) {
  const expected = sched.start + start / sched.speed - cap.firstTime;
  const previous = lastEnd.get(pitch);
  lastEnd.set(pitch, sched.start + end / sched.speed - cap.firstTime);
  if (expected < 0.2 || expected > SECONDS - 0.5) continue;
  if (previous !== undefined && previous > expected - 0.3) {
    skipped.push({ pitch, expected: +expected.toFixed(4), reason: "note répétée (résonance)" });
    continue;
  }
  const f0 = 440 * 2 ** ((pitch - 69) / 12);
  const { onset, reason } = bandOnset(f0, expected);
  if (onset === null) {
    skipped.push({ pitch, expected: +expected.toFixed(4), reason });
    continue;
  }
  results.push({
    pitch,
    expected: +expected.toFixed(4),
    measured: +onset.toFixed(4),
    errorMs: +((onset - expected) * 1000).toFixed(1),
  });
}
const errs = results.map((r) => Math.abs(r.errorMs)).sort((a, b) => a - b);
const summary = {
  track: TRACK,
  seconds: SECONDS,
  sampleRate: sr,
  captureGapMs: +(cap.gapSeconds * 1000).toFixed(3),
  notes: results.length,
  skipped: skipped.length,
  meanErrorMs: +(results.reduce((a, r) => a + r.errorMs, 0) / results.length).toFixed(2),
  medianAbsErrorMs: errs[Math.floor(errs.length / 2)],
  maxAbsErrorMs: errs[errs.length - 1],
};
summary.pass = summary.medianAbsErrorMs <= MEDIAN_MAX_MS && summary.maxAbsErrorMs <= WORST_MAX_MS;
console.log(JSON.stringify(summary));
writeFileSync(
  "synccheck.json",
  JSON.stringify(
    {
      summary,
      results,
      skipped,
      sched: { start: sched.start, speed: sched.speed, firstTime: cap.firstTime },
    },
    null,
    1,
  ),
);
const header = Buffer.alloc(44);
header.write("RIFF", 0);
header.writeUInt32LE(36 + pcm.length * 2, 4);
header.write("WAVE", 8);
header.write("fmt ", 12);
header.writeUInt32LE(16, 16);
header.writeUInt16LE(1, 20);
header.writeUInt16LE(1, 22);
header.writeUInt32LE(sr, 24);
header.writeUInt32LE(sr * 2, 28);
header.writeUInt16LE(2, 32);
header.writeUInt16LE(16, 34);
header.write("data", 36);
header.writeUInt32LE(pcm.length * 2, 40);
writeFileSync("synccheck.wav", Buffer.concat([header, Buffer.from(pcm.buffer)]));
process.exit(summary.pass ? 0 : 1);
