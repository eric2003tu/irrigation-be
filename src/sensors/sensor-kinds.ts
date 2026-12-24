import { SensorKind } from '@prisma/client';

/**
 * Where each kind of sensor is stored in a reading, and the values it can give.
 * raw: ADC count 0-4095 for the analog sensors, tenths of a degree or a percent for the DHT22.
 */
export const KINDS = {
  TEMP: { value: 'tempC', raw: 'tempRaw', field: 'temp_c', unit: '°C', min: -40, max: 80, rawMin: -400, rawMax: 800 },
  HUM: { value: 'humPct', raw: 'humRaw', field: 'hum_pct', unit: '%', min: 0, max: 100, rawMin: 0, rawMax: 1000 },
  SOIL: { value: 'soilPct', raw: 'soilRaw', field: 'soil_pct', unit: '%', min: 0, max: 100, rawMin: 0, rawMax: 4095 },
  LIGHT: { value: 'lightLux', raw: 'lightRaw', field: 'light_lux', unit: 'lux', min: 0, max: 1_000_000, rawMin: 0, rawMax: 4095 },
  TANK: { value: 'tankPct', raw: 'tankRaw', field: 'tank_pct', unit: '%', min: 0, max: 100, rawMin: 0, rawMax: 4095 },
} as const satisfies Record<SensorKind, object>;

export const SENSOR_KINDS = Object.keys(KINDS) as SensorKind[];

export type SensorColumns = {
  tempC: number | null; humPct: number | null; soilPct: number | null; lightLux: number | null; tankPct: number | null;
  tempRaw: number | null; humRaw: number | null; soilRaw: number | null; lightRaw: number | null; tankRaw: number | null;
};
