// Rules that need no database. Run with: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkReading, checkRuns } = require('../dist/alerts/alert-rules');
const { DEFAULT_CONFIG, configError, configOf } = require('../dist/devices/device-config');
const { DevicesService } = require('../dist/devices/devices.service');

const good = { tempC: 25, humPct: 50, soilPct: 40, tankPct: 80, sensorFault: false };
const check = (change) => checkReading({ ...good, ...change }, DEFAULT_CONFIG);

test('a good reading closes every reading alert', () => {
  assert.deepEqual(check({}), {
    SOIL_SENSOR_FAULT: false, DHT_SENSOR_FAULT: false, TANK_EMPTY: false, SOIL_CRITICAL: false,
  });
});

test('tank alert opens below 15 % and closes only from 20 %', () => {
  assert.equal(check({ tankPct: 14 }).TANK_EMPTY, true);
  assert.equal(check({ tankPct: 17 }).TANK_EMPTY, undefined);
  assert.equal(check({ tankPct: 20 }).TANK_EMPTY, false);
});

test('a broken soil sensor does not count as dry soil', () => {
  const c = check({ soilPct: 0, sensorFault: true });
  assert.equal(c.SOIL_SENSOR_FAULT, true);
  assert.equal(c.SOIL_CRITICAL, undefined);
});

test('a missing temperature opens the DHT22 alert', () => {
  assert.equal(check({ tempC: null }).DHT_SENSOR_FAULT, true);
});

test('pump alert needs two full-length runs without a rise', () => {
  const useless = { soilBefore: 25, soilAfter: 25.5, stopReason: 'MAX_TIME' };
  const useful = { soilBefore: 25, soilAfter: 45, stopReason: 'TARGET_REACHED' };
  assert.deepEqual(checkRuns([useless]), {});
  assert.deepEqual(checkRuns([useless, useful]), {});
  assert.deepEqual(checkRuns([useless, useless]), { PUMP_NO_EFFECT: true });
  assert.deepEqual(checkRuns([useful, useless]), { PUMP_NO_EFFECT: false });
  assert.deepEqual(checkRuns([{ ...useless, stopReason: 'CANCELLED' }, useless]), {});
});

test('settings: overrides win over defaults, and the soil limits must be in order', () => {
  assert.equal(configOf({ config: { soil_start: 35 } }).soil_start, 35);
  assert.equal(configOf({ config: null }).soil_stop, 45);
  assert.equal(configError(DEFAULT_CONFIG), null);
  assert.match(configError({ ...DEFAULT_CONFIG, soil_start: 50 }), /order/);
});

test('a device is offline after 3 silent minutes, counted from its last contact', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const changes = [];
  const prisma = { touchDevice: async () => ({ config: null }) };
  const alerts = { apply: async (_id, c) => void changes.push(c.DEVICE_OFFLINE) };
  const devices = new DevicesService(prisma, alerts, {});
  await devices.markSeen('a');
  t.mock.timers.tick(170_000);
  await devices.markSeen('a');
  t.mock.timers.tick(170_000);
  assert.deepEqual(changes, [false, false]);
  t.mock.timers.tick(10_000);
  assert.deepEqual(changes, [false, false, true]);
});
