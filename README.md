# Smart Agriculture IoT – Backend (NestJS + Prisma + PostgreSQL)

Receives readings from the ESP32, stores them in PostgreSQL (Neon), sends pump commands back,
stores predictions from the Python job, and serves data to the Next.js dashboard.
Swagger documentation is at **/docs**.

## 1. Install and run

Requirements: Node.js 20 or newer.

```bash
git clone https://github.com/eric2003tu/irrigation-be.git
cd irrigation-be
cp .env.example .env        # then put your Neon DATABASE_URL in .env
npm install                 # also runs "prisma generate"
npx prisma migrate deploy   # creates the tables in your Neon database
npm run start:dev           # starts the API on port 3000
```

Open:
- API health: http://localhost:3000/health
- Swagger:    http://localhost:3000/docs

`.env` is listed in `.gitignore`, so your database password is never committed.

> If Prisma says it can't reach the database server, run the command again: Neon sleeps when it is
> not used and can miss the first connection.
>
> `[Database] Not reachable` while the API runs means that this computer lost its internet, or that Neon is slow to
> wake up. Nothing has to be restarted: the API connects again by itself, and the ESP32 keeps its readings until then.
> **Do not let the laptop go to sleep** while the system runs: Windows then switches the Wi-Fi off.
> Keep it plugged in with the lid open, and set the screen and sleep times in *Settings > System > Power* to *Never*.
>
> If Prisma fails to connect with an error about `channel_binding`, remove `&channel_binding=require`
> from `DATABASE_URL` in `.env` and try again.

## 2. Connect the ESP32

1. Laptop and ESP32 must be on the **same Wi-Fi** (a phone hotspot works).
2. Find the laptop's IP: run `ipconfig` (Windows) and read the **IPv4 Address** of the Wi-Fi adapter.
3. In `firmware/smart_agriculture`, copy `secrets.example.h` to `secrets.h` and fill in the Wi-Fi name,
   the password and `API_BASE` = `http://<that-ip>:3000`. Never use `localhost` here: for the ESP32 that is the ESP32 itself.
   Copy the Wi-Fi name exactly, also a space at the end. The laptop's IP can change when it joins the Wi-Fi again.
4. Open `smart_agriculture.ino` and set the calibration of your board (`SOIL_DRY`, `SOIL_WET`, `TANK_EMPTY`,
   `TANK_FULL`) and `RELAY_ACTIVE_LOW`.
5. Allow Node.js through **Windows Firewall** (Windows asks the first time you start the API; click *Allow*).
   Windows often marks a phone hotspot as *public*, so allow public networks too.
6. Upload the firmware and open the Serial Monitor at **115200**. It checks the sensors every 2 seconds and prints
   only what changed, then every decision and pump run. `Sent to server: 1 reading` means it works;
   `Server not reachable at ...` means that the IP, the firewall or the API is the problem.

### The program of our own board (v9)
`firmware/field_node/field_node.ino` is made for the board in the field: DHT22 on GPIO 16 (library *DHT sensor library for
ESPx*), soil on GPIO 34, LDR on GPIO 35, water level on GPIO 32 (powered by GPIO 25), relay on GPIO 26, with its measured
calibration built in. Copy `secrets.example.h` to `secrets.h` in that folder, fill in the Wi-Fi and `API_BASE`, then upload it.

- Every sensor has its own id: `DHT22-01-T`, `DHT22-01-H`, `SOIL-01`, `LDR-01`, `LEVEL-01`. At every start, and after every
  calibration, the ESP32 sends this list (pins, formulas, reference values) to `PUT /devices/esp32-field-01/sensors`.
- Every 2 s it sends one reading with, for each sensor, its id, its raw number and its value, and the time of the
  sample from the internet clock (NTP).
- Serial Monitor commands: `help`, `status`, `sensors` (every sensor with id, pin, raw number and value),
  `cal soil air`, `cal soil water`, `cal tank empty`, `cal tank full`, and against a reference instrument
  `cal temp 25.4`, `cal hum 75.3`, `cal light 320`; `cal show`, `cal reset`.
- It does not send an API key, so leave `API_KEY` in `.env` empty while it is used.

The formulas, the references used for calibration and how the data is stored are in
[docs/sensor-data.md](docs/sensor-data.md).

### Test the sensors first
Upload `firmware/sensor_test/sensor_test.ino` and open the Serial Monitor at 115200. It needs no Wi-Fi and never starts the
pump. It names wrong wires, tells a DHT11 from a DHT22, and prints the calibration values for the real firmware.

