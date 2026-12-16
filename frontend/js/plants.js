/**
 * @file plants.js
 * Pflanzenprofile mit Sollwerten für die gemessenen bzw. abgeleiteten Kennwerte.
 *
 * Die Bodenfeuchte bezieht sich auf die kalibrierte Prozentanzeige des
 * kapazitiven Sensors (SOIL_DRY/SOIL_WET in der Firmware), nicht auf den
 * volumetrischen Wassergehalt. Nach eigener Kalibrierung ggf. nachjustieren.
 */

/**
 * @typedef {{min: number, max: number}} Range
 * @typedef {{
 *   id: string,
 *   name: string,
 *   latin: string,
 *   moisture: Range,
 *   temperature: Range & {critical: number},
 *   airHumidity: Range,
 *   lightHours: Range,
 *   note: string
 * }} PlantProfile
 */

/** @type {Readonly<Record<string, PlantProfile>>} */
export const PLANTS = Object.freeze({
  basil: Object.freeze({
    id: 'basil',
    name: 'Basilikum',
    latin: 'Ocimum basilicum',
    moisture: { min: 50, max: 70 },
    temperature: { min: 20, max: 25, critical: 12 },
    airHumidity: { min: 40, max: 60 },
    lightHours: { min: 6, max: 8 },
    note: 'Gleichmäßig feucht halten, Staunässe vermeiden. Kälteempfindlich.'
  }),
  parsley: Object.freeze({
    id: 'parsley',
    name: 'Petersilie',
    latin: 'Petroselinum crispum',
    moisture: { min: 60, max: 80 },
    temperature: { min: 15, max: 22, critical: 5 },
    airHumidity: { min: 50, max: 70 },
    lightHours: { min: 4, max: 6 },
    note: 'Mag es frischer und feuchter als Basilikum, verträgt Halbschatten.'
  })
});

export const PLANT_STORAGE_KEY = 'plant-twin-plant';

/**
 * Bewertet einen Messwert gegenüber einem Sollbereich.
 *
 * @param {number | null} value - Aktueller Messwert oder null.
 * @param {Range & {critical?: number}} range - Sollbereich.
 * @returns {'none' | 'ok' | 'low' | 'high' | 'critical'} Bewertung.
 */
export function rateValue(value, range) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'none';
  if (typeof range.critical === 'number' && value < range.critical) return 'critical';
  if (value < range.min) return 'low';
  if (value > range.max) return 'high';
  return 'ok';
}

/**
 * Schätzt anhand des Feuchteverlaufs, wann die untere Sollgrenze erreicht ist.
 * Verwendet nur den Abschnitt seit der letzten Bewässerung (deutlicher Anstieg)
 * und eine lineare Regression über höchstens die letzten 12 Stunden.
 *
 * @param {{time: number, value: number}[]} samples - Zeitlich sortierte Messwerte.
 * @param {number} lowerBound - Untere Sollgrenze der Bodenfeuchte in %.
 * @returns {{state: 'unknown' | 'now' | 'stable' | 'forecast', hours?: number}}
 */
export function forecastWatering(samples, lowerBound) {
  if (!samples.length) return { state: 'unknown' };
  const latest = samples[samples.length - 1];
  if (latest.value < lowerBound) return { state: 'now' };

  // Beginn der aktuellen Trocknungsphase: letzter Anstieg um mehr als 3 Punkte.
  let start = 0;
  for (let i = samples.length - 1; i > 0; i--) {
    if (samples[i].value - samples[i - 1].value > 3) { start = i; break; }
  }
  const windowStart = latest.time - 12 * 3600 * 1000;
  const segment = samples.slice(start).filter(s => s.time >= windowStart);
  if (segment.length < 3) return { state: 'unknown' };

  const spanHours = (segment[segment.length - 1].time - segment[0].time) / 3600000;
  if (spanHours < 1) return { state: 'unknown' };

  // Steigung in %/h per kleinster Quadrate.
  const t0 = segment[0].time;
  const xs = segment.map(s => (s.time - t0) / 3600000);
  const ys = segment.map(s => s.value);
  const meanX = xs.reduce((a, b) => a + b, 0) / xs.length;
  const meanY = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i] - meanX) * (ys[i] - meanY);
    den += (xs[i] - meanX) ** 2;
  }
  const slope = den > 0 ? num / den : 0;
  if (slope > -0.05) return { state: 'stable' };

  return { state: 'forecast', hours: (latest.value - lowerBound) / -slope };
}
