"""Enchaînement des étapes du pipeline pour un morceau : chemins, caches et dépendances
entre étapes. Les routes l'appellent directement ; les tâches de fond (phase 5) aussi.
"""

import json
import shutil
from collections.abc import Callable
from pathlib import Path

from sqlmodel import Session

from app.config import Settings
from app.library import register_track, track_dir
from app.models import Track, TrackSource
from app.pipeline import midi_in
from app.pipeline import postprocess as pp
from app.pipeline import separate as sep
from app.pipeline import transcribe as tr
from app.pipeline.errors import PipelineError
from app.pipeline.ingest import WAV_NAME, IngestedAudio, check_duration
from app.pipeline.notes import StemTranscription
from app.system import torch_device
from app.telemetry import timed

ProgressFn = Callable[[float], None]
StepFn = Callable[[str, float], None]


def wav_path(settings: Settings, track: Track) -> Path:
    return track_dir(settings, track.id) / WAV_NAME


def midi_dir(settings: Settings, track: Track) -> Path:
    return track_dir(settings, track.id) / "midi"


def arrangement_dir(settings: Settings, track: Track) -> Path:
    return track_dir(settings, track.id) / "arrangement"


def separate(
    settings: Settings, track: Track, on_progress: ProgressFn | None = None
) -> sep.SeparationResult:
    with timed("separate", track_id=track.id, device=torch_device()) as info:
        result = sep.separate(
            wav_path(settings, track),
            sep.stems_dir(settings.stems_cache_dir, track.wav_sha256),
            torch_device(),
            on_progress=on_progress,
        )
        info["cached"] = result.cached
    return result


def transcribe(
    settings: Settings,
    track: Track,
    stems: list[str],
    params: tr.TranscribeParams,
    postprocess: pp.PostprocessParams | None = None,
    on_step: StepFn | None = None,
) -> tr.TranscriptionResult:
    """Sépare si besoin, transcrit, puis régénère les niveaux (avec `postprocess`, ou à défaut
    les derniers réglages utilisés). `on_step(étape, fraction)` suit l'avancement."""

    def progress(step: str) -> ProgressFn | None:
        return (lambda fraction: on_step(step, fraction)) if on_step else None

    separation = separate(settings, track, progress("separate"))
    with timed("transcribe", track_id=track.id, stems=stems) as info:
        result = tr.transcribe_stems(
            separation.stems,
            stems,
            params,
            settings.transcriptions_cache_dir / track.wav_sha256,
            midi_dir(settings, track),
            torch_device(),
            settings.models_dir,
            on_progress=progress("transcribe"),
        )
        info["cached_stems"] = result.cached
    if on_step:
        on_step("arrange", 0.0)
    if postprocess is None:
        previous = pp.read_manifest(arrangement_dir(settings, track))
        postprocess = pp.PostprocessParams(**previous["params"]) if previous else None
    arrange(settings, track, postprocess)
    return result


def load_transcriptions(settings: Settings, track: Track) -> list[StemTranscription]:
    manifest = tr.read_manifest(midi_dir(settings, track))
    if manifest is None:
        raise PipelineError("not_transcribed", "Lance d'abord la transcription.", 409)
    params = tr.TranscribeParams(**manifest["params"])
    cache = settings.transcriptions_cache_dir / track.wav_sha256

    def file_of(entry: dict) -> str:  # les anciens manifests n'ont pas le nom du fichier
        stem = entry["stem"]
        return (
            entry.get("file")
            or f"{tr.cache_key(stem, params.engine_for(stem), params.params_for(stem))}.json"
        )

    return [StemTranscription.load(cache / file_of(entry)) for entry in manifest["stems"]]


def arrange(
    settings: Settings, track: Track, params: pp.PostprocessParams | None = None
) -> dict[str, object]:
    """Post-traitement seul : relit les transcriptions, sans relancer de modèle."""
    params = params or pp.PostprocessParams()
    with timed("arrange", track_id=track.id):
        grid = pp.load_beats(
            wav_path(settings, track), settings.analysis_cache_dir / track.wav_sha256
        )
        arrangements = pp.arrange(load_transcriptions(settings, track), grid, params)
        return pp.write_arrangements(arrangements, params, arrangement_dir(settings, track))


# --- Fichier MIDI -----------------------------------------------------------------------------


def import_midi(
    settings: Settings,
    session: Session,
    source: Path,
    filename: str,
    work: Path,
    on_progress: ProgressFn | None = None,
) -> Track:
    """Fichier MIDI → morceau prêt pour le post-traitement : notes et grille lues du fichier,
    aperçu audio synthétique, fichier d'origine conservé tel quel."""
    imported = midi_in.read_midi(source)
    check_duration(imported.duration_s, settings.max_duration_s)
    if on_progress:
        on_progress(0.3)
    midi_in.render_preview(imported.transcription, work / WAV_NAME)
    if on_progress:
        on_progress(0.9)
    audio = IngestedAudio(
        title=Path(filename).stem or "Sans titre",
        artist=None,
        duration_s=imported.duration_s,
        original_filename=filename,
    )
    track, duplicate = register_track(session, settings, work, audio, TrackSource.MIDI)
    if duplicate:
        return track

    cache = settings.transcriptions_cache_dir / track.wav_sha256
    cache.mkdir(parents=True, exist_ok=True)
    notes_file = f"{tr.cache_key(midi_in.STEM, midi_in.ENGINE, {})}.json"
    imported.transcription.save(cache / notes_file)

    out = midi_dir(settings, track)
    out.mkdir(parents=True, exist_ok=True)
    original = track_dir(settings, track.id) / source.name  # déplacé avec le dossier de travail
    for name in (midi_in.STEM, tr.MERGED):
        shutil.copyfile(original, out / f"{name}.mid")
    manifest = {
        "params": tr.TranscribeParams().model_dump(),
        "elapsed_s": 0.0,
        "source": "midi",
        "stems": [
            {
                "stem": midi_in.STEM,
                "engine": midi_in.ENGINE,
                "notes": len(imported.transcription.notes),
                "pedals": len(imported.transcription.pedals),
                "cached": False,
                "file": notes_file,
            }
        ],
    }
    (out / tr.MANIFEST).write_text(json.dumps(manifest, indent=2), encoding="utf-8")

    analysis = settings.analysis_cache_dir / track.wav_sha256
    analysis.mkdir(parents=True, exist_ok=True)
    (analysis / pp.BEATS_FILE).write_text(json.dumps(imported.grid.to_dict()), encoding="utf-8")
    return track
