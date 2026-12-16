/**
 * @file plantPanel.js
 * Pflanzenauswahl unter dem 3D-Modell und Sollwert-Fenster daneben.
 * Vergleicht empfangene Messwerte mit dem Profil der gewählten Pflanze.
 */
import { PLANTS, PLANT_STORAGE_KEY, rateValue, forecastWatering } from './plants.js';

const SCALES = {
  moisture: { min: 0, max: 100, unit: '%', digits: 0 },
  temperature: { min: 0, max: 40, unit: '°C', digits: 1 },
  airHumidity: { min: 0, max: 100, unit: '%', digits: 0 }
};

const BADGE_TEXT = {
  moisture: { ok: 'Optimal', low: 'Zu trocken', high: 'Zu nass', critical: 'Zu trocken', none: 'Keine Daten' },
  temperature: { ok: 'Optimal', low: 'Zu kühl', high: 'Zu warm', critical: 'Zu kalt', none: 'Keine Daten' },
  airHumidity: { ok: 'Optimal', low: 'Zu trocken', high: 'Zu feucht', critical: 'Zu trocken', none: 'Keine Daten' }
};

const PANEL_STORAGE_KEY = 'plant-twin-targets-visible';
const AUTO_THRESHOLD = { min: 10, max: 60, step: 5 };
const MAX_SAMPLES = 2000;
const SAMPLE_WINDOW_MS = 24 * 3600 * 1000;

function loadSelection() {
  try {
    const stored = localStorage.getItem(PLANT_STORAGE_KEY);
    return stored && PLANTS[stored] ? stored : null;
  } catch {
    return null;
  }
}

function saveSelection(id) {
  try {
    if (id) localStorage.setItem(PLANT_STORAGE_KEY, id);
    else localStorage.removeItem(PLANT_STORAGE_KEY);
  } catch { /* Speichern optional */ }
}

