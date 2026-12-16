/**
 * @file airTemperature.js
 * MQTT-Vertrag und Validierung für die Umgebungstemperatur.
 */

export const AIR_TEMPERATURE_TOPIC = 'plantpot/01/air/temperature';

/**
 * Prüft die vom ESP32 empfangene Umgebungstemperatur.
 * @param {unknown} payload - JSON-Objekt vom MQTT-Broker.
 * @returns {number | null} Gültiger Temperaturwert in °C oder null.
 */
export function parseAirTemperature(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const temperature = payload.temperature;
  if (typeof temperature !== 'number' || !Number.isFinite(temperature) ||
      temperature < -40 || temperature > 85) return null;
  return temperature;
}
