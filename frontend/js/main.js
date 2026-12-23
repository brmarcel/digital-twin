/**
 * @file main.js
 * Startet 3D-Szene, Feuchtemodell, Pflanzenauswahl mit Sollwerten, Dashboard,
 * Vollbild-Langzeithistorie und MQTT-Steuerung.
 */
import { createScene } from './scene.js';
import { createPlantPot } from './plantPot.js';
import { createPlantState } from './data.js';
import { createDashboard } from './dashboard.js';
import { createMqtt } from './mqtt.js';
import { setupTheme } from './theme.js';
import { createHistoryStore } from './history.js';
import { WATER_CAPACITY_ML } from './waterLevel.js';
import { createNotifications } from './notifications.js';
import { createPlantModel } from './plantModel.js';
import { createPlantPanel } from './plantPanel.js';
import { PLANTS } from './plants.js';
import { createForecaster } from './forecast.js';
import {
  describeTank, describeTankChart, describeTraining, formatForecastTime, formatMargin
} from './forecastText.js';
import { Box3, Vector3 } from 'three';

const { scene, frameModel, setTheme: setSceneTheme, setInsets } = createScene();
setupTheme(setSceneTheme);
let plantPot = null;
let plantModel = null;
let lastMoisture = null;
let lastWaterPercent = null;
let plantVitality = 1;

// Platz über dem Topf, der für die Pflanze reserviert wird (Anteil der Topfhöhe).
// Die Kamera wird nur einmal ausgerichtet: Der Topf bleibt beim Pflanzenwechsel gleich groß.
const PLANT_HEADROOM = 0.8;

/** Richtet die Kamera auf den Topf samt fest reserviertem Platz für die Pflanze aus. */
function frameScene() {
  if (!plantPot) return;
  const half = plantPot.size.clone().multiplyScalar(0.5);
  const box = new Box3(half.clone().negate(), half.clone());
  box.max.y += plantPot.size.y * PLANT_HEADROOM;
  frameModel(box.getSize(new Vector3()), box.getCenter(new Vector3()));
}

const forecaster = createForecaster();
let pumpMode = null;
let pumpThreshold = null;

/** Schwelle der Automatik, solange der Topf selbst gießt, sonst null. */
const getAutoThreshold = () => (pumpMode === 'auto' ? pumpThreshold : null);

const plantPanel = createPlantPanel({
  getForecast: lowerBound => forecaster.getForecast(lowerBound),
  getAutoThreshold,
  onSpeciesChange: id => {
    if (!plantModel) return;
    plantModel.setSpecies(id);
    plantModel.setVitality(plantVitality);
    if (isHistoryOpen()) renderHistory();
  },
  onVitalityChange: value => {
    plantVitality = value;
    plantModel?.setVitality(value);
  },
  onVisibilityChange: () => updateSceneInsets()
});

// Sollwert-Fenster (rechts, auf breiten Bildschirmen über der 3D-Ansicht) und
// Pflanzenauswahl (unten) überlagern die Bühne: Die Bildmitte wird so verschoben,
// dass der Topf frei sichtbar bleibt.
const targetPanel = document.getElementById('target-panel');
const sceneStage = document.getElementById('scene-stage');
const viewerBottom = document.querySelector('.viewer-bottom');
const viewerTop = document.querySelector('.viewer-top');
function updateSceneInsets() {
  if (!targetPanel || !sceneStage || !viewerBottom || !viewerTop) return;
  const stageRect = sceneStage.getBoundingClientRect();
  const panelRect = targetPanel.getBoundingClientRect();
  const overlay = !targetPanel.hidden && getComputedStyle(targetPanel).position === 'absolute';
  setInsets({
    right: overlay ? stageRect.right - panelRect.left : 0,
    bottom: stageRect.bottom - viewerBottom.getBoundingClientRect().top,
    top: viewerTop.getBoundingClientRect().bottom - stageRect.top
  });
}
if (targetPanel && sceneStage && viewerBottom && viewerTop) {
  const insetObserver = new ResizeObserver(updateSceneInsets);
  [sceneStage, targetPanel, viewerBottom].forEach(element => insetObserver.observe(element));
}

