"""Import d'un fichier MIDI : notes, pédale et grille des temps lues directement du fichier.

Aucun modèle n'intervient : ce que le lecteur affiche est exactement le contenu du fichier.
Un rendu audio synthétique (piano additif) sert d'aperçu et de clé de déduplication.
"""

import wave
from bisect import bisect_right
from dataclasses import dataclass
from pathlib import Path

import mido
import numpy as np

from app.pipeline.errors import PipelineError
from app.pipeline.notes import Hand, Note, Pedal, StemTranscription
from app.pipeline.postprocess import PostprocessParams
from app.pipeline.rhythm import BeatGrid

STEM = "midi"
ENGINE = "midi_file"
SUSTAIN_CC = 64
DEFAULT_TEMPO_US = 500_000  # 120 BPM, valeur par défaut du format MIDI
PREVIEW_SR = 44100
PREVIEW_TAIL_S = 1.0

# Un fichier MIDI est déjà « propre » : ni quantification ni filtrage des notes courtes.
MIDI_POSTPROCESS = PostprocessParams(
    quantize="none", min_note_ms=10, min_velocity=1, merge_window_ms=0
)


@dataclass(frozen=True)
class MidiImport:
    transcription: StemTranscription  # notes en secondes ; mains si le fichier a deux voix
    grid: BeatGrid  # un temps par noire, d'après la carte de tempo
    duration_s: float
    title: str | None  # nom de la première piste nommée


class _TickClock:
    """Ticks → secondes en suivant tous les changements de tempo du fichier."""

    def __init__(self, ticks_per_beat: int, tempo_map: list[tuple[int, int]]) -> None:
        self.tpb = ticks_per_beat
        self.ticks = [t for t, _ in tempo_map]
        self.tempos = [tempo for _, tempo in tempo_map]
        self.starts = [0.0]
        for i in range(1, len(tempo_map)):
            delta = mido.tick2second(
                self.ticks[i] - self.ticks[i - 1], self.tpb, self.tempos[i - 1]
            )
            self.starts.append(self.starts[-1] + delta)

    def seconds(self, tick: int) -> float:
        i = bisect_right(self.ticks, tick) - 1
        return round(
            self.starts[i] + mido.tick2second(tick - self.ticks[i], self.tpb, self.tempos[i]), 6
        )


def _tempo_map(tracks: list[mido.MidiTrack]) -> list[tuple[int, int]]:
    changes: dict[int, int] = {}
    for track in tracks:
        tick = 0
        for msg in track:
            tick += msg.time
            if msg.type == "set_tempo":
                changes[tick] = msg.tempo
    changes.setdefault(0, DEFAULT_TEMPO_US)
    return sorted(changes.items())


@dataclass
class _Voice:
    notes: list[Note]

    def mean_pitch(self) -> float:
        return sum(n.pitch for n in self.notes) / len(self.notes)


def _read_track(
    track: mido.MidiTrack, clock: _TickClock
) -> tuple[dict[int, list[Note]], list[Pedal], int]:
    """Notes par canal, pédales et dernier tick d'une piste."""
    tick = 0
    open_notes: dict[tuple[int, int], list[tuple[int, int]]] = {}
    pedal_down: dict[int, int] = {}
    notes: dict[int, list[Note]] = {}
    pedals: list[Pedal] = []

    def close_note(channel: int, pitch: int, end_tick: int) -> None:
        pending = open_notes.get((channel, pitch))
        if not pending:
            return
        start_tick, velocity = pending.pop(0)
        if end_tick > start_tick:
            note = Note(pitch, clock.seconds(start_tick), clock.seconds(end_tick), velocity)
            notes.setdefault(channel, []).append(note)

    for msg in track:
        tick += msg.time
        if msg.type == "note_on" and msg.velocity > 0:
            open_notes.setdefault((msg.channel, msg.note), []).append((tick, msg.velocity))
        elif msg.type in {"note_off", "note_on"}:
            close_note(msg.channel, msg.note, tick)
        elif msg.type == "control_change" and msg.control == SUSTAIN_CC:
            if msg.value >= 64:
                pedal_down.setdefault(msg.channel, tick)
            elif (start := pedal_down.pop(msg.channel, None)) is not None and tick > start:
                pedals.append(Pedal(clock.seconds(start), clock.seconds(tick)))
    for (channel, pitch), pending in list(open_notes.items()):
        for _ in pending:  # notes jamais relâchées : coupées à la fin de la piste
            close_note(channel, pitch, tick)
    for start in pedal_down.values():
        if tick > start:
            pedals.append(Pedal(clock.seconds(start), clock.seconds(tick)))
    return notes, pedals, tick


