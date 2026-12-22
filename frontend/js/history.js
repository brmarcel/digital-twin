/**
 * @file history.js
 * Auswertung von Bodenfeuchte, Wasserfüllstand, Luftfeuchtigkeit, Temperatur
 * und Bewässerungsereignissen aus Supabase.
 * Die Datenspeicherung läuft 24/7 über EMQX + Edge Function.
 */
import { createClient } from '@supabase/supabase-js';
import { WATER_CAPACITY_ML } from './waterLevel.js';

const RAW_SUPABASE_URL = 'https://lnvqvdixfjxhazacxcxk.supabase.co';
const SUPABASE_URL = RAW_SUPABASE_URL.trim().replace(/\/(rest\/v1)?\/?$/, '');
const SUPABASE_ANON_KEY = 'sb_publishable_tkv9VpTyWRaPnyY4ei3lgQ_pHN4Wp09';

// Muss exakt mit der DEVICE_ID in deiner Supabase Edge Function (index.ts) übereinstimmen!
const DEVICE_ID = 'esp32-plant-pot';

export function createHistoryStore() {
  const isConfigured =
    SUPABASE_URL.startsWith('https://') && !SUPABASE_URL.includes('DEIN-PROJEKT');

  const supabase = isConfigured
    ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY)
    : null;

  /**
   * Bleibt als leere Funktion erhalten, damit bestehende Aufrufe in
   * mqtt.js / main.js keinen Fehler werfen. Speichern läuft serverseitig.
   */
  async function saveReading() {
    return;
  }

  /**
   * Bleibt als leere Funktion erhalten. Bewässerungsereignisse speichert
   * ab jetzt ebenfalls die Supabase Edge Function.
   */
  async function saveWateringEvent() {
    return;
  }

  /**
   * Lädt Sensorwerte (Bodenfeuchte, Wasserstand, Luftfeuchtigkeit, Temperatur)
   * sowie Bewässerungsereignisse für den gewählten Zeitraum in Stunden.
   * @param {number} [hours=24]
   */
  async function loadHistory(hours = 24) {
    // <--- STELLE 1: Fallback erweitert
    if (!supabase) {
      return {
        moisture: [],
        waterLevel: [],
        airHumidity: [],
        airTemperature: [],
        wateringEvents: []
      };
    }

    const since = new Date(Date.now() - hours * 3600 * 1000).toISOString();

    const readingsPromise =
      hours <= 48
        ? supabase
            .from('sensor_readings')
            .select('created_at, metric, value')
            .eq('device_id', DEVICE_ID)
            .gte('created_at', since)
            .order('created_at', { ascending: true })
            .limit(2000)
        : supabase.rpc('get_aggregated_readings', {
            p_device_id: DEVICE_ID,
            p_hours: hours,
            p_buckets: 240
          });

    const eventsPromise = supabase
      .from('watering_events')
      .select('id, started_at, mode, duration_ms')
      .eq('device_id', DEVICE_ID)
      .gte('started_at', since)
      .order('started_at', { ascending: false })
      .limit(1000);

    const [readingsRes, eventsRes] = await Promise.all([readingsPromise, eventsPromise]);

    if (readingsRes.error) {
      console.warn('Sensorhistorie Fehler:', readingsRes.error.message);
    }
    if (eventsRes.error) {
      console.warn('Bewässerungshistorie Fehler:', eventsRes.error.message);
    }

    const rows = readingsRes.data ?? [];
    const moisture = rows.filter(r => r.metric === 'moisture');
    // <--- STELLE 2: Die beiden neuen Metriken herausfiltern
    const airHumidity = rows.filter(r => r.metric === 'air_humidity');
    const airTemperature = rows.filter(r => r.metric === 'air_temperature');
    const waterLevel = rows
      .filter(r => r.metric === 'water_level')
      .map(r => ({
        created_at: r.created_at,
        volumeMl: r.value,
        value: Math.max(0, Math.min(100, (r.value / WATER_CAPACITY_ML) * 100))
      }));

    return {
      moisture,
      waterLevel,
      airHumidity,      // <--- NEU
      airTemperature,   // <--- NEU
      wateringEvents: eventsRes.data ?? []
    };
  }

  return { isConfigured, saveReading, saveWateringEvent, loadHistory };
}