const history = createHistoryStore();
const notifications = createNotifications();
let selectedHours = 24;
let selectedMetric = 'all';
let historyData = {
  moisture: [],
  waterLevel: [],
  airHumidity: [],
  airTemperature: [],
  wateringEvents: []
};
let previousPumpRunning = false;
let activeWateringStartMs = null;
let activeWateringEventId = null;

const PLOT = { left: 72, right: 848, top: 30, bottom: 370 };
const HOUR_MS = 3600 * 1000;
/** Länge der Prognose in Stunden je gewähltem Zeitraum. Längere Zeiträume zeigen nur den Verlauf. */
const FORECAST_HOURS = { 24: 24, 168: 72 };
const FORECAST_METRICS = ['moisture', 'water'];
const FORECAST_HINT = 'Um die Trendschätzung anzuzeigen, zu 7 Tage oder 24 Std. wechseln.';

const isHistoryOpen = () => document.getElementById('history-fullscreen')?.hidden === false;

/**
 * Prognose für das Diagramm der gewählten Messgröße, sonst null. Der Text gilt auch dann,
 * wenn der Gießzeitpunkt oder der leere Tank rechts außerhalb des Diagramms liegt.
 */
function getChartForecast() {
  const hours = FORECAST_HOURS[selectedHours];
  if (!hours || !FORECAST_METRICS.includes(selectedMetric)) return null;
  const end = Date.now() + hours * HOUR_MS;
  const clip = curve => curve?.filter(point => point.time <= end) ?? null;

  if (selectedMetric === 'water') {
    const tank = forecaster.getTank();
    return {
      metric: 'water',
      name: 'Trendschätzung',
      color: 'var(--blue)',
      threshold: null,
      text: describeTankChart(tank),
      end,
      curve: clip(tank.curve),
      target: tank.state === 'forecast' && tank.time <= end
        ? { time: tank.time, value: 0, label: `Tank leer: ${formatForecastTime({ time: tank.time, hours: tank.days * 24 })}` }
        : null
    };
  }

  const autoThreshold = getAutoThreshold();
  const isAuto = autoThreshold !== null;
  const threshold = autoThreshold ?? PLANTS[plantPanel.getSpecies()]?.moisture.min ?? null;
  const result = forecaster.getForecast(threshold ?? 0);
  const isModel = result.source === 'model';
  return {
    metric: 'moisture',
    name: isModel ? 'KI-Prognose' : 'Trendschätzung',
    color: 'var(--green)',
    isModel,
    threshold,
    thresholdLabel: isAuto ? `Automatik ab ${threshold} %` : `Untergrenze ${threshold} %`,
    text: describeForecast(result, threshold, isAuto),
    end,
    curve: clip(result.curve),
    target: threshold !== null && result.state === 'forecast' && result.time <= end
      ? { time: result.time, value: threshold, label: `${isAuto ? 'Automatik' : 'Gießen'} bei ${threshold} %: ${formatForecastTime(result)}` }
      : null
  };
}

/** Messgrößen des Diagramms: Daten, Linie, Punkt am Fadenkreuz und Skala (% oder °C). */
const CHART_SERIES = [
  { metric: 'moisture', data: 'moisture', element: 'moisture', short: 'Feuchte', axis: 'percent',
    format: point => `Bodenfeuchte: <strong>${Math.round(point.value)} %</strong>` },
  { metric: 'water', data: 'waterLevel', element: 'water', short: 'Wasser', axis: 'percent', stepped: true,
    format: point => {
      const ml = Math.round(point.volumeMl ?? (point.value / 100) * WATER_CAPACITY_ML);
      return `Wasservorrat: <strong>${Math.round(point.value)} % (${ml.toLocaleString('de-DE')} ml)</strong>`;
    } },
  { metric: 'airHumidity', data: 'airHumidity', element: 'air-humidity', short: 'Luft', axis: 'percent',
    format: point => `Luftfeuchte: <strong>${Math.round(point.value)} %</strong>` },
  { metric: 'airTemperature', data: 'airTemperature', element: 'air-temperature', short: 'Temp.', axis: 'temperature',
    format: point => `Temperatur: <strong>${Number(point.value).toLocaleString('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} °C</strong>` }
];
const isShown = series => selectedMetric === 'all' || selectedMetric === series.metric;

