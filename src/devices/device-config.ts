/**
 * Settings the ESP32 and the API share. These defaults are the same as in the firmware.
 * Change them per device with PATCH /devices/:id/config; the ESP32 picks them up by itself.
 */
export const DEFAULT_CONFIG = {
  sample_sec: 60, // time between two readings
  max_pump_sec: 60, // longest pump run
  cooldown_min: 15, // pause between two automatic runs
  soil_start: 30, // below this the soil is dry
  soil_stop: 45, // automatic watering stops here
  soil_critical: 20, // below this water at once, even in hot sun
  soil_wet: 60, // ON waters up to here, and is refused above it
  temp_hot: 28,
  lux_bright: 20000,
  lux_dim: 1000, // watering that waits for the evening starts below this
  tank_empty: 15, // the pump is locked below this
};

export type DeviceConfig = typeof DEFAULT_CONFIG;

export function configOf(device: { config: unknown } | null): DeviceConfig {
  return { ...DEFAULT_CONFIG, ...((device?.config as Partial<DeviceConfig> | null) ?? {}) };
}

/** Explains what is wrong with a combination of settings, or returns null if it is fine. */
export function configError(c: DeviceConfig): string | null {
  if (!(c.soil_critical < c.soil_start && c.soil_start < c.soil_stop && c.soil_stop <= c.soil_wet)) {
    return 'Soil limits must be in this order: soil_critical < soil_start < soil_stop <= soil_wet';
  }
  if (c.lux_dim >= c.lux_bright) return 'lux_dim must be lower than lux_bright';
  return null;
}

/** A device is offline after three missed readings, and never sooner than 3 minutes. */
export function offlineAfterMs(c: DeviceConfig): number {
  return Math.max(3 * c.sample_sec, 180) * 1000;
}

export function isOnline(lastSeen: Date | null | undefined, c: DeviceConfig): boolean {
  return !!lastSeen && Date.now() - lastSeen.getTime() < offlineAfterMs(c);
}
