/**
 * @file forecast.js
 * Gießvorhersage aus den Sensordaten.
 *
 * Gelernt wird eine einzige Größe: Wie viele Prozentpunkte Bodenfeuchte gehen in
 * der nächsten Stunde verloren?
 *   Verlust = w0 + w1 · Feuchte + w2 · Temperatur + w3 · Luftfeuchte
 * Die Gewichte bestimmt eine lineare Regression aus den gespeicherten
 * Austrocknungsphasen. Der Verlauf entsteht, indem der Verlust Stunde für Stunde
 * abgezogen wird. Die KI-Prognose erscheint nur, wenn sie auf unbekannten Phasen
 * genauer war als der einfache Trend; sonst wird der Trend gezeigt.
 *
 * Diese Datei greift weder auf die Seite noch auf die Datenbank zu.
 */

const HOUR_MS = 3600 * 1000;

/** So viele Austrocknungsphasen braucht das Modell mindestens. */
export const MIN_PHASES = 5;
const MIN_PHASE_HOURS = 12;
const MIN_PHASE_DROP = 4;
const MAX_PAIR_GAP_HOURS = 3;
// Größere Anstiege sind Gießen, schnellere Verluste sind Tests oder ein bewegter Sensor.
const WATERING_RISE = 3;
const MAX_LOSS_PER_HOUR = 5;
// Am Anschlag ist der wahre Feuchtewert unbekannt.
const SENSOR_MIN = 1;
const SENSOR_MAX = 98.5;

const MIN_LOSS_PER_HOUR = 0.02;
const MAX_FORECAST_HOURS = 14 * 24;
const MAX_TANK_CURVE_HOURS = 7 * 24;
const TREND_WINDOW_HOURS = 12;
const LIVE_WINDOW_MS = 24 * HOUR_MS;
const LIVE_BUCKET_MS = 10 * 60 * 1000;
const STALE_AFTER_MS = 6 * HOUR_MS;

/** @typedef {{time: number, value: number}} Sample */

const mean = values => values.reduce((a, b) => a + b, 0) / values.length;

function quantile(values, q) {
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}
const median = values => quantile(values, 0.5);

/** Wandelt Datenbankzeilen in zeitlich sortierte Messpunkte um. */
export function toSamples(series) {
  return (series ?? [])
    .filter(item => item.value !== null)
    .map(item => ({ time: new Date(item.created_at).getTime(), value: Number(item.value) }))
    .filter(s => Number.isFinite(s.time) && Number.isFinite(s.value))
    .sort((a, b) => a.time - b.time);
}

/** Fasst Messpunkte je Zeitabschnitt zusammen (combine: Mittelwert oder Median). */
function bucket(samples, sizeMs, combine) {
  const groups = new Map();
  for (const sample of samples) {
    const key = Math.floor(sample.time / sizeMs);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(sample);
  }
  return [...groups.values()].map(group => ({
    time: mean(group.map(s => s.time)),
    value: combine(group.map(s => s.value))
  }));
}

/** Entfernt kurze Aussetzer, z. B. wenn der Luftsensor einmalig 0 meldet. */
function removeOutliers(samples, limit) {
  return samples.filter((sample, i) => {
    const neighbours = samples.slice(Math.max(0, i - 2), i + 3).map(s => s.value);
    return Math.abs(sample.value - median(neighbours)) <= limit;
  });
}

/** Zeitlich nächster Messwert, höchstens zwei Stunden entfernt. */
function valueNear(samples, time) {
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (samples[middle].time < time) low = middle + 1;
    else high = middle;
  }
  const candidates = [samples[low - 1], samples[low]].filter(Boolean)
    .sort((a, b) => Math.abs(a.time - time) - Math.abs(b.time - time));
  return candidates.length && Math.abs(candidates[0].time - time) <= 2 * HOUR_MS
    ? candidates[0].value
    : null;
}

/** Lineare Regression über die Zeit: Steigung in Einheiten pro Stunde und Korrelation. */
function fitLine(samples) {
  const xs = samples.map(s => (s.time - samples[0].time) / HOUR_MS);
  const ys = samples.map(s => s.value);
  const meanX = mean(xs);
  const meanY = mean(ys);
  let xy = 0;
  let xx = 0;
  let yy = 0;
  for (let i = 0; i < xs.length; i++) {
    xy += (xs[i] - meanX) * (ys[i] - meanY);
    xx += (xs[i] - meanX) ** 2;
    yy += (ys[i] - meanY) ** 2;
  }
  return {
    slope: xx > 0 ? xy / xx : 0,
    correlation: xx > 0 && yy > 0 ? xy / Math.sqrt(xx * yy) : 0
  };
}

