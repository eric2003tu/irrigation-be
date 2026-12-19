// Smart Agriculture IoT - full firmware (v7: the dashboard shows exactly what is measured)
// Serial Monitor at 115200, line ending "New Line".
// Every 2 s: one line with ALL sensor values (raw ADC numbers for calibration).
// Every 2 s: if the soil is dry (2 readings in a row) the pump starts IMMEDIATELY.
// Every 15 s: asks the dashboard for its command (Water now / Switch off) and its Settings.
// Every 60 s: the newest reading is sent to the API.
// Commands in the Serial Monitor: help, on, off, high, low, test, status, server, cal ...
//
// v7: - No smoothing. The live line, the DECISION line and the dashboard show the same numbers.
//     - Every pump run is reported: the dashboard shows it while it runs and in its list.
//     - The limits come from the Settings page of the dashboard (the values below are used until then).
//     - "Switch off" also stops a running pump, and is remembered without Wi-Fi and after a restart.
//
// v6: Calibration values are built into the code (measured with THESE sensors on 19 Dec 2026).
//     Soil % follows the usual two-point method for capacitive sensors:
//       0 %   = sensor in dry air        (raw SOIL_DRY)
//       100 % = sensor in water to line  (raw SOIL_WET)
//     The 'cal' commands still work: they replace a built-in value and are saved in flash.
//     'cal reset' goes back to the built-in values.
//
// Libraries: "DHT sensor library for ESPx" by beegee_tokyo  (search DHTesp)
// (The Adafruit DHT library is NOT used any more - it crashed the ESP32.)

#include <WiFi.h>
#include <HTTPClient.h>
#include <DHTesp.h>
#include <Preferences.h>
#include "secrets.h"   // Wi-Fi name, password and the address of the API

#define DEVICE_ID "esp32-field-01"

// ---------- Pins ----------
#define PIN_DHT     16
#define PIN_SOIL    34
#define PIN_LDR     35
#define PIN_LEVEL   32
#define PIN_LEVPWR  25
#define PIN_RELAY   26
const bool RELAY_ACTIVE_LOW = false;   // true if the relay turns ON when the pin is LOW
const bool PUMP_ENABLED     = true;    // the pump still never runs before soil and tank are calibrated
const bool STARTUP_TEST     = false;   // true = click the relay ON for 2 s at power-on

// ---------- Calibration (raw ADC 0-4095, measured with your own sensors) ----------
// Soil: dry air read 3600-3660 once fully dried; in water to the line read 1320-1470.
// Tank: fully in water read 1130-1410; a probe that has been wet still reads ~450-550
//       after the water is gone, so "empty" is set to 500 (otherwise an empty bottle
//       would still look ~35 % full and the pump could run dry).
const int DEF_SOIL_DRY   = 3650;   // 0 % soil moisture  (dry air)
const int DEF_SOIL_WET   = 1350;   // 100 % soil moisture (water)
const int DEF_TANK_EMPTY = 500;    // 0 % tank  (probe out of water, still damp)
const int DEF_TANK_FULL  = 1300;   // 100 % tank (stripes fully in water)
Preferences prefs;
int SOIL_DRY = DEF_SOIL_DRY, SOIL_WET = DEF_SOIL_WET;
int TANK_EMPTY = DEF_TANK_EMPTY, TANK_FULL = DEF_TANK_FULL;
// LDR curve from the GL5528 datasheet (about 15 kOhm at 10 lux, gamma 0.7) with the 10 kOhm resistor.
// Lux from an LDR is always an estimate (+/- 30 %); the raw number is printed next to it.
const float LDR_M = -0.7, LDR_B = 4.88;

// ---------- Timing and thresholds ----------
const unsigned long LIVE_MS = 2000, ASK_MS = 15000, MANUAL_PUMP_MS = 5000, WIFI_RETRY_MS = 30000;
const int HTTP_TIMEOUT = 5000, PUMP_TIMEOUT = 3000;   // shorter while the pump runs, so it can stop in time
const int FLOAT_SPREAD = 400;           // raw jumps bigger than this = loose wire
// These are replaced by the Settings page of the dashboard as soon as it answers:
unsigned long SAMPLE_MS = 60000, MAX_PUMP_MS = 60000, COOLDOWN_MS = 15UL * 60000;
float SOIL_START = 30, SOIL_STOP = 45;        // dry below 30 %, automatic watering stops at 45 %
float SOIL_WET_PCT = 60;                      // "Water now" waters up to here
float TANK_EMPTY_PCT = 15;                    // the pump is locked below this

