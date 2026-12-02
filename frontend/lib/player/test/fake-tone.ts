/**
 * Faux Tone.js pour tester le moteur sans Web Audio : horloge pilotée à la main (`setNow`),
 * Transport linéaire (ticks = f(temps, BPM)) et journal de tout ce que le sampler reçoit.
 */

const LOOK_AHEAD = 0.1;
export const clock = { now: 0, latency: 0 };
export function setNow(seconds: number): void {
  clock.now = seconds;
}
export function reset(): void {
  clock.now = 0;
  clock.latency = 0;
  parts.length = 0;
  transport.reset();
}

class Node {
  targets: unknown[] = [];
  disposed = false;
  connect(target: unknown): this {
    this.targets.push(target);
    return this;
  }
  toDestination(): this {
    return this;
  }
  dispose(): void {
    this.disposed = true;
  }
}

export class Gain extends Node {
  gain = { value: 1, rampTo: (value: number) => void (this.gain.value = value) };
  constructor(value = 1) {
    super();
    this.gain.value = value;
  }
}

export type Attack = { note: string; time: number; velocity: number };
export class Sampler extends Node {
  attacks: Attack[] = [];
  releases: { note: string; time: number }[] = [];
  releaseAlls: (number | undefined)[] = [];
  constructor(public options: { urls: Record<string, unknown>; release: number }) {
    super();
  }
  triggerAttack(note: string, time: number, velocity: number): void {
    this.attacks.push({ note, time, velocity });
  }
  triggerRelease(note: string, time: number): void {
    this.releases.push({ note, time });
  }
  releaseAll(time?: number): void {
    this.releaseAlls.push(time);
  }
}

export class Synth extends Node {
  clicks: { note: string; time: number; velocity: number }[] = [];
  constructor(public options: unknown) {
    super();
  }
  triggerAttackRelease(note: string, _duration: number, time: number, velocity: number): void {
    this.clicks.push({ note, time, velocity });
  }
}

export class ToneAudioBuffer {
  duration = 100;
  sampleRate = 48000;
  constructor(public silenceSamples = 0) {}
  load(): Promise<this> {
    return Promise.resolve(this);
  }
  /** Signal factice : `silenceSamples` de silence puis un sinus plein. */
  toArray(): Float32Array {
    const out = new Float32Array(this.silenceSamples + 4800);
    for (let i = this.silenceSamples; i < out.length; i++) out[i] = Math.sin(i * 0.2);
    return out;
  }
  dispose(): void {}
}

/** Tous les échantillons factices ont 10 ms de silence avant l'attaque (480 à 48 kHz). */
export const FAKE_SAMPLE_DELAY_S = 0.01;
export class ToneAudioBuffers {
  names: string[];
  constructor(
    urls: Record<string, string>,
    onload?: () => void,
    public baseUrl?: string,
  ) {
    this.names = Object.keys(urls);
    queueMicrotask(() => onload?.());
  }
  get(name: string): ToneAudioBuffer {
    if (!this.names.includes(name)) throw new Error(`échantillon inconnu : ${name}`);
    return new ToneAudioBuffer(480);
  }
  dispose(): void {}
}

export class Player extends Node {
  started: { at: number; offset: number } | null = null;
  stopped: number | undefined | null = null;
  constructor(public buffer: unknown) {
    super();
  }
  start(at: number, offset: number): this {
    this.started = { at, offset };
    return this;
  }
  stop(at?: number): void {
    this.stopped = at;
  }
}

export class GrainPlayer extends Player {
  constructor(public grain: { url: unknown; playbackRate: number }) {
    super(grain.url);
  }
}

const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
export function Frequency(value: number, units: "midi"): { toNote: () => string } {
  if (units !== "midi") throw new Error("unités inattendues");
  return { toNote: () => `${NAMES[value % 12]}${Math.floor(value / 12) - 1}` };
}

export function now(): number {
  return clock.now + LOOK_AHEAD;
}
export function immediate(): number {
  return clock.now;
}
export function start(): Promise<void> {
  return Promise.resolve();
}
export function loaded(): Promise<void> {
  return Promise.resolve();
}
export function getContext(): {
  currentTime: number;
  lookAhead: number;
  rawContext: { currentTime: number; outputLatency: number };
} {
  return {
    get currentTime() {
      return clock.now;
    },
    lookAhead: LOOK_AHEAD,
    rawContext: {
      get currentTime() {
        return clock.now;
      },
      get outputLatency() {
        return clock.latency;
      },
    },
  };
}

export const parts: Part<{ time: string }>[] = [];

export class Part<T extends { time: string }> {
  started = false;
  disposed = false;
  constructor(
    public callback: (time: number, event: T) => void,
    public events: T[],
  ) {
    parts.push(this as unknown as Part<{ time: string }>);
  }
  start(): this {
    this.started = true;
    return this;
  }
  dispose(): void {
    this.disposed = true;
  }
  /** Déclenche les événements dont la position (ticks) est dans [from, to[, avec l'instant
   * audio que le Transport leur donne. */
  fire(fromTicks: number, toTicks: number): void {
    for (const event of this.events) {
      const ticks = parseInt(event.time, 10);
      if (ticks >= fromTicks && ticks < toTicks) this.callback(transport.timeAtTicks(ticks), event);
    }
  }
}

class Transport {
  PPQ = 192;
  loop = false;
  loopStart: string | number = 0;
  loopEnd: string | number = 0;
  state: "stopped" | "started" | "paused" = "stopped";
  listeners = new Map<string, (time: number) => void>();
  starts: number[] = [];
  pauses: number[] = [];
  private ticksAtStart = 0;
  private startedAt = 0;
  private pausedAt = Infinity;
  private bpmValue = 120;
  bpm = {
    get value(): number {
      return transport.bpmValue;
    },
    set value(bpm: number) {
      transport.ticksAtStart = transport.getTicksAtTime(now());
      transport.startedAt = now();
      transport.bpmValue = bpm;
    },
  };

  reset(): void {
    this.state = "stopped";
    this.ticksAtStart = 0;
    this.startedAt = 0;
    this.pausedAt = Infinity;
    this.bpmValue = 120;
    this.starts = [];
    this.pauses = [];
    this.loop = false;
  }
  on(name: string, fn: (time: number) => void): void {
    this.listeners.set(name, fn);
  }
  off(name: string): void {
    this.listeners.delete(name);
  }
  stop(): void {
    this.state = "stopped";
    this.ticksAtStart = 0;
  }
  cancel(): void {}
  start(at: number = now()): void {
    this.ticksAtStart = this.getTicksAtTime(now());
    this.startedAt = at;
    this.pausedAt = Infinity;
    this.state = "started";
    this.starts.push(at);
  }
  pause(at: number = now()): void {
    this.pausedAt = at;
    this.state = "paused";
    this.pauses.push(at);
  }
  private ticksPerSecond(): number {
    return (this.bpmValue / 60) * this.PPQ;
  }
  getTicksAtTime(time: number): number {
    if (this.state === "stopped") return this.ticksAtStart;
    const t = Math.min(time, this.pausedAt);
    return this.ticksAtStart + Math.max(0, t - this.startedAt) * this.ticksPerSecond();
  }
  timeAtTicks(ticks: number): number {
    return this.startedAt + (ticks - this.ticksAtStart) / this.ticksPerSecond();
  }
  get ticks(): number {
    return this.getTicksAtTime(now());
  }
  set ticks(value: number) {
    this.ticksAtStart = value;
    this.startedAt = now();
    if (this.state === "paused") this.pausedAt = now();
  }
}

export const transport = new Transport();
export function getTransport(): Transport {
  return transport;
}