/**
 * Zerlegt die Bodenfeuchte in Austrocknungsphasen zwischen zwei Gießvorgängen.
 * Werte am Sensoranschlag, Sprünge, Messlücken und unruhige Abschnitte
 * (Tests, Kalibrierung) zählen nicht als Phase.
 * @param {Sample[]} samples - Zeitlich sortierte Feuchtewerte.
 * @returns {Sample[][]} Stundenwerte je Phase.
 */
export function findDryingPhases(samples) {
  const phases = [];
  let current = [];
  const finish = () => {
    if (current.length >= 6) {
      const hours = (current[current.length - 1].time - current[0].time) / HOUR_MS;
      const drop = current[0].value - current[current.length - 1].value;
      if (hours >= MIN_PHASE_HOURS && drop >= MIN_PHASE_DROP &&
          fitLine(current).correlation <= -0.9) phases.push(current);
    }
    current = [];
  };

  for (const point of bucket(samples, HOUR_MS, mean)) {
    if (point.value <= SENSOR_MIN || point.value >= SENSOR_MAX) { finish(); continue; }
    const previous = current[current.length - 1];
    if (previous) {
      const hours = (point.time - previous.time) / HOUR_MS;
      const change = point.value - previous.value;
      if (hours > MAX_PAIR_GAP_HOURS || change > WATERING_RISE ||
          -change / Math.max(hours, 0.5) > MAX_LOSS_PER_HOUR) finish();
    }
    current.push(point);
  }
  finish();
  return phases;
}

/** Bildet aus einer Phase die Lernbeispiele: je Stunde Bedingungen und Feuchteverlust. */
function toExamples(phase, temperature, humidity) {
  const examples = [];
  for (let i = 1; i < phase.length; i++) {
    const hours = (phase[i].time - phase[i - 1].time) / HOUR_MS;
    if (hours < 0.5) continue;
    const time = (phase[i].time + phase[i - 1].time) / 2;
    examples.push({
      moisture: (phase[i].value + phase[i - 1].value) / 2,
      temperature: valueNear(temperature, time),
      humidity: valueNear(humidity, time),
      loss: (phase[i - 1].value - phase[i].value) / hours
    });
  }
  return examples;
}

/** Löst ein kleines lineares Gleichungssystem (Gauß mit Pivotsuche). */
function solve(matrix, vector) {
  const rows = matrix.map((row, i) => [...row, vector[i]]);
  const n = rows.length;
  for (let column = 0; column < n; column++) {
    let pivot = column;
    for (let r = column + 1; r < n; r++) {
      if (Math.abs(rows[r][column]) > Math.abs(rows[pivot][column])) pivot = r;
    }
    [rows[column], rows[pivot]] = [rows[pivot], rows[column]];
    for (let r = 0; r < n; r++) {
      if (r === column) continue;
      const factor = rows[r][column] / rows[column][column];
      for (let c = column; c <= n; c++) rows[r][c] -= factor * rows[column][c];
    }
  }
  return rows.map((row, i) => row[n] / row[i]);
}

/**
 * Bestimmt die Gewichte per linearer Regression. Die Eingangsgrößen werden
 * normiert; ein kleiner Zusatzterm (Ridge) hält die Gewichte bei wenig Daten stabil.
 */
function fitModel(examples, features) {
  const usable = examples.filter(e => features.every(f => e[f] !== null));
  const scales = features.map(feature => {
    const values = usable.map(e => e[feature]);
    const center = mean(values);
    return {
      feature,
      center,
      spread: Math.sqrt(mean(values.map(v => (v - center) ** 2))) || 1,
      min: Math.min(...values),
      max: Math.max(...values)
    };
  });
  const rows = usable.map(e => scales.map(s => (e[s.feature] - s.center) / s.spread));
  const meanLoss = mean(usable.map(e => e.loss));
  const ridge = usable.length * 0.01;
  const matrix = scales.map((_, a) => scales.map((__, b) =>
    rows.reduce((sum, row) => sum + row[a] * row[b], a === b ? ridge : 0)));
  const vector = scales.map((_, a) =>
    rows.reduce((sum, row, i) => sum + row[a] * (usable[i].loss - meanLoss), 0));
  return { meanLoss, scales, weights: solve(matrix, vector) };
}