const PERCENT_SCALE = { min: 0, max: 100 };
const AXIS_TITLES = { moisture: 'Bodenfeuchte (%)', water: 'Füllstand (%)', airHumidity: 'Luftfeuchte (%)' };

/**
 * Temperaturskala mit glatten Werten an den fünf Gitterlinien. Einzeln betrachtet liegt
 * sie eng um die Messwerte, in der Gesamtansicht reicht sie mindestens von 0 bis 40 °C.
 */
function getTemperatureScale() {
  const values = historyData.airTemperature.map(point => Number(point.value));
  const isOverview = selectedMetric === 'all';
  if (isOverview || !values.length) values.push(0, 40);
  const low = Math.min(...values);
  const high = Math.max(...values);
  const steps = isOverview ? [10, 15, 20, 30, 50] : [1, 2, 5, 10, 15, 20, 30, 50];
  for (const step of steps) {
    const min = Math.floor(low / step) * step;
    if (min + 4 * step >= high) return { min, max: min + 4 * step };
  }
  return { min: -50, max: 150 };
}

const getScale = series => (series.axis === 'temperature' ? getTemperatureScale() : PERCENT_SCALE);

function toChartY(value, scale) {
  const ratio = (value - scale.min) / (scale.max - scale.min);
  return PLOT.bottom - Math.max(0, Math.min(1, ratio)) * (PLOT.bottom - PLOT.top);
}

/** Beschriftet beide y-Achsen passend zur gewählten Messgröße. */
function renderAxes() {
  const label = (scale, unit) => i => {
    const value = scale.max - (i / 4) * (scale.max - scale.min);
    return `${value.toLocaleString('de-DE')} ${unit}`;
  };
  const temperature = label(getTemperatureScale(), '°C');
  const percent = label(PERCENT_SCALE, '%');
  let left = { title: AXIS_TITLES[selectedMetric], text: percent };
  let right = null;
  if (selectedMetric === 'all') {
    left = { title: 'Feuchte / Füllstand (%)', text: percent };
    right = { title: 'Temperatur (°C)', text: temperature };
  } else if (selectedMetric === 'airTemperature') {
    left = { title: 'Temperatur (°C)', text: temperature };
  } else if (selectedMetric === 'water') {
    right = { title: 'Wassermenge (ml)', text: label({ min: 0, max: WATER_CAPACITY_ML }, 'ml') };
  }
  for (const [side, axis] of [['left', left], ['right', right]]) {
    document.getElementById(`chart-axis-${side}`)?.toggleAttribute('hidden', !axis);
    if (!axis) continue;
    document.getElementById(`chart-y-${side}-title`).textContent = axis.title;
    for (let i = 0; i < 5; i++) {
      document.getElementById(`chart-y-${side}-${i}`).textContent = axis.text(i);
    }
  }
}

/** Dargestellter Zeitraum: immer der gewählte Zeitraum bis jetzt, dazu ggf. die Prognose. */
function getTimeDomain(chartForecast) {
  const now = Date.now();
  return { min: now - selectedHours * HOUR_MS, max: chartForecast?.curve ? chartForecast.end : now };
}

/**
 * Ab dieser Pause gilt der Topf als offline: Dort wird keine Linie gezeichnet.
 * Bei längeren Zeiträumen genügt ein fehlender Zeitabschnitt (240 je Zeitraum).
 */
const getMaxGapMs = () => (selectedHours <= 48 ? HOUR_MS / 4 : (selectedHours * HOUR_MS / 240) * 1.5);

