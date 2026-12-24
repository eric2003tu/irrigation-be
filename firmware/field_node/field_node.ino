// Smart Agriculture IoT - full firmware (v9: sensor ids, raw values, calibration against references)
// Serial Monitor at 115200, line ending "New Line".
// Every 2 s: one line with ALL sensor values (raw ADC numbers for calibration).
// Every 2 s: if the soil is dry (2 readings in a row) the pump starts IMMEDIATELY.
// Every 2 s: LIVE reading sent to the API (no averaging) + dashboard command (ON / OFF) checked.
// Commands in the Serial Monitor: help, sensors, on, off, high, low, test, status, server, cal ...
// Wi-Fi name, password and API address are in secrets.h (copy secrets.example.h to secrets.h).
//
// v9: Every sensor has its own id and every reading carries, for each sensor, its id, its raw
//     number (ADC count 0-4095, or tenths for the DHT22) and the converted value. All values of
//     one reading get the same time (UTC from the internet clock, NTP).
//     The DHT22 is one module with two sensors, so it has two ids: DHT22-01-T and DHT22-01-H.
//     At every start and after every calibration the ESP32 sends its sensor list (ids, pins,
//     formulas, reference values) to PUT /devices/esp32-field-01/sensors.
//     New calibration against a reference: cal temp <C>, cal hum <%>, cal light <lux>.
//
// v6: Calibration values are built into the code (measured with THESE sensors on 19 Dec 2026).
//     Soil % follows the usual two-point method for capacitive sensors:
//       0 %   = sensor in dry air        (raw SOIL_DRY)
//       100 % = sensor in water to line  (raw SOIL_WET)
//     The 'cal' commands still work: they replace a built-in value and are saved in flash.
//     'cal reset' goes back to the built-in values.
//
// v7: Relay is active-LOW (green LED was always on). OFF = pin released, so the relay
//     switches fully off even though the ESP32 pins give only 3.3 V. Relay VCC must be on 5 V (VIN).
//
// v8: The dashboard now gets the REAL current values (v7 sent a slow 60-s average, so it
//     showed e.g. soil 74 % while the sensor read 100 %). Sent every 2 s instead of 60 s.
//     Water sensor is read every 5 s (not every 2 s): reading it too often makes the value
//     slowly drop while it is still in water, and corrodes the stripes.
//
// Libraries: "DHT sensor library for ESPx" by beegee_tokyo  (search DHTesp)
// (The Adafruit DHT library is NOT used any more - it crashed the ESP32.)

#include <WiFi.h>
#include <HTTPClient.h>
#include <DHTesp.h>
#include <Preferences.h>
#include <time.h>
#include <sys/time.h>

// ---------- Wi-Fi and API ----------
#include "secrets.h"   // WIFI_SSID, WIFI_PASS, API_BASE (copy secrets.example.h to secrets.h)

// ---------- Pins ----------
#define PIN_DHT     16
#define PIN_SOIL    34
#define PIN_LDR     35
#define PIN_LEVEL   32
#define PIN_LEVPWR  25
#define PIN_RELAY   26
// ---------- Sensor ids: unique, sent with every value ----------
#define DEVICE_ID "esp32-field-01"
const char* ID_TEMP  = "DHT22-01-T";   // air temperature  - DHT22 module, GPIO 16
const char* ID_HUM   = "DHT22-01-H";   // air humidity     - the same DHT22 module, its own id
const char* ID_SOIL  = "SOIL-01";      // soil moisture    - capacitive sensor, GPIO 34
const char* ID_LIGHT = "LDR-01";       // light            - GL5528 LDR + 10 kOhm, GPIO 35
const char* ID_TANK  = "LEVEL-01";     // water level      - level sensor, GPIO 32 (powered from GPIO 25)

const bool RELAY_ACTIVE_LOW = true;    // this relay turns ON when D26 is LOW (green LED was always on)
const bool PUMP_ENABLED     = true;    // the pump still never runs before soil and tank are calibrated
const bool STARTUP_TEST     = false;   // true = click the relay ON for 2 s at power-on

// ---------- Calibration (raw ADC 0-4095, measured with your own sensors) ----------
// Soil: dry air read 3600-3660 once fully dried; in water to the line read 1320-1470.
// Tank: fully in water read 1130-1410; a probe that has been wet still reads ~450-550
//       after the water is gone, so "empty" is set to 500 (otherwise an empty bottle
//       would still look ~35 % full and the pump could run dry).
const int DEF_SOIL_DRY   = 3650;   // 0 % soil moisture  (dry air)
const int DEF_SOIL_WET   = 1350;   // 100 % soil moisture (water)
const int DEF_TANK_EMPTY = 100;    // 0 % tank  (probe dry reads ~0)
const int DEF_TANK_FULL  = 900;    // 100 % tank (stripes in water; value drifts down over time)
Preferences prefs;
int SOIL_DRY = DEF_SOIL_DRY, SOIL_WET = DEF_SOIL_WET;
int TANK_EMPTY = DEF_TANK_EMPTY, TANK_FULL = DEF_TANK_FULL;
// LDR curve from the GL5528 datasheet (about 15 kOhm at 10 lux, gamma 0.7) with the 10 kOhm resistor.
// Lux from an LDR is always an estimate (+/- 30 %); the raw number is printed next to it.
// 'cal light <lux>' keeps the slope and moves b so the lux matches a reference lux meter.
const float LDR_M = -0.7, DEF_LDR_B = 4.88;
float LDR_B = DEF_LDR_B;
// DHT22: one-point offset against a reference ('cal temp <C>', 'cal hum <%>'): value = sensor + offset
float T_OFF = 0, H_OFF = 0;
// The reference values used and what the sensor read at that moment (sent to the API)
float T_REF = NAN, T_SENS = NAN, H_REF = NAN, H_SENS = NAN, L_REF = NAN;
int L_RAW = -1;
// Unix time of each calibration: 0 = built-in value, 1 = calibrated while the clock was not set
long soilAt = 0, tankAt = 0, tempAt = 0, humAt = 0, lightAt = 0;