DHTesp dht;
float soilF = NAN, lightF = NAN, tankF = NAN;             // the newest measurement, used everywhere
int soilRaw = 0, lightRaw = 0, tankRaw = 0, soilJump = 0, lightJump = 0, tankJump = 0;
bool pumpOn = false, soilFault = false, lastFault = false, tankZero = false;
unsigned long lastSample = 0, lastPumpEnd = 0, lastLive = 0, lastWifiTry = 0, lastAsk = 0;
String lastState = "";
bool heldOff = false;                   // "Switch off" on the dashboard
uint32_t onId = 0, lastOnId = 0;        // "Water now": the new request, and the last one that was started
String bootId;                          // makes the id of a pump run unique
int runNo = 0;
struct { bool open; uint32_t commandId; unsigned long start; int seconds; float before, after; const char* stop; } run = {};
int dryCount = 0;                       // dry readings in a row
bool lastRunHitLimit = false;           // last watering hit the time limit, so the soil did not get wet
unsigned long lastBlockMsg = 0;
int lastWifi = -1;
volatile int wifiReason = 0;
int serverOk = -1;                      // -1 unknown, 0 no, 1 yes

// ---------- Console helpers ----------
void stamp() {
  unsigned long s = millis() / 1000;
  Serial.printf("[%02lu:%02lu:%02lu] ", s / 3600, (s / 60) % 60, s % 60);
}
String fmt(float v, int d) { return isnan(v) ? String("--") : String(v, d); }

String reason(const String& s) {
  if (s == "LOCKED") return "tank is empty, pump blocked";
  if (s == "NOT_CALIBRATED") return "soil/tank not calibrated yet - type help, pump stays OFF";
  if (s == "IRRIGATE_NOW") return "soil is dry";
  return "soil moisture is fine";
}

const char* reasonText(int r) {
  switch (r) {
    case 0:   return "no reason given";
    case 2:   return "authentication expired (password wrong or phone rejected the ESP32)";
    case 8:   return "phone hotspot disconnected the ESP32";
    case 15:  return "WRONG PASSWORD";
    case 201: return "network not found";
    case 202: return "authentication failed (wrong password or WPA3)";
    case 203: return "association failed (hotspot full?)";
    case 204: return "handshake timeout (wrong password or WPA3)";
    case 210: case 211: return "security type not supported: set hotspot to WPA2-Personal";
    default:  return "other";
  }
}

// ---------- Hardware ----------
void pump(bool on) {
  if (!PUMP_ENABLED) on = false;
  pumpOn = on;
  digitalWrite(PIN_RELAY, (on != RELAY_ACTIVE_LOW) ? HIGH : LOW);
}

// median of 15 samples; spread = how much the value jumps (big = loose wire)
int readMedian(int pin, int* spread = nullptr) {
  int v[15];
  for (int i = 0; i < 15; i++) { v[i] = analogRead(pin); delay(3); }
  for (int i = 1; i < 15; i++) { int k = v[i], j = i - 1; while (j >= 0 && v[j] > k) { v[j+1] = v[j]; j--; } v[j+1] = k; }
  if (spread) *spread = v[13] - v[1];
  return v[7];
}
float clamp100(float x) { return x < 0 ? 0 : (x > 100 ? 100 : x); }

int rawSoil(int* sp = nullptr)  { return readMedian(PIN_SOIL, sp); }
int rawLight(int* sp = nullptr) { return readMedian(PIN_LDR, sp); }
int rawTank(int* sp = nullptr) {
  digitalWrite(PIN_LEVPWR, HIGH); delay(20);
  int a = readMedian(PIN_LEVEL, sp);
  digitalWrite(PIN_LEVPWR, LOW);
  return a;
}

bool soilCalibrated() { return SOIL_DRY >= 0 && SOIL_WET >= 0 && SOIL_DRY - SOIL_WET > 200; }
bool tankCalibrated() { return TANK_EMPTY >= 0 && TANK_FULL >= 0 && TANK_FULL - TANK_EMPTY > 200; }

float soilPct(int a) {
  soilFault = (a < 200 || a > 4000);
  if (!soilCalibrated()) return NAN;                       // no guess: unknown until calibrated
  return clamp100((float)(SOIL_DRY - a) * 100.0 / (SOIL_DRY - SOIL_WET));
}
float tankPct(int a) {
  if (!tankCalibrated()) return NAN;
  return clamp100((float)(a - TANK_EMPTY) * 100.0 / (TANK_FULL - TANK_EMPTY));
}
float luxFrom(int a) {
  float v = a * 3.3 / 4095.0;
  if (v < 0.01) return 0;
  if (v > 3.29) v = 3.29;
  float r = 10000.0 * (3.3 - v) / v;
  return pow(10, (log10(r) - LDR_B) / LDR_M);
}