function formatAxisTime(isoString, hours) {
  const date = new Date(isoString);
  // Über Mitternacht hinweg wäre die Uhrzeit allein mehrdeutig.
  if (hours <= 24) {
    return `${date.toLocaleDateString('de-DE', { weekday: 'short' })} ` +
      date.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  }
  if (hours <= 168) {
    return date.toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit' });
  }
  return date.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit' });
}

function formatFullDateTime(isoString) {
  return new Date(isoString).toLocaleString('de-DE', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

/** Nächster Messwert, oder null, wenn der Zeitpunkt in einer Datenlücke liegt. */
function findNearestPoint(series, targetMs) {
  let best = null;
  let bestDiff = getMaxGapMs() / 2;
  for (const item of series) {
    const diff = Math.abs(new Date(item.created_at).getTime() - targetMs);
    if (diff <= bestDiff) {
      best = item;
      bestDiff = diff;
    }
  }
  return best;
}

function openHistoryFullscreen(metric = 'all') {
  const modal = document.getElementById('history-fullscreen');
  if (!modal) return;
  selectedMetric = metric;
  document.querySelectorAll('.fs-metric-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.metric === metric);
  });
  modal.hidden = false;
  refreshHistory(selectedHours);
}

function closeHistoryFullscreen() {
  const modal = document.getElementById('history-fullscreen');
  if (modal) modal.hidden = true;
}

document.querySelectorAll('[data-open-history]').forEach(card => {
  const metric = card.dataset.openHistory || 'all';
  card.addEventListener('click', () => openHistoryFullscreen(metric));
  card.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openHistoryFullscreen(metric);
    }
  });
});

document.getElementById('fs-close-btn')?.addEventListener('click', closeHistoryFullscreen);
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') closeHistoryFullscreen();
});

document.querySelectorAll('.fs-metric-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    selectedMetric = btn.dataset.metric;
    document.querySelectorAll('.fs-metric-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    renderHistory();
  });
});

/** Satz unter dem Diagramm: nächster Gießzeitpunkt und Herkunft der Prognose. */
function describeForecast(result, threshold, isAuto) {
  const origin = describeTraining(forecaster.getTraining());
  const { state, source } = result;
  const label = isAuto ? 'Nächstes automatisches Gießen' : 'Nächstes Gießen';
  if (state === 'saturated') return `Keine Prognose, solange der Sensor am Anschlag steht (100 %). ${origin}`;
  if (state === 'stale') return `Keine Prognose: Der letzte Messwert ist über 6 Stunden alt. ${origin}`;
  if (state === 'unknown') return `Keine Prognose: Es fehlt mindestens 1 Stunde ruhiger Verlauf. ${origin}`;
  if (state === 'stable') return `Keine Austrocknung absehbar, die Feuchte ist stabil. ${origin}`;
  if (threshold === null) return `Wähle eine Pflanze, um den Gießzeitpunkt zu sehen. ${origin}`;
  if (state === 'now') return `${label}: jetzt, die Feuchte liegt unter ${threshold} %. ${origin}`;
  const margin = source === 'model' ? ` (${formatMargin(result.marginHours)})` : '';
  return `${label}: ${formatForecastTime(result)}${margin}, bei ${threshold} % Feuchte. ${origin}`;
}

