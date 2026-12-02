"""Import d'un fichier MIDI : les notes affichées sont exactement celles du fichier."""

import json
import time
import wave
from pathlib import Path

import mido
import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.pipeline import midi_in
from app.pipeline import postprocess as pp
from app.pipeline.errors import PipelineError
from app.pipeline.ingest import sniff_audio_format
from app.pipeline.notes import Note, StemTranscription
from app.pipeline.rhythm import regular_grid

TPB = 480


def _track(name: str, events: list[tuple[int, mido.Message | mido.MetaMessage]]) -> mido.MidiTrack:
    """events = (tick absolu, message) → piste en temps relatifs."""
    track = mido.MidiTrack([mido.MetaMessage("track_name", name=name)])
    last = 0
    for tick, msg in sorted(events, key=lambda e: e[0]):
        track.append(msg.copy(time=tick - last))
        last = tick
    track.append(mido.MetaMessage("end_of_track", time=0))
    return track


def note_events(
    notes: list[tuple[int, int, int]], channel: int = 0, velocity: int = 90
) -> list[tuple[int, mido.Message]]:
    """notes = (pitch, tick début, tick fin)."""
    out: list[tuple[int, mido.Message]] = []
    for pitch, start, end in notes:
        out.append((start, mido.Message("note_on", note=pitch, velocity=velocity, channel=channel)))
        out.append((end, mido.Message("note_off", note=pitch, velocity=0, channel=channel)))
    return out


def write_midi(path: Path, tracks: list[mido.MidiTrack]) -> Path:
    midi = mido.MidiFile(type=1, ticks_per_beat=TPB)
    midi.tracks.extend(tracks)
    midi.save(str(path))
    return path


@pytest.fixture
def simple_midi(tmp_path: Path) -> Path:
    """120 BPM puis 60 BPM à partir du temps 4 (tick 1920) ; pédale sur le premier temps."""
    meta = [
        (0, mido.MetaMessage("set_tempo", tempo=500_000)),
        (0, mido.MetaMessage("time_signature", numerator=4, denominator=4)),
        (1920, mido.MetaMessage("set_tempo", tempo=1_000_000)),
    ]
    notes = note_events([(60, 0, 480), (64, 960, 1440), (67, 2400, 2880)])
    pedal = [
        (0, mido.Message("control_change", control=64, value=127)),
        (960, mido.Message("control_change", control=64, value=0)),
    ]
    return write_midi(tmp_path / "simple.mid", [_track("Piano", meta + notes + pedal)])


@pytest.fixture
def two_hands_midi(tmp_path: Path) -> Path:
    right = _track("Right hand", note_events([(72, 0, 480), (76, 480, 960)]))
    left = _track("Left hand", note_events([(48, 0, 960), (43, 960, 1920)], channel=1))
    tempo = _track("Tempo", [(0, mido.MetaMessage("set_tempo", tempo=500_000))])
    return write_midi(tmp_path / "hands.mid", [tempo, right, left])


# --- Lecture du fichier ---------------------------------------------------------------------


def test_midi_header_is_recognized() -> None:
    assert sniff_audio_format(b"MThd\x00\x00\x00\x06\x00\x01\x00\x02\x01\xe0") == "mid"
    assert sniff_audio_format(b"RIFF\x00\x00\x00\x00WAVE") == "wav"


def test_notes_follow_the_tempo_map(simple_midi: Path) -> None:
    imported = midi_in.read_midi(simple_midi)
    notes = imported.transcription.notes
    assert [(n.pitch, n.start, n.end) for n in notes] == [
        (60, 0.0, 0.5),
        (64, 1.0, 1.5),
        (67, 3.0, 4.0),  # après le changement de tempo : une noire dure 1 s
    ]
    assert all(n.velocity == 90 and n.hand is None for n in notes)
    assert [(p.start, p.end) for p in imported.transcription.pedals] == [(0.0, 1.0)]
    assert imported.duration_s == pytest.approx(4.0)
    assert imported.title == "Piano"


def test_grid_has_one_beat_per_quarter_note(simple_midi: Path) -> None:
    grid = midi_in.read_midi(simple_midi).grid
    assert grid.tempo == pytest.approx(120)
    assert grid.beats[:7] == pytest.approx([0.0, 0.5, 1.0, 1.5, 2.0, 3.0, 4.0])
    assert grid.beats[-1] >= 4.0


def test_two_tracks_give_the_hands(two_hands_midi: Path) -> None:
    notes = midi_in.read_midi(two_hands_midi).transcription.notes
    assert {(n.pitch, n.hand) for n in notes} == {(72, "R"), (76, "R"), (48, "L"), (43, "L")}


def test_note_on_with_zero_velocity_ends_the_note(tmp_path: Path) -> None:
    events = [
        (0, mido.Message("note_on", note=60, velocity=100)),
        (240, mido.Message("note_on", note=60, velocity=0)),
        (240, mido.Message("note_on", note=60, velocity=50)),  # note répétée au même tick
        (480, mido.Message("note_off", note=60)),
        (600, mido.Message("note_off", note=99)),  # relâchement orphelin : ignoré
    ]
    path = write_midi(tmp_path / "repeat.mid", [_track("t", events)])
    notes = midi_in.read_midi(path).transcription.notes
    assert [(n.start, n.end, n.velocity) for n in notes] == [(0.0, 0.25, 100), (0.25, 0.5, 50)]


def test_midi_without_notes_is_refused(tmp_path: Path) -> None:
    path = write_midi(tmp_path / "empty.mid", [_track("t", [])])
    with pytest.raises(PipelineError) as exc:
        midi_in.read_midi(path)
    assert exc.value.code == "no_notes"


