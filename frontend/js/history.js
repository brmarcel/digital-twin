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

// Supabase liefert höchstens 1.000 Zeilen je Anfrage, größere Mengen kommen seitenweise.
const PAGE_SIZE = 1000;
const MAX_PAGES = 12;
const FORECAST_DAYS = 60;

/**
 * Lädt alle Seiten einer Abfrage.
 * @param {(from: number, to: number) => PromiseLike<{data: object[] | null, error: object | null}>} loadPage
 */
async function loadAllPages(loadPage) {
  const rows = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data, error } = await loadPage(page * PAGE_SIZE, (page + 1) * PAGE_SIZE - 1);
    if (error) return { data: rows, error };
    rows.push(...(data ?? []));
    if ((data ?? []).length < PAGE_SIZE) break;
  }
  return { data: rows, error: null };
}

/** Teilt Datenbankzeilen nach Messgröße auf. */
function splitByMetric(rows) {
  const only = metric => rows.filter(r => r.metric === metric);
  return {
    moisture: only('moisture'),
    airHumidity: only('air_humidity'),
    airTemperature: only('air_temperature'),
    waterLevel: only('water_level').map(r => ({
      created_at: r.created_at,
      volumeMl: r.value,
      value: Math.max(0, Math.min(100, (r.value / WATER_CAPACITY_ML) * 100))
    }))
  };
}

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

  /** Lädt Mittelwerte je Zeitabschnitt, zeitlich aufsteigend und vollständig. */
  function loadAggregated(hours, buckets) {
    return loadAllPages((from, to) => supabase
      .rpc('get_aggregated_readings', { p_device_id: DEVICE_ID, p_hours: hours, p_buckets: buckets })
      .order('created_at', { ascending: true })
      .order('metric')
      .range(from, to));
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

    // Der Topf sendet zeitweise alle paar Sekunden: Bis 48 Stunden reichen Mittelwerte
    // über 2 Minuten (etwa 1 Pixel im Diagramm), sonst wären es weit über 10.000 Zeilen.
    const readingsPromise = loadAggregated(hours, hours <= 48 ? hours * 30 : 240);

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

    return {
      ...splitByMetric(readingsRes.data ?? []),
      wateringEvents: eventsRes.data ?? []
    };
  }

  /**
   * Lädt Stundenwerte der letzten Wochen als Lerngrundlage für die Gießvorhersage.
   * Schlägt das fehl, bleibt es bei der einfachen Trendschätzung.
   */
  async function loadForecastHistory() {
    if (!supabase) return splitByMetric([]);
    const hours = FORECAST_DAYS * 24;
    const { data, error } = await loadAggregated(hours, hours);
    if (error) throw new Error(error.message);
    return splitByMetric(data);
  }

  return { isConfigured, saveReading, saveWateringEvent, loadHistory, loadForecastHistory };
}