// ---------- DHT22: keeps the last good value; one failed read now and then is normal ----------
float dhtT = NAN, dhtH = NAN;
unsigned long lastDht = 0;
int dhtFails = 0;
String dhtError = "";
void readDHT() {
  if (lastDht != 0 && millis() - lastDht < 2500) return;   // DHT22 needs 2 s between reads
  lastDht = millis();
  TempAndHumidity th = dht.getTempAndHumidity();
  if (dht.getStatus() == 0) {
    dhtT = th.temperature; dhtH = th.humidity;
    dhtFails = 0; dhtError = "";
  } else {
    dhtFails++;
    dhtError = dht.getStatusString();
    if (dhtFails >= 5) { dhtT = NAN; dhtH = NAN; }         // only give up after 5 failures in a row
  }
}

// One measurement of everything. All lines, decisions and messages use these numbers, nothing is averaged.
void measure() {
  readDHT();
  soilRaw = rawSoil(&soilJump); lightRaw = rawLight(&lightJump); tankRaw = rawTank(&tankJump);
  soilF = soilPct(soilRaw); lightF = luxFrom(lightRaw); tankF = tankPct(tankRaw);
}

// ---------- Relay / pump tests ----------
void relayStartupTest() {
  if (!STARTUP_TEST) return;
  if (!PUMP_ENABLED) { stamp(); Serial.println("Relay test skipped (PUMP_ENABLED = false)"); return; }
  stamp(); Serial.println("RELAY TEST: ON for 2 s - listen for a click, the pump should run");
  pump(true); delay(2000); pump(false);
  stamp(); Serial.println("RELAY TEST: OFF. No click? Type 'high' and 'low' to find the problem.");
}

void manualPump() {
  if (!PUMP_ENABLED) { stamp(); Serial.println("Manual ON refused: PUMP_ENABLED = false"); return; }
  stamp(); Serial.printf("MANUAL PUMP ON for %lu s\n", MANUAL_PUMP_MS / 1000);
  pump(true); delay(MANUAL_PUMP_MS); pump(false);
  stamp(); Serial.println("MANUAL PUMP OFF");
}

// ---------- Server ----------
// One request to the API. Returns the HTTP code, or a negative number when there was no answer.
int request(const char* method, const String& path, const String& body, String* reply = nullptr, int timeout = HTTP_TIMEOUT) {
  if (WiFi.status() != WL_CONNECTED) return -1;
  HTTPClient http;
  http.setConnectTimeout(timeout); http.setTimeout(timeout);
  http.begin(String(API_BASE) + path);
  http.addHeader("Content-Type", "application/json");
  int code = String(method) == "GET" ? http.GET() : http.POST(body);
  if (reply && code == 200) *reply = http.getString();
  http.end();
  serverOk = code > 0 ? 1 : 0;
  return code;
}

// The API answers with lines like "cmd=AUTO" and "soil_start=30"
String field(const String& text, const char* name) {
  int a = text.indexOf(String("\n") + name + "=");
  if (a < 0) return "";
  a += strlen(name) + 2;
  return text.substring(a, text.indexOf('\n', a));
}
float setting(const String& text, const char* name, float now) {
  String v = field(text, name);
  return v.length() ? v.toFloat() : now;
}

// Every 15 s: the command and the Settings of the dashboard
bool askServer(int timeout = HTTP_TIMEOUT) {
  String r;
  if (request("GET", "/devices/" DEVICE_ID "/sync", "", &r, timeout) != 200) return false;   // keep what we know
  r = String("\n") + r;

  float start = SOIL_START, stop = SOIL_STOP, wet = SOIL_WET_PCT, empty = TANK_EMPTY_PCT;
  SOIL_START = setting(r, "soil_start", start);  SOIL_STOP = setting(r, "soil_stop", stop);
  SOIL_WET_PCT = setting(r, "soil_wet", wet);    TANK_EMPTY_PCT = setting(r, "tank_empty", empty);
  SAMPLE_MS = setting(r, "sample_sec", SAMPLE_MS / 1000) * 1000;
  MAX_PUMP_MS = setting(r, "max_pump_sec", MAX_PUMP_MS / 1000) * 1000;
  COOLDOWN_MS = setting(r, "cooldown_min", COOLDOWN_MS / 60000) * 60000;
  if (start != SOIL_START || stop != SOIL_STOP || wet != SOIL_WET_PCT || empty != TANK_EMPTY_PCT) {
    stamp(); Serial.printf("SETTINGS from the dashboard: water below %.0f %%, stop at %.0f %%, Water now up to %.0f %%, tank empty below %.0f %%\n",
                           SOIL_START, SOIL_STOP, SOIL_WET_PCT, TANK_EMPTY_PCT);
  }

  String cmd = field(r, "cmd");
  onId = cmd == "ON" ? field(r, "cmd_id").toInt() : 0;
  bool off = cmd == "OFF";
  if (off != heldOff) {
    heldOff = off;
    prefs.begin("pump", false); prefs.putBool("off", off); prefs.end();
    stamp(); Serial.println(off ? "Dashboard: pump SWITCHED OFF" : "Dashboard: pump back to AUTOMATIC");
  }
  return true;
}