/** Zeichnet Prognoselinie, Unsicherheit, Feuchtegrenze und Gießzeitpunkt. */
function renderForecastLayer(chartForecast, domain) {
  const layer = document.getElementById('history-forecast-layer');
  const legend = document.getElementById('legend-item-forecast');
  const curve = chartForecast?.curve;
  if (legend) {
    legend.hidden = !curve;
    legend.style.setProperty('--forecast-color', chartForecast?.color ?? '');
    document.getElementById('legend-forecast-label').textContent =
      chartForecast?.isModel ? 'KI-Prognose mit Unsicherheit' : 'Trendschätzung';
  }
  if (!layer) return;
  if (!chartForecast) { layer.innerHTML = ''; return; }

  const span = domain.max - domain.min;
  const x = time => (PLOT.left + ((time - domain.min) / span) * (PLOT.right - PLOT.left)).toFixed(1);
  const y = value => (PLOT.bottom - (Math.max(0, Math.min(100, value)) / 100) * (PLOT.bottom - PLOT.top)).toFixed(1);
  const parts = [];
  const { threshold, target } = chartForecast;
  layer.style.setProperty('--forecast-color', chartForecast.color);

  if (curve) {
    const line = key => curve.map(p => `${x(p.time)} ${y(p[key])}`);
    if (chartForecast.isModel) {
      parts.push(`<path class="forecast-band" d="M ${line('high').join(' L ')} L ${line('low').reverse().join(' L ')} Z" />`);
    }
    const nowX = x(Date.now());
    parts.push(`<line class="forecast-now" x1="${nowX}" y1="${PLOT.top}" x2="${nowX}" y2="${PLOT.bottom}" />`);
    parts.push(`<text class="chart-axis-text" x="${nowX}" y="${PLOT.top - 8}" text-anchor="middle">Jetzt</text>`);
    parts.push(`<path class="forecast-line" d="M ${line('value').join(' L ')}" />`);
  }
  if (threshold !== null) {
    const lineY = Number(y(threshold));
    parts.push(`<line class="forecast-threshold" x1="${PLOT.left}" y1="${lineY}" x2="${PLOT.right}" y2="${lineY}" />`);
    if (!target) {
      const above = curve && curve[curve.length - 1].value < threshold;
      parts.push(`<text class="chart-axis-text" x="${PLOT.right - 8}" y="${lineY + (above ? -8 : 16)}" text-anchor="end">${chartForecast.thresholdLabel}</text>`);
    }
  }
  if (target) {
    const pointX = Number(x(target.time));
    const pointY = Number(y(target.value));
    parts.push(`<circle class="forecast-point" cx="${pointX}" cy="${pointY}" r="5" />`);
    // Die Kurve fällt durch den Punkt: Text passt rechts darüber oder, wenn dort der Rand
    // zu nah ist, links daneben. Über gemessenen Werten entfällt er, der Satz darunter reicht.
    const labelWidth = 200;
    const rightEdge = chartForecast.metric === 'water' ? PLOT.right : PLOT.right + 60;
    let placement = '';
    if (pointX + labelWidth <= rightEdge) {
      placement = `x="${pointX + 8}" y="${pointY - 10}" text-anchor="start"`;
    } else if (pointX - labelWidth >= Number(x(Date.now()))) {
      placement = `x="${pointX - 8}" y="${pointY + (target.value > 8 ? 20 : -10)}" text-anchor="end"`;
    }
    if (placement) {
      parts.push(`<text class="chart-axis-text forecast-point-label" ${placement}>${target.label}</text>`);
    }
  }
  layer.innerHTML = parts.join('');
}

