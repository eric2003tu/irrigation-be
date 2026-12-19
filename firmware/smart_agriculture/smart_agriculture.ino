// Smart Agriculture field node: ESP32, DHT22, soil probe, LDR, water level, pump relay.
// Works with the NestJS backend, and keeps watering by its own rules when Wi-Fi is down.
// Before the first upload: copy secrets.example.h to secrets.h and fill it in.
#include <WiFi.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <esp_timer.h>
#include <DHT.h>
#include "secrets.h"

const char* DEVICE_ID = "esp32-field-01";

#define PIN_DHT     4
#define PIN_SOIL    34
#define PIN_LDR     35
#define PIN_LEVEL   32
#define PIN_LEVPWR  25
#define PIN_RELAY   26
const bool RELAY_ACTIVE_LOW = false;   // true if the relay turned on with LOW in Part 6

// Calibration of this board
int SOIL_DRY = 3000, SOIL_WET = 1300;   // from Part 3
int TANK_EMPTY = 100, TANK_FULL = 1800; // from Part 5
float LDR_M = -0.7, LDR_B = 4.7;        // starting values; refine with a phone lux meter

// Settings. These are only the starting values: the backend can change them
// (PATCH /devices/:id/config), and the last values received are kept in flash.
struct Config {
  float sampleSec = 60, maxPumpSec = 60, cooldownMin = 15;
  float soilStart = 30, soilStop = 45, soilCritical = 20, soilWet = 60;
  float tempHot = 28, luxBright = 20000, luxDim = 1000, tankEmpty = 15;
} cfg;

struct Setting { const char* name; float* value; };
const Setting SETTINGS[] = {
  {"sample_sec", &cfg.sampleSec}, {"max_pump_sec", &cfg.maxPumpSec}, {"cooldown_min", &cfg.cooldownMin},
  {"soil_start", &cfg.soilStart}, {"soil_stop", &cfg.soilStop}, {"soil_critical", &cfg.soilCritical},
  {"soil_wet", &cfg.soilWet}, {"temp_hot", &cfg.tempHot}, {"lux_bright", &cfg.luxBright},
  {"lux_dim", &cfg.luxDim}, {"tank_empty", &cfg.tankEmpty},
};

const int MAX_USELESS_RUNS = 2;           // then the pump, the hose or the soil sensor has a problem: do not flood the field
const float MIN_RISE = 2;                 // % soil moisture that counts as "got wetter"
const uint32_t LIVE_MS = 2000;            // how often the Serial Monitor looks for changes
const uint32_t SYNC_MS = 15000;           // ask for commands this often between readings
const uint32_t PUMP_SYNC_MS = 5000;       // and this often while the pump runs
const int ANSWER_MS = 10000;              // the backend stores everything in a database far away, so give it time
const int PUMP_ANSWER_MS = 3000;          // shorter while the pump runs: soil and tank are not checked while waiting
const uint32_t FAILSAFE_EXTRA_MS = 5000;  // a hardware timer stops the pump this long after its maximum

enum State { NO_ACTION, IRRIGATE_SOON, IRRIGATE_NOW, LOCKED };
const char* STATE_NAMES[] = {"NO_ACTION", "IRRIGATE_SOON", "IRRIGATE_NOW", "LOCKED"};
const char* STATE_TEXT[] = {"nothing to do", "soil is dry, waiting until the sun is weaker", "soil is dry", "tank is empty, pump blocked: refill it"};

struct Reading { uint32_t at, seq; float temp, hum, lux, soil, tank; bool pumped, fault; State state; };
struct PumpRun { uint32_t at, seq, commandId, seconds; float before, after; const char* why; };

// For the Serial Monitor: a value is printed when it moved by "step", or by "part" of itself if that is more
struct Watched { const char* name; const char* unit; int decimals; float step, part, shown; };
Watched watched[] = {
  {"Temperature", "C", 1, 0.3, 0, NAN}, {"Humidity", "%", 1, 1, 0, NAN}, {"Soil", "%", 1, 1, 0, NAN},
  {"Light", "lux", 0, 20, 0.1, NAN}, {"Tank", "%", 0, 2, 0, NAN},
};

// Records wait here until the backend has them. When it is full, the oldest is dropped.
template <typename T, int SIZE> struct Outbox {
  T items[SIZE];
  int first = 0, count = 0;
  void add(const T& x) { if (count == SIZE) drop(1); items[(first + count++) % SIZE] = x; }
  T& at(int i) { return items[(first + i) % SIZE]; }
  void drop(int n) { first = (first + n) % SIZE; count -= n; }
};
Outbox<Reading, 120> readings;   // 2 hours at one reading per minute
Outbox<PumpRun, 10> pumpRuns;