/** Vorhergesagter Feuchteverlust in der nächsten Stunde. */
function predictLoss(model, conditions) {
  const loss = model.scales.reduce((sum, scale, i) => {
    // Nicht über den gelernten Bereich hinaus hochrechnen.
    const value = Math.min(scale.max, Math.max(scale.min, conditions[scale.feature] ?? scale.center));
    return sum + model.weights[i] * (value - scale.center) / scale.spread;
  }, model.meanLoss);
  return Math.max(MIN_LOSS_PER_HOUR, loss);
}

/** Berechnet den Feuchteverlauf Stunde für Stunde. Index = Stunden ab jetzt. */
function simulate(model, moisture, climate) {
  const values = [moisture];
  for (let hour = 1; hour <= MAX_FORECAST_HOURS; hour++) {
    const previous = values[hour - 1];
    values.push(Math.max(0, previous - predictLoss(model, { moisture: previous, ...climate })));
  }
  return values;
}

/** Stunden bis zum Erreichen der Grenze, innerhalb der Stunde interpoliert. */
function hoursUntil(values, lowerBound) {
  const index = values.findIndex(value => value <= lowerBound);
  if (index < 0) return null;
  if (index === 0) return 0;
  return index - 1 + (values[index - 1] - lowerBound) / (values[index - 1] - values[index]);
}

/** Mittel der letzten 24 Stunden vor einem Zeitpunkt, damit Tag und Nacht einfließen. */
function climateAt(temperature, humidity, time) {
  const recent = samples => {
    const values = samples.filter(s => s.time <= time && s.time > time - 24 * HOUR_MS).map(s => s.value);
    return values.length ? mean(values) : null;
  };
  return { temperature: recent(temperature), humidity: recent(humidity) };
}

/**
 * Einfacher Trend: Gerade durch höchstens die letzten 12 Stunden seit dem Gießen.
 * @param {Sample[]} samples - Zeitlich sortierte Messwerte.
 * @param {number} lowerBound - Grenze der Bodenfeuchte in %.
 * @returns {{state: 'unknown' | 'stable' | 'forecast', hours?: number, slope?: number}}
 */
function forecastTrend(samples, lowerBound) {
  let start = 0;
  for (let i = samples.length - 1; i > 0; i--) {
    if (samples[i].value - samples[i - 1].value > WATERING_RISE) { start = i; break; }
  }
  const latest = samples[samples.length - 1];
  const segment = samples.slice(start)
    .filter(s => s.time >= latest.time - TREND_WINDOW_HOURS * HOUR_MS);
  if (segment.length < 3 || latest.time - segment[0].time < HOUR_MS) return { state: 'unknown' };

  const { slope } = fitLine(segment);
  if (slope > -0.05) return { state: 'stable' };
  if (slope < -MAX_LOSS_PER_HOUR) return { state: 'unknown' };
  return { state: 'forecast', slope, hours: (latest.value - lowerBound) / -slope };
}

/**
 * Lernt aus den gespeicherten Messwerten und prüft das Ergebnis: Jede Phase wird
 * einmal ausgelassen und mit einem Modell aus den übrigen Phasen vorhergesagt.
 * @param {{moisture: Sample[], temperature: Sample[], humidity: Sample[]}} data
 * @returns {{status: 'collecting' | 'worse' | 'ready', phases: number, model?: object,
 *   errorHours?: number, trendErrorHours?: number, relativeError?: number}}
 */
