/*
  Digitaler Zwins - Plantpot ESP32 + DHT22 (AM2302)
  Arduino IDE: ESP32 Dev Module (klassischer ESP32-WROOM-32, 30 Pins, CP2102)
  Bibliotheken: WiFiManager (tzapu), PubSubClient, ArduinoJson (6.x/7.x),
    DHT sensor library (Adafruit) + Adafruit Unified Sensor.
  Serial Monitor: 115200 baud, Zeilenende "Neue Zeile" oder "Beide NL & CR".

  ANSCHLUESSE (Beschriftung auf dem fotografierten Board):
    HC-SR04: TRIG D21, ECHO D22 ueber 2.2k/3.3k Spannungsteiler, VCC 5V, GND.
      Sensor trocken und senkrecht nach unten montieren, voller Tank >=3 cm Abstand.
    Boden analog: AO D34, VCC 3V3 (wenn Sensor dafuer geeignet), GND.
    DHT22 Modul V182: + -> 3V3, out -> D27, - -> GND.
      Falls kein Pull-up auf Modul: 4.7-10 kOhm zwischen out und 3V3.
    Pumpe: D26 -> geeigneter 3.3V-Logic-Level-MOSFET mit Gate-Pulldown;
      separate passende DC-Pumpenversorgung; gemeinsame Masse; Freilaufdiode.
    D25 bleibt fuer spaetere LED-Steuerung frei. GPIO niemals mit 5 V beschalten.

  Boden: feste bisherige Referenzwerte 2200 (trocken) und 600 (nass).
    Prozentwerte sind Schaetzwerte; AUTO ohne manuelle Kalibrierung.
  Wasser: HC-SR04, 5 Echo-Messungen pro Messung, Median aus >=3 konsistenten Werten.
    Feste Anzeige: 16.8 / 12.8 / 4.8 cm fuer 0 / 800 / 1800 ml.
    4.8 cm voll gemessen, die anderen Abstaende aus der bisherigen Geometrie geschaetzt.
    Pumpenfreigabe ab geschaetzten 200 ml.
    Messung alle 1 s. Intern 5 Echos, stabile Echogruppe sofort per MQTT senden.
    3 frische Vorpruefungen vor jedem Pumpenstart. Alle Sensoren pausieren
    beim Pumpen und 10 s danach; MQTT sendet waehrenddessen eingefrorene Messwerte.
    KEINE Wasserueberwachung beim Pumpen: nur beaufsichtigt testen, unabhaengigen
    Trockenlaufschutz vor unbeaufsichtigtem Betrieb installieren.
  MQTT-Topics, Broker und Zugangsdaten unveraendert. TLS ohne Zertifikatspruefung
    wie im bisherigen Prototyp; nicht fuer produktiven Einsatz.
*/
#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <esp_timer.h>
#include <esp_system.h>
#include <driver/gpio.h>
#include <WiFiManager.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <DHT.h>
#include <math.h>

// ---------- USER SETTINGS ----------
const char* MQTT_HOST = "a8b27778.ala.eu-central-1.emqxsl.com";
const uint16_t MQTT_PORT = 8883;
const char* MQTT_USER = "esp32";
const char* MQTT_PASSWORD = "esp32";
const char* DEVICE_ID = "01"; // Each device needs a unique ID in production.

// Pumpenausgang D26 steuert die bestehende aktive-HIGH MOSFET-Schaltung.
const bool WATER_SENSOR_REQUIRED = true;
const bool ALLOW_INSECURE_TLS_FOR_PROTOTYPE = true; // Test only! use CA cert in production.

const uint8_t PIN_PUMP = 26; // D26
const uint8_t PIN_SOIL = 34; // D34, ADC1 funktioniert bei WLAN
const uint8_t PIN_TRIG = 21; // D21
const uint8_t PIN_ECHO = 22; // D22, NUR ueber 5V->3V Spannungsteiler
const uint8_t PIN_DHT = 27;  // D27
// D25 fuer eine spaetere LED-Steuerung reserviert (noch kein Ausgang aktiv).
#define DHT_TYPE DHT22
DHT dht(PIN_DHT, DHT_TYPE);
// Feste Referenzen wie bisher; keine Kalibrierung notwendig.
const int soilDry = 2200;
const int soilWet = 600;
esp_timer_handle_t pumpCutoffTimer = nullptr;
bool pumpCutoffReady = false;
portMUX_TYPE pumpOutputMux = portMUX_INITIALIZER_UNLOCKED;
bool pumpOutputArmed = false; // nur unter pumpOutputMux anfassen
char serialCommand[48] = {};
uint8_t serialCommandLength = 0;
bool serialCommandOverflow = false;

// HC-SR04 Wasserstand. Keine I2C-Abhaengigkeit mehr.
const uint16_t TANK_CAPACITY_ML = 1800;
const uint16_t DEFAULT_EMPTY_MM = 168; // aus 13 cm leer und neuem Vollabstand abgeleitet
const uint16_t DEFAULT_800ML_MM = 128; // analog aus bisher 9 cm bei 800 ml
const uint16_t DEFAULT_FULL_MM = 40; // gemessen: 4.8 cm bei vollem Tank
const uint16_t WATER_MIN_VOLUME_ML = 200; // Pumpe sperren unter 200 ml
const uint8_t WATER_ECHO_SAMPLES = 5;
const int WATER_TOLERANCE_MM = 3;
const uint8_t WATER_FILTER_SIZE = 5;
const uint8_t WATER_DISPLAY_CONFIRMATIONS = 1; // jede stabile Echogruppe sofort publizieren
const uint8_t WATER_MIN_SAMPLES = 3;
const uint32_t WATER_STALE_MS = 10000; // Frische der unmittelbaren Startpruefung
const uint32_t WATER_READ_INTERVAL_MS = 1000; // regulaere Wassermessung alle 1 s
const uint32_t WATER_PRECHECK_INTERVAL_MS = 1000; // schnelle Pumpen-Startpruefung
const uint32_t WATER_SETTLE_AFTER_PUMP_MS = 10000; // alle Sensoren 10 s nach Pumpenende pausieren
const uint32_t WATER_DISPLAY_MAX_AGE_MS = 120000; // alte Anzeige nach 2 min ohne Bestaetigung ungueltig
const uint32_t WATER_PUBLISH_MS = 3000;
const uint32_t SOIL_PUBLISH_MS = 2000;
const uint32_t MQTT_RETRY_MS = 5000;
const uint32_t SENSOR_READ_MS = 1000; // Bodenmessung unveraendert
const uint32_t AIR_READ_MS = 3000; // DHT22 nicht zu haeufig auslesen
const uint32_t AIR_STALE_MS = 9000;

