/**
 * @file forecastText.js
 * Texte zur Gießvorhersage für Sollwert-Fenster, Verlauf und Wasservorrat.
 */
import { MIN_PHASES } from './forecast.js';

const DAY_MS = 24 * 3600 * 1000;

function formatDecimal(value) {
  return value.toLocaleString('de-DE', { maximumFractionDigits: value < 10 ? 1 : 0 });
}

/** Zeitpunkt in Alltagssprache, z. B. „morgen, ca. 18 Uhr“. */
export function formatForecastTime({ time, hours }, now = Date.now()) {
  if (time <= now) return 'jetzt';
  if (hours > 7 * 24) return `in ca. ${Math.round(hours / 24)} Tagen`;
  const date = new Date(time);
  if (date.getMinutes() >= 30) date.setHours(date.getHours() + 1);
  const midnight = value => new Date(value).setHours(0, 0, 0, 0);
  const days = Math.round((midnight(date) - midnight(now)) / DAY_MS);
  const day = days === 0 ? 'heute' : days === 1 ? 'morgen' :
    date.toLocaleDateString('de-DE', { weekday: 'long' });
  return `${day}, ca. ${date.getHours()} Uhr`;
}

/** Unsicherheit, ab zwei Tagen in Tagen statt Stunden. */
export function formatMargin(hours) {
  return hours < 48 ? `± ${Math.round(hours)} Std.` : `± ${formatDecimal(hours / 24)} Tage`;
}

/** Erklärt unter dem Verlauf, woher die Prognose kommt und wie genau sie ist. */
export function describeTraining(training) {
  const hours = value => `${formatDecimal(value)} Std.`;
  switch (training.status) {
    case 'ready':
      return `KI-Prognose: aus ${training.phases} Austrocknungsphasen gelernt, im Test im Schnitt ` +
        `${hours(training.errorHours)} daneben (einfacher Trend: ${hours(training.trendErrorHours)}).`;
    case 'worse':
      return `Trendschätzung: Das KI-Modell aus ${training.phases} Austrocknungsphasen ist im Test noch nicht ` +
        `genauer (${hours(training.errorHours)} statt ${hours(training.trendErrorHours)} daneben).`;
    case 'collecting':
      return training.phases < MIN_PHASES
        ? `Trendschätzung: Für die KI-Prognose sind erst ${training.phases} von ${MIN_PHASES} Austrocknungsphasen aufgezeichnet.`
        : 'Trendschätzung: Für den Test der KI-Prognose sind die Austrocknungsphasen noch zu kurz.';
    case 'error':
      return 'Trendschätzung: Die Langzeitdaten für die KI-Prognose konnten nicht geladen werden.';
    default:
      return 'Langzeitdaten für die KI-Prognose werden geladen …';
  }
}

/** Satz unter dem Wasserdiagramm: Reichweite und Grundlage der Schätzung. */
export function describeTankChart(tank) {
  switch (tank.state) {
    case 'forecast': {
      const until = tank.days <= 60
        ? ` (bis etwa ${new Date(tank.time).toLocaleDateString('de-DE', { day: 'numeric', month: 'long' })})`
        : '';
      return `${describeTank(tank)}${until}. Trendschätzung aus dem Verbrauch von ` +
        `${Math.round(tank.observedDays)} Tagen: ${formatDecimal(tank.usedPerDay)} % pro Tag.`;
    }
    case 'collecting': return 'Keine Prognose: Für den Verbrauch fehlen noch mindestens 2 Tage ruhiger Verlauf.';
    case 'unused': return 'Keine Prognose: Bisher wurde kaum Wasser verbraucht.';
    case 'stale': return 'Keine Prognose: Der letzte Messwert ist über 6 Stunden alt.';
    default: return 'Keine Prognose: Es liegt kein Füllstand vor.';
  }
}

/** Reichweite des Wasservorrats. Leerer Text, solange kein Füllstand bekannt ist. */
export function describeTank(tank) {
  if (tank.state === 'collecting') return 'Reichweite: noch zu wenig Verlauf';
  if (tank.state === 'unused') return 'Reichweite: bisher kaum Verbrauch';
  if (tank.state !== 'forecast') return '';
  if (tank.days < 1) return 'Reicht noch weniger als 1 Tag';
  if (tank.days > 60) return 'Reicht noch über 60 Tage';
  const days = Math.round(tank.days);
  return `Reicht noch etwa ${days} ${days === 1 ? 'Tag' : 'Tage'}`;
}
