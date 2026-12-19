import type { AlertType } from '@prisma/client';
import type { DeviceConfig } from '../devices/device-config';

/** true = problem is present, false = problem is over, missing = no change. */
export type AlertChanges = Partial<Record<AlertType, boolean>>;

export const ALERT_MESSAGES: Record<AlertType, string> = {
  TANK_EMPTY: 'The water tank is almost empty. The pump is locked until it is refilled.',
  SOIL_CRITICAL: 'The soil is critically dry.',
  SOIL_SENSOR_FAULT: 'The soil sensor gives impossible values. Check its wiring. The pump is locked.',
  DHT_SENSOR_FAULT: 'No temperature or humidity from the DHT22. Check its wiring.',
  PUMP_NO_EFFECT: 'The last two pump runs did not make the soil wetter. Check the pump, the pipe and the soil sensor.',
  DEVICE_OFFLINE: 'The ESP32 has stopped sending data. Check its power and the Wi-Fi.',
};

/** Values must clear the limit by a margin before an alert closes, so it does not flicker. */
const TANK_MARGIN = 5;
const SOIL_MARGIN = 2;
const MIN_SOIL_RISE = 2;

export function checkReading(
  r: { tempC: number | null; humPct: number | null; soilPct: number | null; tankPct: number | null; sensorFault: boolean },
  c: DeviceConfig,
): AlertChanges {
  const changes: AlertChanges = {
    SOIL_SENSOR_FAULT: r.sensorFault,
    DHT_SENSOR_FAULT: r.tempC == null || r.humPct == null,
  };
  if (r.tankPct != null) {
    if (r.tankPct < c.tank_empty) changes.TANK_EMPTY = true;
    else if (r.tankPct >= c.tank_empty + TANK_MARGIN) changes.TANK_EMPTY = false;
  }
  if (r.soilPct != null && !r.sensorFault) {
    if (r.soilPct < c.soil_critical) changes.SOIL_CRITICAL = true;
    else if (r.soilPct >= c.soil_critical + SOIL_MARGIN) changes.SOIL_CRITICAL = false;
  }
  return changes;
}

type Run = { soilBefore: number | null; soilAfter: number | null; stopReason: string };

/** Looks at the newest pump runs, newest first. Two full-length runs without a rise mean trouble. */
export function checkRuns(runs: Run[]): AlertChanges {
  const rise = (r: Run) => (r.soilBefore == null || r.soilAfter == null ? null : r.soilAfter - r.soilBefore);
  const newest = runs.length ? rise(runs[0]) : null;
  if (newest != null && newest >= MIN_SOIL_RISE) return { PUMP_NO_EFFECT: false };
  const useless = (r: Run) => r.stopReason === 'MAX_TIME' && rise(r) != null && rise(r)! < MIN_SOIL_RISE;
  return runs.length >= 2 && runs.slice(0, 2).every(useless) ? { PUMP_NO_EFFECT: true } : {};
}
