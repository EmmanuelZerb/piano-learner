import { describe, expect, it } from "vitest";

import { SHORTCUT_HELP, shortcutFor, type ShortcutAction } from "./shortcuts";

const key = (
  k: string,
  mods: Partial<Record<"shiftKey" | "ctrlKey" | "metaKey" | "altKey", boolean>> = {},
) => ({
  key: k,
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  ...mods,
});

const TABLE: [string, ShortcutAction][] = [
  [" ", { type: "toggle-play" }],
  ["ArrowLeft", { type: "seek-by", seconds: -5 }],
  ["ArrowRight", { type: "seek-by", seconds: 5 }],
  ["ArrowUp", { type: "speed-by", delta: 0.05 }],
  ["ArrowDown", { type: "speed-by", delta: -0.05 }],
  ["Home", { type: "go-start" }],
  ["Escape", { type: "clear-loop" }],
  ["Delete", { type: "delete-selected" }],
  ["+", { type: "zoom-by", factor: 1.25 }],
  ["=", { type: "zoom-by", factor: 1.25 }],
  ["-", { type: "zoom-by", factor: 0.8 }],
  ["1", { type: "level", index: 0 }],
  ["2", { type: "level", index: 1 }],
  ["3", { type: "level", index: 2 }],
  ["a", { type: "set-loop-a" }],
  ["B", { type: "set-loop-b" }],
  ["m", { type: "toggle-metronome" }],
  ["n", { type: "toggle-names" }],
  ["f", { type: "toggle-stats" }],
  ["e", { type: "toggle-edit" }],
  ["c", { type: "toggle-count-in" }],
  ["g", { type: "toggle-hand", hand: "L" }],
  ["d", { type: "toggle-hand", hand: "R" }],
];

describe("table des raccourcis", () => {
  it.each(TABLE)("%s", (k, action) => {
    expect(shortcutFor(key(k))).toEqual(action);
  });

  it("fait des pas de 1 s avec Maj et ignore les combinaisons système", () => {
    expect(shortcutFor(key("ArrowLeft", { shiftKey: true }))).toEqual({
      type: "seek-by",
      seconds: -1,
    });
    expect(shortcutFor(key("ArrowRight", { shiftKey: true }))).toEqual({
      type: "seek-by",
      seconds: 1,
    });
    expect(shortcutFor(key("a", { ctrlKey: true }))).toBeNull();
    expect(shortcutFor(key("a", { metaKey: true }))).toBeNull();
    expect(shortcutFor(key("a", { altKey: true }))).toBeNull();
    expect(shortcutFor(key("x"))).toBeNull();
  });

  it("documente chaque action dans l'aide", () => {
    const help = SHORTCUT_HELP.map(([k]) => k).join(" ");
    for (const label of ["Espace", "← →", "↑ ↓", "A / B", "1 2 3", "M", "C", "N", "E", "F"]) {
      expect(help).toContain(label);
    }
  });
});
