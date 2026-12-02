/**
 * Le moteur ne ment pas : chaque note programmée est celle du niveau (même hauteur, même
 * instant, même vélocité), l'horloge affichée suit l'horloge audio, et le décompte est un
 * pré-roll : les notes tombent pendant le décompte et touchent le clavier à la première note.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("tone", async () => await import("./test/fake-tone"));

import { PlayerEngine } from "./engine";
import { parseArrangement } from "./notes";
import * as fake from "./test/fake-tone";
import { PPQ } from "./timing";

const data = parseArrangement({
  level: "advanced",
  tempo: 120,
  beats: [0, 0.5, 1, 1.5, 2, 2.5, 3],
  key: "C",
  chords: [],
  pedals: [[1.0, 2.0]],
  notes: [
    [60, 0.0, 0.5, 100, "R"],
    [48, 0.0, 1.0, 64, "L"],
    [64, 1.0, 1.2, 80, "R"], // relâchée sous la pédale : sonne jusqu'à 2,0
    [67, 2.5, 3.0, 80, "R"],
  ],
});

type NoteEvent = { time: string; type: "on" | "off"; note: string; velocity: number; hand: string };

async function engineWith(): Promise<{
  engine: PlayerEngine;
  sampler: fake.Sampler;
  part: fake.Part<NoteEvent>;
}> {
  const engine = new PlayerEngine("/samples/");
  await engine.ready;
  engine.setArrangement(data);
  const sampler = (engine as unknown as { sampler: fake.Sampler }).sampler;
  const part = fake.parts.find((p) =>
    p.events.some((e) => "note" in e),
  ) as unknown as fake.Part<NoteEvent>;
  return { engine, sampler, part };
}

beforeEach(() => fake.reset());

describe("notes programmées", () => {
  it("programme chaque note du niveau à son instant, avec sa hauteur et sa vélocité", async () => {
    const { part } = await engineWith();
    const ons = part.events.filter((e) => e.type === "on");
    expect(ons.map((e) => [e.note, e.time, e.hand])).toEqual([
      ["C3", "0i", "L"],
      ["C4", "0i", "R"],
      ["E4", `${PPQ}i`, "R"],
      ["G4", `${2.5 * PPQ}i`, "R"],
    ]);
    expect(ons[1].velocity).toBeCloseTo(100 / 127);
  });

  it("prolonge la fin sonore sous la pédale, pas la fin affichée", async () => {
    const { part } = await engineWith();
    const offs = part.events.filter((e) => e.type === "off");
    expect(offs.find((e) => e.note === "E4")?.time).toBe(`${2 * PPQ}i`);
    expect(data.notes[2].end).toBe(1.2);
  });

  it("déclenche le sampler en avance du retard d'attaque de l'échantillon : l'attaque audible tombe à l'instant du Transport", async () => {
    const { engine, sampler, part } = await engineWith();
    await engine.play(0);
    const startAt = fake.transport.starts[0];
    part.fire(0, 3 * PPQ);
    const d = fake.FAKE_SAMPLE_DELAY_S;
    const attacks = sampler.attacks.map((a) => [a.note, +(a.time - startAt).toFixed(6)]);
    expect(attacks).toEqual([
      ["C3", -d],
      ["C4", -d],
      ["E4", +(1.0 - d).toFixed(6)],
      ["G4", +(2.5 - d).toFixed(6)],
    ]);
    expect(engine.attackDelay(60)).toBeCloseTo(d, 6);
  });

  it("ne joue pas la main coupée mais relâche toujours ses notes", async () => {
    const { engine, sampler, part } = await engineWith();
    engine.setMuted("L", true);
    await engine.play(0);
    part.fire(0, 3 * PPQ);
    expect(sampler.attacks.map((a) => a.note)).toEqual(["C4", "E4", "G4"]);
    expect(sampler.releases.map((r) => r.note)).toContain("C3");
  });
});

describe("horloge", () => {
  it("vaut 0 avant la lecture et avance avec l'horloge audio", async () => {
    const { engine } = await engineWith();
    expect(engine.songTime()).toBe(0);
    await engine.play(0);
    const startAt = fake.transport.starts[0];
    fake.setNow(startAt + 1.25);
    expect(engine.songTime()).toBeCloseTo(1.25, 6);
    expect(engine.playing).toBe(true);
  });

  it("anticipe d'une image pour que l'écran coïncide avec le son (displayLead)", async () => {
    const { engine } = await engineWith();
    await engine.play(0);
    fake.setNow(fake.transport.starts[0] + 1.0);
    expect(engine.songTime(1 / 60)).toBeCloseTo(1.0 + 1 / 60, 6);
    fake.setNow(fake.transport.starts[0] - 0.5); // aussi pendant le pré-roll
    expect(engine.songTime(0.1)).toBeCloseTo(-0.4, 6);
    engine.pause();
    expect(engine.songTime(0.1)).toBe(engine.songTime()); // à l'arrêt, rien à anticiper
  });

  it("retire la latence de sortie : l'image montre ce qui sort des haut-parleurs", async () => {
    const { engine } = await engineWith();
    fake.clock.latency = 0.03;
    await engine.play(0);
    fake.setNow(fake.transport.starts[0] + 1.0);
    expect(engine.songTime()).toBeCloseTo(0.97, 6);
  });

  it("suit la vitesse de lecture", async () => {
    const { engine } = await engineWith();
    engine.setSpeed(0.5);
    await engine.play(0);
    fake.setNow(fake.transport.starts[0] + 2.0);
    expect(engine.songTime()).toBeCloseTo(1.0, 6);
  });

  it("fait tomber les notes pendant le décompte (pré-roll) et les pose à l'instant du départ", async () => {
    const { engine, sampler } = await engineWith();
    await engine.play(4); // 4 temps à 120 BPM = 2 s de décompte
    const startAt = fake.transport.starts[0];
    const click = (engine as unknown as { click: fake.Synth }).click;
    expect(click.clicks).toHaveLength(4);
    expect(startAt - click.clicks[0].time).toBeCloseTo(2.0, 6);

    fake.setNow(startAt - 2.0);
    expect(engine.songTime()).toBeCloseTo(-2.0, 6);
    expect(engine.countInRemaining()).toBeCloseTo(2.0, 6);
    fake.setNow(startAt - 0.5);
    expect(engine.songTime()).toBeCloseTo(-0.5, 6);
    fake.setNow(startAt);
    expect(engine.songTime()).toBeCloseTo(0, 6);
    expect(engine.countInRemaining()).toBeNull();
    expect(sampler.attacks).toHaveLength(0); // rien ne sonne avant le départ
  });

  it("pré-roll à la vitesse choisie et depuis la position courante", async () => {
    const { engine } = await engineWith();
    engine.seek(2.0);
    engine.setSpeed(0.5);
    await engine.play(4);
    const startAt = fake.transport.starts[0];
    fake.setNow(startAt - 1.0);
    expect(engine.songTime()).toBeCloseTo(1.5, 6);
  });

  it("reste sur la position de pause, et un saut en pause est visible tout de suite", async () => {
    const { engine } = await engineWith();
    await engine.play(0);
    fake.setNow(fake.transport.starts[0] + 1.0);
    engine.pause();
    fake.setNow(fake.clock.now + 5);
    expect(engine.songTime()).toBeCloseTo(1.0 + 0.1, 2); // la pause prend effet après l'anticipation
    expect(engine.playing).toBe(false);
    engine.seek(2.25);
    expect(engine.songTime()).toBeCloseTo(2.25, 6);
  });

  it("borne le saut à la durée du morceau", async () => {
    const { engine } = await engineWith();
    engine.seek(99);
    expect(engine.songTime()).toBe(3.0);
    engine.seek(-5);
    expect(engine.songTime()).toBe(0);
  });
});

describe("mode attente", () => {
  it("s'arrête juste avant une attaque attendue et repart après l'arrêt", async () => {
    const { engine } = await engineWith();
    engine.setWaitSteps([1.0, 2.5], () => true);
    const waitPart = fake.parts.find((p) => p.events.some((e) => "index" in e))!;
    expect(waitPart.events.map((e) => e.time)).toEqual([`${PPQ - 1}i`, `${2.5 * PPQ - 1}i`]);
    await engine.play(0);
    const startAt = fake.transport.starts[0];
    waitPart.fire(0, PPQ);
    expect(engine.waiting).toBe(true);
    expect(engine.waitingIndex()).toBe(0);
    const pauseAt = fake.transport.pauses[0];
    expect(pauseAt).toBeCloseTo(startAt + 1.0 - 1 / PPQ, 6);

    fake.setNow(pauseAt + 2);
    expect(engine.songTime()).toBeCloseTo(1.0 - 1 / PPQ, 6); // bloqué au point d'arrêt
    engine.resume();
    expect(engine.waiting).toBe(false);
    expect(fake.transport.starts[1]).toBeGreaterThan(pauseAt);
    fake.setNow(fake.transport.starts[1] + 0.5);
    expect(engine.songTime()).toBeCloseTo(1.5 - 1 / PPQ, 6);
  });

  it("ne s'arrête pas si l'accord est déjà tenu", async () => {
    const { engine } = await engineWith();
    engine.setWaitSteps([1.0], () => false);
    await engine.play(0);
    fake.parts.find((p) => p.events.some((e) => "index" in e))!.fire(0, PPQ);
    expect(engine.waiting).toBe(false);
    expect(fake.transport.pauses).toHaveLength(0);
  });
});

describe("notes de l'utilisateur", () => {
  it("jouent sans anticipation, à l'instant même", async () => {
    const { engine, sampler } = await engineWith();
    fake.setNow(4);
    await engine.previewNote(69, 127);
    expect(sampler.attacks[0]).toEqual({ note: "A4", time: 4, velocity: 1 });
    engine.releasePreview(69);
    expect(sampler.releases[0].note).toBe("A4");
  });
});

describe("boucle et accompagnement", () => {
  it("programme la boucle A-B en ticks", async () => {
    const { engine } = await engineWith();
    engine.setLoop({ a: 0.5, b: 2.0 });
    expect(fake.transport.loop).toBe(true);
    expect(fake.transport.loopStart).toBe(`${0.5 * PPQ}i`);
    expect(fake.transport.loopEnd).toBe(`${2 * PPQ}i`);
    engine.setLoop(null);
    expect(fake.transport.loop).toBe(false);
  });

  it("relance l'accompagnement à la position courante, étiré hors vitesse 100 %", async () => {
    const { engine } = await engineWith();
    await engine.setAccompaniment({ original: "/a.wav" }, ["original"]);
    await engine.play(0);
    const nodes = (engine as unknown as { accNodes: fake.Player[] }).accNodes;
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toBeInstanceOf(fake.Player);
    expect(nodes[0].started).toEqual({ at: fake.transport.starts[0], offset: 0 });
    engine.setSpeed(0.75);
    const grain = (engine as unknown as { accNodes: fake.GrainPlayer[] }).accNodes[0];
    expect(grain).toBeInstanceOf(fake.GrainPlayer);
    expect(grain.grain.playbackRate).toBe(0.75);
  });
});