/** Zeichnet Bodenfeuchte, Wasserfüllstand, Luftfeuchtigkeit, Temperatur und Bewässerungsereignisse. */
function renderHistory() {
  const eventsLayer = document.getElementById('history-events-layer');
  const status = document.getElementById('history-status');
  const wateringCount = document.getElementById('watering-count');
  const wateringList = document.getElementById('watering-list');

  if (!status) return;

  const events = historyData.wateringEvents;
  if (wateringCount) wateringCount.textContent = `${events.length}×`;
  if (wateringList) {
    if (!events.length) {
      wateringList.innerHTML = '<li class="watering-empty">Keine Bewässerungen im Zeitraum</li>';
    } else {
      wateringList.innerHTML = events.slice(0, 40).map(ev => {
        const modeLabel = ev.mode === 'auto' ? 'Auto' : 'Manuell';
        const durLabel = ev.duration_ms ? ` · ${(ev.duration_ms / 1000).toFixed(0)}s` : '';
        return `<li>
          <span>${formatFullDateTime(ev.started_at)}</span>
          <span class="watering-tag">${modeLabel}${durLabel}</span>
        </li>`;
      }).join('');
    }
  }

  const chartForecast = getChartForecast();
  const domain = getTimeDomain(chartForecast);
  const quality = document.getElementById('forecast-quality');
  if (quality) {
    quality.hidden = !FORECAST_METRICS.includes(selectedMetric);
    quality.textContent = chartForecast?.text ?? FORECAST_HINT;
  }
  renderForecastLayer(chartForecast, domain);

  renderAxes();

  const { min: minTime, max: maxTime } = domain;
  const toX = time => PLOT.left +
    (Math.max(0, time - minTime) / (maxTime - minTime)) * (PLOT.right - PLOT.left);
  const maxGapMs = getMaxGapMs();

  const buildPath = ({ data, stepped }, scale) => {
    let d = '';
    let previous = null;
    for (const point of historyData[data]) {
      const time = new Date(point.created_at).getTime();
      const x = toX(time).toFixed(1);
      const y = toChartY(point.value, scale).toFixed(1);
      if (!previous || time - previous.time > maxGapMs) d += ` M ${x} ${y} l 0.1 0`;
      else d += stepped ? ` L ${x} ${previous.y} L ${x} ${y}` : ` L ${x} ${y}`;
      previous = { time, y };
    }
    return d;
  };

  for (const series of CHART_SERIES) {
    const shown = isShown(series);
    document.getElementById(`history-line-${series.element}`)
      ?.setAttribute('d', shown ? buildPath(series, getScale(series)) : '');
    document.getElementById(`legend-item-${series.element}`)?.toggleAttribute('hidden', !shown);
  }

  if (eventsLayer) {
    eventsLayer.innerHTML = events
      .filter(ev => {
        const t = new Date(ev.started_at).getTime();
        return t >= minTime && t <= maxTime;
      })
      .map(ev => {
        const x = toX(new Date(ev.started_at).getTime()).toFixed(1);
        return `<line x1="${x}" y1="${PLOT.top}" x2="${x}" y2="${PLOT.bottom}" class="chart-event-marker" />`;
      })
      .join('');
  }

  for (let i = 0; i < 5; i++) {
    const label = document.getElementById(`chart-x-${i}`);
    if (label) {
      const ts = minTime + (i / 4) * (maxTime - minTime);
      label.textContent = formatAxisTime(new Date(ts).toISOString(), selectedHours);
    }
  }

  const counts = CHART_SERIES.filter(isShown).filter(series => historyData[series.data].length);
  status.textContent = !history.isConfigured ? 'Supabase in js/history.js konfigurieren' :
    !counts.length ? 'Keine Daten im Zeitraum' :
    counts.map(series => `${historyData[series.data].length} ${series.short}`).join(' · ');
}
async function refreshHistory(hours = selectedHours) {
  selectedHours = hours;
  const status = document.getElementById('history-status');
  if (status) status.textContent = 'Lade Verlaufsdaten …';
  const data = await history.loadHistory(hours);
  // Wurde inzwischen ein anderer Zeitraum gewählt, zählt nur dessen Antwort.
  if (hours !== selectedHours) return;
  historyData = data;
  renderHistory();
}

document.querySelectorAll('.range-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.range-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    refreshHistory(Number(btn.dataset.hours));
  });
});