function formatNumber(value, digits) {
  return value.toLocaleString('de-DE', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function formatDuration(hours) {
  if (hours < 1) return 'in unter 1 Std.';
  if (hours < 36) return `in ca. ${Math.round(hours)} Std.`;
  const days = hours / 24;
  return `in ca. ${formatNumber(days, days < 10 ? 1 : 0)} Tagen`;
}

/**
 * @param {object} callbacks
 * @param {(id: string | null) => void} callbacks.onSpeciesChange - Neue Pflanze für das 3D-Modell.
 * @param {(vitality: number) => void} callbacks.onVitalityChange - 1 = vital, 0 = welk.
 * @param {(visible: boolean) => void} [callbacks.onVisibilityChange] - Sollwert-Fenster ein-/ausgeblendet.
 * @returns {{
 *   showMoisture: (value: number) => void,
 *   showTemperature: (value: number | null) => void,
 *   showAirHumidity: (value: number | null) => void,
 *   setMoistureHistory: (series: {created_at: string, value: number}[]) => void,
 *   getSpecies: () => string | null
 * }}
 */
export function createPlantPanel({ onSpeciesChange, onVitalityChange, onVisibilityChange = () => {} }) {
  const options = [...document.querySelectorAll('.plant-option')];
  const title = document.getElementById('target-title');
  const latin = document.getElementById('target-latin');
  const empty = document.getElementById('target-empty');
  const content = document.getElementById('target-content');
  const forecast = document.getElementById('target-forecast');
  const forecastDetail = document.getElementById('target-forecast-detail');
  const light = document.getElementById('target-light');
  const note = document.getElementById('target-note');
  const applyButton = document.getElementById('target-apply-threshold');
  const thresholdInput = document.getElementById('pump-threshold');
  const panel = document.getElementById('target-panel');
  const viewer = panel?.closest('.viewer');
  const toggleButton = document.getElementById('target-toggle');
  const toggleLabel = document.getElementById('target-toggle-label');
  const closeButton = document.getElementById('target-close');

  const readings = { moisture: null, temperature: null, airHumidity: null };
  /** @type {{time: number, value: number}[]} */
  let samples = [];
  let species = loadSelection();

  function recommendedThreshold(profile) {
    const { min, max, step } = AUTO_THRESHOLD;
    return Math.min(max, Math.max(min, Math.round(profile.moisture.min / step) * step));
  }

  function renderRow(key, profile) {
    const row = content.querySelector(`[data-target="${key}"]`);
    const range = profile[key];
    const scale = SCALES[key];
    const value = readings[key];
    const rating = rateValue(value, range);

    row.querySelector('[data-role="range"]').textContent =
      `Soll ${formatNumber(range.min, 0)}–${formatNumber(range.max, 0)} ${scale.unit}`;
    row.querySelector('[data-role="current"]').textContent =
      value === null ? '–' : `${formatNumber(value, scale.digits)} ${scale.unit}`;

    const badge = row.querySelector('[data-role="badge"]');
    badge.textContent = BADGE_TEXT[key][rating];
    badge.dataset.state = rating;

    const span = scale.max - scale.min;
    const toPct = v => Math.max(0, Math.min(100, ((v - scale.min) / span) * 100));
    const band = row.querySelector('.target-band');
    band.style.left = `${toPct(range.min)}%`;
    band.style.width = `${toPct(range.max) - toPct(range.min)}%`;
    const marker = row.querySelector('.target-marker');
    marker.hidden = value === null;
    if (value !== null) {
      marker.style.left = `${toPct(value)}%`;
      marker.dataset.state = rating;
    }
  }

  function renderForecast(profile) {
    const result = forecastWatering(samples, profile.moisture.min);
    forecast.dataset.state = result.state;
    switch (result.state) {
      case 'now':
        forecast.textContent = 'Jetzt gießen';
        forecastDetail.textContent = `Bodenfeuchte liegt unter ${profile.moisture.min} %.`;
        break;
      case 'forecast':
        forecast.textContent = formatDuration(result.hours);
        forecastDetail.textContent = `Geschätzt aus dem Feuchteverlauf, bis ${profile.moisture.min} % erreicht sind.`;
        break;
      case 'stable':
        forecast.textContent = 'Kein Bedarf absehbar';
        forecastDetail.textContent = 'Die Bodenfeuchte sinkt derzeit kaum.';
        break;
      default:
        forecast.textContent = 'Noch unbekannt';
        forecastDetail.textContent = 'Braucht mindestens 1 Std. Feuchteverlauf.';
    }
  }

  function updateVitality(profile) {
    const value = readings.moisture;
    if (!profile || value === null) {
      onVitalityChange(1);
      return;
    }
    // Bis zur unteren Sollgrenze vital, 30 Prozentpunkte darunter vollständig welk.
    const deficit = profile.moisture.min - value;
    onVitalityChange(deficit <= 0 ? 1 : Math.max(0, 1 - deficit / 30));
  }

  function render() {
    const profile = species ? PLANTS[species] : null;
    for (const option of options) {
      const active = (option.dataset.plant || null) === species;
      option.setAttribute('aria-checked', String(active));
      option.classList.toggle('active', active);
    }

    if (!profile) {
      title.textContent = 'Keine Pflanze';
      latin.textContent = '';
      empty.hidden = false;
      content.hidden = true;
      updateVitality(null);
      return;
    }

    title.textContent = profile.name;
    latin.textContent = profile.latin;
    empty.hidden = true;
    content.hidden = false;
    renderRow('moisture', profile);
    renderRow('temperature', profile);
    renderRow('airHumidity', profile);
    renderForecast(profile);
    light.textContent = `${profile.lightHours.min}–${profile.lightHours.max} Std. Sonne`;
    note.textContent = profile.note;
    applyButton.textContent = `Automatische Bewässerung auf ${recommendedThreshold(profile)} % setzen`;
    updateVitality(profile);
  }

  function select(id) {
    species = id && PLANTS[id] ? id : null;
    saveSelection(species);
    onSpeciesChange(species);
    render();
  }

  for (const option of options) {
    option.addEventListener('click', () => select(option.dataset.plant || null));
  }

  // Pfeiltasten wechseln innerhalb der Auswahl (Radiogroup-Verhalten).
  options[0]?.parentElement?.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    const index = options.findIndex(o => (o.dataset.plant || null) === species);
    const next = options[(index + (event.key === 'ArrowRight' ? 1 : options.length - 1)) % options.length];
    next.focus();
    select(next.dataset.plant || null);
  });

  /** Blendet das Sollwert-Fenster ein oder aus und merkt sich die Wahl. */
  function setPanelVisible(visible, notify = true) {
    panel.hidden = !visible;
    viewer?.classList.toggle('targets-hidden', !visible);
    toggleButton?.setAttribute('aria-expanded', String(visible));
    if (toggleLabel) toggleLabel.textContent = visible ? 'SOLLWERTE AUSBLENDEN' : 'SOLLWERTE EINBLENDEN';
    try { localStorage.setItem(PANEL_STORAGE_KEY, visible ? '1' : '0'); } catch { /* optional */ }
    if (notify) onVisibilityChange(visible);
  }
  toggleButton?.addEventListener('click', () => setPanelVisible(panel.hidden));
  closeButton?.addEventListener('click', () => {
    setPanelVisible(false);
    toggleButton?.focus();
  });
  let initiallyVisible = true;
  try { initiallyVisible = localStorage.getItem(PANEL_STORAGE_KEY) !== '0'; } catch { /* optional */ }
  setPanelVisible(initiallyVisible, false);

  // Übernimmt den Vorschlag nur in den Regler. Gesendet wird erst über „Einstellungen speichern“.
  applyButton.addEventListener('click', () => {
    if (!species || !thresholdInput) return;
    thresholdInput.value = String(recommendedThreshold(PLANTS[species]));
    thresholdInput.dispatchEvent(new Event('input', { bubbles: true }));
    applyButton.textContent = 'Übernommen – rechts unter „Einstellungen speichern“ senden';
  });

  function addSample(time, value) {
    samples.push({ time, value });
    const cutoff = Date.now() - SAMPLE_WINDOW_MS;
    samples = samples.filter(s => s.time >= cutoff).slice(-MAX_SAMPLES);
  }

  onSpeciesChange(species);
  render();

  return {
    showMoisture(value) {
      readings.moisture = value;
      addSample(Date.now(), value);
      render();
    },
    showTemperature(value) {
      readings.temperature = typeof value === 'number' && Number.isFinite(value) ? value : null;
      render();
    },
    showAirHumidity(value) {
      readings.airHumidity = typeof value === 'number' && Number.isFinite(value) ? value : null;
      render();
    },
    /** Ergänzt gespeicherte Feuchtewerte (z. B. letzte 24 Std. aus Supabase) für die Gießprognose. */
    setMoistureHistory(series) {
      const stored = series
        .map(item => ({ time: new Date(item.created_at).getTime(), value: Number(item.value) }))
        .filter(s => Number.isFinite(s.time) && Number.isFinite(s.value));
      const oldestLive = samples.length ? samples[0].time : Infinity;
      samples = [...stored.filter(s => s.time < oldestLive), ...samples]
        .sort((a, b) => a.time - b.time)
        .slice(-MAX_SAMPLES);
      render();
    },
    getSpecies: () => species
  };
}