export function trainForecast({ moisture, temperature: rawTemperature, humidity: rawHumidity }) {
  const temperature = removeOutliers(bucket(rawTemperature, HOUR_MS, median), 5);
  const humidity = removeOutliers(bucket(rawHumidity, HOUR_MS, median), 20);
  const phases = findDryingPhases(moisture);
  if (phases.length < MIN_PHASES) return { status: 'collecting', phases: phases.length };

  const examples = phases.map(phase => toExamples(phase, temperature, humidity));
  const all = examples.flat();
  // Eine Klimagröße zählt nur, wenn sie zu fast allen Lernbeispielen vorliegt.
  const features = ['moisture', 'temperature', 'humidity'].filter(feature =>
    all.filter(e => e[feature] !== null).length >= all.length * 0.8);

  const errors = [];
  const trendErrors = [];
  const relativeErrors = [];
  phases.forEach((phase, index) => {
    const others = examples.filter((_, i) => i !== index).flat();
    const model = fitModel(others, features);
    const endLevel = mean(phase.slice(-3).map(p => p.value));
    const endTime = mean(phase.slice(-3).map(p => p.time));
    for (let i = 6; i < phase.length - 6; i += 6) {
      const actual = (endTime - phase[i].time) / HOUR_MS;
      const trend = forecastTrend(phase.slice(0, i + 1), endLevel);
      if (actual < 4 || phase[i].value <= endLevel || trend.state !== 'forecast') continue;
      const climate = climateAt(temperature, humidity, phase[i].time);
      const predicted = hoursUntil(simulate(model, phase[i].value, climate), endLevel) ?? MAX_FORECAST_HOURS;
      errors.push(Math.abs(predicted - actual));
      trendErrors.push(Math.abs(trend.hours - actual));
      relativeErrors.push(Math.abs(predicted - actual) / Math.max(1, predicted));
    }
  });
  if (errors.length < MIN_PHASES) return { status: 'collecting', phases: phases.length };

  const errorHours = mean(errors);
  const trendErrorHours = mean(trendErrors);
  return {
    status: errorHours < trendErrorHours ? 'ready' : 'worse',
    phases: phases.length,
    model: fitModel(all, features),
    errorHours,
    trendErrorHours,
    // In 80 % der Tests war die Abweichung höchstens so groß (Anteil der Vorhersagezeit).
    relativeError: Math.min(0.8, Math.max(0.05, quantile(relativeErrors, 0.8)))
  };
}

/**
 * Schätzt, wie viele Tage der Wasservorrat noch reicht. Nachfüllen und
 * ruckartige Änderungen (Tank entnommen, Sensortest) zählen nicht als Verbrauch.
 * @param {Sample[]} samples - Füllstand in % der letzten Tage.
 * @param {number} currentPercent - Aktueller Füllstand in %.
 * @returns {{state: 'collecting' | 'unused' | 'forecast', days?: number, usedPerDay?: number, observedDays?: number}}
 */
export function forecastTank(samples, currentPercent) {
  const hourly = bucket(samples, HOUR_MS, median);
  let used = 0;
  let hours = 0;
  let segment = [];
  const finish = () => {
    if (segment.length >= 6) {
      const duration = (segment[segment.length - 1].time - segment[0].time) / HOUR_MS;
      if (duration >= 12) {
        // Ränder mitteln: Der Füllstandssensor schwankt um einige Prozentpunkte.
        used += median(segment.slice(0, 5).map(s => s.value)) - median(segment.slice(-5).map(s => s.value));
        hours += duration;
      }
    }
    segment = [];
  };
  for (const point of hourly) {
    const previous = segment[segment.length - 1];
    if (previous && (point.time - previous.time > 12 * HOUR_MS ||
        point.value - previous.value > 5 || previous.value - point.value > 25)) finish();
    segment.push(point);
  }
  finish();

  if (hours < 48) return { state: 'collecting' };
  if (used < 3) return { state: 'unused' };
  const usedPerDay = used / (hours / 24);
  return { state: 'forecast', days: currentPercent / usedPerDay, usedPerDay, observedDays: hours / 24 };
}

/**
 * Hält Messwerte und gelerntes Modell und liefert daraus die aktuelle Prognose.
 */