DHT dht(PIN_DHT, DHT22);
Preferences prefs;               // flash memory, survives a reboot
esp_timer_handle_t failsafe;

float soilF = NAN, lightF = NAN, tankF = NAN;
bool soilFault = false, everPumped = false, waitForEvening = false;
uint32_t lastSample = 0, lastLive = 0, lastSync = 0, lastPumpEnd = 0, lastWifiTry = 0, seq = 0;
String bootId;                   // makes record ids unique after a reboot

bool switchedOff = false;        // OFF from the dashboard, kept in flash
int uselessRuns = 0;             // automatic runs in a row after which the soil did not get wetter
float dryAt = NAN;               // soil moisture before the first of them
uint32_t onId = 0;               // ON command waiting for us, 0 = none
volatile int wifiReason = 0;     // why the last connection attempt failed
uint32_t lastOnId = 0;           // last ON we started, kept in flash so it never waters twice

// ---------- Pump and sensors ----------

void pump(bool on) { digitalWrite(PIN_RELAY, (on != RELAY_ACTIVE_LOW) ? HIGH : LOW); }

int soilRaw, lightRaw, tankRaw;   // last raw values, 0 to 4095

int readMedian(int pin) {
  int v[10];
  for (int i = 0; i < 10; i++) { v[i] = analogRead(pin); delay(5); }
  for (int i = 1; i < 10; i++) { int k = v[i], j = i - 1; while (j >= 0 && v[j] > k) { v[j+1] = v[j]; j--; } v[j+1] = k; }
  return (v[4] + v[5]) / 2;
}
float clamp100(float x) { return x < 0 ? 0 : (x > 100 ? 100 : x); }
float ema(float prev, float x) { return isnan(prev) ? x : 0.2 * x + 0.8 * prev; }

float readSoil() {
  int a = soilRaw = readMedian(PIN_SOIL);
  soilFault = (a < 200 || a > 4000 || a > SOIL_DRY + 300);   // nothing is drier than dry air: a loose wire or a wrong SOIL_DRY
  return clamp100((float)(SOIL_DRY - a) * 100.0 / (SOIL_DRY - SOIL_WET));
}
float readTank() {
  digitalWrite(PIN_LEVPWR, HIGH); delay(20);
  int a = tankRaw = readMedian(PIN_LEVEL);
  digitalWrite(PIN_LEVPWR, LOW);
  return clamp100((float)(a - TANK_EMPTY) * 100.0 / (TANK_FULL - TANK_EMPTY));
}
float readLux() {
  lightRaw = readMedian(PIN_LDR);
  float v = lightRaw * 3.3 / 4095.0;
  if (v < 0.01) return 0;
  if (v > 3.29) v = 3.29;
  float r = 10000.0 * (3.3 - v) / v;
  return pow(10, (log10(r) - LDR_B) / LDR_M);
}

// ---------- Serial Monitor, 115200 baud ----------

// Prints one line with the time since power-on
void say(const char* format, ...) {
  char text[160];
  va_list args;
  va_start(args, format);
  vsnprintf(text, sizeof(text), format, args);
  va_end(args);
  unsigned long s = millis() / 1000;
  Serial.printf("[%02lu:%02lu:%02lu] %s\n", s / 3600, (s / 60) % 60, s % 60, text);
}
String show(float v, int decimals) { return isnan(v) ? String("--") : String(v, decimals); }

void showChange(Watched& w, float now) {
  bool same = isnan(now) ? isnan(w.shown) : fabs(now - w.shown) < max(w.step, w.shown * w.part);
  if (same) return;
  say("%-12s %s -> %s %s", w.name, show(w.shown, w.decimals).c_str(), show(now, w.decimals).c_str(), w.unit);
  w.shown = now;
}

void showWifiProblem() {
  int r = wifiReason;
  const char* hint =
    r == WIFI_REASON_NO_AP_FOUND ? "This Wi-Fi name is not in the air. Check the spelling, spaces and capitals, and that it is 2.4 GHz"
    : r == WIFI_REASON_AUTH_FAIL || r == WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT || r == WIFI_REASON_HANDSHAKE_TIMEOUT
      ? "Probably a wrong password. If it is right, set the hotspot to WPA2"
    : "If it stays like this, set the hotspot to WPA2";
  say("No Wi-Fi \"%s\": %s (%d)", WIFI_SSID, WiFi.disconnectReasonName((wifi_err_reason_t)r), r);
  say("  %s. The local rules continue", hint);
}