const chartWrap = document.getElementById('history-chart-wrap');
const chartSvg = document.getElementById('history-chart');
const tooltip = document.getElementById('history-tooltip');
const hoverLine = document.getElementById('chart-hover-line');
if (chartWrap && chartSvg && tooltip) {
  chartWrap.addEventListener('pointermove', event => {
    const chartForecast = getChartForecast();
    const domain = getTimeDomain(chartForecast);

    const rect = chartSvg.getBoundingClientRect();
    const svgX = ((event.clientX - rect.left) / rect.width) * 920;
    const clampedX = Math.max(PLOT.left, Math.min(PLOT.right, svgX));
    const ratio = (clampedX - PLOT.left) / (PLOT.right - PLOT.left);

    const targetMs = domain.min + ratio * (domain.max - domain.min);

    // Rechts von „Jetzt“ zeigt der Tooltip die Prognose statt des letzten Messwerts.
    const curve = chartForecast?.curve;
    const forecastPoint = curve && targetMs > curve[0].time
      ? curve[Math.min(curve.length - 1, Math.round((targetMs - curve[0].time) / HOUR_MS))]
      : null;

    hoverLine.setAttribute('x1', clampedX.toFixed(1));
    hoverLine.setAttribute('x2', clampedX.toFixed(1));
    hoverLine.toggleAttribute('hidden', false);

    const lines = [];
    for (const series of CHART_SERIES) {
      const dot = document.getElementById(`chart-hover-${series.element}`);
      const isForecast = forecastPoint && series.metric === chartForecast.metric;
      const point = !isShown(series) ? null :
        isForecast ? forecastPoint : findNearestPoint(historyData[series.data], targetMs);
      dot?.toggleAttribute('hidden', !point);
      if (!point) continue;
      dot?.setAttribute('cx', clampedX.toFixed(1));
      dot?.setAttribute('cy', toChartY(point.value, getScale(series)).toFixed(1));
      if (isForecast) {
        const range = chartForecast.isModel ? ` (${Math.round(point.low)}–${Math.round(point.high)} %)` : '';
        lines.push(`${chartForecast.name}: <strong>${Math.round(point.value)} %</strong>${range}`);
      } else {
        lines.push(series.format(point));
      }
    }
    if (!lines.length) lines.push('Keine Daten');
    lines.unshift(`<strong>${formatFullDateTime(new Date(targetMs).toISOString())}</strong>`);

    tooltip.innerHTML = lines.join('<br>');
    tooltip.hidden = false;
  });

  chartWrap.addEventListener('pointerleave', () => {
    tooltip.hidden = true;
    hoverLine.toggleAttribute('hidden', true);
    for (const series of CHART_SERIES) {
      document.getElementById(`chart-hover-${series.element}`)?.toggleAttribute('hidden', true);
    }
  });
}

refreshHistory(24);

async function sendPumpRequest(send) {
  dashboard.showPumpMessage('Sende MQTT-Befehl …');
  try {
    await send();
    dashboard.showPumpMessage('An MQTT-Broker gesendet – ESP32-Rückmeldung abwarten.');
  } catch (error) {
    dashboard.showPumpMessage(`Senden fehlgeschlagen: ${error.message}`);
  }
}

const dashboard = createDashboard({
  onConnect: credentials => connection.connect(credentials),
  onDisconnect: () => connection.disconnect(),
  onStartPump: async durationMs => {
    await sendPumpRequest(() => connection.startPump(durationMs));
    const nowIso = new Date().toISOString();
    activeWateringStartMs = Date.now();
    activeWateringEventId = await history.saveWateringEvent('manual', durationMs);

    historyData.wateringEvents.unshift({
      id: activeWateringEventId,
      started_at: nowIso,
      mode: 'manual',
      duration_ms: durationMs
    });
    renderHistory();
  },
  onStopPump: () => sendPumpRequest(() => connection.stopPump()),
  onSetPumpMode: mode => sendPumpRequest(() => connection.setPumpMode(mode)),
  onSavePumpConfig: config => sendPumpRequest(() => connection.setPumpConfig(config))
});

const state = createPlantState(value => {
  lastMoisture = value;
  forecaster.addMoisture(value);
  dashboard.showMoisture(value);
  plantPot?.updateMoisture(value);
  plantPanel.showMoisture(value);
});

