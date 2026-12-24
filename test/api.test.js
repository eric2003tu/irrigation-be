// Starts the real API on a TEST database and talks to it like the ESP32, Python and the dashboard do.
// It writes rows, so it never uses DATABASE_URL. Set TEST_DATABASE_URL to run it:
//   TEST_DATABASE_URL=postgresql://user:pass@localhost:5432/agri_test npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

const url = process.env.TEST_DATABASE_URL;
const skip = url ? false : 'TEST_DATABASE_URL is not set';
const PORT = 3999;
const KEY = 'test-key';
const run = Date.now().toString(36);
let api, db;

async function call(method, route, body, key = KEY, port = PORT) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    headers: { 'content-type': 'application/json', ...(key && { 'x-api-key': key }) },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch {}
  return { status: res.status, data };
}

// Every test uses its own device, so they do not disturb each other
let n = 0;
const newDevice = () => `test-${run}-${++n}`;
const values = (change) => ({
  temp_c: 25, hum_pct: 50, light_lux: 500, soil_pct: 40, tank_pct: 80, pump_on: false, state: 'NO_ACTION', sensor_fault: false, ...change,
});
const sync = async (id) => Object.fromEntries((await call('GET', `/devices/${id}/sync`)).data.trim().split('\n').map((l) => l.split('=')));
const openAlerts = async (id) => (await call('GET', `/alerts?device_id=${id}&open=true`)).data.map((a) => a.type).sort();
const forecast = async (id, soil) => (await call('POST', '/predictions', { device_id: id, soil_pct_pred: soil, model_version: 'test' })).data.command_issued;

