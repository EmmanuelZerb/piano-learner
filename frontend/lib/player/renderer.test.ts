/** Le rendu place chaque note là où elle sonne : le bas du rectangle touche le clavier à
 * l'instant exact de l'attaque, et une touche ne s'allume que pendant que la note sonne. */
import { describe, expect, it } from "vitest";

import { keyboardLayout, keyFor } from "./keyboard";
import { parseArrangement } from "./notes";
import { drawFrame, HAND_COLORS, keyboardHeight, type FrameInput } from "./renderer";

type Call = { op: string; args: number[]; fillStyle: string; alpha: number };

/** Contexte 2D factice : journalise les appels avec le style en vigueur. */
function fakeContext(): { ctx: CanvasRenderingContext2D; calls: Call[] } {
  const calls: Call[] = [];
  const state = { fillStyle: "", globalAlpha: 1 };
  const record =
    (op: string) =>
    (...args: number[]) =>
      void calls.push({ op, args, fillStyle: state.fillStyle, alpha: state.globalAlpha });
  const ctx = {
    get fillStyle() {
      return state.fillStyle;
    },
    set fillStyle(v: string) {
      state.fillStyle = v;
    },
    get globalAlpha() {
      return state.globalAlpha;
    },
    set globalAlpha(v: number) {
      state.globalAlpha = v;
    },
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    fillRect: record("fillRect"),
    roundRect: record("roundRect"),
    fillText: record("fillText"),
    beginPath: record("beginPath"),
    fill: record("fill"),
    stroke: record("stroke"),
  } as unknown as CanvasRenderingContext2D;
  return { ctx, calls };
}

const data = parseArrangement({
  level: "advanced",
  tempo: 120,
  beats: [0, 0.5, 1, 1.5, 2],
  key: "C",
  chords: [],
  pedals: [],
  notes: [
    [64, 1.0, 1.5, 80, "R"],
    [37, 0.0, 0.4, 80, "L"],
  ],
});

const WIDTH = 1040;
const HEIGHT = 500;
const PPS = 100;
const layout = keyboardLayout(WIDTH);
const fall = HEIGHT - keyboardHeight(WIDTH);

function frame(time: number, extra: Partial<FrameInput> = {}): Call[] {
  const { ctx, calls } = fakeContext();
  drawFrame({
    ctx,
    width: WIDTH,
    height: HEIGHT,
    layout,
    data,
    time,
    pixelsPerSecond: PPS,
    muted: { L: false, R: false },
    showNames: false,
    loop: null,
    countIn: null,
    practice: null,
    selected: null,
    stats: null,
    sounding: true,
    ...extra,
  });
  return calls;
}

const noteRects = (calls: Call[]) => calls.filter((c) => c.op === "roundRect");
const keyRects = (calls: Call[], pitch: number) => {
  const key = keyFor(layout, pitch)!;
  return calls.filter(
    (c) => c.op === "fillRect" && (c.args[0] === key.x + 0.5 || c.args[0] === key.x),
  );
};

describe("notes qui tombent", () => {
  it("dessine la note à (fin - temps) × pixels par seconde au-dessus du clavier", () => {
    const rects = noteRects(frame(0));
    const e4 = rects.find((r) => r.args[0] === keyFor(layout, 64)!.x + 1)!;
    expect(e4.args[1]).toBe(fall - 150); // haut = fin (1,5 s)
    expect(e4.args[3]).toBe(50); // hauteur = 0,5 s
    expect(e4.fillStyle).toBe(HAND_COLORS.R.fill);
  });

  it("touche le clavier exactement à l'attaque", () => {
    const e4 = noteRects(frame(1.0)).find((r) => r.args[0] === keyFor(layout, 64)!.x + 1)!;
    expect(e4.args[1] + e4.args[3]).toBe(fall);
  });

  it("montre les notes à venir pendant le pré-roll (temps négatif) sans rien allumer", () => {
    const calls = frame(-1.0);
    const cs2 = noteRects(calls).find((r) => r.args[0] === keyFor(layout, 37)!.x + 1)!;
    expect(cs2.args[1] + cs2.args[3]).toBe(fall - 100); // attaque dans 1 s
    expect(cs2.fillStyle).toBe(HAND_COLORS.L.dark); // touche noire : couleur foncée
    expect(keyRects(calls, 37).map((c) => c.fillStyle)).toEqual(["#18181b"]);
  });

  it("n'allume rien quand le lecteur est à l'arrêt, même sur une attaque", () => {
    const calls = frame(0, { sounding: false });
    expect(keyRects(calls, 37).map((c) => c.fillStyle)).toEqual(["#18181b"]);
    expect(noteRects(calls)).toHaveLength(2); // les notes restent affichées
  });

  it("n'allume la touche que pendant la note", () => {
    expect(keyRects(frame(0.2), 37).map((c) => c.fillStyle)).toEqual([HAND_COLORS.L.dark]);
    expect(keyRects(frame(0.5), 37).map((c) => c.fillStyle)).toEqual(["#18181b"]);
    expect(keyRects(frame(1.25), 64)[0].fillStyle).toBe(HAND_COLORS.R.key);
  });

  it("estompe la main coupée et marque les notes manquées", () => {
    const muted = noteRects(frame(0, { muted: { L: true, R: false } }));
    expect(muted.find((r) => r.args[0] === keyFor(layout, 37)!.x + 1)!.alpha).toBe(0.25);
    const practice = {
      judgement: () => 2 as const,
      keys: new Map(),
      waitPitches: null,
    };
    const missed = noteRects(frame(0, { practice }));
    expect(missed[0].fillStyle).toBe("#b91c1c");
  });

  it("écrit le nom des notes quand on le demande", () => {
    const names = frame(0, { showNames: true }).filter((c) => c.op === "fillText");
    expect(names.map((c) => c.args[0])).toEqual(["Do♯", "Mi"]);
  });

  it("affiche le décompte et les touches attendues", () => {
    const texts = frame(-1, { countIn: 3 }).filter((c) => c.op === "fillText");
    expect(texts.map((c) => c.args[0])).toContain("3");
    const practice = { judgement: () => 0 as const, keys: new Map(), waitPitches: [64] };
    const hint = frame(1, { practice }).filter((c) => c.op === "fillText");
    expect(hint.some((c) => String(c.args[0]).startsWith("À toi"))).toBe(true);
  });
});
