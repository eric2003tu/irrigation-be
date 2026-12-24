# Sensor data: identification, conversion, calibration and storage

This document describes how the smart irrigation prototype collects data from its sensors, turns
the raw numbers into units, calibrates them against reference values, stores them, and shows them
on one graph. The sections follow the seven parts of Assignment Two.

| Part | Where it is in the project |
|---|---|
| 1. Prototype that runs | ESP32 program `firmware/field_node/field_node.ino` (v9), API (this repository), dashboard ([irrigation-fe](https://github.com/eric2003tu/irrigation-fe)) |
| 2. Data collection and conversion | `sampleAll()`, `soilPct()`, `luxFrom()`, `tankPct()`, `readDHT()` in the firmware |
| 3. Unique sensor ids | `ID_TEMP` … `ID_TANK` in the firmware, table `sensors`, `PUT /devices/:id/sensors` |
| 4. Calibration against references | `cal …` commands in the firmware, column `calibration` of table `sensors` |
| 5. Local database, one time per reading | table `readings`, PostgreSQL, `npm run db:copy` |
| 6. 10,000 records | dashboard page **Sensors**, `GET /readings/summary` |
| 7. One graph with every sensor | dashboard page **History**, view **One graph** |

---

## 1. The prototype

### Hardware

| Part | Connected to | Notes |
|---|---|---|
| ESP32 DevKit (ESP32-WROOM-32) | USB to the laptop | 12-bit ADC, 0–3.3 V |
| DHT22 (AM2302) temperature and humidity module | data to GPIO 16, + to 3.3 V | one module, two sensors |
| Capacitive soil moisture sensor v1.2 | AOUT to GPIO 34 | analog |
| GL5528 light-dependent resistor (LDR) with a 10 kΩ resistor | divider middle to GPIO 35 | analog |
| Water level sensor (resistive stripes) | S to GPIO 32, + to GPIO 25 | powered only while it is read, against corrosion |
| Relay module (active LOW) and 5 V pump | IN to GPIO 26, VCC to 5 V | the pump waters the soil |

### The three programs

1. **API** (NestJS + PostgreSQL), this repository: `npm install`, `npx prisma migrate deploy`, `npm run start:dev`.
   It listens on port 3000 on every network card, so the ESP32 reaches it over Wi-Fi.
2. **Dashboard** (Next.js), repository irrigation-fe: `npm install`, `npm run dev`, open http://localhost:3001.
3. **ESP32 program** `firmware/field_node/field_node.ino`: copy `secrets.example.h` to `secrets.h`,
   fill in the Wi-Fi name, the password and the laptop address (`ipconfig`, IPv4 + `:3000`), then upload
   with the Arduino IDE (board "ESP32 Dev Module", library "DHT sensor library for ESPx").

### How to see that it runs

| Check | What you see |
|---|---|
| Serial Monitor (115200, "New Line") at start | the sensor table with the five ids, then `Sensor list sent: 5 sensors …` |
| Every 2 seconds | `T 26.9 C \| H 66.8 % \| Soil 92.6 % (raw 1520) \| …` and `Sent to server (HTTP 201)` |
| Dashboard → Overview | the live values change every 2 s |
| Dashboard → Sensors | one card per sensor: id, pin, a graph of its readings, the newest raw number worked through the formula (with a check against the value the ESP32 sent), and a graph of its calibration line |

---

## 2. Data collection: from raw numbers to units

The ESP32 reads all sensors together every 2 seconds (`sampleAll()`) and sends that one sample as one
reading. Nothing is averaged: each value is one measurement.

The analog sensors are read by the 12-bit ADC: a **raw number from 0 to 4095** for 0 to 3.3 V.
Each analog raw number is the median of 15 quick ADC samples, which removes single spikes without
averaging away real changes. The DHT22 sends digital words, so its raw numbers are its own numbers
in tenths.

| Sensor id | Measures | Raw number | Unit sent | Decimals |
|---|---|---|---|---|
| `DHT22-01-T` | air temperature | DHT22 temperature word, tenths of a °C | °C | 1 |
| `DHT22-01-H` | air humidity | DHT22 humidity word, tenths of a % | % RH | 1 |
| `SOIL-01` | soil moisture | ADC count 0–4095 | % | 1 |
| `LDR-01` | light | ADC count 0–4095 | lux | 0 |
| `LEVEL-01` | water level in the tank | ADC count 0–4095 | % | 0 |

### Conversion formulas

**Voltage of an analog raw number** (all three analog sensors):

    V = raw × 3.3 / 4095

**Soil moisture, `SOIL-01`** (two-point, linear). A capacitive sensor gives a *lower* number in wetter soil:

    soil % = (dry − raw) × 100 / (dry − wet), kept between 0 and 100

`dry` is the raw number in dry air (0 %) and `wet` the raw number in water up to the line on the sensor (100 %).
Example with dry = 3650 and wet = 1350: raw 2431 → (3650 − 2431) × 100 / 2300 = **53.0 %**.
A raw number below 200 or above 4000 means a broken wire; the reading is then marked `sensor_fault`.

**Light, `LDR-01`** (voltage divider, then the power law of the LDR). The LDR is between 3.3 V and GPIO 35, the 10 kΩ resistor between GPIO 35 and GND:

    V = raw × 3.3 / 4095
    R_LDR = 10000 × (3.3 − V) / V                    (ohm)
    lux = 10 ^ ((log10(R_LDR) − b) / m)              m = −0.7, b = 4.88

An LDR follows log10(R) = b + m × log10(lux). The slope m = −0.7 is the γ (gamma) of the GL5528 from its datasheet.
b = 4.88 because the datasheet gives about 15 kΩ at 10 lux: log10(15000) + 0.7 × log10(10) = 4.88.
Example: raw 1503 → V = 1.211 V → R = 17 246 Ω → **8 lux**; raw 3819 → V = 3.078 V → R = 723 Ω → **771 lux**.
Lux from an LDR is an estimate (about ±30 %), which is why the raw number is always stored next to it.

**Water level, `LEVEL-01`** (two-point, linear). The water between the stripes conducts, so *more* water gives a higher number:

    tank % = (raw − empty) × 100 / (full − empty), kept between 0 and 100

Example with empty = 100 and full = 900: raw 668 → (668 − 100) × 100 / 800 = **71 %**.

**Temperature and humidity, `DHT22-01-T` and `DHT22-01-H`** (digital). The DHT22 sends 40 bits: 16 bits humidity,
16 bits temperature, 8 bits checksum. Example frame `02 4B 01 13 61`:

    humidity word    0x024B = 587   → 587 / 10 = 58.7 %
    temperature word 0x0113 = 275   → 275 / 10 = 27.5 °C   (bit 15 set = below zero: 0x8065 → −10.1 °C)
    checksum         0x02 + 0x4B + 0x01 + 0x13 = 0x61  (the frame is used only if it matches)

    temp °C = raw / 10 + temperature offset
    hum %   = raw / 10 + humidity offset, kept between 0 and 100

The offsets come from the calibration (part 4). The raw number stored is always the DHT22's own number,
before the offset.

### Making sense of the data

| What you change | What the data should show |
|---|---|
| Water the soil | `SOIL-01` raw drops by about 1000–2000 within seconds, soil % rises |
| Soil dries for hours | soil % falls slowly, a few % per hour |
| Cover the LDR / switch a lamp on | `LDR-01` raw falls / rises, lux follows on a log scale |
| Lower the water in the bottle | `LEVEL-01` raw and tank % fall; below 5 % the pump is locked (`LOCKED`) |
| Breathe on the DHT22 | humidity jumps up 10–30 % and returns within minutes; temperature rises slightly |
| Day and night | temperature high around 14:00, humidity the opposite way |

The dashboard page **Insights** shows how strongly the sensors move together (Pearson correlation), for example
temperature against humidity.

---

## 3. Data inputs: every sensor has its own id

Every sensor has a fixed, unique id, written in the firmware:

```cpp
#define DEVICE_ID "esp32-field-01"
const char* ID_TEMP  = "DHT22-01-T";   // DHT22 module, GPIO 16
const char* ID_HUM   = "DHT22-01-H";   // the same DHT22 module, its own id
const char* ID_SOIL  = "SOIL-01";      // GPIO 34
const char* ID_LIGHT = "LDR-01";       // GPIO 35
const char* ID_TANK  = "LEVEL-01";     // GPIO 32
```

**One module, two sensors.** The DHT22 measures temperature and humidity. They get two ids, two raw numbers,
two calibrations and two columns, so each one produces its own data.

**The ESP32 lists its sensors.** At every start, and after every calibration, the ESP32 sends its sensor list to
`PUT /devices/esp32-field-01/sensors`: id, kind, model, pin, raw unit, unit, formula and calibration. The API
stores it in table `sensors`. It refuses:

- the same id twice, or two sensors of the same kind on one device;
- an id that already belongs to another device (HTTP 409).

**Every value travels with its id.** One reading as the ESP32 sends it to `POST /readings`:

```json
{
  "device_id": "esp32-field-01",
  "ts": "2026-12-23T10:15:02.123Z",
  "sensors": [
    { "id": "DHT22-01-T", "raw": 275,  "value": 27.5 },
    { "id": "DHT22-01-H", "raw": 587,  "value": 58.7 },
    { "id": "SOIL-01",    "raw": 2431, "value": 53.0 },
    { "id": "LDR-01",     "raw": 3819, "value": 771 },
    { "id": "LEVEL-01",   "raw": 668,  "value": 71 }
  ],
  "pump_on": false, "state": "NO_ACTION", "sensor_fault": false
}
```

The API puts each value into the column of the sensor with that id. A value with an unknown id, a raw number
outside what the sensor can give (for example above 4095), or the same sensor twice is refused with HTTP 400,
so a value can never land in the wrong column. If the API ever forgets the list, the ESP32 sees the 400, sends its
list again by itself, and the next reading is stored. On the Serial Monitor, the command `sensors` prints every
sensor with its id, pin, raw number and value.

---

## 4. Calibration against reference values

Sensors drift and differ from one piece to the next. Each one is compared with a known reference, and the
result is saved in the ESP32 (flash, kept after a restart) and sent to the API with the sensor list. The
dashboard page **Sensors** shows, for each sensor, the method, the reference values and the date.

| Sensor | Method | Reference | Serial Monitor command |
|---|---|---|---|
| `SOIL-01` | two points | 0 % = sensor held in dry air; 100 % = sensor in water up to its line | `cal soil air`, `cal soil water` |
| `LEVEL-01` | two points | 0 % = stripes dry; 100 % = stripes fully in water | `cal tank empty`, `cal tank full` |
| `DHT22-01-T` | one-point offset | a reference thermometer placed next to the DHT22 for 10 minutes | `cal temp 25.4` |
| `DHT22-01-H` | one-point offset | a reference hygrometer, or the salt test: a closed box over saturated salt water (NaCl) is at 75.3 % RH at 25 °C after 8 hours or more | `cal hum 75.3` |
| `LDR-01` | slope from the datasheet, one point from a reference | a lux meter (or a phone lux app) held where the LDR is | `cal light 320` |

How each command works:

- **Two points** (`cal soil …`, `cal tank …`): the ESP32 takes 10 readings over 1.5 seconds and saves the average
  raw number as that point. The formula of part 2 then uses the new `dry`/`wet` or `empty`/`full`.
- **Offset** (`cal temp`, `cal hum`): the ESP32 reads the DHT22 three times (about 8 s), compares the average
  with the reference you typed, and saves `offset = reference − sensor`. Every later value is `raw / 10 + offset`.
  Offsets larger than 10 °C or 25 % are refused, since they point to a mistake.
- **Light** (`cal light <lux>`): the ESP32 measures R_LDR and moves b so that the formula gives exactly the
  reference lux: `b = log10(R_LDR) − m × log10(reference lux)`. Example: a lux meter shows 320 lux while
  raw = 3000 (R = 3650 Ω) → b = 5.316.
- `cal show` prints every calibration, and `cal reset` goes back to the built-in values.

### Reference values in use

| Sensor | Values | Where they come from |
|---|---|---|
| `SOIL-01` | dry = 3650, wet = 1350 (raw) | measured with this sensor on 19 Dec 2026: dry air 3600–3660, water to the line 1320–1470 |
| `LEVEL-01` | empty = 100, full = 900 (raw) | probe dry reads about 0; the value in water drifts down over the days, so full is set below the first readings (1130–1410) |
| `DHT22-01-T` | offset 0 °C | no reference compared yet (datasheet accuracy ±0.5 °C) |
| `DHT22-01-H` | offset 0 % | no reference compared yet (datasheet accuracy ±2 to 5 % RH) |
| `LDR-01` | m = −0.7, b = 4.88 | GL5528 datasheet; no lux meter compared yet |

The **Sensors** page draws each calibration as a graph: the line from raw number to value, the reference points
on it, and the newest reading. After each `cal` command the new reference values appear on the **Sensors** page and in
`GET /devices/esp32-field-01/sensors`, with the date. Note them in this log:

| Date | Sensor | Reference instrument | Reference value | Sensor read | Result |
|---|---|---|---|---|---|
| | `DHT22-01-T` | | °C | °C | offset = |
| | `DHT22-01-H` | | % | % | offset = |
| | `LDR-01` | | lux | raw | b = |
| | `SOIL-01` | dry air / water | 0 % / 100 % | raw / raw | dry = / wet = |
| | `LEVEL-01` | dry / full | 0 % / 100 % | raw / raw | empty = / full = |

---

## 5. The database: one time for all values of a reading

The data is stored in PostgreSQL. Table `readings` holds **one row per sample**. All values of a row, and their
raw numbers, have the same time `ts`:

| Column | Meaning |
|---|---|
| `id` | number of the reading |
| `device_id` | `esp32-field-01` |
| `ts` | when the ESP32 took the sample, UTC, in milliseconds |
| `temp_c`, `hum_pct`, `soil_pct`, `light_lux`, `tank_pct` | the values in their units, exactly as the ESP32 sent them |
| `temp_raw`, `hum_raw`, `soil_raw`, `light_raw`, `tank_raw` | the raw numbers of the same sample |
| `pump_on`, `state`, `sensor_fault` | what the ESP32 decided at that moment |

Table `sensors` maps each column to its sensor: id, kind (`TEMP`, `HUM`, `SOIL`, `LIGHT`, `TANK`), model, pin,
formula and calibration.

**The time.** After joining Wi-Fi the ESP32 sets its clock from the internet (NTP, `pool.ntp.org`) and puts the
time of the sample in `ts`. Without internet it sends no time, and the API uses the moment the reading arrived.
A time more than 5 minutes in the future is refused, since it means the ESP32's clock is wrong. Inside one
sample, the DHT22 can give a new value only every 2.5 s, and the water sensor is read every 5 s to slow down
the corrosion of its stripes, so those two values are the newest ones from at most 2.5 s and 5 s before `ts`.

**On this laptop.** The project uses PostgreSQL. To keep the data on the laptop instead of the cloud (Neon):

1. Make a database in the PostgreSQL on the laptop (pgAdmin, or `createdb -U postgres irrigation`).
2. In `.env`, set `DATABASE_URL="postgresql://postgres:<password>@localhost:5432/irrigation"` and put the old
   Neon address in `FROM_DATABASE_URL`.
3. `npx prisma migrate deploy` makes the tables, and `npm run db:copy` copies every row with the same ids and times.
4. Restart the API. From then on, every reading goes into the database on the laptop.

Useful queries:

```sql
-- every sensor of one reading, with the one time they share
SELECT ts, temp_c, temp_raw, hum_pct, hum_raw, soil_pct, soil_raw, light_lux, light_raw, tank_pct, tank_raw
FROM readings WHERE device_id = 'esp32-field-01' ORDER BY ts DESC LIMIT 20;

-- how many readings came with sensor ids and raw numbers
SELECT count(*) FROM readings WHERE soil_raw IS NOT NULL OR light_raw IS NOT NULL OR tank_raw IS NOT NULL;
```

The dashboard (**History → Download CSV**) gives the same rows as a CSV file: reading number, local time,
UTC time, and for each sensor its value and raw number, with the sensor id in the column name.

---

## 6. Producing at least 10,000 records

The ESP32 sends one reading every 2 seconds, which is 1,800 readings per hour. 10,000 readings with sensor ids and
raw numbers take about 5 hours 40 minutes of running. The **Sensors** page counts them ("With sensor ids and raw
numbers … of 10000"). `GET /readings/summary?device_id=esp32-field-01` gives the same count.

To get data that shows how the sensors behave, change one condition at a time and leave each one for at least
15 minutes (450 readings):

| Session | Change | Sensors that should react |
|---|---|---|
| 1 | Normal room, nothing touched (baseline) | none: this shows the noise of each sensor |
| 2 | Cover the LDR (dark), then room light, then a lamp or phone torch, then daylight at the window | `LDR-01` |
| 3 | Soil dry, then water it, then let it dry | `SOIL-01`, and the pump if the soil falls below 30 % |
| 4 | Water bottle full, half, nearly empty | `LEVEL-01`, the pump lock below 5 % |
| 5 | Breathe on the DHT22, a fan, a warm room, outside in the shade | `DHT22-01-T`, `DHT22-01-H` |
| 6 | After calibration: repeat session 1 | all, now with the calibration |
| 7 | Leave it running overnight | day and night cycle of temperature, humidity and light |

---

## 7. One graph with every sensor

Dashboard → **History** → **One graph**: a multi-line chart with one line per sensor, on one time axis.

- **Same time for all.** Each point of each line is one reading, so a vertical line through the graph meets the
  five values of the same moment. Pointing at the graph shows that reading: its time to the second, and every
  value with its raw number.
- **One axis for five units.** °C, %, and lux cannot share a scale, and a second y-axis would make the lines
  look related when they are not. So every line is drawn on its own range, written under its name in the legend
  (for example "Temperature · DHT22-01-T, 19.7 to 22.2 °C"), and the y-axis shows 0–100 % of that range:

      y = (value − low) / (high − low) × 100

  - **Fit to the data:** low and high are the lowest and highest values in view, with a little room. So that noise
    is not blown up, a range is never smaller than 2 °C, 5 % or 20 lux.
  - **Full range:** soil, humidity and tank 0–100 %, temperature 0–50 °C, light 0 up to the highest value.
- **Viewing area.** Drag across the graph to zoom in on a time span; the ranges fit to the new span, and up to
  3 hours every single reading is drawn. "Show the whole period" zooms out. The legend buttons hide and show lines.
  24 hours, 7 days or 30 days can be chosen above the graph.
- **No averages.** When a view holds more readings than the screen can show, one real reading per time slot is
  drawn (at most 720 per line) and the text under the graph says so; zooming in shows each reading.
- **Gaps.** Where no reading arrived, the lines break instead of joining across the gap.