void answerOn(uint32_t id, const char* result, const char* why = nullptr, int timeout = HTTP_TIMEOUT) {
  String body = String("{\"result\":\"") + result + "\"";
  if (why) body += String(",\"reason\":\"") + why + "\"";
  request("POST", String("/command/") + String(id) + "/ack", body + "}", nullptr, timeout);
}

bool checkServer(bool verbose) {
  if (WiFi.status() != WL_CONNECTED) return false;
  HTTPClient http; http.setTimeout(HTTP_TIMEOUT);
  http.begin(String(API_BASE) + "/health");
  int code = http.GET();
  http.end();
  bool ok = (code > 0);                 // any HTTP answer means the laptop is reachable
  if (verbose || ok != (serverOk == 1)) {
    stamp();
    if (ok) Serial.printf("SERVER reachable at %s (HTTP %d)\n", API_BASE, code);
    else {
      Serial.printf("SERVER NOT reachable at %s\n", API_BASE);
      Serial.println("           1) laptop: run 'ipconfig', copy the IPv4 Address into API_BASE");
      Serial.println("           2) laptop: is 'npm run start:dev' running?");
      Serial.println("           3) laptop: Wi-Fi network set to Private, firewall allows Node.js");
      Serial.printf ("           ESP32 is %s - the laptop must be 192.168.x.x on the SAME hotspot\n",
                     WiFi.localIP().toString().c_str());
    }
  }
  serverOk = ok ? 1 : 0;
  return ok;
}

// ---------- Calibration commands ----------
int rawAverage(int (*reader)(int*)) {              // 10 readings over ~2 s
  long sum = 0;
  for (int i = 0; i < 10; i++) { sum += reader(nullptr); delay(150); }
  return sum / 10;
}
void loadCalibration() {
  prefs.begin("calib", true);
  SOIL_DRY   = prefs.getInt("soilDry",   DEF_SOIL_DRY);   SOIL_WET  = prefs.getInt("soilWet",  DEF_SOIL_WET);
  TANK_EMPTY = prefs.getInt("tankEmpty", DEF_TANK_EMPTY); TANK_FULL = prefs.getInt("tankFull", DEF_TANK_FULL);
  prefs.end();
}
void saveCal(const char* key, int v) { prefs.begin("calib", false); prefs.putInt(key, v); prefs.end(); }
void showCalibration() {
  stamp(); Serial.printf("CALIBRATION  soil air %d | soil water %d | tank dry %d | tank full %d   (raw 0-4095)\n",
                         SOIL_DRY, SOIL_WET, TANK_EMPTY, TANK_FULL);
  stamp(); Serial.printf("             soil %%: %s | tank %%: %s\n",
                         soilCalibrated() ? "READY" : "not ready (do: cal soil air, cal soil water)",
                         tankCalibrated() ? "READY" : "not ready (do: cal tank empty, cal tank full)");
}
void handleCal(const String& c) {
  if (c == "cal show") { showCalibration(); return; }
  if (c == "cal reset") {
    prefs.begin("calib", false); prefs.clear(); prefs.end();
    SOIL_DRY = DEF_SOIL_DRY; SOIL_WET = DEF_SOIL_WET; TANK_EMPTY = DEF_TANK_EMPTY; TANK_FULL = DEF_TANK_FULL;
    stamp(); Serial.println("Calibration reset to the built-in values."); showCalibration(); return;
  }
  int v;
  if (c == "cal soil air")         { v = rawAverage(rawSoil);  SOIL_DRY = v;   saveCal("soilDry", v); }
  else if (c == "cal soil water")  { v = rawAverage(rawSoil);  SOIL_WET = v;   saveCal("soilWet", v); }
  else if (c == "cal tank empty")  { v = rawAverage(rawTank);  TANK_EMPTY = v; saveCal("tankEmpty", v); }
  else if (c == "cal tank full")   { v = rawAverage(rawTank);  TANK_FULL = v;  saveCal("tankFull", v); }
  else { stamp(); Serial.println("Unknown cal command. Type help."); return; }
  stamp(); Serial.printf("Saved: %s = raw %d\n", c.c_str() + 4, v);
  showCalibration();
}