WiFiClientSecure secureClient;
PubSubClient mqtt(secureClient);
WiFiManager wifiManager;

String baseTopic;
String tMoisture, tWaterLevel, tWaterStatus, tPumpAvailability, tWaterDiagnostic;
String tAirHumidity, tAirTemperature;
String tPumpState, tPumpCommand, tPumpModeSet, tPumpConfigSet, tPumpConfigState, tPumpDiagnostic;

bool pumpRunning = false;
bool pumpNetworkLossLogged = false;
bool pumpStartPending = false;
bool pendingPumpAuto = false;
uint32_t pendingPumpDuration = 0;
uint8_t precheckSamples = 0;
bool waterBurstRequested = true; // erste Messreihe nach Boot
bool waterBurstActive = false;
uint32_t lastWaterReadAt = 0;
bool waterReadEver = false;
bool lastWaterSampleKnown = false;
bool lastWaterSampleSafe = false;
uint32_t lastWaterSampleAt = 0;
uint32_t lastWaterDisplayAt = 0;
bool autoMode = false;
uint32_t pumpStartedAt = 0;
uint32_t pumpRunDuration = 0;
uint32_t lastPumpStopAt = 0;
uint32_t lastMqttAttempt = 0;
uint32_t lastSensorRead = 0;
uint32_t lastSoilPublish = 0;
uint32_t lastWaterPublish = 0;
uint32_t lastWaterValidAt = 0;
uint32_t lastAirRead = 0;
uint32_t lastAirPublish = 0;
uint32_t lastAirValidAt = 0;
uint8_t autoCycles = 0;

int soilRaw = 0;
int soilPct = 0;
bool waterValid = false;
uint8_t waterPct = 0;
uint16_t waterVolumeMl = 0;
uint16_t waterFilteredSafeMl = 0;
uint16_t waterDistanceMm = 0;
const uint16_t waterEmptyMm=DEFAULT_EMPTY_MM, water800MlMm=DEFAULT_800ML_MM, waterFullMm=DEFAULT_FULL_MM;
bool lastEchoOk = false;
uint32_t lastEchoUs[WATER_ECHO_SAMPLES] = {};
uint16_t lastEchoMm[WATER_ECHO_SAMPLES] = {};
uint8_t lastEchoValidCount=0, lastEchoConsistentCount=0;
bool waterDisplayValid = false;
uint16_t waterDisplayDistanceMm = 0, waterDisplayCandidate = 0;
uint32_t waterDisplayCandidateSum = 0;
uint8_t waterDisplayCandidateCount = 0;
uint16_t waterHistory[WATER_FILTER_SIZE] = {};
uint8_t waterHistoryCount = 0, waterHistoryCursor = 0;
// Eingefrorene Gueltigkeit verhindert ein "offline"/Ungueltig-Flackern am Dashboard.
bool frozenAirFresh = false;
bool frozenWaterDisplayFresh = false;
bool frozenWaterStatusKnown = false;
bool airValid = false;
float airTemperature = NAN;
float airHumidity = NAN;

int thresholdPct = 30;
uint32_t durationMs = 5000;
uint32_t pauseMs = 60000;
int maxCycles = 3;

String recentRequestIds[8];
uint8_t requestCursor = 0;
// Echo-Aussetzer werden als ungueltig behandelt; nie als voller Tank.
uint8_t consecutiveWaterFailures = 0;
const uint8_t MAX_WATER_FAILURES = 3;

bool timeElapsed(uint32_t now, uint32_t then, uint32_t ms) {
  return (uint32_t)(now - then) >= ms;
}

String topic(const char* suffix) { return baseTopic + suffix; }

String esp32Id() {
  // Alle 48 Bits der eFuse-MAC nutzen (keine Kollision durch Abschneiden).
  uint64_t mac = ESP.getEfuseMac();
  char id[13];
  snprintf(id, sizeof(id), "%04X%08lX", (unsigned)((mac >> 32) & 0xFFFF),
           (unsigned long)(mac & 0xFFFFFFFFULL));
  return String(id);
}

// ESP32-Timer laeuft in einem eigenen Systemtask. Schaltet den Ausgang auch
// dann ab, wenn gerade TLS/MQTT die Hauptschleife kurz blockiert. KEIN
// unabhaengiger Hardware-Notaus; bei einem MCU-Ausfall nicht garantiert.
void deenergizePumpOutput() {
  portENTER_CRITICAL(&pumpOutputMux);
  pumpOutputArmed = false;
  gpio_set_level((gpio_num_t)PIN_PUMP, 0);
  portEXIT_CRITICAL(&pumpOutputMux);
}

void pumpCutoffCallback(void*) {
  deenergizePumpOutput();
}

void initPumpCutoff() {
  esp_timer_create_args_t args = {};
  args.callback = &pumpCutoffCallback;
  args.dispatch_method = ESP_TIMER_TASK;
  args.name = "pump-cutoff";
  pumpCutoffReady = esp_timer_create(&args, &pumpCutoffTimer) == ESP_OK;
  if (!pumpCutoffReady) Serial.println(F("FEHLER: Pumpen-Timer nicht bereit, Pumpe gesperrt."));
}

void publishState() {
  if (!mqtt.connected()) return;
  StaticJsonDocument<160> doc;
  doc["running"] = pumpRunning;
  doc["mode"] = autoMode ? "auto" : "manual";
  char payload[160];
  serializeJson(doc, payload, sizeof(payload));
  mqtt.publish(tPumpState.c_str(), payload, true);
}

void publishConfig() {
  if (!mqtt.connected()) return;
  StaticJsonDocument<192> doc;
  doc["thresholdPct"] = thresholdPct;
  doc["durationMs"] = durationMs;
  doc["pauseMs"] = pauseMs;
  doc["maxCycles"] = maxCycles;
  char payload[192];
  serializeJson(doc, payload, sizeof(payload));
  mqtt.publish(tPumpConfigState.c_str(), payload, true);
}

void publishPumpDiagnostic(const char* event, const char* reason) {
  Serial.printf("PUMP DIAG: %s - %s | waterValid=%d waterPct=%u%% | auto=%d | running=%d\n",
    event, reason, waterValid, waterPct, autoMode, pumpRunning);
  if (!mqtt.connected()) return;
  StaticJsonDocument<256> doc;
  doc["event"] = event;
  doc["reason"] = reason;
  doc["waterValid"] = waterValid;
  doc["waterPct"] = waterPct;
  doc["running"] = pumpRunning;
  doc["mode"] = autoMode ? "auto" : "manual";
  doc["requestedMs"] = pumpRunDuration;
  doc["elapsedMs"] = pumpStartedAt ? (uint32_t)(millis() - pumpStartedAt) : 0;
  char payload[256];
  serializeJson(doc, payload, sizeof(payload));
  mqtt.publish(tPumpDiagnostic.c_str(), payload, false);
}