const connection = createMqtt({
  onMoisture: value => {
    state.updateMoisture(value);
    // Speichern übernimmt jetzt 24/7 die Supabase Edge Function via EMQX Webhook
  },
  onWaterLevel: level => {
    dashboard.showWaterLevel(level);
    lastWaterPercent = level?.valid ? level.percent : null;
    plantPot?.updateWaterLevel(lastWaterPercent);
    if (lastWaterPercent !== null) forecaster.addWater(lastWaterPercent);
    renderTankRange();
    // Speichern übernimmt jetzt 24/7 die Supabase Edge Function via EMQX Webhook
  },
  onAirHumidity: value => {
    dashboard.showAirHumidity(value);
    plantPanel.showAirHumidity(value);
  },
  onAirTemperature: value => {
    dashboard.showAirTemperature(value);
    plantPanel.showTemperature(value);
  },
  onStatus: (message, connected) => dashboard.showStatus(message, connected),
  // ... Rest bleibt unverändert
  onConnectionChange: connected => dashboard.showConnected(connected),
  onPumpAvailability: availability => dashboard.showPumpAvailability(availability),
  onPumpState: async pumpState => {
    dashboard.showPumpState(pumpState);
    pumpMode = pumpState?.mode ?? null;
    plantPanel.refreshForecast();
    const isRunning = Boolean(pumpState?.running);

    if (isRunning && !previousPumpRunning) {
      const mode = pumpState.mode === 'manual' ? 'manual' : 'auto';
      const eventId = await history.saveWateringEvent(mode, null);

      if (eventId !== null) {
        activeWateringStartMs = Date.now();
        activeWateringEventId = eventId;
      }
    }

    if (!isRunning && previousPumpRunning && activeWateringStartMs !== null) {
      const measuredDurationMs = Date.now() - activeWateringStartMs;
      if (activeWateringEventId) {
        await history.updateWateringDuration(activeWateringEventId, measuredDurationMs);
      }
      activeWateringStartMs = null;
      activeWateringEventId = null;

      // Falls die Verlaufsansicht gerade geöffnet ist, frisch aus der Datenbank nachladen
      if (!document.getElementById('history-fullscreen')?.hidden) {
        refreshHistory(selectedHours);
      }
    }

    previousPumpRunning = isRunning;
  },
  onPumpConfig: config => {
    dashboard.showPumpConfig(config);
    pumpThreshold = config?.thresholdPct ?? null;
    plantPanel.refreshForecast();
  }
});
try {
  plantPot = await createPlantPot(scene);
  plantModel = createPlantModel(scene, plantPot.soil);
  plantModel.setSpecies(plantPanel.getSpecies());
  plantModel.setVitality(plantVitality);
  frameScene();
  if (lastMoisture !== null) plantPot.updateMoisture(lastMoisture);
  if (lastWaterPercent !== null) plantPot.updateWaterLevel(lastWaterPercent);
  dashboard.showModelStatus(`3D-Modell geladen (${plantPot.meshCount} Mesh${plantPot.meshCount === 1 ? '' : 'es'}).`);
} catch (error) {
  console.error('3D-Modell konnte nicht geladen werden:', error);
  dashboard.showModelStatus('3D-Modell konnte nicht geladen werden. Prüfe models/plant-pot-model.obj.');
}

/** Zeigt in der Kachel „Wasservorrat“, wie lange das Wasser noch reicht. */
function renderTankRange() {
  const element = document.getElementById('water-range');
  if (element) element.textContent = lastWaterPercent === null ? '' : describeTank(forecaster.getTank());
}

/** Lädt den Verlauf und lernt neu. Danach stündlich, damit neue Phasen einfließen. */
async function updateForecast() {
  try {
    const data = await history.loadHistory(24);
    forecaster.setRecent(data);
    plantPanel.refreshForecast();
  } catch (error) {
    console.warn('Feuchteverlauf für Gießprognose nicht verfügbar:', error);
  }
  try {
    forecaster.train(await history.loadForecastHistory());
  } catch (error) {
    forecaster.trainingFailed();
    console.warn('Langzeitdaten für KI-Prognose nicht verfügbar:', error);
  }
  plantPanel.refreshForecast();
  renderTankRange();
  if (isHistoryOpen()) renderHistory();
}
updateForecast();
window.setInterval(updateForecast, HOUR_MS);