void printHelp() {
  Serial.println("Commands (Serial Monitor, line ending 'New Line'):");
  Serial.println("  on     - run the pump for 5 s");
  Serial.println("  off    - pump OFF");
  Serial.println("  high   - set relay pin HIGH (to test the relay type)");
  Serial.println("  low    - set relay pin LOW");
  Serial.println("  test   - relay ON 2 s, then OFF");
  Serial.println("  status - Wi-Fi, server and pump status");
  Serial.println("  server - test the connection to the API now");
  Serial.println("  cal soil air    - soil sensor held in dry AIR, then type this");
  Serial.println("  cal soil water  - soil sensor in WATER up to its white line, then type this");
  Serial.println("  cal tank empty  - water sensor DRY (or empty bottle), then type this");
  Serial.println("  cal tank full   - water sensor stripes fully in WATER, then type this");
  Serial.println("  cal show / cal reset (back to the built-in values)");
}

void handleSerial() {
  if (!Serial.available()) return;
  String c = Serial.readStringUntil('\n');
  c.trim(); c.toLowerCase();
  if (c.length() == 0) return;

  if (c == "help") printHelp();
  else if (c == "on") manualPump();
  else if (c == "off") { pump(false); stamp(); Serial.println("Pump OFF"); }
  else if (c == "high") { digitalWrite(PIN_RELAY, HIGH); stamp(); Serial.println("Relay pin = HIGH. Clicked ON? Then RELAY_ACTIVE_LOW = false"); }
  else if (c == "low")  { digitalWrite(PIN_RELAY, LOW);  stamp(); Serial.println("Relay pin = LOW. Clicked ON? Then RELAY_ACTIVE_LOW = true"); }
  else if (c == "test") {
    stamp(); Serial.println("Relay ON 2 s...");
    pump(true); delay(2000); pump(false);
    stamp(); Serial.println("Relay OFF");
  }
  else if (c == "server") checkServer(true);
  else if (c.startsWith("cal")) handleCal(c);
  else if (c == "status") {
    stamp();
    Serial.printf("Wi-Fi: %s | ESP32 IP %s | Server: %s | Pump: %s | Relay pin: %s | Pump enabled: %s\n",
                  WiFi.status() == WL_CONNECTED ? "connected" : "NOT connected",
                  WiFi.localIP().toString().c_str(),
                  serverOk == 1 ? "OK" : (serverOk == 0 ? "NOT reachable" : "unknown"),
                  pumpOn ? "ON" : "OFF", digitalRead(PIN_RELAY) ? "HIGH" : "LOW", PUMP_ENABLED ? "yes" : "no");
  }
  else { stamp(); Serial.printf("Unknown command '%s'. Type help.\n", c.c_str()); }
}

// ---------- Immediate watering: checked every 2 s ----------
bool runPump(const char* why, float stopAt, uint32_t commandId);
void autoWater() {
  if (!PUMP_ENABLED || isnan(soilF) || isnan(tankF) || soilFault) { dryCount = 0; return; }
  if (heldOff) { dryCount = 0; return; }                        // dashboard holds the pump OFF
  if (tankF < TANK_EMPTY_PCT) { dryCount = 0; return; }         // no water in the tank
  dryCount = (soilF < SOIL_START) ? dryCount + 1 : 0;
  if (dryCount < 2) return;                                     // 2 dry readings in a row (4 s)
  dryCount = 0;
  // Safety: if the last watering hit the time limit and the soil did not get wet enough,
  // the sensor may be out of the soil or the pipe off the pot -> wait 15 min instead of flooding.
  if (lastRunHitLimit && millis() - lastPumpEnd < COOLDOWN_MS) {
    if (millis() - lastBlockMsg > 60000) {
      lastBlockMsg = millis();
      unsigned long left = (COOLDOWN_MS - (millis() - lastPumpEnd)) / 60000 + 1;
      stamp(); Serial.printf("Soil dry, but last watering did not wet it - check sensor/pipe. Retry in ~%lu min\n", left);
    }
    return;
  }
  runPump("soil is dry", SOIL_STOP, 0);
}

// "Water now" on the dashboard. The dashboard shows our answer.
void handleOn() {
  if (!onId) return;
  uint32_t id = onId;
  onId = 0;
  if (id == lastOnId) { answerOn(id, "STARTED"); return; }      // already done, only our answer got lost
  const char* no = !PUMP_ENABLED ? "PUMP_ENABLED is false in the sketch"
                 : soilFault ? "SENSOR_FAULT"
                 : isnan(soilF) || isnan(tankF) ? "the sensors are not calibrated"
                 : tankF < TANK_EMPTY_PCT ? "TANK_EMPTY"
                 : soilF >= SOIL_WET_PCT ? "SOIL_WET" : nullptr;
  if (no) {
    stamp(); Serial.printf("Water now REFUSED: %s\n", no);
    answerOn(id, "REFUSED", no);
    return;
  }
  lastOnId = id;                                                // also after a restart, never start it twice
  prefs.begin("pump", false); prefs.putUInt("lastOn", id); prefs.end();
  runPump("Water now on the dashboard", SOIL_WET_PCT, id);
}