/** Starts dist/main.js on the test database. */
async function startApi(port, env = {}) {
  const child = spawn(process.execPath, [path.join(__dirname, '../dist/main.js')], {
    env: { ...process.env, DATABASE_URL: url, PORT: String(port), API_KEY: KEY, ...env },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error('The API stopped during start');
    try { if ((await call('GET', '/health', undefined, KEY, port)).status === 200) return child; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  child.kill();
  throw new Error('The API did not start');
}

/** Asks again until fn gives something, for what the API saves after its answer. */
async function until(fn, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error('Timed out');
}

before(async () => {
  if (!url) return;
  // These tests read what they just sent, so this API waits for each save before it answers
  api = await startApi(PORT, { READINGS_WAIT_MS: '10000' });
  const { PrismaClient } = require('@prisma/client');
  db = new PrismaClient({ datasourceUrl: url });
});

after(async () => {
  api?.kill();
  await db?.$disconnect();
});

test('first firmware version still works: POST /readings and one-shot GET /command', { skip }, async () => {
  const id = newDevice();
  const r = await call('POST', '/readings', { device_id: id, ...values() });
  assert.equal(r.status, 201);
  assert.equal(r.data.soilPct, 40);
  assert.equal((await call('GET', `/command?device_id=${id}`)).data, 'AUTO');
  await call('POST', '/pump', { device_id: id, mode: 'ON' });
  assert.equal((await call('GET', `/command?device_id=${id}`)).data, 'ON');
  assert.equal((await call('GET', `/command?device_id=${id}`)).data, 'AUTO');
});

test('an ON is repeated until the ESP32 answers, and the answer is kept', { skip }, async () => {
  const id = newDevice();
  const { data: cmd } = await call('POST', '/pump', { device_id: id, mode: 'ON' });
  assert.deepEqual([(await sync(id)).cmd, (await sync(id)).cmd_id], ['ON', String(cmd.id)]);
  await call('POST', `/command/${cmd.id}/ack`, { result: 'REFUSED', reason: 'TANK_EMPTY' });
  await call('POST', `/command/${cmd.id}/ack`, { result: 'STARTED' }); // too late, ignored
  assert.equal((await sync(id)).cmd, 'AUTO');
  const { active_command } = (await call('GET', `/pump/status?device_id=${id}`)).data;
  assert.deepEqual([active_command.result, active_command.reason], ['REFUSED', 'TANK_EMPTY']);
});

test('an old OFF does not come back when a newer ON expires', { skip }, async () => {
  const id = newDevice();
  await call('POST', '/pump', { device_id: id, mode: 'OFF' });
  assert.equal((await sync(id)).cmd, 'OFF');
  const { data: on } = await call('POST', '/pump', { device_id: id, mode: 'ON' });
  await db.pumpCommand.update({ where: { id: on.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
  assert.equal((await sync(id)).cmd, 'AUTO');
});

test('rule 5 waters once when the forecast is dry', { skip }, async () => {
  const id = newDevice();
  await call('POST', '/readings', { device_id: id, ...values() });
  assert.equal(await forecast(id, 35), null);
  assert.equal((await forecast(id, 25)).source, 'PREDICTION');
  assert.equal(await forecast(id, 25), null); // cooldown
});

test('rule 5 never waters against OFF, an empty tank, an old reading or a recent run', { skip }, async () => {
  const off = newDevice();
  await call('POST', '/readings', { device_id: off, ...values() });
  await call('POST', '/pump', { device_id: off, mode: 'OFF' });
  assert.equal(await forecast(off, 25), null);
  assert.equal((await sync(off)).cmd, 'OFF');

  const empty = newDevice();
  await call('POST', '/readings', { device_id: empty, ...values({ tank_pct: 5 }) });
  assert.equal(await forecast(empty, 25), null);

  const old = newDevice();
  await call('POST', '/readings', { device_id: old, ...values({ age_sec: 3600 }) });
  assert.equal(await forecast(old, 25), null);

  const watered = newDevice();
  await call('POST', '/readings', { device_id: watered, ...values() });
  await call('POST', '/irrigations', { device_id: watered, age_sec: 60, duration_sec: 40, stop_reason: 'TARGET_REACHED' });
  assert.equal(await forecast(watered, 25), null);
});

test('offline readings get their real time, and a repeated batch is stored once', { skip }, async () => {
  const id = newDevice();
  const batch = { device_id: id, readings: [values({ uid: 'b-1', age_sec: 600, soil_pct: 10 }), values({ uid: 'b-2', age_sec: 0 })] };
  assert.deepEqual((await call('POST', '/readings/batch', batch)).data, { received: 2, saved: 2 });
  assert.deepEqual((await call('POST', '/readings/batch', batch)).data, { received: 2, saved: 0 });
  const rows = (await call('GET', `/readings?device_id=${id}`)).data;
  assert.deepEqual(rows.map((r) => r.soilPct), [10, 40]);
  const gap = new Date(rows[1].ts) - new Date(rows[0].ts);
  assert.equal(gap, 600_000);
  assert.deepEqual(await openAlerts(id), []); // the old dry reading raises no alert
});

test('alerts open once and are resolved', { skip }, async () => {
  const id = newDevice();
  const bad = { device_id: id, ...values({ tank_pct: 5, soil_pct: 10, temp_c: null }) };
  await call('POST', '/readings', bad);
  await call('POST', '/readings', bad);
  assert.deepEqual(await openAlerts(id), ['DHT_SENSOR_FAULT', 'SOIL_CRITICAL', 'TANK_EMPTY']);
  await call('POST', '/readings', { device_id: id, ...values() });
  assert.deepEqual(await openAlerts(id), []);
  assert.equal((await call('GET', `/alerts?device_id=${id}`)).data.length, 3);
});

test('pump runs: source comes from the command, repeats are stored once, no effect raises an alert', { skip }, async () => {
  const id = newDevice();
  const { data: cmd } = await call('POST', '/pump', { device_id: id, mode: 'ON' });
  const pumpRun = (uid, age_sec, extra) => call('POST', '/irrigations', {
    device_id: id, uid, age_sec, duration_sec: 60, soil_before: 25, soil_after: 25, stop_reason: 'MAX_TIME', ...extra,
  });
  const first = await pumpRun('p1', 2000, { command_id: cmd.id });
  assert.equal(first.data.source, 'MANUAL');
  assert.equal((await pumpRun('p1', 2005, { command_id: cmd.id })).data.id, first.data.id);
  assert.deepEqual(await openAlerts(id), []);
  assert.equal((await pumpRun('p2', 60)).data.source, 'RULE');
  assert.deepEqual(await openAlerts(id), ['PUMP_NO_EFFECT']);
  assert.equal((await call('GET', `/irrigations?device_id=${id}`)).data.length, 2);
});

test('pump runs are found in the readings when the firmware does not report them (v8.5, v9)', { skip }, async () => {
  const id = newDevice();
  const base = Date.now();
  const ts = (s) => new Date(base + s * 1000).toISOString();
  const send = (s, pump_on, soil_pct) => call('POST', '/readings', { device_id: id, ...(s != null && { ts: ts(s) }), ...values({ pump_on, soil_pct }) });
  const runs = () => call('GET', `/irrigations?device_id=${id}`).then((r) => r.data);
  const fields = (r) => [r.startedAt, r.durationSec, r.source, r.soilBefore, r.soilAfter, r.stopReason];

  // Watering by itself: a pump_on reading every second, then one that says off
  await send(-90, false, 30);
  for (let s = -89; s <= -80; s++) await send(s, true, 30 + (s + 89) * 2); // soil 30 -> 48 %
  await send(-79, false, 47);
  const [found] = await until(async () => (await runs()).length === 1 && runs());
  assert.deepEqual(fields(found), [ts(-90), 10, 'RULE', 30, 47, 'TARGET_REACHED']);

  // One pump_on reading alone cannot be measured, so it is not a run
  await send(-70, true, 40);
  await send(-69, false, 40);

  // Firmware that reports its runs itself: its run replaces the one found in the readings
  for (let s = -60; s <= -51; s++) await send(s, true, 40);
  await send(-50, false, 40);
  await until(async () => (await runs()).length === 2);
  const age_sec = Math.round((Date.now() - (base - 61_000)) / 1000);
  await call('POST', '/irrigations', { device_id: id, uid: 'fw-1', age_sec, duration_sec: 10, soil_before: 40, soil_after: 40, stop_reason: 'MAX_TIME' });
  assert.deepEqual((await runs()).map((r) => r.uid), [`readings:${Date.parse(ts(-89))}`, 'fw-1']);

  // 'Water now': the run gets the command, also when the readings carry the server time
  await call('POST', '/pump', { device_id: id, mode: 'ON' });
  assert.equal((await call('GET', `/command?device_id=${id}`)).data, 'ON');
  for (let i = 0; i < 3; i++) await send(null, true, 40);
  await send(null, false, 41);
  const manual = await until(async () => (await runs()).find((r) => r.source === 'MANUAL'));
  assert.equal(manual.stopReason, 'MAX_TIME');
  assert.ok(manual.commandId > 0 && manual.durationSec >= 1 && manual.durationSec <= 5, JSON.stringify(manual));
  assert.equal((await runs()).length, 3);
});

test('settings reach the ESP32, and impossible settings are refused', { skip }, async () => {
  const id = newDevice();
  await sync(id);
  assert.equal((await call('PATCH', `/devices/${id}/config`, { soil_start: 35 })).data.soil_start, 35);
  const s = await sync(id);
  assert.deepEqual([s.soil_start, s.soil_stop, s.sample_sec], ['35', '45', '60']);
  assert.equal((await call('PATCH', `/devices/${id}/config`, { soil_start: 50 })).status, 400);
  assert.equal((await call('PATCH', `/devices/${id}/config`, { max_pump_sec: 9999 })).status, 400);
  assert.equal((await call('PATCH', `/devices/${id}/config`, { soil_start: null })).status, 400);
  assert.equal((await sync(id)).soil_start, '35');
});

test('with API_KEY set, nobody can move the pump or store data without it', { skip }, async () => {
  const id = newDevice();
  assert.equal((await call('POST', '/pump', { device_id: id, mode: 'ON' }, null)).status, 401);
  assert.equal((await call('POST', '/readings', { device_id: id, ...values() }, 'wrong')).status, 401);
  assert.equal((await call('GET', `/devices/${id}/sync`, undefined, null)).status, 401);
  assert.equal((await call('PUT', `/devices/${id}/sensors`, { sensors: [] }, null)).status, 401);
  assert.equal((await call('GET', '/devices', undefined, null)).status, 200);
});

test('series returns real readings, never averages, with gaps as null', { skip }, async () => {
  const id = newDevice();
  const at = (min) => new Date(Date.UTC(2026, 0, 1, 0, min)).toISOString();
  const readings = [values({ ts: at(0), soil_pct: 30.1 }), values({ ts: at(1), soil_pct: 40.4 }), values({ ts: at(21), soil_pct: 0, sensor_fault: true })];
  await call('POST', '/readings/batch', { device_id: id, readings });
  const { data } = await call('GET', `/readings/series?device_id=${id}&from=${at(0)}&to=${at(29)}&points=10`);
  assert.deepEqual([data.step_sec, data.points.length, data.total], [180, 10, 3]);
  assert.deepEqual([data.points[0].soilPct, data.points[0].ts], [40.4, at(1)]); // the newest one in the step, at its own time
  assert.deepEqual([data.points[1].tempC, data.points[1].ts], [null, at(3)]);
  assert.deepEqual([data.points[7].soilPct, data.points[7].sensorFault, data.points[7].ts], [0, true, at(21)]);
  assert.deepEqual([data.min.soilPct, data.max.soilPct], [0, 40.4]);
});

test('readings come back exactly as they were sent, and after_id gives only the new ones', { skip }, async () => {
  const id = newDevice();
  const sent = { temp_c: 24.9, hum_pct: 71.2, light_lux: 36836, soil_pct: 14.3, tank_pct: 26, pump_on: false, state: 'IRRIGATE_NOW', sensor_fault: false };
  const { data: first } = await call('POST', '/readings', { device_id: id, ...sent });
  await call('POST', '/readings', { device_id: id, ...sent, soil_pct: null, tank_pct: null });
  const { data: all } = await call('GET', `/readings?device_id=${id}`);
  const back = (r) => [r.tempC, r.humPct, r.lightLux, r.soilPct, r.tankPct, r.pumpOn, r.state, r.sensorFault];
  assert.deepEqual(all.map(back), [Object.values(sent), [24.9, 71.2, 36836, null, null, false, 'IRRIGATE_NOW', false]]);
  const { data: fresh } = await call('GET', `/readings?device_id=${id}&after_id=${first.id}`);
  assert.deepEqual(fresh, all.slice(1));
});

// The five sensors of the field node. Sensor ids are unique over all devices, so every test makes its own.
const sensorList = (id, change = {}) => [
  { id: `${id}-T`, kind: 'TEMP', name: 'Air temperature', model: 'DHT22', pin: 'GPIO 16', raw_unit: '0.1 °C', unit: '°C', formula: '°C = raw / 10 + offset', calibration: { offset_c: 0.4 } },
  { id: `${id}-H`, kind: 'HUM', name: 'Air humidity', model: 'DHT22', pin: 'GPIO 16', raw_unit: '0.1 %', unit: '%', formula: '% = raw / 10 + offset' },
  { id: `${id}-S`, kind: 'SOIL', name: 'Soil moisture', model: 'Capacitive v1.2', pin: 'GPIO 34', raw_unit: 'ADC 0-4095', unit: '%', formula: '(dry - raw) * 100 / (dry - wet)', calibration: { dry_raw: 3650, wet_raw: 1350 }, calibrated_at: '2026-12-19T10:00:00Z' },
  { id: `${id}-L`, kind: 'LIGHT', name: 'Light', model: 'GL5528 LDR', pin: 'GPIO 35', raw_unit: 'ADC 0-4095', unit: 'lux', formula: 'lux = 10^((log10(R) - b) / m)' },
  { id: `${id}-W`, kind: 'TANK', name: 'Water level', model: 'Water level sensor', pin: 'GPIO 32', raw_unit: 'ADC 0-4095', unit: '%', formula: '(raw - empty) * 100 / (full - empty)' },
].map((s) => ({ ...s, ...change[s.kind] }));

test('each value is stored under the sensor that measured it, with its raw number and one time for all', { skip }, async () => {
  const id = newDevice();
  const put = await call('PUT', `/devices/${id}/sensors`, { sensors: sensorList(id) });
  assert.equal(put.status, 200);
  assert.deepEqual(put.data.map((s) => s.kind), ['TEMP', 'HUM', 'SOIL', 'LIGHT', 'TANK']);

  const ts = new Date(Date.now() - 1500).toISOString();
  const sensors = [ // any order: the id says where each value goes
    { id: `${id}-W`, raw: 512, value: 51 }, { id: `${id}-S`, raw: 1520, value: 92.6 }, { id: `${id}-T`, raw: 265, value: 26.9 },
    { id: `${id}-L`, raw: 1803, value: 84 }, { id: `${id}-H`, raw: 667, value: null },
  ];
  assert.equal((await call('POST', '/readings', { device_id: id, ts, sensors, pump_on: false, state: 'NO_ACTION' })).status, 201);
  await call('POST', '/readings', { device_id: id, ...values() }); // the older format still works, without raw numbers

  const [r, old] = (await call('GET', `/readings?device_id=${id}`)).data;
  assert.equal(r.ts, ts);
  assert.deepEqual([r.tempC, r.humPct, r.soilPct, r.lightLux, r.tankPct], [26.9, null, 92.6, 84, 51]);
  assert.deepEqual([r.tempRaw, r.humRaw, r.soilRaw, r.lightRaw, r.tankRaw], [265, 667, 1520, 1803, 512]);
  assert.deepEqual([old.soilPct, old.soilRaw], [40, null]);

  const summary = (await call('GET', `/readings/summary?device_id=${id}`)).data;
  assert.deepEqual([summary.total, summary.with_raw.total, summary.with_raw.first_ts], [2, 1, ts]);

  // A calibration sends the list again; the newest reading is the old-format one, so it has no raw numbers
  await call('PUT', `/devices/${id}/sensors`, { sensors: sensorList(id, { TEMP: { calibration: { offset_c: -0.2 }, calibrated_at: ts } }) });
  const list = (await call('GET', `/devices/${id}/sensors`)).data;
  assert.deepEqual(list[0].calibration, { offset_c: -0.2 });
  assert.equal(list[0].calibrated_at, ts);
  assert.deepEqual(list[2].latest.raw, null);
  assert.deepEqual(list[2].latest.value, 40);
});

test('unknown or mixed-up sensor ids are refused, so no value lands in the wrong column', { skip }, async () => {
  const id = newDevice();
  const other = newDevice();
  assert.equal((await call('PUT', `/devices/${id}/sensors`, { sensors: sensorList(id) })).status, 200);
  const send = (body) => call('POST', '/readings', { device_id: id, pump_on: false, ...body });

  const unknown = await send({ sensors: [{ id: 'SOIL-99', raw: 1500, value: 50 }] });
  assert.equal(unknown.status, 400);
  assert.match(unknown.data.message, /Unknown sensor id SOIL-99/);
  assert.equal((await send({ sensors: [{ id: `${id}-S`, raw: 1500, value: 50 }, { id: `${id}-S`, raw: 1501, value: 50 }] })).status, 400);
  assert.equal((await send({ sensors: [{ id: `${id}-S`, raw: 5000, value: 50 }] })).status, 400); // no 12-bit ADC gives 5000
  assert.equal((await send({ sensors: [{ id: `${id}-T`, raw: 265, value: 126.5 }] })).status, 400);
  assert.equal((await send({ sensors: [{ id: `${id}-S`, raw: 1500.5, value: 50 }] })).status, 400);
  assert.equal((await send({ ts: new Date(Date.now() + 3600_000).toISOString(), sensors: [{ id: `${id}-S`, raw: 1500, value: 50 }] })).status, 400);
  // The sensors of another device are not this device's sensors
  assert.equal((await call('PUT', `/devices/${other}/sensors`, { sensors: sensorList(other) })).status, 200);
  assert.equal((await send({ sensors: [{ id: `${other}-S`, raw: 1500, value: 50 }] })).status, 400);
  assert.equal((await call('GET', `/readings/summary?device_id=${id}`)).data.total, 0);

  const twoSoil = sensorList(id).map((s) => (s.kind === 'TANK' ? { ...s, kind: 'SOIL' } : s));
  assert.equal((await call('PUT', `/devices/${id}/sensors`, { sensors: twoSoil })).status, 400);
  assert.equal((await call('PUT', `/devices/${id}/sensors`, { sensors: sensorList(other) })).status, 409); // ids of another device
  assert.equal((await call('PUT', `/devices/${id}/sensors`, { sensors: [{ ...sensorList(id)[0], id: 'bad id!' }] })).status, 400);

  // A sensor left out of a new list is gone
  assert.equal((await call('PUT', `/devices/${id}/sensors`, { sensors: sensorList(id).slice(0, 4) })).status, 200);
  assert.equal((await send({ sensors: [{ id: `${id}-W`, raw: 512, value: 51 }] })).status, 400);
  assert.equal((await send({ sensors: [{ id: `${id}-S`, raw: 3650, value: 0 }] })).status, 201);
});

test('firmware v9: POST /sensors/register, then readings with the plain values and the sensor ids together', { skip }, async () => {
  const id = newDevice();
  const info = (name, quantity, unit, calibration, reference, pin = 'GPIO34 (ADC1_CH6)') => ({
    id: `${id}/${name}`, model: `${name} model`, quantity, pin, raw_unit: 'ADC 0-4095', unit, formula: 'f(raw)', calibration, reference,
  });
  const list = [
    info('dht22-temp', 'air temperature', 'degC', { offset: 0 }, 'factory calibration, datasheet +/-0.5 degC', 'GPIO16'),
    info('dht22-hum', 'relative humidity', '%RH', { offset: 0 }, 'factory calibration, datasheet +/-2 %RH', 'GPIO16'),
    info('soil-cap', 'soil moisture', '%', { raw_dry: 3650, raw_wet: 1350 }, 'dry air = 0 %, water up to the line = 100 %'),
    info('ldr', 'illuminance', 'lux', { B: 4.88, m: -0.7 }, 'GL5528 datasheet: 10-20 kOhm at 10 lux'),
    info('water-level', 'tank level', '%', { raw_empty: 100, raw_full: 900 }, 'probe dry = 0 %, traces submerged = 100 %', 'GPIO32 (ADC1_CH4), power GPIO25'),
  ];
  const entry = (name, raw, value, quality = 'ok') => ({ id: `${id}/${name}`, raw, value, quality });
  // Exactly what v9 sends every second: the plain values (light and tank without decimals) and the list
  const reading = () => ({
    device_id: id, temp_c: 23.1, hum_pct: 78, light_lux: 71, soil_pct: 40, tank_pct: 20, pump_on: false, state: 'NO_ACTION', sensor_fault: false,
    sensors: [
      entry('dht22-temp', 231, 23.1), entry('dht22-hum', 780, 78.0, 'stale (last good value)'), entry('soil-cap', 2730, 40.0),
      entry('ldr', 2963, 71.4), entry('water-level', 256, 19.5),
    ],
  });
  const newest = async () => (await call('GET', `/readings/latest?device_id=${id}`)).data;
  const columns = (r) => [r.tempC, r.humPct, r.lightLux, r.soilPct, r.tankPct, r.tempRaw, r.humRaw, r.soilRaw, r.lightRaw, r.tankRaw];

  // Before the list is there (or while it fails), the reading is stored with the plain values, without raw numbers
  assert.equal((await call('POST', '/readings', reading())).status, 201);
  assert.deepEqual(columns(await newest()), [23.1, 78, 71, 40, 20, null, null, null, null, null]);

  const reg = await call('POST', '/sensors/register', { device_id: id, firmware: 'v9', sensors: list });
  assert.equal(reg.status, 201);
  assert.deepEqual(reg.data.sensors.map((s) => s.kind), ['TEMP', 'HUM', 'SOIL', 'LIGHT', 'TANK']);

  // The next reading has its raw numbers at once; the values stay as the ESP32 printed them
  assert.equal((await call('POST', '/readings', reading())).status, 201);
  assert.deepEqual(columns(await newest()), [23.1, 78, 71, 40, 20, 231, 780, 2730, 2963, 256]);
  // A sensor without a raw number (missing) keeps the plain value
  const missing = reading();
  missing.sensors[2] = entry('soil-cap', null, null, 'missing');
  missing.soil_pct = null;
  assert.equal((await call('POST', '/readings', missing)).status, 201);
  assert.deepEqual(columns(await newest()).slice(3, 8), [null, 20, 231, 780, null]);

  // The list is saved after the answer: kind and name from quantity, the reference kept with the calibration
  const saved = await until(async () => {
    const r = (await call('GET', `/devices/${id}/sensors`)).data;
    return r.length === 5 && r;
  });
  const tank = saved.find((s) => s.kind === 'TANK');
  assert.equal(tank.id, `${id}/water-level`);
  assert.equal(tank.name, 'Tank level');
  assert.equal(tank.pin, 'GPIO32 (ADC1_CH4), power GPIO25');
  assert.deepEqual(tank.calibration, { raw_empty: 100, raw_full: 900, reference: 'probe dry = 0 %, traces submerged = 100 %' });
  assert.equal(saved.find((s) => s.kind === 'TEMP').unit, 'degC');

  // At the next start the list comes again and replaces the old one
  assert.equal((await call('POST', '/sensors/register', { device_id: id, firmware: 'v9', sensors: list.slice(0, 4) })).status, 201);
  await until(async () => (await call('GET', `/devices/${id}/sensors`)).data.length === 4);

  // A wrong raw number in the list cannot move a value: the plain values are stored without raw numbers
  const bad = reading();
  bad.sensors[2] = entry('soil-cap', 5000, 40);
  assert.equal((await call('POST', '/readings', bad)).status, 201);
  assert.deepEqual(columns(await newest()).slice(0, 8), [23.1, 78, 71, 40, 20, null, null, null]);

  // Refused at once: a sensor nobody can place, the same sensor twice, an id with spaces
  const register = (sensors) => call('POST', '/sensors/register', { device_id: id, sensors });
  assert.equal((await register([{ ...list[0], quantity: 'wind speed', id: `${id}/anemometer`, unit: 'm/s' }])).status, 400);
  assert.equal((await register([list[0], list[0]])).status, 400);
  assert.equal((await register([{ ...list[0], id: 'bad id!' }])).status, 400);
  assert.equal((await call('POST', '/sensors/register', { device_id: id, sensors: list }, null)).status, 401);
});

test('after the database dropped all connections, one round of requests gets 503 and the next works', { skip }, async () => {
  const many = () => Promise.all(Array.from({ length: 8 }, () => call('GET', '/devices')));
  await many();
  await db.$queryRaw`SELECT pg_terminate_backend(pid)::text FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`;
  assert.equal((await call('GET', '/devices')).status, 503);
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual((await many()).map((r) => r.status), Array(8).fill(200));
});

test('POST /readings answers before the save, the stream has the reading at once, and alerts still open once', { skip }, async () => {
  const port = PORT - 1;
  const fast = await startApi(port, { READINGS_WAIT_MS: '0' }); // like the API in the field
  const stop = new AbortController();
  try {
    const id = newDevice();
    const post = (body) => call('POST', '/readings', { device_id: id, ...body }, KEY, port);
    assert.equal((await post(values({ ts: new Date(Date.now() + 3600_000).toISOString() }))).status, 400); // still checked first

    // Listen like the dashboard: every "reading" event of this device
    const res = await fetch(`http://127.0.0.1:${port}/readings/stream?device_id=${id}`, { signal: stop.signal });
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    const streamed = [];
    (async () => {
      let text = '';
      for await (const chunk of res.body) {
        text += Buffer.from(chunk).toString();
        for (let end; (end = text.indexOf('\n\n')) >= 0; text = text.slice(end + 2)) {
          const lines = text.slice(0, end).split('\n');
          const data = lines.find((l) => l.startsWith('data: '));
          if (lines.includes('event: reading') && data) streamed.push(JSON.parse(data.slice(6)));
        }
      }
    })().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 300));

    // Three readings at almost the same time, as when each save takes longer than a second
    const bad = values({ tank_pct: 5, soil_pct: 10, temp_c: null });
    const times = [2, 1, 0].map((s) => new Date(Date.now() - s * 1000).toISOString());
    const answers = await Promise.all(times.map((ts, i) => post({ ...bad, ts, uid: `${id}-${i}` })));
    assert.deepEqual(answers.map((a) => [a.status, a.data.id, a.data.soilPct, a.data.ts]), times.map((ts) => [201, null, 10, ts]));

    const live = await until(() => streamed.length >= 3 && streamed);
    assert.deepEqual(live.map((r) => r.ts).sort(), times);
    const rows = await until(async () => { const r = (await call('GET', `/readings?device_id=${id}`)).data; return r.length === 3 && r; });
    assert.deepEqual(rows.map((r) => r.ts), times); // the time of arrival, not of the save
    await until(async () => (await openAlerts(id)).length === 3);
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual((await call('GET', `/alerts?device_id=${id}`)).data.map((a) => a.type).sort(), ['DHT_SENSOR_FAULT', 'SOIL_CRITICAL', 'TANK_EMPTY']);

    // Sent twice (same uid): answered again, stored once
    assert.equal((await post({ ...bad, ts: times[2], uid: `${id}-2` })).status, 201);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal((await call('GET', `/readings/summary?device_id=${id}`)).data.total, 3);
  } finally {
    stop.abort();
    fast.kill();
  }
});

test('GET /command gives an ON once, also to two questions at the same time, and stores that it was used', { skip }, async () => {
  const id = newDevice();
  const { data: on } = await call('POST', '/pump', { device_id: id, mode: 'ON' });
  const answers = await Promise.all([1, 2, 3].map(() => call('GET', `/command?device_id=${id}`)));
  assert.deepEqual(answers.map((a) => a.data).sort(), ['AUTO', 'AUTO', 'ON']);
  await until(async () => (await db.pumpCommand.findUnique({ where: { id: on.id } })).consumedAt);
  assert.equal((await call('GET', `/pump/status?device_id=${id}`)).data.mode, 'AUTO');
  await call('POST', '/pump', { device_id: id, mode: 'OFF' });
  assert.equal((await call('GET', `/command?device_id=${id}`)).data, 'OFF');
});
