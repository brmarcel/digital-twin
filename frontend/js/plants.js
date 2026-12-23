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