void watch() {
  static bool fault = false, online = false;
  lastLive = millis();
  bool wifi = WiFi.status() == WL_CONNECTED;
  if (wifi != online) {
    online = wifi;
    if (online) say("Wi-Fi connected, this ESP32 is %s", WiFi.localIP().toString().c_str());
    else say("Wi-Fi lost");
  }
  float soil = readSoil();
  if (soilFault != fault) {
    fault = soilFault;
    if (fault) say("WARNING: soil sensor fault, raw %d. Check its wires, then SOIL_DRY. The pump is blocked", soilRaw);
    else say("Soil sensor works again");
  }
  float now[] = {dht.readTemperature(), dht.readHumidity(), soilFault ? NAN : soil, readLux(), readTank()};
  for (int i = 0; i < 5; i++) showChange(watched[i], now[i]);
}

// ---------- Backend ----------

// Sends a GET, or a POST when there is a body. Returns the HTTP code, or below 0 without a connection.
int request(const String& path, const String& body, String* reply, int timeoutMs) {
  if (WiFi.status() != WL_CONNECTED) return -1;
  HTTPClient http;
  http.setConnectTimeout(3000);
  http.setTimeout(timeoutMs);
  http.begin(String(API_BASE) + path);
  if (strlen(API_KEY)) http.addHeader("x-api-key", API_KEY);
  http.addHeader("Content-Type", "application/json");
  int code = body.length() ? http.POST(body) : http.GET();
  if (reply && code == 200) *reply = http.getString();
  http.end();
  if (code < 0) say("Server not reachable at %s", API_BASE);
  else if (code < 200 || code > 299) say("Server answered HTTP %d to %s", code, path.c_str());
  return code;
}

// Finds "name=value" in the reply of /sync
String field(const String& reply, const char* name) {
  String text = "\n" + reply, key = "\n" + String(name) + "=";
  int from = text.indexOf(key);
  if (from < 0) return "";
  from += key.length();
  int to = text.indexOf('\n', from);
  return text.substring(from, to < 0 ? text.length() : to);
}

// Gets the pump command and the settings. Without an answer, OFF and the settings stay as they were.
bool sync(int timeoutMs) {
  lastSync = millis();
  onId = 0;
  String reply;
  if (request(String("/devices/") + DEVICE_ID + "/sync", "", &reply, timeoutMs) != 200) return false;
  String cmd = field(reply, "cmd");
  if (cmd != "ON" && cmd != "OFF" && cmd != "AUTO") return false;

  if (cmd == "ON") onId = field(reply, "cmd_id").toInt();
  if (switchedOff != (cmd == "OFF")) {
    switchedOff = !switchedOff;
    prefs.putBool("off", switchedOff);
  }
  bool changed = false;
  for (const Setting& s : SETTINGS) {
    String v = field(reply, s.name);
    if (v.length() && v.toFloat() != *s.value) { *s.value = v.toFloat(); changed = true; }
  }
  if (changed) prefs.putBytes("cfg", &cfg, sizeof(cfg));
  return true;
}

void answerOn(uint32_t id, const char* result, const char* reason) {
  String body = String("{\"result\":\"") + result + "\"";
  if (reason) body += String(",\"reason\":\"") + reason + "\"";
  request("/command/" + String(id) + "/ack", body + "}", nullptr, ANSWER_MS);
}

String num(float v, int d) { return isnan(v) ? "null" : String(v, d); }
String head(const char* kind, uint32_t n, uint32_t at) {   // id and age, so nothing is stored twice or at the wrong time
  return "{\"uid\":\"" + bootId + kind + String(n) + "\",\"age_sec\":" + String((millis() - at) / 1000);
}
String toJson(const Reading& r) {
  return head("-r", r.seq, r.at) + ",\"temp_c\":" + num(r.temp, 1) + ",\"hum_pct\":" + num(r.hum, 1) +
         ",\"light_lux\":" + num(r.lux, 0) + ",\"soil_pct\":" + num(r.soil, 1) + ",\"tank_pct\":" + num(r.tank, 0) +
         ",\"pump_on\":" + (r.pumped ? "true" : "false") + ",\"state\":\"" + STATE_NAMES[r.state] +
         "\",\"sensor_fault\":" + (r.fault ? "true" : "false") + "}";
}
String toJson(const PumpRun& p) {
  return head("-p", p.seq, p.at) + ",\"device_id\":\"" + DEVICE_ID + "\",\"duration_sec\":" + String(p.seconds) +
         ",\"soil_before\":" + num(p.before, 1) + ",\"soil_after\":" + num(p.after, 1) +
         ",\"stop_reason\":\"" + p.why + "\",\"command_id\":" + (p.commandId ? String(p.commandId) : "null") + "}";
}

