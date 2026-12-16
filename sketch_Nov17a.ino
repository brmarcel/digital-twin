/*
  Plantpot ESP8266 - NEUAUFBAU: WiFiManager + MQTT + Sensoren + stabile Pumpenlaufzeit
  Board: NodeMCU 1.0 (ESP-12E Module)
  Libraries: ESP8266WiFi, WiFiManager (tzapu), PubSubClient, ArduinoJson, Wire

  WIRING:
  Soil analog output -> A0 (mind ESP8266 ADC input voltage limits)
  Grove Water Level Sensor 10 cm -> I2C: SDA D2(GPIO4), SCL D1(GPIO5), 3V3, GND
  Pump transistor/MOSFET gate/base via resistor -> D5(GPIO14); common GND
  Pump powered from separate suitable supply, flyback diode across motor.
  WARNING: verify Grove module voltage compatibility and transistor pinout.
*/
#include <Arduino.h>
#include <ESP8266WiFi.h>
#include <WiFiClientSecureBearSSL.h>
#include <WiFiManager.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <Wire.h>

// ---------- USER SETTINGS ----------
const char* MQTT_HOST = "a8b27778.ala.eu-central-1.emqxsl.com";
const uint16_t MQTT_PORT = 8883;
const char* MQTT_USER = "esp32";
const char* MQTT_PASSWORD = "esp32";
const char* DEVICE_ID = "01"; // Each device needs a unique ID in production.

// Pump output D5 drives the existing transistor circuit.
const bool WATER_SENSOR_REQUIRED = true;
const bool ALLOW_INSECURE_TLS_FOR_PROTOTYPE = true; // Test only! use CA cert in production.

const uint8_t PIN_PUMP = D5;
const uint8_t PIN_SOIL = A0;
const uint8_t PIN_SDA = D2;
const uint8_t PIN_SCL = D1;
const int SOIL_DRY = 550; // Calibrate with your own sensor!
const int SOIL_WET = 150;

// Grove Water Level Sensor 10 cm uses TWO I2C addresses (low 8 / high 12 channels).
const uint8_t WATER_LOW_ADDR = 0x77;
const uint8_t WATER_HIGH_ADDR = 0x78;
const uint8_t WATER_LOW_COUNT = 8;
const uint8_t WATER_HIGH_COUNT = 12;
const uint8_t WATER_TOUCH_THRESHOLD = 100; // nach realem Tank/Sensor kalibrieren
const uint16_t TANK_CAPACITY_ML = 1800;
const uint8_t WATER_MIN_PERCENT = 10; // pump lock if tank below 10%
const uint32_t WATER_STALE_MS = 10000;
const uint32_t WATER_PUBLISH_MS = 3000;
const uint32_t SOIL_PUBLISH_MS = 2000;
const uint32_t MQTT_RETRY_MS = 5000;
const uint32_t SENSOR_READ_MS = 500;

BearSSL::WiFiClientSecure secureClient;
PubSubClient mqtt(secureClient);
WiFiManager wifiManager;

String baseTopic;
String tMoisture, tWaterLevel, tWaterStatus, tPumpAvailability;
String tPumpState, tPumpCommand, tPumpModeSet, tPumpConfigSet, tPumpConfigState, tPumpDiagnostic;

bool pumpRunning = false;
bool autoMode = false;
uint32_t pumpStartedAt = 0;
uint32_t pumpRunDuration = 0;
uint32_t lastPumpStopAt = 0;
uint32_t lastMqttAttempt = 0;
uint32_t lastSensorRead = 0;
uint32_t lastSoilPublish = 0;
uint32_t lastWaterPublish = 0;
uint32_t lastWaterValidAt = 0;
uint8_t autoCycles = 0;

int soilRaw = 0;
int soilPct = 0;
bool waterValid = false;
uint8_t waterPct = 0;
uint16_t waterVolumeMl = 0;

int thresholdPct = 30;
uint32_t durationMs = 5000;
uint32_t pauseMs = 60000;
int maxCycles = 3;

String recentRequestIds[8];
uint8_t requestCursor = 0;
// Ein kurzer einzelner I2C-Aussetzer darf die Pumpe nicht sofort abschalten.
uint8_t consecutiveWaterFailures = 0;
const uint8_t MAX_WATER_FAILURES = 3;

bool timeElapsed(uint32_t now, uint32_t then, uint32_t ms) {
  return (uint32_t)(now - then) >= ms;
}

String topic(const char* suffix) { return baseTopic + suffix; }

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
  if (!pumpRunning) return;
  digitalWrite(PIN_PUMP, LOW);
  pumpRunning = false;
  lastPumpStopAt = millis();
  Serial.printf("Pumpe AUS: %s | tatsaechliche Laufzeit: %lu ms | Soll: %lu ms\n",
    reason, (unsigned long)(millis() - pumpStartedAt), (unsigned long)pumpRunDuration);
  publishState();
  publishPumpDiagnostic("stopped", reason);
}

