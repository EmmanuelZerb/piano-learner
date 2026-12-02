/**
 * Retard d'attaque des échantillons : un fichier de piano commence par quelques millisecondes
 * de quasi-silence (et parfois le délai de l'encodeur MP3). Mesuré sur le signal décodé, ce
 * retard est retranché à l'instant de déclenchement pour que l'attaque audible coïncide avec
 * la note affichée.
 */

const SEMITONES: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

/** Fraction du pic à partir de laquelle on considère la note audible (−20 dB). */
export const ONSET_FRACTION = 0.1;

/** Secondes avant que |signal| atteigne `fraction` du pic (0 pour un signal vide). */
export function onsetDelay(
  samples: Float32Array,
  sampleRate: number,
  fraction = ONSET_FRACTION,
): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]));
  if (peak === 0) return 0;
  const threshold = peak * fraction;
  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i]) >= threshold) return i / sampleRate;
  }
  return 0;
}

/** Échantillon disponible le plus proche d'une hauteur (le plus grave à égalité). */
export function nearestSample(available: number[], pitch: number): number {
  return [...available]
    .sort((a, b) => a - b)
    .reduce((best, p) => (Math.abs(p - pitch) < Math.abs(best - pitch) ? p : best));
}

/** « D#4 » → 63 (do central = C4 = 60, convention Tone.js). */
export function noteToMidi(name: string): number {
  const match = /^([A-G])(#?)(-?\d+)$/.exec(name);
  if (!match) throw new Error(`Nom de note inconnu : ${name}`);
  return SEMITONES[match[1]] + (match[2] ? 1 : 0) + (Number(match[3]) + 1) * 12;
}

/** Retard d'attaque (s) de chaque échantillon chargé, indexé par numéro MIDI. */
export function attackDelays(
  buffers: Record<string, Float32Array>,
  sampleRate: number,
): Map<number, number> {
  return new Map(
    Object.entries(buffers).map(([name, samples]) => [
      noteToMidi(name),
      onsetDelay(samples, sampleRate),
    ]),
  );
}
