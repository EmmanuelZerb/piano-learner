/**
 * Moteur audio du lecteur, entièrement piloté par l'horloge audio (Tone.Transport).
 *
 * Le temps du morceau est exprimé en ticks du Transport : à 60 BPM, un temps = une seconde,
 * donc `ticks / PPQ` = secondes dans l'audio d'origine. Changer la vitesse revient à changer
 * le BPM : les notes déjà programmées gardent leur place, sans reprogrammation ni dérive.
 * L'affichage lit la même horloge (`songTime()`), d'où l'absence de décalage image/son.
 */
import * as Tone from "tone";

import { sustainedEnds, type ArrangementData, type Hand } from "@/lib/player/notes";
import { attackDelays, nearestSample } from "@/lib/player/onset";
import { SALAMANDER_URLS } from "@/lib/player/samples.mjs";
import {
  beatPeriod,
  countInPosition,
  PPQ,
  secondsToTicks,
  tickTime,
  transportBpm,
  waitPointTime,
} from "@/lib/player/timing";

const START_DELAY_S = 0.05;

type NoteEvent = {
  time: string;
  type: "on" | "off";
  note: string;
  pitch: number;
  velocity: number;
  hand: Hand;
};
type AccompanimentNode = Tone.Player | Tone.GrainPlayer;

export class PlayerEngine {
  readonly ready: Promise<void>;
  private readonly transport = Tone.getTransport();
  private readonly pianoGain = new Tone.Gain(0.9).toDestination();
  private readonly accGain = new Tone.Gain(0.7).toDestination();
  // Créé une fois les échantillons chargés et analysés (retard d'attaque de chacun).
  private sampler: Tone.Sampler | null = null;
  private readonly buffers: Tone.ToneAudioBuffers;
  private delays = new Map<number, number>();
  private delayPitches: number[] = [];
  private readonly click = new Tone.Synth({
    oscillator: { type: "square" },
    envelope: { attack: 0.001, decay: 0.04, sustain: 0, release: 0.01 },
    volume: -14,
  }).toDestination();
  private part: Tone.Part<NoteEvent> | null = null;
  private metronomePart: Tone.Part<{ time: string; accent: boolean }> | null = null;
  private data: ArrangementData | null = null;
  private muted: Record<Hand, boolean> = { L: false, R: false };
  private metronome = false;
  private speed = 1;
  private loopStart = 0;
  private countInEnd: number | null = null;
  private waitPart: Tone.Part<{ time: string; index: number }> | null = null;
  private wait: { index: number; at: number } | null = null;
  private resumedFrom: number | null = null;
  // Intervalle (temps audio) pendant lequel le Transport avance réellement, et position du
  // morceau à `runFrom` (pour le pré-roll qui précède le départ).
  private runFrom: number | null = null;
  private runUntil: number | null = null;
  private startPosition = 0;
  private accBuffers = new Map<string, Tone.ToneAudioBuffer>();
  private accEnabled: string[] = [];
  private accNodes: AccompanimentNode[] = [];

  constructor(samplesBaseUrl: string) {
    this.transport.stop();
    this.transport.cancel();
    this.transport.PPQ = PPQ;
    this.transport.bpm.value = transportBpm(1);
    this.transport.loop = false;
    this.buffers = new Tone.ToneAudioBuffers(SALAMANDER_URLS, undefined, samplesBaseUrl);
    this.transport.on("loop", this.onLoop);
    this.ready = Tone.loaded().then(() => this.buildSampler());
  }

  private buildSampler(): void {
    const names = Object.keys(SALAMANDER_URLS);
    const loaded = Object.fromEntries(names.map((name) => [name, this.buffers.get(name)]));
    const first = loaded[names[0]];
    this.delays = attackDelays(
      Object.fromEntries(names.map((name) => [name, loaded[name].toArray(0) as Float32Array])),
      first.sampleRate,
    );
    this.delayPitches = [...this.delays.keys()];
    this.sampler = new Tone.Sampler({ urls: loaded, release: 1 }).connect(this.pianoGain);
  }

  /** Retard d'attaque (s) de l'échantillon qui servira pour cette hauteur. */
  attackDelay(pitch: number): number {
    if (this.delayPitches.length === 0) return 0;
    return this.delays.get(nearestSample(this.delayPitches, pitch)) ?? 0;
  }

  // --- Horloge ------------------------------------------------------------------------------

  get playing(): boolean {
    return this.transport.state === "started";
  }

  /** Instant audio actuellement entendu : horloge audio moins la latence de sortie. */
  audioTime(): number {
    const raw = Tone.getContext().rawContext as AudioContext;
    return raw.currentTime - (raw.outputLatency || 0);
  }