// 400 means the backend will never accept this record, so do not let it block the others
bool delivered(int code) { return (code >= 200 && code < 300) || code == 400; }

void sendAll() {
  while (readings.count) {
    int n = min(readings.count, 10);
    String body = String("{\"device_id\":\"") + DEVICE_ID + "\",\"readings\":[";
    for (int i = 0; i < n; i++) body += (i ? "," : "") + toJson(readings.at(i));
    if (!delivered(request("/readings/batch", body + "]}", nullptr, ANSWER_MS))) return;
    readings.drop(n);
    say("Sent to server: %d reading%s", n, n == 1 ? "" : "s");
  }
  while (pumpRuns.count) {
    if (!delivered(request("/irrigations", toJson(pumpRuns.at(0)), nullptr, ANSWER_MS))) return;
    pumpRuns.drop(1);
  }
}

// ---------- Rules ----------

State decide(float t) {
  if (tankF < cfg.tankEmpty) return LOCKED;
  if (isnan(soilF) || soilF >= cfg.soilStart) { waitForEvening = false; return NO_ACTION; }
  // Dry. In hot bright sun wait for the evening, unless the soil becomes critical
  if (soilF <= cfg.soilCritical || lightF < cfg.luxDim) waitForEvening = false;
  else if (lightF > cfg.luxBright && t > cfg.tempHot) waitForEvening = true;
  return waitForEvening ? IRRIGATE_SOON : IRRIGATE_NOW;
}

void runPump(float stopAt, uint32_t commandId) {
  const uint32_t start = millis(), maxMs = cfg.maxPumpSec * 1000;
  PumpRun p = {start, seq++, commandId, 0, readSoil(), NAN, "MAX_TIME"};
  uint32_t lastAsk = start;
  bool online = true;

  say("PUMP ON (%s)", commandId ? "asked by the dashboard" : "soil is dry");
  esp_timer_start_once(failsafe, (uint64_t)(maxMs + FAILSAFE_EXTRA_MS) * 1000);
  pump(true);
  while (millis() - start < maxMs) {
    delay(1000);
    p.after = readSoil();
    if (soilFault)                  { p.why = "SENSOR_FAULT"; p.after = NAN; break; }
    if (p.after >= stopAt)          { p.why = "TARGET_REACHED"; break; }
    float tank = readTank();
    say("  watering %lu s, soil %.1f %%, tank %.0f %%", (unsigned long)(millis() - start) / 1000, p.after, tank);
    if (tank < cfg.tankEmpty)       { p.why = "TANK_EMPTY"; break; }
    if (online && millis() - lastAsk >= PUMP_SYNC_MS) {
      online = sync(PUMP_ANSWER_MS);          // after one failure stop asking, so the checks above stay fast
      lastAsk = millis();
      if (online && switchedOff)    { p.why = "CANCELLED"; break; }
    }
  }
  pump(false);
  esp_timer_stop(failsafe);

  lastPumpEnd = millis(); everPumped = true;
  p.seconds = (lastPumpEnd - start) / 1000;
  pumpRuns.add(p);
  say("PUMP OFF after %lu s (%s), soil %s -> %s %%", (unsigned long)p.seconds, p.why, show(p.before, 1).c_str(), show(p.after, 1).c_str());
}