void stopPump(const char* reason) {
  if (pumpStartPending) {
    pumpStartPending = false;
    precheckSamples = 0;
    waterBurstRequested = true;
    publishPumpDiagnostic("cancelled", reason);
  }
  if (!pumpRunning) return;
  deenergizePumpOutput();
  if (pumpCutoffReady) esp_timer_stop(pumpCutoffTimer); // Timer kann bereits abgelaufen sein
  pumpRunning = false;
  lastPumpStopAt = millis();
  waterBurstActive = false;
  waterBurstRequested = true; // nach Ruhezeit neue Messreihe
  waterDisplayCandidateCount = 0;
  Serial.printf("Pumpe AUS: %s | Zeit bis Status-AUS: %lu ms | Soll: %lu ms\n",
    reason, (unsigned long)(millis() - pumpStartedAt), (unsigned long)pumpRunDuration);
  Serial.println(F("Sensoren eingefroren: 10 s Ruhezeit nach Pumpenende."));
  publishState();
  publishPumpDiagnostic("stopped", reason);
}

// Netzwerkfehler stoppen einen bereits gestarteten Pumpenlauf nicht.
void servicePumpDeadlineAndConnection(bool networkOnline, uint32_t now) {
  if (!pumpRunning) return;
  if (timeElapsed(now, pumpStartedAt, pumpRunDuration)) {
    stopPump("Laufzeit erreicht");
    return;
  }
  if (!networkOnline && !pumpNetworkLossLogged) {
    pumpNetworkLossLogged = true;
    Serial.println(F("WLAN/MQTT offline: Pumpe laeuft lokal bis zum Zeitende."));
  }
}

bool waterReadingFresh() {
  return waterValid && !timeElapsed(millis(), lastWaterValidAt, WATER_STALE_MS);
}

bool waterSettling() {
  return lastPumpStopAt != 0 &&
         !timeElapsed(millis(), lastPumpStopAt, WATER_SETTLE_AFTER_PUMP_MS);
}

bool sensorMeasurementsPaused() {
  return pumpRunning || waterSettling();
}

bool airReadingFresh() {
  if (sensorMeasurementsPaused()) return frozenAirFresh;
  return airValid && !timeElapsed(millis(), lastAirValidAt, AIR_STALE_MS);
}

bool waterDisplayFresh() {
  if (sensorMeasurementsPaused()) return frozenWaterDisplayFresh;
  return waterDisplayValid && !timeElapsed(millis(), lastWaterDisplayAt, WATER_DISPLAY_MAX_AGE_MS);
}

bool waterLastStatusKnown() {
  if (sensorMeasurementsPaused()) return frozenWaterStatusKnown;
  return lastWaterSampleKnown &&
         !timeElapsed(millis(), lastWaterSampleAt, WATER_DISPLAY_MAX_AGE_MS);
}

bool waterSafe() {
  if (!WATER_SENSOR_REQUIRED) return true;
  return waterReadingFresh() && waterFilteredSafeMl >= WATER_MIN_VOLUME_ML && lastWaterSampleSafe;
}

// Ausschliesslich fuer die frische Vorpruefung vor dem physischen Start.
// Der Sensor wird beim Motorlauf NICHT abgefragt; Trockenlaufschutz in dieser
// Phase waere nur mit unabhaengigem Hardware-Schutz moeglich.
bool waterSafeForStart() {
  return waterSafe() && (!WATER_SENSOR_REQUIRED ||
         (lastEchoOk && lastWaterSampleKnown && lastWaterSampleSafe));
}

// Startbefehl nur vormerken; die Pumpe bleibt waehrend der Vorpruefung AUS.
bool startPump(uint32_t requestedMs, bool fromAuto) {
  if (pumpRunning || pumpStartPending) {
    publishPumpDiagnostic("ignored", "Pumpe laeuft oder Vorpruefung aktiv");
    return false;
  }
  if (!pumpCutoffReady) {
    publishPumpDiagnostic("rejected", "Pumpen-Timer nicht bereit");
    return false;
  }
  if (requestedMs < 500 || requestedMs > 10000) {
    publishPumpDiagnostic("rejected", "Ungueltige Laufzeit (500-10000 ms)");
    return false;
  }
  pumpStartPending = true;
  pendingPumpDuration = requestedMs;
  pendingPumpAuto = fromAuto;
  precheckSamples = 0;
  if (waterBurstActive) waterBurstRequested = true;
  waterBurstActive = false;
  waterDisplayCandidateCount = 0;
  Serial.println(F("Pumpe: Start angefordert, drei frische Messungen vor Start."));
  publishPumpDiagnostic("precheck", "Warte auf sichere Wasserstandsmessungen");
  return true;
}

void energizePump() {
  // Nur nach drei gueltigen, ausreichend hohen Einzelmessungen aufgerufen.
  const bool fromAuto = pendingPumpAuto;
  pumpRunDuration = pendingPumpDuration;
  pumpStartPending = false;
  precheckSamples = 0;
  // Vor dem physischen Start die Gueltigkeit der letzten Sensorwerte sichern.
  // Rohwerte und Messwerte selbst werden im gesamten Haltefenster nicht veraendert.
  frozenAirFresh = airReadingFresh();
  frozenWaterDisplayFresh = waterDisplayFresh();
  frozenWaterStatusKnown = waterLastStatusKnown();
  pumpStartedAt = millis();
  pumpNetworkLossLogged = false;
  pumpRunning = true;
  // Lokaler Timer: laeuft auch ohne WLAN/MQTT. Keine Netzverbindung
  // ist nach dem physischen Start erforderlich.
  // Erst Timer scharf schalten, dann GPIO aktivieren. Wenn der Timer in
  // der Zwischenzeit schon ablaeuft, bleibt der Ausgang sicher LOW.
  portENTER_CRITICAL(&pumpOutputMux);
  pumpOutputArmed = true;
  portEXIT_CRITICAL(&pumpOutputMux);
  if (esp_timer_start_once(pumpCutoffTimer, (uint64_t)pumpRunDuration * 1000ULL) != ESP_OK) {
    deenergizePumpOutput();
    pumpCutoffReady = false;
    stopPump("Pumpen-Timer Startfehler, Pumpe gesperrt");
    if (fromAuto) { autoMode = false; publishState(); }
    return;
  }
  portENTER_CRITICAL(&pumpOutputMux);
  const bool outputEnabled = pumpOutputArmed;
  if (outputEnabled) gpio_set_level((gpio_num_t)PIN_PUMP, 1);
  portEXIT_CRITICAL(&pumpOutputMux);
  if (!outputEnabled) {
    stopPump("Timer bereits abgelaufen, Pumpe nicht eingeschaltet");
    if (fromAuto) { autoMode = false; publishState(); }
    return;
  }
  if (fromAuto) ++autoCycles;
  Serial.printf("Pumpe EIN (%s), %lu ms | alle Sensoren bis 10 s nach Pumpenende pausiert\n",
                fromAuto ? "auto" : "manual", (unsigned long)pumpRunDuration);
  publishState();
  publishPumpDiagnostic("started", "Pumpenstart nach Vorpruefung; keine Messung beim Lauf");
}

