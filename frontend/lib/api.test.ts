import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  addEdits,
  API_BASE,
  ApiError,
  cancelJob,
  createTrackJob,
  createUploadJob,
  createYoutubeJob,
  deleteTrack,
  describeDevice,
  errorMessage,
  fetchHealth,
  getArrangement,
  getLibrary,
  getPracticeHistory,
  getTrack,
  jobEventsUrl,
  listJobs,
  mediaUrl,
  recordPractice,
  removeEdits,
  updateTranscribeStems,
} from "./api";

type Call = { url: string; init?: RequestInit };
const calls: Call[] = [];
let response: { status: number; body: unknown } = { status: 200, body: {} };

beforeEach(() => {
  calls.length = 0;
  response = { status: 200, body: {} };
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve({
      ok: response.status < 400,
      status: response.status,
      json: () =>
        response.body === "not json"
          ? Promise.reject(new Error("bad json"))
          : Promise.resolve(response.body),
    });
  });
});
afterEach(() => vi.unstubAllGlobals());

const lastCall = () => calls[calls.length - 1];
const lastBody = () => JSON.parse(String(lastCall().init?.body));

describe("messages d'erreur", () => {
  it("lit le détail FastAPI, en chaîne ou en liste de validation", () => {
    expect(errorMessage({ detail: "Vidéo privée." }, 422)).toBe("Vidéo privée.");
    expect(errorMessage({ detail: [{ msg: "Champ requis" }] }, 422)).toBe("Champ requis");
    expect(errorMessage(null, 500)).toBe("Erreur HTTP 500");
    expect(errorMessage({ detail: 42 }, 418)).toBe("Erreur HTTP 418");
  });

  it("construit les URLs des médias à partir de l'API", () => {
    expect(mediaUrl("/tracks/x/audio")).toBe(`${API_BASE}/tracks/x/audio`);
    expect(jobEventsUrl("j1")).toBe(`${API_BASE}/jobs/j1/events`);
  });
});

describe("requêtes", () => {
  it("renvoie le JSON d'une réponse réussie sans cache", async () => {
    response = { status: 200, body: { id: "t1", title: "Morceau" } };
    const track = await getTrack("t1");
    expect(track.title).toBe("Morceau");
    expect(lastCall().url).toBe(`${API_BASE}/tracks/t1`);
    expect(lastCall().init?.cache).toBe("no-store");
  });

  it("lève une ApiError avec le code du pipeline", async () => {
    response = { status: 415, body: { code: "unsupported_format", detail: "Format non reconnu." } };
    const err = await getLibrary().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).message).toBe("Format non reconnu.");
    expect((err as ApiError).status).toBe(415);
    expect((err as ApiError).code).toBe("unsupported_format");
  });

  it("tolère une réponse d'erreur sans JSON", async () => {
    response = { status: 502, body: "not json" };
    const err = await fetchHealth().catch((e: unknown) => e);
    expect((err as ApiError).message).toBe("Erreur HTTP 502");
    expect((err as ApiError).code).toBeNull();
  });

  it("envoie les tâches YouTube, fichier et morceau avec leurs options", async () => {
    response = { status: 202, body: { id: "j" } };
    await createYoutubeJob("https://youtu.be/abc", { until: "ingest" });
    expect(lastCall().url).toBe(`${API_BASE}/jobs/youtube`);
    expect(lastBody()).toEqual({ url: "https://youtu.be/abc", options: { until: "ingest" } });

    const file = new File([new Uint8Array([77, 84, 104, 100])], "a.mid");
    await createUploadJob(file, { until: "transcribe" });
    const form = lastCall().init?.body as FormData;
    expect(form.get("file")).toBeInstanceOf(File);
    expect(JSON.parse(String(form.get("options")))).toEqual({ until: "transcribe" });

    await createTrackJob("t1", { until: "separate" });
    expect(lastCall().url).toBe(`${API_BASE}/tracks/t1/jobs`);
    expect(lastCall().init?.method).toBe("POST");
  });

  it("filtre la liste des tâches", async () => {
    response = { status: 200, body: [] };
    await listJobs({ trackId: "t1", active: true });
    expect(lastCall().url).toBe(`${API_BASE}/jobs?track_id=t1&active=true`);
    await listJobs();
    expect(lastCall().url).toBe(`${API_BASE}/jobs?`);
    await cancelJob("j1");
    expect(lastCall().url).toBe(`${API_BASE}/jobs/j1/cancel`);
  });

  it("supprime un morceau et remonte le refus", async () => {
    response = { status: 204, body: null };
    await expect(deleteTrack("t1")).resolves.toBeUndefined();
    expect(lastCall().init?.method).toBe("DELETE");
    response = { status: 409, body: { detail: "Un traitement est en cours." } };
    await expect(deleteTrack("t1")).rejects.toThrow("Un traitement est en cours.");
  });

  it("couvre les autres routes typées", async () => {
    response = { status: 200, body: { available: false, levels: [] } };
    await getArrangement("t1");
    expect(lastCall().url).toBe(`${API_BASE}/tracks/t1/arrangement`);
    await updateTranscribeStems("t1", ["piano"]);
    expect(lastCall().init?.method).toBe("PATCH");
    expect(lastBody()).toEqual({ transcribe_stems: ["piano"] });
    await recordPractice("t1", {
      level: "beginner",
      mode: "wait",
      hands: "R",
      speed: 1,
      hits: 1,
      wrongs: 0,
      misses: 0,
      duration_s: 10,
    });
    expect(lastCall().url).toBe(`${API_BASE}/tracks/t1/practice`);
    await getPracticeHistory("t1");
    expect(lastCall().init?.method).toBeUndefined();
    await addEdits("t1", "advanced", [{ op: "delete", pitch: 60, start: 1 }]);
    expect(lastCall().url).toBe(`${API_BASE}/tracks/t1/arrangement/advanced/edits`);
    await removeEdits("t1", "advanced", true);
    expect(lastCall().url).toBe(`${API_BASE}/tracks/t1/arrangement/advanced/edits?last=true`);
    expect(lastCall().init?.method).toBe("DELETE");
  });
});

describe("description du calcul", () => {
  it("décrit le périphérique de calcul", () => {
    const base = { torch_installed: true, torch_version: "2.8", name: null, vram_gb: null };
    expect(describeDevice({ ...base, torch_installed: false, device: "cpu" })).toContain(
      "torch non installé",
    );
    expect(describeDevice({ ...base, device: "cpu" })).toBe("CPU (aucun GPU détecté)");
    expect(describeDevice({ ...base, device: "cuda", name: "RTX", vram_gb: 8 })).toBe(
      "CUDA · RTX · 8 Go",
    );
    expect(describeDevice({ ...base, device: "mps" })).toBe("MPS · ?");
  });
});