void cycle() {
  lastSample = millis();
  float t = dht.readTemperature(), h = dht.readHumidity();
  if (isnan(t) || isnan(h)) { delay(2100); t = dht.readTemperature(); h = dht.readHumidity(); }  // DHT22 often misses one
  if (t < -40 || t > 80) t = NAN;
  if (h < 0 || h > 100) h = NAN;
  float soil = readSoil();
  if (!soilFault) {
    soilF = ema(soilF, soil);      // a loose wire must not spoil the average
    if (uselessRuns && soil - dryAt >= MIN_RISE) uselessRuns = 0;
  }
  lightF = ema(lightF, readLux());
  tankF  = ema(tankF,  readTank());

  sync(ANSWER_MS);
  State state = decide(t);
  bool cooled = !everPumped || (millis() - lastPumpEnd > (uint32_t)(cfg.cooldownMin * 60000));
  const char* refuse = state == LOCKED ? "TANK_EMPTY" : soilFault ? "SENSOR_FAULT" : nullptr;
  bool start = false;
  uint32_t commandId = 0;

  static int shownState = -1;
  say("CHECK T %s C | H %s %% | Light %s lux | Soil %s %% | Tank %s %%", show(t, 1).c_str(), show(h, 1).c_str(),
      show(lightF, 0).c_str(), show(soilF, 1).c_str(), show(tankF, 0).c_str());
  say("  raw: soil %d (dry %d, wet %d) | light %d | tank %d (empty %d, full %d)", soilRaw, SOIL_DRY, SOIL_WET,
      lightRaw, tankRaw, TANK_EMPTY, TANK_FULL);
  if (isnan(t)) say("WARNING: the DHT22 does not answer, check its 3 wires");
  if (WiFi.status() != WL_CONNECTED) showWifiProblem();
  if (state != shownState) say("STATE %s (%s)", STATE_NAMES[state], STATE_TEXT[state]);
  shownState = state;

  if (onId && onId == lastOnId) {
    answerOn(onId, "STARTED", nullptr);        // we did this one, but the backend missed our answer
  } else if (onId) {
    const char* no = refuse ? refuse : soilF > cfg.soilWet ? "SOIL_WET" : nullptr;
    if (no) {
      say("Dashboard asked for water, refused: %s", no);
      answerOn(onId, "REFUSED", no);
    } else {
      start = true;
      commandId = lastOnId = onId;
      prefs.putUInt("lastOn", lastOnId);       // before pumping, so a reboot cannot repeat it
      answerOn(onId, "STARTED", nullptr);
    }
  } else {
    bool useless = uselessRuns >= MAX_USELESS_RUNS;
    start = !refuse && !switchedOff && state == IRRIGATE_NOW && cooled && !useless;
    if (start && uselessRuns++ == 0) dryAt = soil;
    if (useless) say("Automatic watering stopped: %d runs did not make the soil wetter. Check pump, hose and soil sensor, then restart", uselessRuns);
    else if (switchedOff) say("Pump held OFF by the dashboard");
    else if (!refuse && state == IRRIGATE_NOW && !cooled)
      say("Dry, but pausing so the water can sink in: %.0f min left", cfg.cooldownMin - (millis() - lastPumpEnd) / 60000.0);
  }

  readings.add({lastSample, seq++, t, h, lightF, soilFault ? NAN : soilF, tankF, start, soilFault, state});
  sendAll();                                   // before pumping, so the dashboard shows it at once
  if (start) {
    // An ON may water up to soilWet: it can be given while the soil is already above soilStop
    runPump(commandId ? cfg.soilWet : cfg.soilStop, commandId);
    sendAll();
  }
}

// ---------- Main ----------

void setup() {
  Serial.begin(115200);
  pinMode(PIN_RELAY, OUTPUT); pump(false);
  pinMode(PIN_LEVPWR, OUTPUT); digitalWrite(PIN_LEVPWR, LOW);
  dht.begin();

  esp_timer_create_args_t args = {};
  args.callback = [](void*) { pump(false); };
  args.name = "pump-off";
  ESP_ERROR_CHECK(esp_timer_create(&args, &failsafe));

  prefs.begin("agri");
  switchedOff = prefs.getBool("off", false);
  lastOnId = prefs.getUInt("lastOn", 0);
  if (prefs.getBytesLength("cfg") == sizeof(cfg)) prefs.getBytes("cfg", &cfg, sizeof(cfg));
  bootId = String((uint32_t)esp_random(), HEX);

  say("Smart Agriculture, device %s, API %s", DEVICE_ID, API_BASE);
  if (strstr(API_BASE, "localhost") || strstr(API_BASE, "127.0.0.1"))
    say("WARNING: localhost is this ESP32 itself. Put the IP address of the laptop in secrets.h");
  WiFi.onEvent([](WiFiEvent_t, WiFiEventInfo_t info) { wifiReason = info.wifi_sta_disconnected.reason; },
               ARDUINO_EVENT_WIFI_STA_DISCONNECTED);
  say("Connecting to Wi-Fi \"%s\"", WIFI_SSID);   // in quotes, so a space at the end can be seen
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  uint32_t t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < 15000) delay(250);
  watch();
  cycle();
}

void loop() {
  if (WiFi.status() != WL_CONNECTED && millis() - lastWifiTry > 30000) {
    lastWifiTry = millis();
    WiFi.reconnect();
  }
  if (millis() - lastLive >= LIVE_MS) watch();
  bool due = millis() - lastSample >= (uint32_t)(cfg.sampleSec * 1000);
  // A new ON does not wait for the next reading
  if (!due && millis() - lastSync >= SYNC_MS) due = sync(ANSWER_MS) && onId && onId != lastOnId;
  if (due) cycle();
  delay(50);
}