### When something is wrong
| Serial Monitor | What to do |
|---|---|
| `NO_AP_FOUND (201)` | The Wi-Fi name in `secrets.h` is not exactly right, or the hotspot is off or on 5 GHz |
| `AUTH_FAIL` or `HANDSHAKE_TIMEOUT` | Wrong password. If it is right, set the hotspot to WPA2 |
| `Server not reachable` | Is the API running? Is the IP in `API_BASE` still right? Does the firewall allow Node.js? |
| `soil sensor fault, raw ...` | Check its wires. If they are right, hold the dry sensor in the air and put its raw value in `SOIL_DRY` |
| Every sensor is wrong at once | Usually one loose GND wire: all sensors and the ESP32 must share the same GND |
| `Automatic watering stopped` | Two runs did not make the soil wetter. Check pump, hose and soil sensor, then press *Water now* or restart |

### Protect the pump with a key (recommended)
Without a key, anyone on the same Wi-Fi can switch the pump. Put the same secret in three places:
`API_KEY` in `.env` here, `API_KEY` in the firmware's `secrets.h`, and `API_KEY` in `.env.local` of the dashboard ([irrigation-fe](https://github.com/eric2003tu/irrigation-fe)).
Every request that stores data or controls the pump must then send the header `x-api-key`, so the Python job
needs it too. The dashboard sends it from its server, never from the browser. In Swagger, use *Authorize*.

## 3. Endpoints

| Method | Path | Used by | What it does |
|---|---|---|---|
| POST | `/readings/batch` | ESP32 | Saves the newest reading, plus any kept while offline |
| POST | `/readings` | ESP32 (field_node), tests | Saves one reading: all sensors at the same time `ts`, best as `sensors: [{id, raw, value}]` |
| GET | `/readings?device_id&from&to&limit&after_id` | Dashboard | History, oldest first. `after_id` gives only what is new |
| GET | `/readings/series?device_id&from&to&points` | Dashboard | One real reading per time step, for charts over days or weeks |
| GET | `/readings/latest?device_id` | Dashboard | Newest reading (live tiles) |
| GET | `/readings/summary?device_id` | Dashboard | How many readings are stored, and how many with sensor ids and raw numbers |
| PUT | `/devices/:id/sensors` | ESP32 (field_node) | The device's sensors: id, kind, pin, raw unit, unit, formula, calibration |
| GET | `/devices/:id/sensors` | Dashboard | The same list, each sensor with its newest raw number and value |
| GET | `/devices/:id/sync` | ESP32 | Pump command and settings, as `name=value` lines |
| POST | `/command/:id/ack` | ESP32 | Answers an ON: `STARTED`, or `REFUSED` and why |
| POST | `/irrigations` | ESP32 | Reports a finished pump run |
| GET | `/irrigations?device_id&from&to` | Dashboard | Pump runs: when, how long, why, soil before and after |
| GET | `/alerts?device_id&open=true` | Dashboard | Problems, see below |
| GET | `/devices` | Dashboard | All devices: online or not, open alerts |
| GET, PATCH | `/devices/:id/config` | Dashboard | Settings, see below |
| GET | `/command?device_id` | First firmware | Plain text `ON`, `OFF` or `AUTO`. Reading an ON uses it up |
| POST | `/pump` | Dashboard | Set `ON` (water once), `OFF` (keep off) or `AUTO` |
| GET | `/pump/status?device_id` | Dashboard | Active mode + pump state last reported by the ESP32 |
| POST | `/predictions` | Python | Saves a 30-min soil forecast; may trigger rule 5 |
| GET | `/predictions?device_id&from&to` | Dashboard | Forecasts for predicted-vs-actual chart |
| GET | `/stats/correlation?device_id&from&to` | Dashboard | Pearson matrix (default last 7 days) |
| GET | `/health` | You | API + database check |
| WS | `/live` (Socket.IO) | Dashboard | Events `reading`, `command`, `irrigation`, `alert`, `config` and `sensors` in real time |

### Readings with sensor ids
```json
{
  "device_id": "esp32-field-01",
  "ts": "2026-12-23T10:15:02.123Z",
  "sensors": [
    { "id": "DHT22-01-T", "raw": 275, "value": 27.5 },
    { "id": "SOIL-01", "raw": 2431, "value": 53.0 }
  ],
  "pump_on": false, "state": "NO_ACTION", "sensor_fault": false
}
```
Each value goes into the column of the sensor with that id (`temp_c` and `temp_raw`, and so on), and all of them get
the one time `ts`. The API refuses with 400 an id the device has not listed, the same sensor twice, a raw number the
sensor cannot give, a reading with both `sensors` and the old flat fields, and a `ts` more than 5 minutes in the future.
An id that already belongs to another device is refused with 409. The old flat fields (`temp_c`, `soil_pct`, …) still work.

### Pump command rules
- **ON** waters once, up to `soil_wet` (60 %) or for `max_pump_sec`, then the ESP32 is back in AUTO.
  It is repeated until the ESP32 answers, so a lost connection does not lose it. It expires after 10 minutes.
- The ESP32 refuses an ON when the tank is empty, the soil sensor fails or the soil is already wet.
  `/pump/status` shows `result` and `reason` in `active_command`.