  /** Position (s) dans le morceau à l'instant entendu. Avant le départ programmé (décompte),
   * la position recule d'autant : les notes tombent et atteignent le clavier pile au départ.
   * `displayLead` : l'image dessinée maintenant n'est affichée qu'à la prochaine image de
   * l'écran ; on dessine donc la position qui sera entendue à ce moment-là. */
  songTime(displayLead = 0): number {
    const heard = this.audioTime() + displayLead;
    if (this.runFrom !== null && heard < this.runFrom)
      return countInPosition(this.startPosition, this.runFrom, heard, this.speed);
    const running =
      this.runFrom !== null &&
      heard >= this.runFrom &&
      (this.runUntil === null || heard < this.runUntil);
    // À l'arrêt, on lit la position courante du Transport (à « maintenant ») : un saut fait
    // en pause est ainsi visible tout de suite, sans attendre l'anticipation de Tone.
    return (running ? this.transport.getTicksAtTime(heard) : this.transport.ticks) / PPQ;
  }

  /** Secondes restantes avant la fin du décompte (null hors décompte). */
  countInRemaining(): number | null {
    if (this.countInEnd === null) return null;
    const left = this.countInEnd - this.audioTime();
    if (left <= 0) this.countInEnd = null;
    return left > 0 ? left : null;
  }

  beatPeriod(): number {
    return beatPeriod(this.data?.tempo ?? 120, this.speed);
  }

  /** Instant audio (horloge du contexte) du départ programmé, null à l'arrêt. Sert aux
   * mesures de synchronisation : chaque note sonne à `transportStart + start / vitesse`. */
  transportStart(): number | null {
    return this.runFrom;
  }

  get arrangement(): ArrangementData | null {
    return this.data;
  }

  get playbackSpeed(): number {
    return this.speed;
  }

  // --- Contenu ------------------------------------------------------------------------------

  setArrangement(data: ArrangementData): void {
    this.data = data;
    this.part?.dispose();
    this.metronomePart?.dispose();
    this.sampler?.releaseAll();

    const ends = sustainedEnds(data.notes, data.pedals);
    const events: NoteEvent[] = [];
    data.notes.forEach((n, i) => {
      const note = Tone.Frequency(n.pitch, "midi").toNote();
      const base = { note, pitch: n.pitch, velocity: n.velocity / 127, hand: n.hand };
      events.push({ ...base, time: tickTime(n.start), type: "on" });
      events.push({ ...base, time: tickTime(ends[i]), type: "off" });
    });
    this.part = new Tone.Part<NoteEvent>((time, ev) => {
      if (ev.type === "off") this.sampler?.triggerRelease(ev.note, time);
      else if (!this.muted[ev.hand])
        // L'échantillon part un peu avant pour que son attaque audible tombe sur `time`.
        this.sampler?.triggerAttack(ev.note, time - this.attackDelay(ev.pitch), ev.velocity);
    }, events).start(0);

    const beats = data.beats.map((b, i) => ({ time: tickTime(b), accent: i % 4 === 0 }));
    this.metronomePart = new Tone.Part<{ time: string; accent: boolean }>((time, beat) => {
      if (this.metronome) this.tick(time, beat.accent);
    }, beats).start(0);
  }

  // --- Transport ------------------------------------------------------------------------------

  async play(countInBeats = 0): Promise<void> {
    await Tone.start();
    let startAt = Tone.now() + START_DELAY_S;
    if (countInBeats > 0) {
      const period = this.beatPeriod();
      for (let k = 0; k < countInBeats; k++) this.tick(startAt + k * period, k === 0);
      startAt += countInBeats * period;
      this.countInEnd = startAt;
    }
    this.startPosition = this.transport.ticks / PPQ;
    this.transport.start(startAt);
    this.runFrom = startAt;
    this.runUntil = null;
    this.restartAccompaniment(startAt, this.startPosition);
  }

  pause(): void {
    this.transport.pause();
    this.runFrom = null;
    this.countInEnd = null;
    this.wait = null;
    this.sampler?.releaseAll();
    this.stopAccompaniment();
  }

  seek(seconds: number): void {
    const target = Math.max(0, Math.min(seconds, this.data?.duration ?? seconds));
    this.wait = null;
    this.transport.ticks = secondsToTicks(target);
    this.sampler?.releaseAll();
    if (this.playing) this.restartAccompaniment(Tone.now(), target);
  }

  setSpeed(speed: number): void {
    const position = this.songTime();
    this.speed = speed;
    this.transport.bpm.value = transportBpm(speed);
    if (this.playing) this.restartAccompaniment(Tone.now(), position);
  }

  setLoop(loop: { a: number; b: number } | null): void {
    if (loop === null) {
      this.transport.loop = false;
      return;
    }
    this.loopStart = loop.a;
    this.transport.loopStart = tickTime(loop.a);
    this.transport.loopEnd = tickTime(loop.b);
    this.transport.loop = true;
  }

  private onLoop = (time: number): void => {
    this.sampler?.releaseAll(time);
    this.restartAccompaniment(time, this.loopStart);
  };

  // --- Mode attente (entraînement) ------------------------------------------------------------