// Ultraschall: 5 Einzelmessungen, von denen mindestens 3 konsistent sein muessen.
void resetWaterFilter() {
  waterValid = false;
  waterHistoryCount = 0;
  waterHistoryCursor = 0;
  waterFilteredSafeMl = 0;
  waterVolumeMl = 0;
  waterPct = 0;
  lastWaterSampleKnown = false;
  lastWaterSampleSafe = false;
}

void invalidateWaterDisplay() {
  waterDisplayValid = false;
  waterDisplayDistanceMm = 0;
  waterDisplayCandidate = 0;
  waterDisplayCandidateCount = 0;
  waterDisplayCandidateSum = 0;
}

// Stueckweise linear: 0 ml -> 800 ml -> 1800 ml, aus realen Referenzabstaenden.
uint16_t distanceToVolumeMl(uint16_t mm) {
  if (mm >= waterEmptyMm) return 0;
  if (mm <= waterFullMm) return TANK_CAPACITY_ML;
  if (mm >= water800MlMm) {
    const uint32_t span = waterEmptyMm - water800MlMm;
    return (uint16_t)(((uint32_t)(waterEmptyMm - mm) * 800U + span/2U) / span);
  }
  const uint32_t span = water800MlMm - waterFullMm;
  return (uint16_t)(800U + ((uint32_t)(water800MlMm - mm) * 1000U + span/2U) / span);
}

uint8_t volumeToTankPercent(uint16_t volumeMl) {
  if (volumeMl >= TANK_CAPACITY_ML) return 100;
  return (uint8_t)(((uint32_t)volumeMl * 100U + TANK_CAPACITY_ML/2U) / TANK_CAPACITY_ML);
}

uint16_t heightMm(uint16_t mm) {
  if (mm >= waterEmptyMm) return 0;
  if (mm <= waterFullMm) return waterEmptyMm - waterFullMm;
  return waterEmptyMm - mm;
}

bool distanceInTankRange(uint16_t mm) {
  return (int)mm >= (int)waterFullMm - WATER_TOLERANCE_MM &&
         (int)mm <= (int)waterEmptyMm + WATER_TOLERANCE_MM;
}

// Standard-HC-SR04: ein 10-us-Impuls auf TRIG; ECHO ueber Spannungsteiler.
// Timeout liefert 0, und wird immer als fehlende Messung behandelt, nie als voll.
bool measureUltrasonic(uint16_t& medianMm) {
  uint16_t sorted[WATER_ECHO_SAMPLES] = {};
  uint8_t count = 0;
  lastEchoValidCount = 0;
  lastEchoConsistentCount = 0;
  for (uint8_t i = 0; i < WATER_ECHO_SAMPLES; ++i) {
    digitalWrite(PIN_TRIG, LOW);
    delayMicroseconds(3);
    digitalWrite(PIN_TRIG, HIGH);
    delayMicroseconds(12);
    digitalWrite(PIN_TRIG, LOW);
    const uint32_t us = pulseIn(PIN_ECHO, HIGH, 26000UL);
    lastEchoUs[i] = us;
    const uint32_t mm = (us * 343UL + 1000UL) / 2000UL;
    lastEchoMm[i] = 0;
    if (us != 0 && mm >= 20 && mm <= 4000) {
      lastEchoMm[i] = (uint16_t)mm;
      sorted[count++] = (uint16_t)mm;
    }
    if (i + 1 < WATER_ECHO_SAMPLES) delay(65);
  }
  lastEchoValidCount = count;
  if (count < 3) return false;
  for (uint8_t i = 1; i < count; ++i) {
    uint16_t v = sorted[i]; int j = i - 1;
    while (j >= 0 && sorted[j] > v) { sorted[j + 1] = sorted[j]; --j; }
    sorted[j + 1] = v;
  }
  medianMm = sorted[count/2];
  for (uint8_t i = 0; i < count; ++i)
    if (abs((int)sorted[i] - (int)medianMm) <= WATER_TOLERANCE_MM) ++lastEchoConsistentCount;
  return lastEchoConsistentCount >= 3;
}

uint16_t medianSafeVolume(uint16_t sample) {
  waterHistory[waterHistoryCursor] = sample;
  waterHistoryCursor = (waterHistoryCursor + 1) % WATER_FILTER_SIZE;
  if (waterHistoryCount < WATER_FILTER_SIZE) ++waterHistoryCount;
  uint16_t sorted[WATER_FILTER_SIZE];
  for (uint8_t i = 0; i < waterHistoryCount; ++i) sorted[i] = waterHistory[i];
  for (uint8_t i = 1; i < waterHistoryCount; ++i) {
    uint16_t v=sorted[i]; int j=i-1;
    while (j >= 0 && sorted[j] > v) { sorted[j + 1] = sorted[j]; --j; }
    sorted[j + 1] = v;
  }
  return sorted[(waterHistoryCount - 1)/2];
}

void updateWaterDisplay(uint16_t mm) {
  // Bereits durch 5 Einzel-Echos (mind. 3 konsistent) stabilisierte Messung.
  // Keine weitere Wartezeit: Prozent und Volumen sofort fuer MQTT uebernehmen.
  waterDisplayDistanceMm = mm;
  waterDisplayValid = true;
  lastWaterDisplayAt = millis();
  waterDisplayCandidate = mm;
  waterDisplayCandidateSum = mm;
  waterDisplayCandidateCount = WATER_DISPLAY_CONFIRMATIONS;
}

