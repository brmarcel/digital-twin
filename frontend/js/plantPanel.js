/**
 * @file plantPanel.js
 * Pflanzenauswahl unter dem 3D-Modell und Sollwert-Fenster daneben.
 * Vergleicht empfangene Messwerte mit dem Profil der gewählten Pflanze.
 */
import { formatForecastTime, formatMargin } from './forecastText.js';
import { PLANTS, PLANT_STORAGE_KEY, rateValue } from './plants.js';

const SCALES = {
  moisture: { min: 0, max: 100, unit: '%', digits: 0 },
  temperature: { min: 0, max: 40, unit: '°C', digits: 1 },
  airHumidity: { min: 0, max: 100, unit: '%', digits: 0 }
};

const STATUS_TEXT = {
  moisture: { ok: 'Optimal', low: 'Zu trocken', high: 'Zu nass', critical: 'Zu trocken', none: 'Keine Daten' },
  temperature: { ok: 'Optimal', low: 'Zu kühl', high: 'Zu warm', critical: 'Zu kalt', none: 'Keine Daten' },
  airHumidity: { ok: 'Optimal', low: 'Zu trocken', high: 'Zu feucht', critical: 'Zu trocken', none: 'Keine Daten' }
};

const PANEL_STORAGE_KEY = 'plant-twin-targets-visible';
const AUTO_THRESHOLD = { min: 10, max: 60, step: 5 };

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
 * @param {(lowerBound: number) => object} callbacks.getForecast - Prognose bis zur Feuchtegrenze (forecast.js).
 * @param {() => number | null} callbacks.getAutoThreshold - Schwelle der aktiven Automatik oder null.
 * @param {(visible: boolean) => void} [callbacks.onVisibilityChange] - Sollwert-Fenster ein-/ausgeblendet.
 * @returns {{
 *   showMoisture: (value: number) => void,
 *   showTemperature: (value: number | null) => void,
 *   showAirHumidity: (value: number | null) => void,
 *   refreshForecast: () => void,
 *   getSpecies: () => string | null
 * }}
 */
export function createPlantPanel({
  onSpeciesChange, onVitalityChange, getForecast, getAutoThreshold, onVisibilityChange = () => {}
}) {
  const options = [...document.querySelectorAll('.plant-option')];
  const title = document.getElementById('target-title');
  const latin = document.getElementById('target-latin');
  const empty = document.getElementById('target-empty');
  const content = document.getElementById('target-content');
  const forecast = document.getElementById('target-forecast');
  const forecastLabel = document.getElementById('target-forecast-label');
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
      `${formatNumber(range.min, 0)}–${formatNumber(range.max, 0)} ${scale.unit}`;

    // Skala: grüner Sollbereich, roter Punkt für den aktuellen Messwert.
    const toPct = v => Math.max(0, Math.min(100, ((v - scale.min) / (scale.max - scale.min)) * 100));
    const band = row.querySelector('.target-band');
    band.style.left = `${toPct(range.min)}%`;
    band.style.width = `${toPct(range.max) - toPct(range.min)}%`;
    const marker = row.querySelector('.target-marker');
    marker.hidden = value === null;
    if (value !== null) marker.style.left = `${toPct(value)}%`;
    row.querySelector('[data-role="scale"]').setAttribute('aria-label', value === null
      ? 'Keine Messdaten'
      : `Aktuell ${formatNumber(value, scale.digits)} ${scale.unit}, ${STATUS_TEXT[key][rating]}`);
  }

  function renderForecast(profile) {
    // Gießt der Topf selbst, zählt dessen Schwelle und nicht der Sollwert der Pflanze.
    const autoThreshold = getAutoThreshold();
    const isAuto = autoThreshold !== null;
    const lowerBound = isAuto ? autoThreshold : profile.moisture.min;
    const result = getForecast(lowerBound);
    forecastLabel.textContent = isAuto ? 'Nächstes automatisches Gießen' : 'Gießen';
    forecast.dataset.state = result.state;
    switch (result.state) {
      case 'now':
        forecast.textContent = isAuto ? 'Jetzt fällig' : 'Jetzt gießen';
        forecastDetail.textContent = `unter ${lowerBound} %`;
        break;
      case 'forecast':
        if (result.source === 'model') {
          forecast.textContent = formatForecastTime(result);
          forecastDetail.textContent = `KI-Prognose · ${formatMargin(result.marginHours)}`;
        } else {
          forecast.textContent = formatDuration(result.hours);
          forecastDetail.textContent = 'aus Feuchteverlauf';
        }
        break;
      case 'stable':
        forecast.textContent = 'Nicht absehbar';
        forecastDetail.textContent = 'Feuchte stabil';
        break;
      case 'saturated':
        forecast.textContent = 'Nicht absehbar';
        forecastDetail.textContent = 'Sensor am Anschlag (100 %)';
        break;
      case 'stale':
        forecast.textContent = 'Noch offen';
        forecastDetail.textContent = 'keine aktuellen Messwerte';
        break;
      default:
        forecast.textContent = 'Noch offen';
        forecastDetail.textContent = 'braucht 1 Std. ruhigen Verlauf';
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
    light.textContent = `${profile.lightHours.min}–${profile.lightHours.max} Std.`;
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
    applyButton.textContent = 'Übernommen, rechts noch speichern';
  });

  onSpeciesChange(species);
  render();

  return {
    showMoisture(value) {
      readings.moisture = value;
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
    /** Zeigt eine geänderte Prognose an (neuer Verlauf, neues Modell, andere Betriebsart). */
    refreshForecast() {
      if (species) renderForecast(PLANTS[species]);
    },
    getSpecies: () => species
  };
}