// ---------- Every 2 s: print all sensors at once ----------
void wiringHint(const char* name, int raw, int spread, const char* hint) {
  const char* p = nullptr;
  if (spread > FLOAT_SPREAD) p = "jumping (loose wire)";
  else if (raw >= 4090)      p = "stuck at 3.3 V (GND missing?)";
  if (p) { stamp(); Serial.printf("  WARNING: %s %s - %s\n", name, p, hint); }
}

void liveCheck() {
  measure();
  stamp();
  Serial.printf("T %s C | H %s %% | Soil %s %% (raw %4d) | Light %s lux (raw %4d) | Tank %s %% (raw %4d) | Pump %s | Wi-Fi %s | Server %s\n",
                fmt(dhtT, 1).c_str(), fmt(dhtH, 1).c_str(),
                fmt(soilF, 1).c_str(), soilRaw, fmt(lightF, 0).c_str(), lightRaw, fmt(tankF, 0).c_str(), tankRaw,
                pumpOn ? "ON" : "OFF",
                WiFi.status() == WL_CONNECTED ? "OK" : "NO",
                serverOk == 1 ? "OK" : (serverOk == 0 ? "NO" : "?"));

  if (isnan(dhtT)) { stamp(); Serial.printf("  WARNING: DHT22 %s (check + to 3.3 V, - to GND, data to RX2)\n", dhtError.c_str()); }
  wiringHint("Soil (D34)",  soilRaw,  soilJump,  "AOUT row = D34 row; GND to - rail; VCC to + rail");
  wiringHint("LDR (D35)",   lightRaw, lightJump, "D35 row = LDR/resistor row; resistor to - rail");
  wiringHint("Water (D32)", tankRaw,  tankJump,  "S row = D32 row; + row = D25 row; - to - rail");
  if (soilFault != lastFault) {
    stamp();
    Serial.println(soilFault ? "  Soil sensor fault - automatic pump blocked" : "  Soil sensor OK again");
    lastFault = soilFault;
  }
  // 0 % can be an empty tank or a loose wire, so say it once
  if (tankRaw < 50 && !tankZero) {
    tankZero = true;
    stamp(); Serial.println("  Tank raw is near 0: the water sensor is completely dry, or one of its 3 wires is loose. Dip it in water to check.");
  } else if (tankRaw > 150) tankZero = false;
  autoWater();
}

// ---------- Wi-Fi ----------
void onWifiEvent(WiFiEvent_t event, WiFiEventInfo_t info) {
  if (event == ARDUINO_EVENT_WIFI_STA_DISCONNECTED) wifiReason = info.wifi_sta_disconnected.reason;
}

void wifiBegin() {
  wifiReason = 0;
  WiFi.disconnect();          // drop a half-open attempt; radio stays ON
  delay(100);
  if (strlen(WIFI_PASS) == 0) WiFi.begin(WIFI_SSID);
  else WiFi.begin(WIFI_SSID, WIFI_PASS);
  lastWifiTry = millis();
}

void wifiCheck() {
  int now = (WiFi.status() == WL_CONNECTED) ? 1 : 0;
  if (now == lastWifi) return;
  stamp();
  if (now) {
    Serial.printf("Wi-Fi connected to \"%s\", ESP32 IP %s\n", WIFI_SSID, WiFi.localIP().toString().c_str());
    lastWifi = now;
    checkServer(true);
  } else {
    Serial.printf("Wi-Fi NOT connected: reason %d = %s - watering continues on local rules\n",
                  wifiReason, reasonText(wifiReason));
    lastWifi = now;
  }
}

void wifiStart() {
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);              // more stable with phone hotspots
  WiFi.setAutoReconnect(true);
  WiFi.onEvent(onWifiEvent);

  stamp(); Serial.println("Scanning Wi-Fi networks...");
  int n = WiFi.scanNetworks();
  bool found = false;
  for (int i = 0; i < n && i < 10; i++) {
    bool mine = (WiFi.SSID(i) == WIFI_SSID);
    if (mine) found = true;
    Serial.printf("    %s%s  (signal %d dBm)\n", WiFi.SSID(i).c_str(), mine ? "  <-- yours" : "", WiFi.RSSI(i));
  }
  for (int i = 10; i < n; i++) if (WiFi.SSID(i) == WIFI_SSID) found = true;
  if (!found) { stamp(); Serial.printf("WARNING: \"%s\" not found. Check the name, distance and 2.4 GHz.\n", WIFI_SSID); }
  WiFi.scanDelete();

  for (int attempt = 1; attempt <= 3 && WiFi.status() != WL_CONNECTED; attempt++) {
    stamp(); Serial.printf("Connecting to Wi-Fi \"%s\" (try %d of 3) ...\n", WIFI_SSID, attempt);
    wifiBegin();
    unsigned long t0 = millis();
    while (WiFi.status() != WL_CONNECTED && millis() - t0 < 12000) delay(250);
    if (WiFi.status() != WL_CONNECTED) {
      stamp(); Serial.printf("  try %d failed: reason %d = %s\n", attempt, wifiReason, reasonText(wifiReason));
    }
  }
  wifiCheck();
}