bool readWater(bool forDisplay) {
  if (pumpRunning || waterSettling()) return false;
  if (waterValid && !waterReadingFresh()) {
    resetWaterFilter(); waterDisplayCandidateCount = 0;
  }
  uint16_t measuredMm = 0;
  waterReadEver = true;
  lastWaterReadAt = millis(); // Takt von Messbeginn zu Messbeginn
  lastEchoOk = measureUltrasonic(measuredMm);
  waterDistanceMm = lastEchoOk ? measuredMm : 0;
  if (!lastEchoOk || !distanceInTankRange(measuredMm)) {
    if (consecutiveWaterFailures < 255) ++consecutiveWaterFailures;
    resetWaterFilter(); waterDisplayCandidateCount = 0;
    if (consecutiveWaterFailures >= MAX_WATER_FAILURES) invalidateWaterDisplay();
    return false;
  }
  consecutiveWaterFailures = 0;
  waterVolumeMl = distanceToVolumeMl(measuredMm);
  waterPct = volumeToTankPercent(waterVolumeMl);
  // Exakte gewuenschte Software-Schwelle 200 ml auf dem gefilterten Schaetzwert.
  // Drei frische gueltige Vorpruefungen muessen mindestens 200 ml ergeben.
  const uint16_t safeMl = waterVolumeMl;
  waterFilteredSafeMl = medianSafeVolume(safeMl);
  waterValid = waterHistoryCount >= WATER_MIN_SAMPLES;
  if (waterValid) lastWaterValidAt = millis();
  lastWaterSampleKnown = true;
  lastWaterSampleSafe = safeMl >= WATER_MIN_VOLUME_ML;
  lastWaterSampleAt = millis();
  if (forDisplay) updateWaterDisplay(measuredMm);
  return true;
}

void logWaterRaw() {
  Serial.println(F("----- HC-SR04 Wasser / Echo-Rohwerte -----"));
  for (uint8_t i = 0; i < WATER_ECHO_SAMPLES; ++i) {
    if (lastEchoMm[i])
      Serial.printf("E%u: %lu us -> %.1f cm\n", (unsigned)(i+1), (unsigned long)lastEchoUs[i], lastEchoMm[i]/10.0);
    else Serial.printf("E%u: %lu us -> UNGUELTIG / Timeout\n", (unsigned)(i+1), (unsigned long)lastEchoUs[i]);
  }
  if (!lastEchoOk) { Serial.println(F("Wasser: keine stabile Echo-Messung, Pumpe gesperrt.")); return; }
  Serial.printf("Abstand Median: %.1f cm | konsistent %u/5\n", waterDistanceMm/10.0, lastEchoConsistentCount);
  if (!lastWaterSampleKnown) { Serial.println(F("Wasser: Abstand ausserhalb Tankbereich; ungueltig.")); return; }
  Serial.printf("Wasser: Hoehe %.1f cm | geschaetzt %u%% (%u ml) | Startpruefung %s\n",
                heightMm(waterDistanceMm)/10.0, waterPct, waterVolumeMl,
                waterSafeForStart() ? "FREI" : "GESPERRT");
  if (waterDisplayFresh())
    Serial.printf("ONLINE FEST: %u%% (%u ml)\n", volumeToTankPercent(distanceToVolumeMl(waterDisplayDistanceMm)),
                  distanceToVolumeMl(waterDisplayDistanceMm));
  else Serial.println(F("ONLINE: wartet auf erste gueltige Echogruppe."));
  Serial.printf("ONLINE Bestaetigungen: %u/%u\n", waterDisplayCandidateCount, WATER_DISPLAY_CONFIRMATIONS);
}

int readSoilRaw() {
  return analogRead(PIN_SOIL);
}

int soilPercentFromRaw(int raw, int dry, int wet) {
  if (dry == wet) return 0;
  long value = (long)(raw - dry) * 100L / (wet - dry);
  return constrain((int)value, 0, 100);
}

void readSoil() {
  if (sensorMeasurementsPaused()) return;
  soilRaw = readSoilRaw();
  soilPct = soilPercentFromRaw(soilRaw, soilDry, soilWet);
}

void handleSerialCommand(String command) {
  command.trim(); command.toLowerCase();
  if (command == "boden status" || command == "hilfe") {
    Serial.printf("Boden RAW=%d, %d%%, trocken=%d, nass=%d\n",
                  soilRaw, soilPct, soilDry, soilWet);
    return;
  }
  if (command == "wasser status") {
    Serial.printf("Wasser: leer %.1f cm | 800 ml %.1f cm | voll %.1f cm\n",
                  waterEmptyMm/10.0, water800MlMm/10.0, waterFullMm/10.0);
    return;
  }
  if (command == "wasser messen") {
    waterBurstRequested = true;
    Serial.println(F("Wasser-Messreihe angefordert (erst nach Pumpenpause)."));
  }
}

void serviceSerialCommands() {
  // Nicht blockierend, mit begrenzter Pufferlaenge und Arbeit pro Durchlauf.
  for (uint8_t n = 0; n < 64 && Serial.available(); ++n) {
    char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      if (serialCommandLength && !serialCommandOverflow) {
        serialCommand[serialCommandLength] = '\0';
        handleSerialCommand(String(serialCommand));
      }
      serialCommandLength = 0;
      serialCommandOverflow = false;
    } else if (serialCommandLength < sizeof(serialCommand)-1 && !serialCommandOverflow) {
      serialCommand[serialCommandLength++] = c;
    } else serialCommandOverflow = true;
  }
}

void publishWater() {
  if (!mqtt.connected()) return;
  const bool valid = waterDisplayFresh();
  StaticJsonDocument<96> doc;
  doc["valid"] = valid;
  // Bestehendes JSON (valid, volumeMl) erhalten und Prozent ergaenzen.
  // Referenzen gelten fuer Anzeige und Startpruefung; reale Kalibrierung optional.
  if (valid) {
    const uint16_t ml = distanceToVolumeMl(waterDisplayDistanceMm);
    doc["volumeMl"] = ml;
    doc["percent"] = volumeToTankPercent(ml);
  }
  char payload[96];
  serializeJson(doc, payload, sizeof(payload));
  mqtt.publish(tWaterLevel.c_str(), payload, true);
}

