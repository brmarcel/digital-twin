/**
 * @file airHumidity.js
 * MQTT-Vertrag und Validierung für die relative Luftfeuchtigkeit der Umgebung.
 */

export const AIR_HUMIDITY_TOPIC = 'plantpot/01/air/humidity';

/**
 * Prüft die vom ESP32 empfangene relative Luftfeuchtigkeit.
 *
 * @param {unknown} payload - JSON-Objekt vom MQTT-Broker.
 * @returns {number | null} Gültiger Prozentwert oder null bei ungültigen Daten.
 */
export function parseAirHumidity(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;

  const humidity = payload.humidity;
  if (typeof humidity !== 'number' || !Number.isFinite(humidity) ||
      humidity < 0 || humidity > 100) {
    return null;
  }

  return humidity;
}