- **OFF** keeps the pump off until you send **AUTO** (or ON). It also stops a running pump within a few seconds.
  The ESP32 remembers it without Wi-Fi and after a reboot.
- **Rule 5:** when the Python job posts a forecast below 30 % while the current soil is 30–60 %, the API
  issues an ON (source `PREDICTION`). It does not when the pump is switched OFF, when the last reading is
  older than 10 minutes or shows an empty tank or a sensor fault, or when the field was watered in the last 15 minutes.

### Settings
Change the limits without uploading the firmware again. Send only what you want to change:

```bash
curl -X PATCH http://localhost:3000/devices/esp32-field-01/config -H "Content-Type: application/json" \
  -d '{"soil_start":35,"max_pump_sec":45}'
```

The ESP32 uses the new values within about 15 seconds and keeps them after a reboot. Rule 5 and the alerts
use them too. All settings and their defaults are in `src/devices/device-config.ts`.

### Alerts
| Type | Opens when | Closes when |
|---|---|---|
| `TANK_EMPTY` | tank below 15 % | tank at 20 % or more |
| `SOIL_CRITICAL` | soil below 20 % | soil at 22 % or more |
| `SOIL_SENSOR_FAULT` | soil sensor gives impossible values | values are normal |
| `DHT_SENSOR_FAULT` | no temperature or humidity | both are back |
| `PUMP_NO_EFFECT` | two full-length pump runs raised the soil by less than 2 points | a run raises it by 2 or more |
| `DEVICE_OFFLINE` | no contact for 3 minutes (or 3 missed readings) | the ESP32 is back |

## 4. See exactly what the ESP32 sent

The API stores every value as it arrives and changes nothing. Compare these with the `DECISION` line on the
Serial Monitor:

```bash
curl "http://localhost:3000/readings/latest?device_id=esp32-field-01"
curl "http://localhost:3000/readings?device_id=esp32-field-01&limit=10"
curl "http://localhost:3000/devices/esp32-field-01/sync"              # → cmd=AUTO and the settings
```

| Field | Unit | Decimals |
|---|---|---|
| `temp_c` | °C | 1 |
| `hum_pct` | % | 1 |
| `light_lux` | lux | 0 |
| `soil_pct` | % | 1 |
| `tank_pct` | % | 0 |
| `temp_raw`, `hum_raw` | tenths of a °C / % (the DHT22's own number) | 0 |
| `soil_raw`, `light_raw`, `tank_raw` | ADC count, 0–4095 | 0 |

`null` means the ESP32 had no value. The Serial Monitor prints `--` then, and so does the dashboard.

Be careful with `POST /readings` in Swagger: it stores a made-up reading next to the real ones.

## 5. Project structure

```
firmware/field_node/        program for our own board
firmware/smart_agriculture/ general program for the ESP32, keeps readings while offline
firmware/sensor_test/       finds wiring faults and measures the calibration
docs/sensor-data.md         sensor ids, formulas, calibration references, storage, graph
scripts/copy-database.js    copies every table to another database (npm run db:copy)
prisma/schema.prisma        tables: devices, sensors, readings, pump_commands, predictions, irrigations, alerts
prisma/migrations/          SQL that creates them
src/main.ts                 app start, validation, Swagger, listens on 0.0.0.0
src/prisma/                 PrismaService (database connection)
src/readings/               POST/GET readings, summary
src/sensors/                sensor list of each device, maps sensor ids to columns
src/devices/                device list, settings, offline check
src/command/                sync, ack, POST /pump, GET /pump/status
src/irrigations/            POST/GET pump runs
src/alerts/                 alert rules and GET /alerts
src/api-key.guard.ts        x-api-key check
src/predictions/            POST/GET predictions + rule 5
src/stats/                  correlation matrix
src/live/                   Socket.IO gateway (/live)
src/health.controller.ts    health check
test/                       npm test
```

## 6. Useful commands

```bash
npx prisma studio     # browse the tables in the browser
npm run build && npm run start:prod
npm test              # rules only
```

The API tests need an empty PostgreSQL database of their own, because they write rows. In PowerShell:

```powershell
$env:DATABASE_URL = $env:TEST_DATABASE_URL = "postgresql://USER:PASSWORD@localhost:5432/agri_test"
npx prisma migrate deploy
npm test
```

### Keep the data in PostgreSQL on this laptop
1. Make an empty database, for example `createdb -U postgres irrigation` (or in pgAdmin).
2. In `.env`, put the address of the old database (Neon) in `FROM_DATABASE_URL` and the new one in `DATABASE_URL`:
   `postgresql://postgres:<password>@localhost:5432/irrigation`.
3. `npx prisma migrate deploy` makes the tables, then `npm run db:copy` copies every row, with the same ids and times.
   It only copies into empty tables, so it never mixes two databases.
4. Restart the API. New readings now go into the database on the laptop.