void publishWaterDiagnostic() {
  if (!mqtt.connected()) return;
  StaticJsonDocument<1024> doc;
  doc["sensor"] = "HC-SR04";
  doc["valid"] = waterLastStatusKnown();
  doc["displayValid"] = waterDisplayFresh();
  doc["calibrated"] = false; // fest eingetragene Referenzen
  doc["pumpMinVolumeMl"] = WATER_MIN_VOLUME_ML;
  doc["measurementPaused"] = sensorMeasurementsPaused();
  doc["sensorValuesFrozen"] = sensorMeasurementsPaused();
  if (!pumpRunning && lastPumpStopAt != 0) {
    const uint32_t elapsed = millis() - lastPumpStopAt;
    if (elapsed < WATER_SETTLE_AFTER_PUMP_MS) doc["settleRemainingMs"] = WATER_SETTLE_AFTER_PUMP_MS - elapsed;
  }
  doc["precheckActive"] = pumpStartPending;
  doc["measurementActive"] = waterBurstActive;
  if (waterReadEver) doc["lastSampleAgeMs"] = (uint32_t)(millis() - lastWaterReadAt);
  doc["displayCandidateCount"] = waterDisplayCandidateCount;
  doc["displayConfirmations"] = WATER_DISPLAY_CONFIRMATIONS;
  if (waterDisplayFresh()) {
    doc["displayVolumeMl"] = distanceToVolumeMl(waterDisplayDistanceMm);
    doc["displayVolumePercent"] = volumeToTankPercent(distanceToVolumeMl(waterDisplayDistanceMm));
    doc["displayHeightCm"] = heightMm(waterDisplayDistanceMm)/10.0;
  }
  doc["echoOk"] = lastEchoOk;
  doc["failures"] = consecutiveWaterFailures;
  doc["echoValidCount"] = lastEchoValidCount;
  doc["echoConsistentCount"] = lastEchoConsistentCount;
  if (lastEchoOk) doc["distanceCm"] = waterDistanceMm/10.0;
  JsonArray echo = doc.createNestedArray("echoUs");
  for (uint8_t i=0;i<WATER_ECHO_SAMPLES;++i) echo.add(lastEchoUs[i]);
  if (waterLastStatusKnown()) {
    doc["volumeMl"] = waterVolumeMl;
    doc["volumePercent"] = waterPct;
    doc["heightCm"] = heightMm(waterDistanceMm)/10.0;
    doc["pumpAllowed"] = waterSafeForStart();
    doc["safeVolumeMl"] = waterFilteredSafeMl;
  }
  char payload[768];
  serializeJson(doc, payload, sizeof(payload));
  mqtt.publish(tWaterDiagnostic.c_str(), payload, false);
}

void readAir() {
  if (sensorMeasurementsPaused()) return;
  float h = dht.readHumidity();
  float t = dht.readTemperature(); // Celsius
  // Keine erfundenen Nullwerte bzw. NaN zu MQTT senden.
  airValid = isfinite(h) && isfinite(t) && h >= 0.0f && h <= 100.0f &&
             t >= -40.0f && t <= 80.0f;
  if (!airValid) {
    Serial.println(F("DHT22: Messfehler. DATA, 3V3, GND und Pull-up pruefen."));
    return;
  }
  airHumidity = h;
  airTemperature = t;
  lastAirValidAt = millis();
  Serial.printf("Luft: %.1f C | Luftfeuchtigkeit: %.1f %%\n", airTemperature, airHumidity);
}

void publishAir() {
  if (!mqtt.connected() || !airReadingFresh()) return;
  StaticJsonDocument<64> doc;
  char payload[64];
  doc["humidity"] = airHumidity; // Zahl (kein String)
  serializeJson(doc, payload, sizeof(payload));
  mqtt.publish(tAirHumidity.c_str(), payload, false);
  doc.clear();
  doc["temperature"] = airTemperature; // Celsius, Zahl
  serializeJson(doc, payload, sizeof(payload));
  mqtt.publish(tAirTemperature.c_str(), payload, false);
}

void publishMoisture() {
  if (!mqtt.connected()) return;
  StaticJsonDocument<512> doc;
  doc["moisture"] = soilPct;
  doc["raw"] = soilRaw;
  doc["soil_calibrated"] = false; // keine manuelle Kalibrierung
  doc["water_calibrated"] = false;
  doc["soil_connected"] = true; // no independent disconnect detection
  // Idle-Pause ist kein Sensorfehler. Letzte gueltige Sicherheitsmessung
  // fuer die Anzeige verwenden; jeder echte Start hat trotzdem neue Vorpruefung.
  const bool valid = waterLastStatusKnown();
  const bool displayValid = waterDisplayFresh();
  if (displayValid) {
    const uint16_t displayMl = distanceToVolumeMl(waterDisplayDistanceMm);
    doc["water_level"] = volumeToTankPercent(displayMl);
    doc["water_liters"] = displayMl / 1000.0;
  } else {
    doc["water_level"] = nullptr;
    doc["water_liters"] = nullptr;
  }
  if (valid) doc["water_ok"] = lastWaterSampleSafe;
  else doc["water_ok"] = nullptr;
  doc["water_status"] = valid ? (lastWaterSampleSafe ? "ok" : "low") : "sensor_error";
  doc["pump_on"] = pumpRunning;
  doc["sensor_values_frozen"] = sensorMeasurementsPaused();
  doc["pump_connected"] = true; // Transistor-Pumpenschaltung ist vorhanden
  char payload[384];
  serializeJson(doc, payload, sizeof(payload));
  mqtt.publish(tMoisture.c_str(), payload, false);
}

// Abbruch einer Vorpruefung: Pumpe bleibt physisch AUS. Online-Messung anfordern.
void rejectPendingPump(const char* reason) {
  const bool fromAuto = pendingPumpAuto;
  pumpStartPending = false;
  precheckSamples = 0;
  waterBurstRequested = true;
  publishPumpDiagnostic("rejected", reason);
  if (fromAuto) {
    autoMode = false;
    publishState();
    Serial.println(F("AUTO AUS: Wasser-Vorpruefung fehlgeschlagen"));
  }
}

bool waterSampleDue(uint32_t now, uint32_t intervalMs) {
  return !waterReadEver || timeElapsed(now, lastWaterReadAt, intervalMs);
}

void serviceSoilSampling(uint32_t now) {
  if (!sensorMeasurementsPaused() && timeElapsed(now, lastSensorRead, SENSOR_READ_MS)) {
    lastSensorRead = now;
    readSoil();
  }
}

void serviceAirSampling(uint32_t now) {
  if (!sensorMeasurementsPaused() && timeElapsed(now, lastAirRead, AIR_READ_MS)) {
    lastAirRead = now;
    readAir();
    publishAir();
    lastAirPublish = millis();
  } else if (timeElapsed(now, lastAirPublish, AIR_READ_MS)) {
    // Waehrend der Pause regelmaessig exakt die bisherigen Werte senden.
    lastAirPublish = now;
    publishAir();
  }
}