def _assign_hands(voices: list[_Voice]) -> list[Note]:
    """Deux voix (deux pistes ou deux canaux) = deux mains, l'aiguë à droite. Sinon, les mains
    seront réparties par le post-traitement."""
    if len(voices) == 2:
        right, left = sorted(voices, key=lambda v: -v.mean_pitch())
        hands: list[tuple[_Voice, Hand]] = [(right, "R"), (left, "L")]
        return [
            Note(n.pitch, n.start, n.end, n.velocity, hand) for v, hand in hands for n in v.notes
        ]
    return [n for v in voices for n in v.notes]


def read_midi(path: Path) -> MidiImport:
    try:
        midi = mido.MidiFile(str(path), clip=True)
    except Exception as exc:
        raise PipelineError("invalid_midi", "Fichier MIDI illisible ou corrompu.", 415) from exc
    ticks_per_beat = midi.ticks_per_beat or 480
    tempo_map = _tempo_map(midi.tracks)
    clock = _TickClock(ticks_per_beat, tempo_map)

    voices: list[_Voice] = []
    pedals: list[Pedal] = []
    last_tick = 0
    title: str | None = None
    for track in midi.tracks:
        by_channel, track_pedals, end_tick = _read_track(track, clock)
        voices += [_Voice(notes) for _, notes in sorted(by_channel.items())]
        pedals += track_pedals
        last_tick = max(last_tick, end_tick)
        if title is None:
            title = next((m.name for m in track if m.type == "track_name" and m.name), None)
    if not voices:
        raise PipelineError("no_notes", "Ce fichier MIDI ne contient aucune note.", 415)

    notes = sorted(_assign_hands(voices), key=lambda n: (n.start, n.pitch))
    duration = max(n.end for n in notes)
    beat_count = int(last_tick // ticks_per_beat) + 2
    grid = BeatGrid(
        60e6 / tempo_map[0][1], [clock.seconds(k * ticks_per_beat) for k in range(beat_count)]
    )
    transcription = StemTranscription(
        STEM, ENGINE, {}, notes, sorted(pedals, key=lambda p: p.start)
    )
    return MidiImport(transcription, grid, round(duration, 4), title)


# --- Aperçu sonore --------------------------------------------------------------------------


def _tone(pitch: int, duration: float, velocity: int, sr: int) -> np.ndarray:
    """Piano additif : partiels légèrement inharmoniques, aigus amortis plus vite."""
    t = np.arange(int(sr * (duration + 0.6))) / sr
    f0 = 440.0 * 2 ** ((pitch - 69) / 12)
    sig = np.zeros_like(t)
    for k in range(1, 12):
        fk = k * f0 * np.sqrt(1 + 4e-4 * k * k)
        if fk > sr / 2.2:
            break
        sig += np.sin(2 * np.pi * fk * t) / k**1.1 * np.exp(-(1.2 + 0.6 * k) * t)
    release = np.clip((duration + 0.05 - t) / 0.3, 0, 1)  # étouffoir en fin de note
    return sig * release * (0.3 + 0.7 * velocity / 127)


def render_preview(transcription: StemTranscription, dest: Path, sr: int = PREVIEW_SR) -> Path:
    """WAV stéréo 16 bits 44,1 kHz : aperçu du MIDI, déterministe (sert aussi de hash)."""
    end = max(n.end for n in transcription.notes) + PREVIEW_TAIL_S
    out = np.zeros(round(end * sr))
    for n in transcription.notes:
        tone = _tone(n.pitch, n.end - n.start, n.velocity, sr)
        i = int(n.start * sr)
        tone = tone[: max(0, out.size - i)]
        out[i : i + tone.size] += tone
    peak = float(np.abs(out).max()) or 1.0
    pcm = (np.clip(out / peak * 0.8, -1, 1) * 32767).astype("<i2")
    stereo = np.repeat(pcm, 2)
    with wave.open(str(dest), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(stereo.tobytes())
    return dest
