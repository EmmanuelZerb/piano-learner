import { describe, expect, it } from "vitest";

import { usePlayerStore } from "./store";

describe("état du lecteur", () => {
  it("démarre au niveau intermédiaire, décompte activé, sans entraînement", () => {
    const s = usePlayerStore.getState();
    expect(s.level).toBe("intermediate");
    expect(s.countIn).toBe(true);
    expect(s.practiceMode).toBe("off");
    expect(s.speed).toBe(1);
    expect(s.score).toEqual({ hits: 0, wrongs: 0, misses: 0 });
  });

  it("applique un correctif partiel", () => {
    usePlayerStore.getState().set({ level: "advanced", showNames: true });
    const s = usePlayerStore.getState();
    expect(s.level).toBe("advanced");
    expect(s.showNames).toBe(true);
    expect(s.countIn).toBe(true);
  });
});