void serviceWaterSampling() {
  // Weder im Pumpenlauf noch in den ersten 10 s nach Abschalten messen.
  if (sensorMeasurementsPaused()) return;
  const uint32_t now = millis();

  if (pumpStartPending) {
    if (pendingPumpAuto && (!autoMode || soilPct >= thresholdPct)) {
      stopPump("Automatik-Vorpruefung abgebrochen, Boden feucht/Moduswechsel");
      return;
    }
    if (!pendingPumpAuto && !mqtt.connected()) {
      rejectPendingPump("MQTT getrennt waehrend Vorpruefung");
      return;
    }
    if (!waterSampleDue(now, WATER_PRECHECK_INTERVAL_MS)) return;
    if (precheckSamples == 0) resetWaterFilter();
    const bool success = readWater(false);
    logWaterRaw();
    if (WATER_SENSOR_REQUIRED && (!success || !lastWaterSampleSafe)) {
      rejectPendingPump("Wasser-Vorpruefung: zu niedriger/ungueltiger Fuellstand");
      return;
    }
    ++precheckSamples;
    Serial.printf("Pumpen-Vorpruefung %u/%u\n", precheckSamples, WATER_MIN_SAMPLES);
    if (precheckSamples >= WATER_MIN_SAMPLES) {
      if (!waterSafeForStart()) {
        rejectPendingPump("Wasser-Vorpruefung: keine sichere Messreihe");
      } else {
        energizePump();
      }
    }
    return;
  }

  // Kontinuierliche Messung im 1-s-Takt.
  // Manuell angeforderte bzw. erste Messung nach Pumpenpause darf
  // ausserhalb des Taktes erfolgen (mindestens 1 s Messabstand).
  const uint32_t interval = waterBurstRequested ?
      WATER_PRECHECK_INTERVAL_MS : WATER_READ_INTERVAL_MS;
  if (!waterSampleDue(now, interval)) return;
  if (!waterBurstActive) {
    waterBurstActive = true;
    resetWaterFilter();
    waterDisplayCandidateCount = 0;
    Serial.println(F("Wasser-Messung alle 1 s gestartet; MQTT sofort."));
  }
  waterBurstRequested = false;
  readWater(true);
  logWaterRaw();
  publishWater();
  publishWaterDiagnostic();
  publishMoisture();
}

bool duplicateRequest(const String& id) {
  if (!id.length()) return false;
  for (const String& oldId : recentRequestIds) if (oldId == id) return true;
  recentRequestIds[requestCursor] = id;
  requestCursor = (requestCursor + 1) % 8;
  return false;
}

void mqttCallback(char* incomingTopic, byte* payload, unsigned int length) {
  if (length > 500) return;
  StaticJsonDocument<512> doc;
  DeserializationError err = deserializeJson(doc, payload, length);
  if (err) { Serial.println(F("MQTT: ungueltiges JSON")); return; }
  String id = doc["requestId"] | String("");
  String received = String(incomingTopic);
  // Nur einmalige Pumpenbefehle deduplizieren; Status-/Modusmeldungen nicht verschlucken.
  if (received == tPumpCommand && duplicateRequest(id)) return;
  Serial.printf("MQTT empfangen [%s]: %.*s\n", incomingTopic, (int)length, (const char*)payload);

  if (received == tPumpCommand) {
    String command = doc["action"] | String("");
    if (command.length() == 0) command = doc["command"] | String("");
    if (command.length() == 0) command = doc["type"] | String("");
    if (command == "stop") {
      stopPump("MQTT stop");
    } else if (command == "start") {
      if (autoMode) publishPumpDiagnostic("rejected", "Automatikmodus aktiv");
      else {
        uint32_t requested = doc["durationMs"] | durationMs;
        startPump(requested, false);
      }
    }
  } else if (received == tPumpModeSet) {
    String mode = doc["mode"] | String("");
    if (mode == "manual") {
      // Wiederholtes "manual" darf eine laufende manuelle Bewaesserung NICHT stoppen.
      // Nur beim echten Wechsel von Automatik zu Manuell eine Auto-Bewaesserung beenden.
      if (autoMode) {
        // Nur ein tatsaechlicher Moduswechsel darf eine AUTO-Bewaesserung abbrechen.
        stopPump("Moduswechsel Auto zu Manuell");
        autoMode = false;
      }
      autoCycles = 0;
    } else if (mode == "auto") {
      if (!pumpCutoffReady) {
        publishPumpDiagnostic("rejected", "AUTO gesperrt: Pumpen-Timer nicht bereit");
        publishState();
        return;
      }
      if ((pumpRunning || pumpStartPending) && !autoMode) {
        publishPumpDiagnostic("rejected", "Manuelle Bewaesserung/Vorpruefung laeuft noch");
        publishState();
        return;
      }
      if (!autoMode) { autoMode = true; autoCycles = 0; }

      Serial.println(F("AUTO AKTIV - frische Wasser-Vorpruefung vor jedem Start."));
      
    }
    publishState();
  } else if (received == tPumpConfigSet) {
    int t = doc["thresholdPct"] | thresholdPct;
    uint32_t d = doc["durationMs"] | durationMs;
    uint32_t p = doc["pauseMs"] | pauseMs;
    int c = doc["maxCycles"] | maxCycles;
    if (t >= 10 && t <= 60 && d >= 1000 && d <= 10000 &&
        p >= 30000 && p <= 600000 && c >= 1 && c <= 5) {
      thresholdPct = t;
      durationMs = d;
      pauseMs = p;
      maxCycles = c;
      autoCycles = 0;
      publishConfig();
      Serial.println(F("MQTT Konfiguration uebernommen"));
    } else Serial.println(F("MQTT Konfiguration ausserhalb erlaubter Grenzen"));
  }
}

void connectMqtt() {
  if (WiFi.status() != WL_CONNECTED || mqtt.connected()) return;
  uint32_t now = millis();
  if (lastMqttAttempt != 0 && !timeElapsed(now, lastMqttAttempt, MQTT_RETRY_MS)) return;
  lastMqttAttempt = now;
  String clientId = "plantpot-" + esp32Id();
  Serial.println(F("Verbinde MQTT..."));
  // MQTT erlaubt nur ein LWT. Hier wird water/status als offline/online gesetzt.
  if (mqtt.connect(clientId.c_str(), MQTT_USER, MQTT_PASSWORD,
                   tWaterStatus.c_str(), 1, true, "offline")) {
    Serial.println(F("MQTT verbunden"));
    mqtt.publish(tPumpAvailability.c_str(), "online", true);
    mqtt.publish(tWaterStatus.c_str(), "online", true);
    mqtt.subscribe(tPumpCommand.c_str());
    publishPumpDiagnostic("connected", "MQTT verbunden");
    mqtt.subscribe(tPumpModeSet.c_str());
    mqtt.subscribe(tPumpConfigSet.c_str());
    publishState();
    publishConfig();
    publishWater();
    publishWaterDiagnostic();
    publishMoisture();
    publishAir();
  } else Serial.printf("MQTT Fehler: %d\n", mqtt.state());
}

