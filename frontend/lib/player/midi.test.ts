import { describe, expect, it } from "vitest";

import { listInputs, parseMidiMessage } from "./midi";

describe("messages MIDI", () => {
  it("lit Note On / Note Off sur tous les canaux", () => {
    expect(parseMidiMessage([0x90, 60, 100])).toEqual({ type: "on", pitch: 60, velocity: 100 });
    expect(parseMidiMessage([0x93, 60, 100])).toEqual({ type: "on", pitch: 60, velocity: 100 });
    expect(parseMidiMessage([0x80, 60, 0])).toEqual({ type: "off", pitch: 60, velocity: 0 });
    expect(parseMidiMessage([0x90, 60, 0])).toEqual({ type: "off", pitch: 60, velocity: 0 });
  });

  it("ignore les autres messages", () => {
    expect(parseMidiMessage([0xb0, 64, 127])).toBeNull(); // pédale
    expect(parseMidiMessage([0xf8])).toBeNull(); // horloge
  });

  it("liste les entrées avec un nom de repli", () => {
    const inputs = new Map([
      ["a", { id: "a", name: "Clavier" }],
      ["b", { id: "b", name: null }],
    ]);
    const access = { inputs } as unknown as MIDIAccess;
    expect(listInputs(access)).toEqual([
      { id: "a", name: "Clavier" },
      { id: "b", name: "Entrée b" },
    ]);
  });
});

describe("accès MIDI", () => {
  it("refuse proprement sans Web MIDI", async () => {
    const { midiSupported, requestMidi } = await import("./midi");
    expect(midiSupported()).toBe(false);
    await expect(requestMidi()).rejects.toThrow("Chrome ou Edge");
  });

  it("écoute une entrée et se désabonne", async () => {
    const { listenInput } = await import("./midi");
    const handlers: ((e: { data: Uint8Array | null }) => void)[] = [];
    const input = {
      addEventListener: (_: string, h: (e: { data: Uint8Array | null }) => void) =>
        handlers.push(h),
      removeEventListener: (_: string, h: (e: { data: Uint8Array | null }) => void) =>
        handlers.splice(handlers.indexOf(h), 1),
    };
    const access = { inputs: new Map([["a", input]]) } as unknown as MIDIAccess;
    const received: unknown[] = [];
    const stop = listenInput(access, "a", (m) => received.push(m));
    handlers[0]({ data: new Uint8Array([0x90, 64, 80]) });
    handlers[0]({ data: null });
    expect(received).toEqual([{ type: "on", pitch: 64, velocity: 80 }]);
    stop();
    expect(handlers).toHaveLength(0);
    expect(listenInput(access, "zz", () => undefined)).toBeTypeOf("function");
  });
});