export function createForecaster() {
  /** @type {Sample[]} */
  let recent = [];
  let temperature = [];
  let humidity = [];
  let water = [];
  /** @type {Sample | null} */
  let latestWater = null;
  let training = { status: 'loading', phases: 0 };

  return {
    /** Ergänzt einen live empfangenen Feuchtewert. */
    addMoisture(value, time = Date.now()) {
      recent.push({ time, value });
      if (recent[0].time < time - LIVE_WINDOW_MS - HOUR_MS) {
        recent = recent.filter(s => s.time >= time - LIVE_WINDOW_MS);
      }
    },

    /** Merkt sich den live empfangenen Füllstand in %. */
    addWater(value, time = Date.now()) {
      latestWater = { time, value };
    },

    /** Übernimmt den gespeicherten Verlauf der letzten 24 Stunden. */
    setRecent(history) {
      const levels = toSamples(history.waterLevel);
      const lastLevel = levels[levels.length - 1];
      if (lastLevel && !(latestWater?.time > lastLevel.time)) latestWater = lastLevel;
      const stored = toSamples(history.moisture);
      const lastStored = stored.length ? stored[stored.length - 1].time : -Infinity;
      recent = [...stored, ...recent.filter(s => s.time > lastStored)];
    },

    /** Lernt aus dem Langzeitverlauf neu. */
    train(history) {
      temperature = toSamples(history.airTemperature);
      humidity = toSamples(history.airHumidity);
      water = toSamples(history.waterLevel);
      training = trainForecast({ moisture: toSamples(history.moisture), temperature, humidity });
    },

    /** Ohne Langzeitdaten bleibt ein bereits gelerntes Modell in Gebrauch. */
    trainingFailed() {
      if (!training.model) training = { status: 'error', phases: 0 };
    },

    getTraining: () => training,

    /** Trendschätzung zum Wasservorrat, curve enthält Stundenwerte für höchstens 7 Tage. */
    getTank(now = Date.now()) {
      if (!latestWater) return { state: 'unknown' };
      if (now - latestWater.time > STALE_AFTER_MS) return { state: 'stale' };
      const { time, value } = latestWater;
      const tank = forecastTank(water, value);
      if (tank.state !== 'forecast') return tank;
      const hours = Math.min(MAX_TANK_CURVE_HOURS, Math.ceil(tank.days * 24));
      return {
        ...tank,
        time: time + tank.days * 24 * HOUR_MS,
        curve: Array.from({ length: hours + 1 }, (_, hour) => ({
          time: time + hour * HOUR_MS,
          value: Math.max(0, value - tank.usedPerDay * hour / 24)
        }))
      };
    },

    /**
     * @param {number} lowerBound - Grenze, bei der gegossen wird, in %.
     * @returns {{
     *   state: 'unknown' | 'stale' | 'saturated' | 'now' | 'stable' | 'forecast',
     *   source?: 'model' | 'trend', time?: number, hours?: number, marginHours?: number,
     *   curve?: {time: number, value: number, low: number, high: number}[]
     * }} hours zählt ab dem letzten Messwert, curve enthält Stundenwerte.
     */
    getForecast(lowerBound, now = Date.now()) {
      const samples = bucket(recent.filter(s => s.time >= now - LIVE_WINDOW_MS), LIVE_BUCKET_MS, median);
      if (!samples.length) return { state: 'unknown' };
      const latest = samples[samples.length - 1];
      if (now - latest.time > STALE_AFTER_MS) return { state: 'stale' };
      if (latest.value < lowerBound) return { state: 'now' };
      if (latest.value >= SENSOR_MAX) return { state: 'saturated' };

      // Springt der Messwert ständig, wäre jede Hochrechnung Zufall.
      const lastHours = samples.filter(s => s.time >= latest.time - 3 * HOUR_MS);
      const jumps = lastHours.filter((s, i) => i > 0 && s.value - lastHours[i - 1].value > WATERING_RISE);
      if (jumps.length >= 3) return { state: 'unknown' };

      if (training.status === 'ready') {
        const climate = climateAt(temperature, humidity, now);
        const values = simulate(training.model, latest.value, climate);
        const hours = hoursUntil(values, lowerBound);
        const error = training.relativeError;
        // Unsicherheit als schnelleres bzw. langsameres Austrocknen desselben Verlaufs.
        const valueAt = hour => {
          const index = Math.min(values.length - 1, Math.floor(hour));
          const next = Math.min(values.length - 1, index + 1);
          return values[index] + (values[next] - values[index]) * (hour - index);
        };
        const curve = values.map((value, hour) => ({
          time: latest.time + hour * HOUR_MS,
          value,
          low: valueAt(hour / (1 - error)),
          high: valueAt(hour / (1 + error))
        }));
        if (hours === null) return { state: 'stable', source: 'model', curve };
        return {
          state: 'forecast', source: 'model', hours, curve,
          time: latest.time + hours * HOUR_MS,
          marginHours: Math.max(1, hours * error)
        };
      }

      const trend = forecastTrend(samples, lowerBound);
      if (trend.state !== 'forecast') return { state: trend.state, source: 'trend' };
      const curve = Array.from({ length: MAX_FORECAST_HOURS + 1 }, (_, hour) => {
        const value = Math.max(0, latest.value + trend.slope * hour);
        return { time: latest.time + hour * HOUR_MS, value, low: value, high: value };
      });
      return {
        state: 'forecast', source: 'trend', hours: trend.hours, curve,
        time: latest.time + trend.hours * HOUR_MS
      };
    }
  };
}