  /** Un point d'arrêt juste avant chaque étape. `shouldWait(i)` est appelé un peu en avance
   * (anticipation du Transport) : il renvoie false si l'accord est déjà tenu. */
  setWaitSteps(times: number[] | null, shouldWait: (index: number) => boolean): void {
    this.waitPart?.dispose();
    this.waitPart = null;
    this.wait = null;
    if (!times) return;
    const events = times.map((t, index) => ({
      time: waitPointTime(t),
      index,
    }));
    this.waitPart = new Tone.Part<{ time: string; index: number }>((time, ev) => {
      if (ev.index === this.resumedFrom) {
        this.resumedFrom = null; // le point où l'on vient de repartir ne bloque pas à nouveau
        return;
      }
      if (!shouldWait(ev.index)) return;
      this.transport.pause(time);
      this.runUntil = time;
      this.stopAccompaniment(time);
      this.wait = { index: ev.index, at: time };
    }, events).start(0);
  }

  /** Étape attendue (arrêt atteint ou imminent), null hors attente. */
  waitingIndex(): number | null {
    return this.wait?.index ?? null;
  }

  /** Reprend après une attente. Jamais avant l'instant d'arrêt déjà programmé, sinon la
   * reprise passerait avant la pause et la lecture resterait bloquée. */
  resume(): void {
    if (!this.wait) return;
    const at = Math.max(Tone.now() + 0.02, this.wait.at + 0.005);
    const position = this.transport.getTicksAtTime(this.wait.at) / PPQ;
    this.resumedFrom = this.wait.index;
    this.wait = null;
    this.startPosition = position;
    this.transport.start(at);
    this.runFrom = at;
    this.runUntil = null;
    this.restartAccompaniment(at, position);
  }

  get waiting(): boolean {
    return this.wait !== null;
  }

  // --- Notes jouées par l'utilisateur ---------------------------------------------------------

  /** Note jouée par l'utilisateur : tout de suite, sans l'anticipation du Transport. */
  async previewNote(pitch: number, velocity: number): Promise<void> {
    await Tone.start();
    const note = Tone.Frequency(pitch, "midi").toNote();
    this.sampler?.triggerAttack(note, Tone.immediate(), velocity / 127);
  }

  releasePreview(pitch: number): void {
    this.sampler?.triggerRelease(Tone.Frequency(pitch, "midi").toNote(), Tone.immediate());
  }

  // --- Réglages -------------------------------------------------------------------------------

  setMuted(hand: Hand, muted: boolean): void {
    this.muted[hand] = muted;
  }

  setMetronome(on: boolean): void {
    this.metronome = on;
  }

  setVolumes(piano: number, accompaniment: number): void {
    this.pianoGain.gain.rampTo(piano, 0.05);
    this.accGain.gain.rampTo(accompaniment, 0.05);
  }

  private tick(time: number, accent: boolean): void {
    this.click.triggerAttackRelease(accent ? "C6" : "G5", 0.03, time, accent ? 0.9 : 0.5);
  }

  // --- Accompagnement (stems d'origine) ---------------------------------------------------------

  /** Charge (une fois) et active les pistes d'accompagnement. `sources` : nom → URL. */
  async setAccompaniment(sources: Record<string, string>, enabled: string[]): Promise<void> {
    await Promise.all(
      enabled
        .filter((name) => !this.accBuffers.has(name))
        .map(async (name) => {
          this.accBuffers.set(name, await new Tone.ToneAudioBuffer().load(sources[name]));
        }),
    );
    this.accEnabled = enabled;
    if (this.playing) this.restartAccompaniment(Tone.now(), this.songTime());
    else this.stopAccompaniment();
  }

  /** À vitesse normale : lecture directe (qualité d'origine). Sinon : lecture granulaire, qui
   * change la vitesse sans changer la hauteur (au prix de quelques artefacts). */
  private restartAccompaniment(at: number, position: number): void {
    this.stopAccompaniment(at);
    for (const name of this.accEnabled) {
      const buffer = this.accBuffers.get(name);
      if (!buffer || position >= buffer.duration) continue;
      const node: AccompanimentNode =
        this.speed === 1
          ? new Tone.Player(buffer)
          : new Tone.GrainPlayer({
              url: buffer,
              playbackRate: this.speed,
              grainSize: 0.1,
              overlap: 0.05,
            });
      node.connect(this.accGain).start(at, position);
      this.accNodes.push(node);
    }
  }

  private stopAccompaniment(at?: number): void {
    for (const node of this.accNodes) {
      node.stop(at);
      const dispose = () => node.dispose();
      setTimeout(dispose, Math.max(0, ((at ?? Tone.now()) - Tone.now()) * 1000) + 200);
    }
    this.accNodes = [];
  }

  dispose(): void {
    this.transport.off("loop", this.onLoop);
    this.transport.stop();
    this.transport.cancel();
    this.transport.loop = false;
    this.stopAccompaniment();
    this.part?.dispose();
    this.metronomePart?.dispose();
    this.waitPart?.dispose();
    for (const node of [this.sampler, this.click, this.pianoGain, this.accGain]) node?.dispose();
    this.buffers.dispose();
    this.accBuffers.forEach((b) => b.dispose());
  }
}