// ---------- Irrigation ----------
String decide() {
  if (isnan(soilF) || isnan(tankF)) return "NOT_CALIBRATED";   // unknown values: never water
  if (tankF < TANK_EMPTY_PCT) return "LOCKED";
  if (soilF > SOIL_WET_PCT)   return "NO_ACTION";
  if (soilF < SOIL_START) return "IRRIGATE_NOW";
  return "NO_ACTION";
}

String num(float v, int d) { return isnan(v) ? "null" : String(v, d); }

// Sends the newest measurement, exactly as it was printed
void sendReading(int timeout = HTTP_TIMEOUT) {
  String state = decide();
  String body = String("{\"device_id\":\"" DEVICE_ID "\",\"temp_c\":") + num(dhtT,1) +
                ",\"hum_pct\":" + num(dhtH,1) + ",\"light_lux\":" + num(lightF,0) +
                ",\"soil_pct\":" + num(soilF,1) + ",\"tank_pct\":" + num(tankF,0) +
                ",\"pump_on\":" + (pumpOn ? "true" : "false") +
                ",\"state\":\"" + (state == "NOT_CALIBRATED" ? String("NO_ACTION") : state) + "\",\"sensor_fault\":" + (soilFault ? "true" : "false") + "}";
  int code = request("POST", "/readings", body, nullptr, timeout);
  stamp();
  if (WiFi.status() != WL_CONNECTED) Serial.println("Not sent: no Wi-Fi");
  else if (code == 200 || code == 201) Serial.printf("Sent to server (HTTP %d): T %s | H %s | Light %s | Soil %s | Tank %s | Pump %s\n", code,
                fmt(dhtT, 1).c_str(), fmt(dhtH, 1).c_str(), fmt(lightF, 0).c_str(), fmt(soilF, 1).c_str(), fmt(tankF, 0).c_str(), pumpOn ? "ON" : "OFF");
  else if (code < 0) Serial.printf("Not sent: server not reachable at %s (type 'server' for help)\n", API_BASE);
  else Serial.printf("Not sent: server answered HTTP %d\n", code);
}

// Tells the dashboard about the last pump run. Without an answer it is tried again with the next reading.
void reportRun() {
  if (!run.open) return;
  String body = String("{\"device_id\":\"" DEVICE_ID "\",\"uid\":\"") + bootId + "-p" + String(runNo) +
                "\",\"age_sec\":" + String((millis() - run.start) / 1000) + ",\"duration_sec\":" + String(run.seconds) +
                ",\"soil_before\":" + num(run.before, 1) + ",\"soil_after\":" + num(run.after, 1) +
                ",\"stop_reason\":\"" + run.stop + "\"";
  if (run.commandId) body += String(",\"command_id\":") + String(run.commandId);
  int code = request("POST", "/irrigations", body + "}");
  if ((code >= 200 && code < 300) || code == 400) run.open = false;
  stamp(); Serial.printf(run.open ? "Pump run not sent yet, trying again later\n" : "Pump run sent to server (HTTP %d)\n", code);
}

