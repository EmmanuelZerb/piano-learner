/** Les échantillons de piano ont quelques millisecondes de quasi-silence avant l'attaque :
 * le moteur les déclenche d'autant plus tôt pour que l'attaque audible tombe pile sur la note. */
import { describe, expect, it } from "vitest";

import { attackDelays, nearestSample, onsetDelay } from "./onset";

function sample(silenceSamples: number, sampleRate = 48000, length = 4800): Float32Array {
  const out = new Float32Array(length);
  for (let i = silenceSamples; i < length; i++) {
    const t = (i - silenceSamples) / sampleRate;
    out[i] = Math.min(1, t / 0.003) * (i % 2 ? 1 : -1); // montée en 3 ms, amplitude exacte
  }
  return out;
}

describe("onsetDelay", () => {
  it("mesure le temps avant que l'amplitude atteigne la fraction du pic", () => {
    expect(onsetDelay(sample(480), 48000)).toBeCloseTo(0.01, 3); // 10 ms de silence
    expect(onsetDelay(sample(0), 48000)).toBeLessThan(0.001);
  });

  it("ignore un bruit de fond sous le seuil", () => {
    const s = sample(960);
    for (let i = 0; i < 960; i++) s[i] = 0.02 * Math.sin(i); // -34 dB de bruit
    expect(onsetDelay(s, 48000)).toBeCloseTo(0.02, 3);
  });

  it("vaut 0 pour un échantillon vide", () => {
    expect(onsetDelay(new Float32Array(100), 48000)).toBe(0);
  });
});

describe("nearestSample", () => {
  it("choisit l'échantillon le plus proche, le plus grave à égalité", () => {
    const available = [60, 63, 66];
    expect(nearestSample(available, 61)).toBe(60);
    expect(nearestSample(available, 62)).toBe(63);
    expect(nearestSample(available, 64)).toBe(63);
    expect(nearestSample(available, 90)).toBe(66);
    expect(nearestSample(available, 61.5)).toBe(60);
  });
});

describe("attackDelays", () => {
  it("associe à chaque échantillon chargé son retard d'attaque", () => {
    const delays = attackDelays({ C4: sample(480), "D#4": sample(240) }, 48000);
    expect(delays.get(60)).toBeCloseTo(0.01, 3);
    expect(delays.get(63)).toBeCloseTo(0.005, 3);
  });
});