void setup() {
  pinMode(PIN_PUMP, OUTPUT);
  digitalWrite(PIN_PUMP, LOW);
  Serial.begin(115200);
  delay(200);
  Serial.println(F("\nPlantpot ESP32 + DHT22 + HC-SR04 startet"));
  const esp_reset_reason_t resetReason = esp_reset_reason();
  Serial.printf("ESP32 Reset-Ursache: %d\n", (int)resetReason);
  if (resetReason == ESP_RST_BROWNOUT)
    Serial.println(F("WARNUNG: Spannungsabfall/Brownout. Pumpenversorgung pruefen!"));
  Serial.println(F("HC-SR04: 4.8 cm = 100%, MQTT jede Sekunde; Pumpe ab 200 ml nach Vorpruefung."));
  initPumpCutoff();
  Serial.println(F("Pins: HC-SR04 TRIG=21 ECHO=22 (Spannungsteiler!) | Boden=34 | DHT22=27 | Pumpe=26"));

  baseTopic = String("plantpot/") + DEVICE_ID;
  tMoisture = topic("/moisture");
  tWaterLevel = topic("/water/level");
  tWaterDiagnostic = topic("/water/diagnostic");
  tAirHumidity = topic("/air/humidity");
  tAirTemperature = topic("/air/temperature");
  tWaterStatus = topic("/water/status");
  tPumpAvailability = topic("/pump/availability");
  tPumpState = topic("/pump/state");
  tPumpDiagnostic = topic("/pump/diagnostic");
  tPumpCommand = topic("/pump/command");
  tPumpModeSet = topic("/pump/mode/set");
  tPumpConfigSet = topic("/pump/config/set");
  tPumpConfigState = topic("/pump/config/state");

  pinMode(PIN_TRIG, OUTPUT);
  digitalWrite(PIN_TRIG, LOW);
  pinMode(PIN_ECHO, INPUT);
  analogReadResolution(12);
  analogSetPinAttenuation(PIN_SOIL, ADC_11db);
  dht.begin();
  lastAirRead = millis();
  readSoil();

  WiFi.mode(WIFI_STA);
  String apName = "Plantpot-Setup-" + esp32Id();
  WiFi.setAutoReconnect(true);
  wifiManager.setConfigPortalBlocking(false);
  wifiManager.setConfigPortalTimeout(180);
  if (wifiManager.autoConnect(apName.c_str())) {
    Serial.print(F("WLAN verbunden, IP: "));
    Serial.println(WiFi.localIP());
  } else {
    Serial.printf("WLAN einrichten: %s, 192.168.4.1 (3 Minuten). Sensoren messen auch offline.\n", apName.c_str());
  }

  if (ALLOW_INSECURE_TLS_FOR_PROTOTYPE) secureClient.setInsecure();
  // Fuer einen Verkauf: TLS-Zertifikatspruefung und eindeutige Geraete-Zugangsdaten verwenden.
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(mqttCallback);
  mqtt.setBufferSize(1152);
  mqtt.setKeepAlive(20);
  mqtt.setSocketTimeout(2);
  // Die erste Messreihe laeuft nichtblockierend im loop().
  resetWaterFilter();
  invalidateWaterDisplay();
  waterBurstRequested = true;
  readSoil();
  if (timeElapsed(millis(), lastAirRead, AIR_READ_MS)) {
    lastAirRead = millis();
    readAir();
  }
  connectMqtt();
}

void loop() {
  if (pumpRunning && timeElapsed(millis(), pumpStartedAt, pumpRunDuration))
    stopPump("Laufzeit erreicht");
  serviceSerialCommands();
  // Konfigurationsportal weiter bedienen; nicht waehrend des Pumpenlaufs.
  if (!pumpRunning && !pumpStartPending) wifiManager.process();
  if (WiFi.status() == WL_CONNECTED) {
    // TLS-Reconnect kann blockieren: erst nach dem Pumpenzyklus probieren.
    if (!pumpRunning && !pumpStartPending) connectMqtt();
    if (mqtt.connected()) mqtt.loop();
  }
  uint32_t now = millis();
  servicePumpDeadlineAndConnection(WiFi.status() == WL_CONNECTED && mqtt.connected(), now);
  serviceSoilSampling(now);
  now = millis(); // Zeit nach Sensorlesen/Pumpenstopp erneut erfassen

  if (autoMode && pumpCutoffReady && !sensorMeasurementsPaused() && !pumpStartPending) {
    if (soilPct >= thresholdPct) autoCycles = 0;
    else if (autoCycles < maxCycles &&
             (lastPumpStopAt == 0 || timeElapsed(now, lastPumpStopAt, pauseMs))) {
      // Erst der physische Start nach Vorpruefung zaehlt als Auto-Zyklus.
      startPump(durationMs, true);
    }
  }
  serviceWaterSampling();
  if (timeElapsed(now, lastSoilPublish, SOIL_PUBLISH_MS)) {
    lastSoilPublish = now;
    publishMoisture();
  }
  serviceAirSampling(millis());
  if (timeElapsed(now, lastWaterPublish, WATER_PUBLISH_MS)) {
    lastWaterPublish = now;
    publishWater();
    publishWaterDiagnostic();
    Serial.printf("Boden: %d%% (raw %d) | ", soilPct, soilRaw);
    if (airReadingFresh())
      Serial.printf("Luft: %.1f C, %.1f%% rF | ", airTemperature, airHumidity);
    else Serial.print(F("DHT22: kein gueltiger Wert | "));
    if (!waterDisplayFresh()) Serial.print(F("Wasser online: noch kein gueltiger bestaetigter Wert | "));
    else {
      const uint16_t displayMl = distanceToVolumeMl(waterDisplayDistanceMm);
      Serial.printf("Wasser online: %u%% (%u ml, %.1f cm) | ",
                    volumeToTankPercent(displayMl), displayMl, heightMm(waterDisplayDistanceMm) / 10.0);
    }
    Serial.printf("Pumpe: %s | Modus: %s | Sensor-Messung: %s\n",
                  pumpRunning ? "EIN" : (pumpStartPending ? "VORPRUEFUNG" : "AUS"),
                  autoMode ? "AUTO" : "MANUELL",
                  sensorMeasurementsPaused() ? "WERTE EINGEFROREN" : (waterBurstActive ? "MESSREIHE" : "RUHE"));
  }
}