bool waterSafe() {
  if (!WATER_SENSOR_REQUIRED) return true;
  return waterValid && lastWaterValidAt != 0 &&
         !timeElapsed(millis(), lastWaterValidAt, WATER_STALE_MS) &&
         waterPct >= WATER_MIN_PERCENT;
}

bool startPump(uint32_t requestedMs, bool fromAuto) {
  if (!waterSafe()) {
    publishPumpDiagnostic("rejected", "Wasserstand leer, fehlerhaft oder veraltet");
    return false;
  }
  if (pumpRunning) {
    // Wiederholter Startbefehl darf weder stoppen noch die Zeit neu starten.
    publishPumpDiagnostic("ignored", "Pumpe laeuft bereits");
    return false;
  }
  if (requestedMs < 500 || requestedMs > 10000) {
    publishPumpDiagnostic("rejected", "Ungueltige Laufzeit (500-10000 ms)");
    return false;
  }
  // Laufzeit startet beim physischen Schalten von D5, nicht beim MQTT-Empfang.
  pumpRunDuration = requestedMs;
  pumpStartedAt = millis();
  pumpRunning = true;
  digitalWrite(PIN_PUMP, HIGH);
  Serial.printf("Pumpe EIN (%s), %lu ms\n", fromAuto ? "auto" : "manual", (unsigned long)requestedMs);
  publishState();
  publishPumpDiagnostic("started", "Pumpenstart erfolgreich");
  return true;
}

// Grove 10cm sensor: 8 low + 12 high capacitive electrodes.
// A valid I2C response must contain exactly the expected number of bytes.
bool readI2CChannels(uint8_t address, uint8_t* data, uint8_t count) {
  uint8_t received = Wire.requestFrom(address, count);
  if (received != count) {
    while (Wire.available()) Wire.read();
    return false;
  }
  for (uint8_t i = 0; i < count; i++) {
    if (!Wire.available()) return false;
    data[i] = Wire.read();
  }
  return true;
}

void readWater() {
  uint8_t low[WATER_LOW_COUNT] = {0};
  uint8_t high[WATER_HIGH_COUNT] = {0};
  bool okLow = readI2CChannels(WATER_LOW_ADDR, low, WATER_LOW_COUNT);
  bool okHigh = readI2CChannels(WATER_HIGH_ADDR, high, WATER_HIGH_COUNT);
  if (!okLow || !okHigh) {
    if (consecutiveWaterFailures < 255) consecutiveWaterFailures++;
    Serial.printf("Wasser-Sensor: I2C Fehler (%u/%u)\n", consecutiveWaterFailures, MAX_WATER_FAILURES);
    if (consecutiveWaterFailures >= MAX_WATER_FAILURES) waterValid = false;
    return;
  }
  consecutiveWaterFailures = 0;
  uint8_t touched = 0;
  for (uint8_t i = 0; i < WATER_LOW_COUNT; i++)
    if (low[i] > WATER_TOUCH_THRESHOLD) touched++;
  for (uint8_t i = 0; i < WATER_HIGH_COUNT; i++)
    if (high[i] > WATER_TOUCH_THRESHOLD) touched++;

  waterPct = (uint8_t)((uint16_t)touched * 100U / 20U);
  // This is an approximation valid only for a tank with roughly constant cross section.
  waterVolumeMl = (uint16_t)((uint32_t)waterPct * TANK_CAPACITY_ML / 100U);
  waterValid = true;
  lastWaterValidAt = millis();
}

void readSoil() {
  soilRaw = analogRead(PIN_SOIL);
  if (SOIL_DRY == SOIL_WET) { soilPct = 0; return; }
  long value = (long)(soilRaw - SOIL_DRY) * 100L / (SOIL_WET - SOIL_DRY);
  soilPct = constrain((int)value, 0, 100);
}

void publishWater() {if (!waterValid || waterPct < 5) 
  if (!mqtt.connected()) return;
  StaticJsonDocument<96> doc;
  doc["valid"] = waterValid;
  if (waterValid) doc["volumeMl"] = waterVolumeMl;
  char payload[96];
  serializeJson(doc, payload, sizeof(payload));
  mqtt.publish(tWaterLevel.c_str(), payload, true);
}

void publishMoisture() {
  if (!mqtt.connected()) return;
  StaticJsonDocument<256> doc;
  doc["moisture"] = soilPct;
  doc["raw"] = soilRaw;
  doc["soil_connected"] = true; // no independent disconnect detection
  doc["water_level"] = waterValid ? waterPct : 0;
  if (!waterValid) doc["water_level"] = nullptr;
  if (waterValid) doc["water_liters"] = waterVolumeMl / 1000.0;
  else doc["water_liters"] = nullptr;
  if (waterValid) doc["water_ok"] = waterSafe();
  else doc["water_ok"] = nullptr;
  doc["water_status"] = waterValid ? (waterSafe() ? "ok" : "low") : "sensor_error";
  doc["pump_on"] = pumpRunning;
  doc["pump_connected"] = true; // Transistor-Pumpenschaltung ist vorhanden
  char payload[256];
  serializeJson(doc, payload, sizeof(payload));
  mqtt.publish(tMoisture.c_str(), payload, false);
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
      if (pumpRunning && !autoMode) {
        publishPumpDiagnostic("rejected", "Manuelle Bewaesserung laeuft noch");
        publishState();
        return;
      }
      autoMode = true;
      autoCycles = 0;

      if (!waterSafe()) {
        Serial.println(F("AUTO AKTIV - Pumpe wegen Wassermangel gesperrt"));
      }      
      else {
        Serial.println(F("AUTO AKTIV - Wasserstand OK"));
      }
      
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
  String clientId = "plantpot-" + String(ESP.getChipId(), HEX);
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
    publishMoisture();
  } else Serial.printf("MQTT Fehler: %d\n", mqtt.state());
}