bool runPump(const char* why, float stopAt, uint32_t commandId) {
  if (!PUMP_ENABLED) {
    stamp(); Serial.printf("PUMP would start (%s) but PUMP_ENABLED = false\n", why);
    return false;
  }
  float before = soilF;
  String stopReason = "time limit reached";
  const char* stop = "MAX_TIME";
  stamp(); Serial.printf("PUMP ON  (%s), stops at %.0f %%\n", why, stopAt);
  unsigned long start = millis(), asked = start;
  pump(true);
  if (serverOk == 1) {                                          // the dashboard shows the running pump
    if (commandId) answerOn(commandId, "STARTED", nullptr, PUMP_TIMEOUT);
    sendReading(PUMP_TIMEOUT);
  }
  while (millis() - start < MAX_PUMP_MS) {
    delay(1000);
    measure();
    stamp(); Serial.printf("  watering %2lus  soil %.1f %%  tank %.0f %%\n", (millis() - start) / 1000, soilF, tankF);
    if (soilFault)                      { stop = "SENSOR_FAULT";   stopReason = "soil sensor fault"; break; }
    if (isnan(soilF) || isnan(tankF))   { stop = "SENSOR_FAULT";   stopReason = "not calibrated"; break; }
    if (soilF >= stopAt)                { stop = "TARGET_REACHED"; stopReason = "soil is wet enough"; break; }
    if (tankF < TANK_EMPTY_PCT)         { stop = "TANK_EMPTY";     stopReason = "tank empty"; break; }
    if (serverOk == 1 && millis() - asked > 5000) {             // "Stop and switch off" on the dashboard
      askServer(PUMP_TIMEOUT);
      asked = millis();
      if (heldOff)                      { stop = "CANCELLED";      stopReason = "switched off on the dashboard"; break; }
    }
  }
  pump(false);
  lastPumpEnd = lastAsk = millis();
  lastRunHitLimit = !strcmp(stop, "MAX_TIME");
  stamp(); Serial.printf("PUMP OFF after %lu s (%s)\n", (lastPumpEnd - start) / 1000, stopReason.c_str());

  measure();
  runNo++;
  run = { true, commandId, start, (int)((lastPumpEnd - start + 500) / 1000), before, soilF, stop };
  reportRun();
  sendReading();
  lastSample = millis();
  return true;
}

// ---------- Every 60 s: decide and send ----------
void controlStep() {
  String state = decide();
  Serial.println("==================================================");
  stamp(); Serial.printf("DECISION  T %s C | H %s %% | Light %s lux | Soil %s %% | Tank %s %%\n",
                         fmt(dhtT, 1).c_str(), fmt(dhtH, 1).c_str(), fmt(lightF, 0).c_str(),
                         fmt(soilF, 1).c_str(), fmt(tankF, 0).c_str());

  if (state != lastState) {
    stamp();
    if (lastState == "") Serial.printf("STATE  %s (%s)\n", state.c_str(), reason(state).c_str());
    else Serial.printf("STATE  %s -> %s (%s)\n", lastState.c_str(), state.c_str(), reason(state).c_str());
    if (state == "LOCKED") { stamp(); Serial.println("ALERT: tank empty - refill the bottle"); }
    lastState = state;
  } else { stamp(); Serial.printf("STATE  %s (no change)\n", state.c_str()); }
  if (soilFault) { stamp(); Serial.println("Automatic pump blocked: soil sensor fault"); }
  if (heldOff)   { stamp(); Serial.println("Pump held OFF by the dashboard"); }

  reportRun();          // only when the last one did not arrive
  sendReading();
  Serial.println("==================================================");
}

// ---------- Main ----------
void setup() {
  Serial.begin(115200);
  Serial.setTimeout(50);
  delay(500);
  pinMode(PIN_RELAY, OUTPUT); pump(false);
  pinMode(PIN_LEVPWR, OUTPUT); digitalWrite(PIN_LEVPWR, LOW);
  dht.setup(PIN_DHT, DHTesp::DHT22);
  loadCalibration();
  prefs.begin("pump", true); heldOff = prefs.getBool("off", false); lastOnId = prefs.getUInt("lastOn", 0); prefs.end();
  bootId = String((uint32_t)esp_random(), HEX);

  Serial.println("\n==================================================");
  Serial.println(" Smart Agriculture IoT - ESP32 field node (v7)");
  Serial.printf (" Device: " DEVICE_ID "   API: %s\n", API_BASE);
  Serial.println(" Sensors every 2 s, pump starts at once when the soil is dry, API every 60 s");
  Serial.printf (" Pump: %s | Relay type: %s\n", PUMP_ENABLED ? "ENABLED" : "DISABLED (testing)",
                 RELAY_ACTIVE_LOW ? "active-LOW" : "active-HIGH");
  Serial.println(" Type 'help' for commands");
  Serial.println("==================================================");
  showCalibration();

  relayStartupTest();
  wifiStart();
  askServer();                                // the Settings and "Switch off" count before the first watering
  lastAsk = millis();
  lastSample = millis() - SAMPLE_MS + 5000;   // first decision 5 s after start
}

void loop() {
  handleSerial();
  wifiCheck();
  if (WiFi.status() != WL_CONNECTED && millis() - lastWifiTry > WIFI_RETRY_MS) {
    stamp(); Serial.printf("Retrying Wi-Fi (last reason %d = %s)\n", wifiReason, reasonText(wifiReason));
    wifiBegin();
  }
  if (millis() - lastLive >= LIVE_MS)     { lastLive = millis();   liveCheck(); }
  if (millis() - lastAsk >= (serverOk == 0 ? 60000 : ASK_MS)) { askServer(); lastAsk = millis(); handleOn(); }
  if (millis() - lastSample >= SAMPLE_MS) { lastSample = millis(); controlStep(); }
}