def test_corrupt_midi_is_refused(tmp_path: Path) -> None:
    path = tmp_path / "bad.mid"
    path.write_bytes(b"MThd" + b"\x00" * 20)
    with pytest.raises(PipelineError) as exc:
        midi_in.read_midi(path)
    assert exc.value.code == "invalid_midi"


def test_preview_render_matches_duration(tmp_path: Path) -> None:
    notes = [Note(60, 0.0, 0.5, 90), Note(67, 1.0, 2.0, 90)]
    out = midi_in.render_preview(
        StemTranscription("midi", "midi_file", {}, notes), tmp_path / "a.wav"
    )
    with wave.open(str(out)) as w:
        assert w.getnchannels() == 2 and w.getframerate() == 44100
        assert w.getnframes() / 44100 == pytest.approx(2.0 + midi_in.PREVIEW_TAIL_S, abs=0.01)


# --- Post-traitement : les mains du fichier sont conservées ---------------------------------


def test_arrange_keeps_hands_given_by_the_file() -> None:
    notes = [Note(72, 0.0, 0.5, 90, "L"), Note(48, 0.0, 0.5, 90, "R")]  # volontairement inversées
    transcription = StemTranscription("midi", "midi_file", {}, notes)
    levels = pp.arrange([transcription], regular_grid(120, 2), midi_in.MIDI_POSTPROCESS)
    assert {(n.pitch, n.hand) for n in levels["advanced"].notes} == {(72, "L"), (48, "R")}


def test_transcription_json_round_trips_hands(tmp_path: Path) -> None:
    notes = [Note(60, 0.0, 0.5, 90, "R"), Note(48, 0.0, 0.5, 90)]
    StemTranscription("midi", "midi_file", {}, notes).save(tmp_path / "t.json")
    loaded = StemTranscription.load(tmp_path / "t.json")
    assert [n.hand for n in loaded.notes] == ["R", None]


# --- Tâche complète par l'API ---------------------------------------------------------------


def _wait(client: TestClient, job_id: str, timeout: float = 30) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        job = client.get(f"/jobs/{job_id}").json()
        if job["status"] in {"done", "error", "cancelled"}:
            return job
        time.sleep(0.05)
    raise AssertionError(f"tâche {job_id} non terminée : {job}")


def _upload(client: TestClient, path: Path, options: dict | None = None) -> dict:
    with path.open("rb") as f:
        data = {"options": json.dumps(options)} if options else None
        res = client.post("/jobs/upload", files={"file": (path.name, f)}, data=data)
    assert res.status_code == 202, res.text
    return res.json()


def test_midi_upload_job_gives_a_playable_track(
    client: TestClient, settings: Settings, two_hands_midi: Path
) -> None:
    job = _wait(client, _upload(client, two_hands_midi)["id"])
    assert job["status"] == "done", job
    assert {"midi", "arrange"} <= set(job["timings"])
    track_id = job["track_id"]

    track = client.get(f"/tracks/{track_id}").json()
    assert track["source"] == "midi" and track["title"] == "hands"
    assert track["duration_s"] == pytest.approx(2.0, abs=0.01)
    assert client.get(track["audio_url"]).content[:4] == b"RIFF"

    arrangement = client.get(f"/tracks/{track_id}/arrangement").json()
    assert arrangement["available"] is True and arrangement["tempo"] == 120
    advanced = next(lvl for lvl in arrangement["levels"] if lvl["level"] == "advanced")
    notes = client.get(advanced["notes_url"]).json()["notes"]
    assert sorted((p, s, e, h) for p, s, e, _, h in notes) == [
        (43, 1.0, 2.0, "L"),
        (48, 0.0, 1.0, "L"),
        (72, 0.0, 0.5, "R"),
        (76, 0.5, 1.0, "R"),
    ]

    transcription = client.get(f"/tracks/{track_id}/transcription").json()
    assert transcription["available"] is True
    assert transcription["stems"][0]["engine"] == "midi_file"
    original = client.get(transcription["stems"][0]["midi_url"])
    assert original.content == two_hands_midi.read_bytes()  # le fichier de l'utilisateur, intact
    assert client.get(f"/tracks/{track_id}/stems").json()["available"] is False
    assert client.get("/library").json()[0]["stage"] == "arranged"
    assert list(settings.tmp_dir.iterdir()) == []


def test_midi_job_until_ingest_only_registers(client: TestClient, simple_midi: Path) -> None:
    job = _wait(client, _upload(client, simple_midi, {"until": "ingest"})["id"])
    assert job["status"] == "done", job
    assert client.get(f"/tracks/{job['track_id']}/arrangement").json()["available"] is False
    assert client.get("/library").json()[0]["stage"] == "transcribed"


def test_midi_without_notes_fails_the_job(client: TestClient, tmp_path: Path) -> None:
    path = write_midi(tmp_path / "empty.mid", [_track("t", [])])
    job = _wait(client, _upload(client, path)["id"])
    assert job["status"] == "error" and job["error_code"] == "no_notes"


def test_too_long_midi_fails_the_job(client: TestClient, tmp_path: Path) -> None:
    # Les réglages de test limitent à 1 min : une note à la 2e minute dépasse.
    path = write_midi(tmp_path / "long.mid", [_track("t", note_events([(60, 0, 480 * 2 * 130)]))])
    job = _wait(client, _upload(client, path)["id"])
    assert job["status"] == "error" and job["error_code"] == "too_long"


def test_same_midi_twice_is_deduplicated(client: TestClient, simple_midi: Path) -> None:
    first = _wait(client, _upload(client, simple_midi)["id"])
    second = _wait(client, _upload(client, simple_midi)["id"])
    assert first["track_id"] == second["track_id"]
    assert len(client.get("/tracks").json()) == 1