// ---------- Timing and thresholds ----------
const unsigned long SAMPLE_MS = 2000,  MAX_PUMP_MS = 60000, COOLDOWN_MS = 15UL * 60000;
const unsigned long LIVE_MS = 2000, MANUAL_PUMP_MS = 5000, WIFI_RETRY_MS = 30000;
const int HTTP_TIMEOUT = 1500;
const unsigned long TANK_MS = 5000;      // water sensor read every 5 s
const int FLOAT_SPREAD = 400;           // raw jumps bigger than this = loose wire
const float SOIL_START = 30, SOIL_STOP = 45, SOIL_WET_PCT = 60;   // dry below 30 %, stop at 45 %
const float TEMP_HOT = 28, LUX_BRIGHT = 20000, LUX_DIM = 1000, TANK_EMPTY_PCT = 5;

DHTesp dht;
float soilF = NAN, lightF = NAN, tankF = NAN;
int soilRawF = -1, lightRawF = -1, tankRawF = -1;   // the raw numbers behind soilF, lightF, tankF
String sampleTs = "";                               // when they were measured (UTC), "" = clock not set
bool idsOnServer = false;                           // the server knows our sensor ids
bool listChanged = true;                            // the sensor list must be sent (start, calibration)
unsigned long lastSensorsTry = 0;
void sensorsChanged() { listChanged = true; lastSensorsTry = 0; }
bool sensorsDue() { return listChanged && (lastSensorsTry == 0 || millis() - lastSensorsTry > 10000); }
bool clockStarted = false;
bool pumpOn = false, everPumped = false, soilFault = false, lastFault = false;
unsigned long lastSample = 0, lastPumpEnd = 0, lastLive = 0, lastWifiTry = 0;
String lastState = "", lastCmd = "";
int dryCount = 0;                       // dry readings in a row
bool lastRunHitLimit = false;           // last watering ran 60 s without reaching 45 %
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
// Active-LOW relay: ON = pin driven LOW, OFF = pin released (INPUT) so the relay board's
// own pull-up takes IN to its 5 V and the relay is fully OFF (3.3 V HIGH is not always enough).
void relayPin(bool on) {
  if (RELAY_ACTIVE_LOW) {
    if (on) { digitalWrite(PIN_RELAY, LOW); pinMode(PIN_RELAY, OUTPUT); digitalWrite(PIN_RELAY, LOW); }
    else    { pinMode(PIN_RELAY, INPUT); }
  } else {
    pinMode(PIN_RELAY, OUTPUT);
    digitalWrite(PIN_RELAY, on ? HIGH : LOW);
  }
}
void pump(bool on) {
  if (!PUMP_ENABLED) on = false;
  pumpOn = on;
  relayPin(on);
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
// Last real water-sensor reading; a new one is taken every 5 s.
int lastTankRaw = -1;
unsigned long lastTankRead = 0;
int tankRawCached(int* sp = nullptr) {
  if (lastTankRaw < 0 || millis() - lastTankRead >= TANK_MS) {
    int spread = 0;
    lastTankRaw = rawTank(&spread);
    lastTankRead = millis();
    if (sp) *sp = spread;
  } else if (sp) *sp = 0;
  return lastTankRaw;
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

float readSoil()  { return soilPct(rawSoil()); }
float readTank()  { return tankPct(tankRawCached()); }
float readLux()   { return luxFrom(rawLight()); }

// ---------- DHT22: keeps the last good value; one failed read now and then is normal ----------
float dhtT = NAN, dhtH = NAN;          // calibrated values
float dhtRawT = NAN, dhtRawH = NAN;    // what the DHT22 itself gave (it sends tenths)
unsigned long lastDht = 0;
int dhtFails = 0;
String dhtError = "";
void readDHT() {
  if (lastDht != 0 && millis() - lastDht < 2500) return;   // DHT22 needs 2 s between reads
  lastDht = millis();
  TempAndHumidity th = dht.getTempAndHumidity();
  if (dht.getStatus() == 0) {
    dhtRawT = th.temperature; dhtRawH = th.humidity;
    dhtT = dhtRawT + T_OFF; dhtH = clamp100(dhtRawH + H_OFF);
    dhtFails = 0; dhtError = "";
  } else {
    dhtFails++;
    dhtError = dht.getStatusString();
    if (dhtFails >= 5) { dhtT = NAN; dhtH = NAN; dhtRawT = NAN; dhtRawH = NAN; }   // only give up after 5 failures in a row
  }
}

// ---------- Clock (NTP) and one sample of all sensors ----------
bool clockSet() { return time(nullptr) > 1700000000; }
long unixNow() { return clockSet() ? (long)time(nullptr) : 1; }
String isoTime(long secs, long ms) {
  time_t t = secs; struct tm u; gmtime_r(&t, &u);
  char b[32];
  snprintf(b, sizeof b, "%04d-%02d-%02dT%02d:%02d:%02d.%03ldZ", u.tm_year + 1900, u.tm_mon + 1, u.tm_mday, u.tm_hour, u.tm_min, u.tm_sec, ms);
  return b;
}
String isoNow() {
  if (!clockSet()) return "";
  struct timeval tv; gettimeofday(&tv, nullptr);
  return isoTime(tv.tv_sec, tv.tv_usec / 1000);
}

// All sensors read together; the reading sent to the API is exactly this sample.
// (The DHT22 can give a new value only every 2.5 s and the water sensor is read every 5 s,
//  so those two are the newest value from at most 2.5 s / 5 s before.)
void sampleAll() {
  readDHT();
  soilRawF  = rawSoil();        soilF  = soilPct(soilRawF);
  lightRawF = rawLight();       lightF = luxFrom(lightRawF);
  tankRawF  = tankRawCached();  tankF  = tankPct(tankRawF);
  sampleTs  = isoNow();
}
long dhtTenths(float v) { return lround(v * 10); }

void printSensors() {
  Serial.println("ID           Sensor                       Pin      Raw                 Value");
  Serial.printf ("%-12s %-28s %-8s %-19s %s C\n", ID_TEMP, "DHT22 air temperature", "GPIO 16",
                 isnan(dhtRawT) ? "--" : (String(dhtTenths(dhtRawT)) + " (0.1 C)").c_str(), fmt(dhtT, 1).c_str());
  Serial.printf ("%-12s %-28s %-8s %-19s %s %%\n", ID_HUM, "DHT22 air humidity", "GPIO 16",
                 isnan(dhtRawH) ? "--" : (String(dhtTenths(dhtRawH)) + " (0.1 %)").c_str(), fmt(dhtH, 1).c_str());
  Serial.printf ("%-12s %-28s %-8s %-19s %s %%\n", ID_SOIL, "Capacitive soil moisture", "GPIO 34",
                 (String(soilRawF) + " (ADC)").c_str(), fmt(soilF, 1).c_str());
  Serial.printf ("%-12s %-28s %-8s %-19s %s lux\n", ID_LIGHT, "GL5528 LDR + 10 kOhm", "GPIO 35",
                 (String(lightRawF) + " (ADC)").c_str(), fmt(lightF, 0).c_str());
  Serial.printf ("%-12s %-28s %-8s %-19s %s %%\n", ID_TANK, "Water level sensor", "GPIO 32",
                 (String(tankRawF) + " (ADC)").c_str(), fmt(tankF, 0).c_str());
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
  T_OFF = prefs.getFloat("tOff", 0);  T_REF = prefs.getFloat("tRef", NAN);  T_SENS = prefs.getFloat("tSens", NAN);
  H_OFF = prefs.getFloat("hOff", 0);  H_REF = prefs.getFloat("hRef", NAN);  H_SENS = prefs.getFloat("hSens", NAN);
  LDR_B = prefs.getFloat("ldrB", DEF_LDR_B); L_REF = prefs.getFloat("lRef", NAN); L_RAW = prefs.getInt("lRaw", -1);
  soilAt = prefs.getLong("soilAt", 0); tankAt = prefs.getLong("tankAt", 0);
  tempAt = prefs.getLong("tempAt", 0); humAt = prefs.getLong("humAt", 0); lightAt = prefs.getLong("lightAt", 0);
  prefs.end();
}
void saveCalF(const char* key, float v) { prefs.begin("calib", false); prefs.putFloat(key, v); prefs.end(); }
void saveCalL(const char* key, long v)  { prefs.begin("calib", false); prefs.putLong(key, v); prefs.end(); }
void saveCal(const char* key, int v) { prefs.begin("calib", false); prefs.putInt(key, v); prefs.end(); }
void showCalibration() {
  stamp(); Serial.printf("CALIBRATION  soil air %d | soil water %d | tank dry %d | tank full %d   (raw 0-4095)\n",
                         SOIL_DRY, SOIL_WET, TANK_EMPTY, TANK_FULL);
  stamp(); Serial.printf("             soil %%: %s | tank %%: %s\n",
                         soilCalibrated() ? "READY" : "not ready (do: cal soil air, cal soil water)",
                         tankCalibrated() ? "READY" : "not ready (do: cal tank empty, cal tank full)");
  stamp(); Serial.printf("             temp offset %+.1f C (reference %s C, sensor read %s C) | humidity offset %+.1f %% (reference %s %%, sensor read %s %%)\n",
                         T_OFF, fmt(T_REF, 1).c_str(), fmt(T_SENS, 1).c_str(), H_OFF, fmt(H_REF, 1).c_str(), fmt(H_SENS, 1).c_str());
  stamp(); Serial.printf("             light: lux = 10^((log10(R) - %.3f) / %.2f) (reference %s lux at raw %d)\n",
                         LDR_B, LDR_M, fmt(L_REF, 0).c_str(), L_RAW);
}

// Number after the command, e.g. 'cal temp 25.4' -> 25.4. NAN if there is none.
float numberAfter(const String& c, int from) {
  String a = c.substring(from); a.trim();
  if (a.length() == 0) return NAN;
  char* end; float v = strtof(a.c_str(), &end);
  return (*end == 0) ? v : NAN;
}

// DHT22 average of 3 good readings (it needs 2.5 s between readings)
bool dhtAverage(float& t, float& h) {
  float st = 0, sh = 0; int n = 0;
  for (int i = 0; i < 6 && n < 3; i++) {
    delay(2500);
    TempAndHumidity th = dht.getTempAndHumidity();
    if (dht.getStatus() == 0) { st += th.temperature; sh += th.humidity; n++; }
  }
  lastDht = millis();
  if (n == 0) return false;
  t = st / n; h = sh / n;
  return true;
}

// cal temp <C>: a reference thermometer next to the DHT22 reads <C>
// cal hum <%>:  a reference hygrometer reads <%>, or the DHT22 sits in a closed box over
//               salty water (saturated NaCl) for 8 h or more = 75.3 % at 25 C
void calDht(const String& c, bool temp) {
  float ref = numberAfter(c, temp ? 9 : 8);
  if (isnan(ref)) { stamp(); Serial.println(temp ? "Type: cal temp <reference C>, e.g. cal temp 25.4" : "Type: cal hum <reference %>, e.g. cal hum 75.3"); return; }
  if (temp ? (ref < -40 || ref > 80) : (ref < 0 || ref > 100)) { stamp(); Serial.println("That reference is outside what the DHT22 can measure."); return; }
  stamp(); Serial.println("Reading the DHT22 3 times (about 8 s), keep it still next to the reference...");
  float t, h;
  if (!dhtAverage(t, h)) { stamp(); Serial.println("DHT22 gave no reading - nothing saved. Check its wires."); return; }
  float sens = temp ? t : h, off = ref - sens;
  if (fabs(off) > (temp ? 10 : 25)) {
    stamp(); Serial.printf("Sensor reads %.1f but the reference is %.1f - too far apart, nothing saved. Check the reference.\n", sens, ref);
    return;
  }
  long at = unixNow();
  if (temp) { T_OFF = off; T_REF = ref; T_SENS = sens; tempAt = at; saveCalF("tOff", off); saveCalF("tRef", ref); saveCalF("tSens", sens); saveCalL("tempAt", at); }
  else      { H_OFF = off; H_REF = ref; H_SENS = sens; humAt = at;  saveCalF("hOff", off); saveCalF("hRef", ref); saveCalF("hSens", sens); saveCalL("humAt", at); }
  if (!isnan(dhtRawT)) { dhtT = dhtRawT + T_OFF; dhtH = clamp100(dhtRawH + H_OFF); }
  stamp(); Serial.printf("Saved: %s reference %.1f, sensor read %.1f -> offset %+.1f\n", temp ? "temperature" : "humidity", ref, sens, off);
  sensorsChanged();
}

// cal light <lux>: a lux meter (or a phone lux app) held where the LDR is reads <lux>
void calLight(const String& c) {
  float ref = numberAfter(c, 10);
  if (isnan(ref) || ref <= 0) { stamp(); Serial.println("Type: cal light <reference lux>, e.g. cal light 320 (more than 0)"); return; }
  int raw = rawAverage(rawLight);
  float v = raw * 3.3 / 4095.0;
  if (v < 0.05 || v > 3.25) { stamp(); Serial.printf("LDR raw %d is at the end of its range - choose other light, nothing saved.\n", raw); return; }
  float r = 10000.0 * (3.3 - v) / v;
  float b = log10(r) - LDR_M * log10(ref);
  if (fabs(b - DEF_LDR_B) > 1.5) { stamp(); Serial.printf("That would move b from %.2f to %.2f - too far, nothing saved. Check the reference.\n", DEF_LDR_B, b); return; }
  long at = unixNow();
  LDR_B = b; L_REF = ref; L_RAW = raw; lightAt = at;
  saveCalF("ldrB", b); saveCalF("lRef", ref); prefs.begin("calib", false); prefs.putInt("lRaw", raw); prefs.end(); saveCalL("lightAt", at);
  stamp(); Serial.printf("Saved: light reference %.0f lux at raw %d (R = %.0f Ohm) -> b = %.3f\n", ref, raw, r, b);
  sensorsChanged();
}
void handleCal(const String& c) {
  if (c == "cal show") { showCalibration(); return; }
  if (c == "cal reset") {
    prefs.begin("calib", false); prefs.clear(); prefs.end();
    SOIL_DRY = DEF_SOIL_DRY; SOIL_WET = DEF_SOIL_WET; TANK_EMPTY = DEF_TANK_EMPTY; TANK_FULL = DEF_TANK_FULL;
    loadCalibration();                 // everything else back to the built-in values too
    if (!isnan(dhtRawT)) { dhtT = dhtRawT + T_OFF; dhtH = clamp100(dhtRawH + H_OFF); }
    sensorsChanged();
    stamp(); Serial.println("Calibration reset to the built-in values."); showCalibration(); return;
  }
  if (c.startsWith("cal temp")) { calDht(c, true); return; }
  if (c.startsWith("cal hum"))  { calDht(c, false); return; }
  if (c.startsWith("cal light")) { calLight(c); return; }
  int v;
  if (c == "cal soil air")         { v = rawAverage(rawSoil);  SOIL_DRY = v;   saveCal("soilDry", v); }
  else if (c == "cal soil water")  { v = rawAverage(rawSoil);  SOIL_WET = v;   saveCal("soilWet", v); }
  else if (c == "cal tank empty")  { v = rawAverage(rawTank);  TANK_EMPTY = v; saveCal("tankEmpty", v); }
  else if (c == "cal tank full")   { v = rawAverage(rawTank);  TANK_FULL = v;  saveCal("tankFull", v); }
  else { stamp(); Serial.println("Unknown cal command. Type help."); return; }
  long at = unixNow();
  if (c.startsWith("cal soil")) { soilAt = at; saveCalL("soilAt", at); } else { tankAt = at; saveCalL("tankAt", at); }
  sensorsChanged();
  stamp(); Serial.printf("Saved: %s = raw %d\n", c.c_str() + 4, v);
  showCalibration();
}

void printHelp() {
  Serial.println("Commands (Serial Monitor, line ending 'New Line'):");
  Serial.println("  on     - run the pump for 5 s");
  Serial.println("  off    - pump OFF");
  Serial.println("  high   - relay pin released/HIGH (active-LOW relay: OFF)");
  Serial.println("  low    - relay pin LOW (active-LOW relay: ON - pump runs until 'off')");
  Serial.println("  test   - relay ON 2 s, then OFF");
  Serial.println("  status - Wi-Fi, server and pump status");
  Serial.println("  server - test the connection to the API now");
  Serial.println("  cal soil air    - soil sensor held in dry AIR, then type this");
  Serial.println("  cal soil water  - soil sensor in WATER up to its white line, then type this");
  Serial.println("  cal tank empty  - water sensor DRY (or empty bottle), then type this");
  Serial.println("  cal tank full   - water sensor stripes fully in WATER, then type this");
  Serial.println("  cal temp 25.4    - a reference thermometer next to the DHT22 reads 25.4 C");
  Serial.println("  cal hum 75.3     - a reference hygrometer reads 75.3 % (or salt test: 75.3 %)");
  Serial.println("  cal light 320    - a lux meter / phone lux app where the LDR is reads 320 lux");
  Serial.println("  cal show / cal reset (back to the built-in values)");
  Serial.println("  sensors - every sensor with its id, pin, raw number and value");
}

void handleSerial() {
  if (!Serial.available()) return;
  String c = Serial.readStringUntil('\n');
  c.trim(); c.toLowerCase();
  if (c.length() == 0) return;

  if (c == "help") printHelp();
  else if (c == "sensors") { sampleAll(); printSensors(); }
  else if (c == "on") manualPump();
  else if (c == "off") { pump(false); stamp(); Serial.println("Pump OFF"); }
  else if (c == "high") { pinMode(PIN_RELAY, INPUT); stamp(); Serial.println("Relay pin released (HIGH). Green LED should be OFF, no pumping."); }
  else if (c == "low")  { pinMode(PIN_RELAY, OUTPUT); digitalWrite(PIN_RELAY, LOW); stamp(); Serial.println("Relay pin = LOW. Green LED ON + click = relay works. Type 'off' to stop."); }
  else if (c == "test") {
    stamp(); Serial.println("Relay ON 2 s... (green LED on + click + pump runs)");
    pump(true); delay(2000); pump(false);
    stamp(); Serial.println("Relay OFF (green LED off). No click? Relay VCC must be on 5 V (VIN rail).");
  }
  else if (c == "server") checkServer(true);
  else if (c.startsWith("cal")) handleCal(c);
  else if (c == "status") {
    stamp();
    Serial.printf("Wi-Fi: %s | ESP32 IP %s | Server: %s | Pump: %s | Relay: %s | Pump enabled: %s\n",
                  WiFi.status() == WL_CONNECTED ? "connected" : "NOT connected",
                  WiFi.localIP().toString().c_str(),
                  serverOk == 1 ? "OK" : (serverOk == 0 ? "NOT reachable" : "unknown"),
                  pumpOn ? "ON" : "OFF", pumpOn ? "ON (pin LOW)" : "OFF (pin released)", PUMP_ENABLED ? "yes" : "no");
  }
  else { stamp(); Serial.printf("Unknown command '%s'. Type help.\n", c.c_str()); }
}

// ---------- Immediate watering: checked every 2 s ----------
void sendReading(float t, float h, bool pumped, const String& state);
bool runPump(const char* why);
void blocked(const char* why) {                                 // say why, once per 30 s
  if (millis() - lastBlockMsg > 30000) {
    lastBlockMsg = millis();
    stamp(); Serial.printf("Soil is DRY but pump NOT started: %s\n", why);
  }
}
void autoWater(float soil, float tank) {
  if (isnan(soil) || soil >= SOIL_START) { dryCount = 0; return; }   // soil not dry
  if (!PUMP_ENABLED)  { dryCount = 0; blocked("PUMP_ENABLED = false"); return; }
  if (soilFault)      { dryCount = 0; blocked("soil sensor fault (check its wires)"); return; }
  if (lastCmd == "OFF") { dryCount = 0; blocked("dashboard is set to OFF - set it to AUTO"); return; }
  if (isnan(tank) || tank < TANK_EMPTY_PCT) {
    dryCount = 0;
    blocked("water tank reads EMPTY - put the water sensor stripes in the water (S->D32, +->D25)");
    return;
  }
  dryCount++;
  if (dryCount < 2) return;                                     // 2 dry readings in a row (4 s)
  dryCount = 0;
  // Safety: if the last watering ran the full 60 s and the soil never reached 45 %,
  // the sensor may be out of the soil or the pipe off the pot -> wait 15 min instead of flooding.
  if (lastRunHitLimit && millis() - lastPumpEnd < COOLDOWN_MS) {
    unsigned long left = (COOLDOWN_MS - (millis() - lastPumpEnd)) / 60000 + 1;
    String m = "last watering (60 s) did not wet the soil - check pipe/sensor. Retry in ~" + String(left) + " min";
    blocked(m.c_str());
    return;
  }
  soilF = soil; tankF = tank;
  bool pumped = runPump("soil is dry");
  sampleAll();
  sendReading(dhtT, dhtH, pumped, "IRRIGATE_NOW");             // tell the dashboard right away
}

// ---------- Every 2 s: print all sensors at once ----------
void wiringHint(const char* name, int raw, int spread, const char* hint) {
  const char* p = nullptr;
  if (spread > FLOAT_SPREAD) p = "jumping (loose wire)";
  else if (raw >= 4090)      p = "stuck at 3.3 V (GND missing?)";
  if (p) { stamp(); Serial.printf("  WARNING: %s %s - %s\n", name, p, hint); }
}

void liveCheck() {
  readDHT();
  int sSp, lSp, kSp;
  int sRaw = rawSoil(&sSp), lRaw = rawLight(&lSp), kRaw = tankRawCached(&kSp);
  float soil = soilPct(sRaw), lux = luxFrom(lRaw), tank = tankPct(kRaw);

  stamp();
  Serial.printf("T %s C | H %s %% | Soil %s %% (raw %4d) | Light %s lux (raw %4d) | Tank %s %% (raw %4d) | Pump %s | Wi-Fi %s | Server %s\n",
                fmt(dhtT, 1).c_str(), fmt(dhtH, 1).c_str(),
                fmt(soil, 1).c_str(), sRaw, fmt(lux, 0).c_str(), lRaw, fmt(tank, 0).c_str(), kRaw,
                pumpOn ? "ON" : "OFF",
                WiFi.status() == WL_CONNECTED ? "OK" : "NO",
                serverOk == 1 ? "OK" : (serverOk == 0 ? "NO" : "?"));

  if (isnan(dhtT)) { stamp(); Serial.printf("  WARNING: DHT22 %s (check + to 3.3 V, - to GND, data to RX2)\n", dhtError.c_str()); }
  wiringHint("Soil (D34)",  sRaw, sSp, "AOUT row = D34 row; GND to - rail; VCC to + rail");
  wiringHint("LDR (D35)",   lRaw, lSp, "D35 row = LDR/resistor row; resistor to - rail");
  wiringHint("Water (D32)", kRaw, kSp, "S row = D32 row; + row = D25 row; - to - rail");
  if (soilFault != lastFault) {
    stamp();
    Serial.println(soilFault ? "  Soil sensor fault - automatic pump blocked" : "  Soil sensor OK again");
    lastFault = soilFault;
  }
  autoWater(soil, tank);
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
    if (!clockStarted) { configTime(0, 0, "pool.ntp.org", "time.google.com"); clockStarted = true; }   // UTC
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
String decide(float t) {
  if (isnan(soilF) || isnan(tankF)) return "NOT_CALIBRATED";   // unknown values: never water
  if (tankF < TANK_EMPTY_PCT) return "LOCKED";
  if (soilF > SOIL_WET_PCT)   return "NO_ACTION";
  if (soilF < SOIL_START) return "IRRIGATE_NOW";
  return "NO_ACTION";
}

bool runPump(const char* why) {
  if (!PUMP_ENABLED) {
    stamp(); Serial.printf("PUMP would start (%s) but PUMP_ENABLED = false\n", why);
    return false;
  }
  unsigned long start = millis();
  String stopReason = "60 s limit reached";
  stamp(); Serial.printf("PUMP ON  (%s)\n", why);
  pump(true);
  while (millis() - start < MAX_PUMP_MS) {
    delay(1000);
    float s = readSoil(), k = readTank();
    stamp(); Serial.printf("  watering %2lus  soil %.1f %%  tank %.0f %%\n", (millis() - start) / 1000, s, k);
    if (soilFault)          { stopReason = "soil sensor fault"; break; }
    if (isnan(s) || isnan(k)) { stopReason = "not calibrated"; break; }
    if (s >= SOIL_STOP)     { stopReason = "soil reached 45 %"; break; }
    if (k < TANK_EMPTY_PCT) { stopReason = "tank empty"; break; }
  }
  pump(false);
  lastPumpEnd = millis(); everPumped = true;
  lastRunHitLimit = (stopReason == "60 s limit reached");
  stamp(); Serial.printf("PUMP OFF after %lu s (%s). \n",
                         (millis() - start) / 1000, stopReason.c_str());
  return true;
}

String getCommand() {
  if (WiFi.status() != WL_CONNECTED) return "AUTO";
  HTTPClient http; http.setTimeout(HTTP_TIMEOUT);
  http.begin(String(API_BASE) + "/command?device_id=" DEVICE_ID);
  int code = http.GET();
  String c = (code == 200) ? http.getString() : "AUTO";
  http.end(); c.trim(); c.toUpperCase();
  return (c == "ON" || c == "OFF") ? c : "AUTO";
}

String num(float v, int d) { return isnan(v) ? "null" : String(v, d); }
String jnum(float v, int d) { return isnan(v) ? "null" : String(v, d); }
String calTime(long at) { return at > 1 ? ",\"calibrated_at\":\"" + isoTime(at, 0) + "\"" : String(""); }
String source(long at) { return at == 0 ? "\"source\":\"built-in\"" : "\"source\":\"cal command\""; }

// The sensor list: ids, pins, raw units, formulas and the reference values of the calibration
String sensorList() {
  String s = "{\"sensors\":[";
  s += String("{\"id\":\"") + ID_TEMP + "\",\"kind\":\"TEMP\",\"name\":\"Air temperature\",\"model\":\"DHT22 (AM2302)\",\"pin\":\"GPIO 16\","
       "\"raw_unit\":\"tenths of a °C (DHT22 data word)\",\"unit\":\"°C\",\"formula\":\"°C = raw / 10 + offset\","
       "\"calibration\":{" + source(tempAt) + ",\"method\":\"one-point offset against a reference thermometer\",\"offset_c\":" + String(T_OFF, 2) +
       ",\"reference_c\":" + jnum(T_REF, 1) + ",\"sensor_c\":" + jnum(T_SENS, 1) + "}" + calTime(tempAt) + "},";
  s += String("{\"id\":\"") + ID_HUM + "\",\"kind\":\"HUM\",\"name\":\"Air humidity\",\"model\":\"DHT22 (AM2302)\",\"pin\":\"GPIO 16\","
       "\"raw_unit\":\"tenths of a % (DHT22 data word)\",\"unit\":\"%\",\"formula\":\"% = raw / 10 + offset, kept between 0 and 100\","
       "\"calibration\":{" + source(humAt) + ",\"method\":\"one-point offset against a reference hygrometer or the salt test (75.3 %)\",\"offset_pct\":" + String(H_OFF, 2) +
       ",\"reference_pct\":" + jnum(H_REF, 1) + ",\"sensor_pct\":" + jnum(H_SENS, 1) + "}" + calTime(humAt) + "},";
  s += String("{\"id\":\"") + ID_SOIL + "\",\"kind\":\"SOIL\",\"name\":\"Soil moisture\",\"model\":\"Capacitive soil moisture sensor v1.2\",\"pin\":\"GPIO 34\","
       "\"raw_unit\":\"ADC count 0-4095 (0-3.3 V)\",\"unit\":\"%\",\"formula\":\"% = (dry - raw) * 100 / (dry - wet), kept between 0 and 100\","
       "\"calibration\":{" + (soilAt == 0 ? String("\"source\":\"built-in (measured 19 Dec 2026)\"") : source(soilAt)) +
       ",\"method\":\"two-point\",\"dry_raw\":" + SOIL_DRY + ",\"dry_ref_pct\":0,\"dry_ref\":\"sensor in dry air\",\"wet_raw\":" + SOIL_WET +
       ",\"wet_ref_pct\":100,\"wet_ref\":\"sensor in water up to its line\"}" + calTime(soilAt) + "},";
  s += String("{\"id\":\"") + ID_LIGHT + "\",\"kind\":\"LIGHT\",\"name\":\"Light\",\"model\":\"GL5528 LDR with 10 kOhm resistor\",\"pin\":\"GPIO 35\","
       "\"raw_unit\":\"ADC count 0-4095 (0-3.3 V)\",\"unit\":\"lux\",\"formula\":\"V = raw * 3.3 / 4095; R = 10000 * (3.3 - V) / V; lux = 10^((log10(R) - b) / m)\","
       "\"calibration\":{" + source(lightAt) + ",\"method\":\"slope m from the GL5528 datasheet, b from a reference lux meter\",\"m\":" + String(LDR_M, 2) +
       ",\"b\":" + String(LDR_B, 3) + ",\"reference_lux\":" + jnum(L_REF, 0) + ",\"raw_at_reference\":" + (L_RAW < 0 ? String("null") : String(L_RAW)) + "}" + calTime(lightAt) + "},";
  s += String("{\"id\":\"") + ID_TANK + "\",\"kind\":\"TANK\",\"name\":\"Water level\",\"model\":\"Water level sensor (resistive stripes)\",\"pin\":\"GPIO 32\","
       "\"raw_unit\":\"ADC count 0-4095 (0-3.3 V)\",\"unit\":\"%\",\"formula\":\"% = (raw - empty) * 100 / (full - empty), kept between 0 and 100\","
       "\"calibration\":{" + source(tankAt) + ",\"method\":\"two-point\",\"empty_raw\":" + TANK_EMPTY + ",\"empty_ref_pct\":0,\"empty_ref\":\"stripes dry\",\"full_raw\":" + TANK_FULL +
       ",\"full_ref_pct\":100,\"full_ref\":\"stripes fully in water\"}" + calTime(tankAt) + "}";
  return s + "]}";
}

void sendSensors() {
  if (WiFi.status() != WL_CONNECTED) return;
  lastSensorsTry = millis();
  HTTPClient http; http.setTimeout(5000);
  http.begin(String(API_BASE) + "/devices/" DEVICE_ID "/sensors");
  http.addHeader("Content-Type", "application/json");
  int code = http.PUT(sensorList());
  String answer = (code > 0 && code != 200) ? http.getString() : "";
  http.end();
  stamp();
  if (code == 200) { idsOnServer = true; listChanged = false; Serial.println("Sensor list sent: 5 sensors with their ids, formulas and reference values"); }
  else if (code < 0) Serial.println("Sensor list not sent: server not reachable");
  else Serial.printf("Sensor list not sent: HTTP %d %s\n", code, answer.substring(0, 200).c_str());
}

String sensorValue(const char* id, bool rawOk, long raw, float v, int d) {
  return String("{\"id\":\"") + id + "\",\"raw\":" + (rawOk ? String(raw) : String("null")) + ",\"value\":" + num(v, d) + "}";
}

void sendReading(float t, float h, bool pumped, const String& state) {
  if (WiFi.status() != WL_CONNECTED) { stamp(); Serial.println("Not sent: no Wi-Fi"); return; }
  if (sensorsDue()) sendSensors();
  // One reading = one sample: every value with its sensor id and raw number, one time for all.
  // (Only while the server does not know the ids yet, the values go without ids, so none is lost.)
  String values;
  if (idsOnServer) {
    values = String(",\"sensors\":[") +
             sensorValue(ID_TEMP,  !isnan(dhtRawT), dhtTenths(dhtRawT), t, 1) + "," +
             sensorValue(ID_HUM,   !isnan(dhtRawH), dhtTenths(dhtRawH), h, 1) + "," +
             sensorValue(ID_SOIL,  soilRawF >= 0,  soilRawF,  soilF,  1) + "," +
             sensorValue(ID_LIGHT, lightRawF >= 0, lightRawF, lightF, 0) + "," +
             sensorValue(ID_TANK,  tankRawF >= 0,  tankRawF,  tankF,  0) + "]";
  } else {
    values = String(",\"temp_c\":") + num(t,1) + ",\"hum_pct\":" + num(h,1) + ",\"light_lux\":" + num(lightF,0) +
             ",\"soil_pct\":" + num(soilF,1) + ",\"tank_pct\":" + num(tankF,0);
  }
  String ts = sampleTs.length() ? String(",\"ts\":\"") + sampleTs + "\"" : String("");
  String body = String("{\"device_id\":\"" DEVICE_ID "\"") + ts + values +
                ",\"pump_on\":" + (pumped ? "true" : "false") +
                ",\"state\":\"" + (state == "NOT_CALIBRATED" ? String("NO_ACTION") : state) + "\",\"sensor_fault\":" + (soilFault ? "true" : "false") + "}";
  HTTPClient http; http.setTimeout(HTTP_TIMEOUT);
  http.begin(String(API_BASE) + "/readings");
  http.addHeader("Content-Type", "application/json");
  int code = http.POST(body);
  String answer = (code >= 400) ? http.getString() : "";
  http.end();
  stamp();
  if (code == 200 || code == 201) { Serial.printf("Sent to server (HTTP %d)\n", code); serverOk = 1; }
  else if (code < 0) { Serial.printf("Not sent: server not reachable at %s (type 'server' for help)\n", API_BASE); serverOk = 0; }
  else {
    Serial.printf("Not sent: server answered HTTP %d %s\n", code, answer.substring(0, 200).c_str());
    if (answer.indexOf("Unknown sensor") >= 0) { idsOnServer = false; sensorsChanged(); }   // send the list again
  }
}

// ---------- Every 2 s: decide and send ----------
void controlStep() {
  sampleAll(); float t = dhtT, h = dhtH;   // LIVE values, no averaging, all from the same moment

  String state = decide(t);
  String cmd = getCommand();
  bool pumped = false;

  stamp(); Serial.printf("SEND  LIVE  T %s C | H %s %% | Light %s lux | Soil %s %% | Tank %s %%\n",
                         fmt(t, 1).c_str(), fmt(h, 1).c_str(), fmt(lightF, 0).c_str(),
                         fmt(soilF, 1).c_str(), fmt(tankF, 0).c_str());

  if (state != lastState) {
    stamp();
    if (lastState == "") Serial.printf("STATE  %s (%s)\n", state.c_str(), reason(state).c_str());
    else Serial.printf("STATE  %s -> %s (%s)\n", lastState.c_str(), state.c_str(), reason(state).c_str());
    if (state == "LOCKED") { stamp(); Serial.println("ALERT: tank empty - refill the bottle"); }
    lastState = state;
  }
  if (cmd != lastCmd) {
    stamp(); Serial.printf("SERVER command %s -> %s\n", lastCmd == "" ? "(none)" : lastCmd.c_str(), cmd.c_str());
    lastCmd = cmd;
  }

  if (state == "LOCKED" || soilFault || cmd == "OFF") {
    pump(false);
    if (soilFault) { stamp(); Serial.println("Automatic pump blocked: soil sensor fault"); }
    if (cmd == "OFF" && state != "LOCKED") { stamp(); Serial.println("Pump held OFF by the dashboard"); }
  } else if (cmd == "ON") {
    pumped = runPump("manual ON from dashboard");
  }   // dry soil is handled every 2 s by autoWater(), not here

  sendReading(t, h, pumped, state);
}

// ---------- Main ----------
void setup() {
  Serial.begin(115200);
  Serial.setTimeout(50);
  delay(500);
  pump(false);                              // relay OFF first thing (pin released)
  pinMode(PIN_LEVPWR, OUTPUT); digitalWrite(PIN_LEVPWR, LOW);
  dht.setup(PIN_DHT, DHTesp::DHT22);
  loadCalibration();

  Serial.println("\n==================================================");
  Serial.println(" Smart Agriculture IoT - ESP32 field node (v9)");
  Serial.printf (" Device: " DEVICE_ID "   API: %s\n", API_BASE);
  Serial.println(" Sensors every 2 s, pump starts at once when soil < 30 %, LIVE data to API every 2 s");
  Serial.printf (" Pump: %s | Relay type: %s\n", PUMP_ENABLED ? "ENABLED" : "DISABLED (testing)",
                 RELAY_ACTIVE_LOW ? "active-LOW" : "active-HIGH");
  Serial.println(" Type 'help' for commands, 'sensors' for every sensor with its id");
  Serial.println("==================================================");
  showCalibration();
  sampleAll(); printSensors();

  relayStartupTest();
  wifiStart();
  lastSample = millis() - SAMPLE_MS + 5000;   // first decision 5 s after start
}

void loop() {
  handleSerial();
  wifiCheck();
  if (WiFi.status() != WL_CONNECTED && millis() - lastWifiTry > WIFI_RETRY_MS) {
    stamp(); Serial.printf("Retrying Wi-Fi (last reason %d = %s)\n", wifiReason, reasonText(wifiReason));
    wifiBegin();
  }
  if (sensorsDue() && WiFi.status() == WL_CONNECTED && serverOk == 1) sendSensors();
  if (millis() - lastLive >= LIVE_MS)     { lastLive = millis();   liveCheck(); }
  if (millis() - lastSample >= SAMPLE_MS) { lastSample = millis(); controlStep(); }
}