void setup() {
  pinMode(PIN_PUMP, OUTPUT);
  digitalWrite(PIN_PUMP, LOW);
  Serial.begin(9600);
  delay(200);
  Serial.println(F("\nPlantpot ESP8266 startet"));

  baseTopic = String("plantpot/") + DEVICE_ID;
  tMoisture = topic("/moisture");
  tWaterLevel = topic("/water/level");
  tWaterStatus = topic("/water/status");
  tPumpAvailability = topic("/pump/availability");
  tPumpState = topic("/pump/state");
  tPumpDiagnostic = topic("/pump/diagnostic");
  tPumpCommand = topic("/pump/command");
  tPumpModeSet = topic("/pump/mode/set");
  tPumpConfigSet = topic("/pump/config/set");
  tPumpConfigState = topic("/pump/config/state");

  Wire.begin(PIN_SDA, PIN_SCL);
  Wire.setClock(100000);
  readSoil();
  readWater();
  Serial.printf("Wasser-Sensor: %s, %u%%, %u ml\n", waterValid ? "OK" : "FEHLER", waterPct, waterVolumeMl);

  WiFi.mode(WIFI_STA);
  String apName = "Plantpot-Setup-" + String(ESP.getChipId(), HEX);
  wifiManager.setConfigPortalTimeout(180);
  if (!wifiManager.autoConnect(apName.c_str())) {
    Serial.println(F("WLAN nicht konfiguriert. Neustart..."));
    delay(1000);
    ESP.restart();
  }
  Serial.print(F("WLAN verbunden, IP: "));
  Serial.println(WiFi.localIP());

  if (ALLOW_INSECURE_TLS_FOR_PROTOTYPE) secureClient.setInsecure();
  // Fuer einen Verkauf: TLS-Zertifikatspruefung und eindeutige Geraete-Zugangsdaten verwenden.
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(mqttCallback);
  mqtt.setBufferSize(768);
  mqtt.setKeepAlive(20);
  mqtt.setSocketTimeout(2);
  connectMqtt();
}

void loop() {
  uint32_t now = millis();
  if (WiFi.status() == WL_CONNECTED) {
    // Die Laufzeit wird unabhaengig von WLAN/MQTT gesteuert.
    // Bei Verbindungsproblemen laeuft ein bereits sicher gestarteter Zyklus weiter.
    connectMqtt();
    if (mqtt.connected()) mqtt.loop();
  }
  // Erst Laufzeit pruefen, danach Sensoren; keine blockierenden delay()-Aufrufe im loop().
  if (pumpRunning && timeElapsed(millis(), pumpStartedAt, pumpRunDuration))
    stopPump("Laufzeit erreicht");
  if (timeElapsed(now, lastSensorRead, SENSOR_READ_MS)) {
    lastSensorRead = now;
    readSoil();
    readWater();
    if (pumpRunning && !waterSafe()) stopPump("Wasserstand-Sicherheitssperre");
  }

  if (autoMode) {
    if (!waterSafe()) {
      stopPump("Automatik: Wasser fehlt");
      autoMode = false;
      publishState();
      Serial.println(F("AUTO AUS: Wasserstand ungueltig/niedrig"));
    } else if (!pumpRunning) {
      if (soilPct >= thresholdPct) {
        autoCycles = 0; // reset once soil is sufficiently moist
      } else if (autoCycles < maxCycles &&
                 (lastPumpStopAt == 0 || timeElapsed(now, lastPumpStopAt, pauseMs))) {
        if (startPump(durationMs, true)) autoCycles++;
      }
    }
  }
  if (timeElapsed(now, lastSoilPublish, SOIL_PUBLISH_MS)) {
    lastSoilPublish = now;
    publishMoisture();
  }
  if (timeElapsed(now, lastWaterPublish, WATER_PUBLISH_MS)) {
    lastWaterPublish = now;
    publishWater();
    Serial.printf("Boden: %d%% (raw %d) | Wasser: %s %u%% (%u ml) | Pumpe: %s | Modus: %s\n",
      soilPct, soilRaw, waterValid ? "OK" : "FEHLER", waterPct, waterVolumeMl,
      pumpRunning ? "EIN" : "AUS", autoMode ? "AUTO" : "MANUELL");
  }
}
