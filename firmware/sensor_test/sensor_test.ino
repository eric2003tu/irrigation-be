// Sensor test for the Smart Agriculture field node.
// Upload it, open the Serial Monitor at 115200 and do what it asks. The pump stays OFF the whole time.
// It finds wrong wires, tells a DHT11 from a DHT22, and measures the calibration values for the real firmware.
#include <DHT.h>

#define PIN_DHT     4
#define PIN_SOIL    34
#define PIN_LDR     35
#define PIN_LEVEL   32
#define PIN_LEVPWR  25
#define PIN_RELAY   26
const bool RELAY_ACTIVE_LOW = false;   // same value as in the real firmware

const int NEAR_MAX = 3900;             // of 4095
const int NEAR_ZERO = 30;
const int REACTS = 400;                // a sensor that moved this much works

struct Analog { const char* name; int pin; const char* test; int now, low, high; };
Analog soil  = {"SOIL ", PIN_SOIL,  "put the probe in water, then hold it dry in the air", 0, 4095, 0};
Analog light = {"LIGHT", PIN_LDR,   "cover the light sensor with your hand, then shine a lamp on it", 0, 4095, 0};
Analog tank  = {"TANK ", PIN_LEVEL, "take the level sensor out of the water, then put it in", 0, 4095, 0};

DHT asDht22(PIN_DHT, DHT22), asDht11(PIN_DHT, DHT11);

int readMedian(int pin) {
  int v[15];
  for (int i = 0; i < 15; i++) { v[i] = analogRead(pin); delay(4); }
  for (int i = 1; i < 15; i++) { int k = v[i], j = i - 1; while (j >= 0 && v[j] > k) { v[j+1] = v[j]; j--; } v[j+1] = k; }
  return v[7];
}

void measure(Analog& a) {
  a.now = readMedian(a.pin);
  a.low = min(a.low, a.now);
  a.high = max(a.high, a.now);
}
bool reacts(const Analog& a) { return a.high - a.low >= REACTS; }

void show(const Analog& a) {
  Serial.printf("%s GPIO %d   raw %4d   seen %4d to %4d   ", a.name, a.pin, a.now, a.low, a.high);
  if (reacts(a)) Serial.println("OK, it reacts");
  else if (a.now >= NEAR_MAX) Serial.printf("AT THE TOP. Test: %s\n", a.test);
  else if (a.now <= NEAR_ZERO) Serial.printf("AT ZERO. Test: %s\n", a.test);
  else Serial.printf("no change yet. Test: %s\n", a.test);
}

// Sends the wake-up signal by hand. A DHT11 or DHT22 that has power answers by pulling the line low
bool dhtAnswers() {
  pinMode(PIN_DHT, OUTPUT); digitalWrite(PIN_DHT, LOW); delay(20);
  pinMode(PIN_DHT, INPUT_PULLUP);
  uint32_t t = micros();
  while (!digitalRead(PIN_DHT) && micros() - t < 100) {}
  bool rose = digitalRead(PIN_DHT);
  while (digitalRead(PIN_DHT) && micros() - t < 400) {}
  return rose && !digitalRead(PIN_DHT);
}

void testDht() {
  Serial.printf("DHT   GPIO %d    ", PIN_DHT);
  float t = asDht22.readTemperature(false, true), h = asDht22.readHumidity();
  if (!isnan(t) && t > -40 && t < 80 && h <= 100) { Serial.printf("OK, DHT22: %.1f C, %.1f %%\n", t, h); return; }
  bool wrongNumbers = !isnan(t);
  delay(2200);                                   // a DHT needs 2 s between two questions
  t = asDht11.readTemperature(false, true); h = asDht11.readHumidity();
  if (!isnan(t) && (wrongNumbers || h >= 5)) {
    Serial.printf("OK, but this is a DHT11: %.0f C, %.0f %%. Write DHT11 instead of DHT22 in the firmware\n", t, h);
    return;
  }
  delay(2200);
  pinMode(PIN_DHT, INPUT_PULLUP); delay(5);
  bool canRise = digitalRead(PIN_DHT);
  pinMode(PIN_DHT, INPUT_PULLDOWN); delay(5);
  bool pulledUp = digitalRead(PIN_DHT);          // by the resistor on the sensor board, so + and the data wire are connected
  bool answers = dhtAnswers();
  if (!canRise)       Serial.println("NO ANSWER. The data line is held at 0 V: it touches GND, or the sensor is plugged in the wrong way round");
  else if (answers)   Serial.println("ANSWERS, BUT UNREADABLE. Bad contact, a long wire, or no 10k resistor between data and 3V3");
  else if (pulledUp)  Serial.println("NO ANSWER. + and data are connected, so check its GND wire. If that is right, the sensor is broken");
  else                Serial.println("NO ANSWER. Nothing is connected to GPIO 4, or the sensor has no + (a bare sensor also needs 10k from data to 3V3)");
}

void setup() {
  pinMode(PIN_RELAY, OUTPUT);
  digitalWrite(PIN_RELAY, RELAY_ACTIVE_LOW ? HIGH : LOW);   // pump off
  pinMode(PIN_LEVPWR, OUTPUT);
  digitalWrite(PIN_LEVPWR, LOW);
  Serial.begin(115200);
  delay(500);
  asDht22.begin();
  asDht11.begin();
  Serial.println("\n===== SENSOR TEST, pump stays off =====");
  Serial.println("Wires: + of DHT22, soil and light to 3V3 (not 5V/VIN). + of the level sensor to GPIO 25. All GND together.");
}

void loop() {
  Serial.printf("\n--- %lu s ---\n", (unsigned long)millis() / 1000);
  testDht();

  measure(soil);
  measure(light);
  digitalWrite(PIN_LEVPWR, LOW); delay(300);
  int tankOff = readMedian(PIN_LEVEL);           // without power it must read about 0
  digitalWrite(PIN_LEVPWR, HIGH); delay(50);
  measure(tank);
  digitalWrite(PIN_LEVPWR, LOW);

  show(soil);
  show(light);
  show(tank);
  bool tankBackwards = tankOff > 500;
  if (tankBackwards) Serial.printf("      The level sensor gives %d while its power is off: its + is not on GPIO 25, or its GND is loose\n", tankOff);

  if (!reacts(soil) && !reacts(light) && soil.now >= NEAR_MAX && light.now >= NEAR_MAX) {
    Serial.println(">>> Soil and light are both at the top. First check the GND wire from the ESP32 to the minus rail,");
    Serial.println("    then that their + is on 3V3 and not on 5V/VIN.");
  }
  if (reacts(soil))  Serial.printf(">>> For the firmware: SOIL_DRY = %d, SOIL_WET = %d   (after both: in the air and in water)\n", soil.high, soil.low);
  if (reacts(tank) && !tankBackwards) Serial.printf(">>> For the firmware: TANK_EMPTY = %d, TANK_FULL = %d   (after both: empty and full)\n", tank.low, tank.high);
  delay(1500);
}
