import { applyDecorators } from '@nestjs/common';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsNumber, Max, Min, ValidateIf } from 'class-validator';
import { DEFAULT_CONFIG, DeviceConfig } from '../device-config';

/** An optional setting between min and max. */
function Setting(name: keyof DeviceConfig, min: number, max: number, integer = false) {
  return applyDecorators(
    ApiPropertyOptional({ example: DEFAULT_CONFIG[name], minimum: min, maximum: max }),
    ValidateIf((o) => o[name] !== undefined), // unlike IsOptional, this does not let null through
    integer ? IsInt() : IsNumber(),
    Min(min),
    Max(max),
  );
}

/** Send only the settings you want to change. */
export class UpdateConfigDto implements Partial<DeviceConfig> {
  @Setting('sample_sec', 10, 3600, true) sample_sec?: number;
  @Setting('max_pump_sec', 5, 300, true) max_pump_sec?: number;
  @Setting('cooldown_min', 0, 1440, true) cooldown_min?: number;
  @Setting('soil_start', 0, 100) soil_start?: number;
  @Setting('soil_stop', 0, 100) soil_stop?: number;
  @Setting('soil_critical', 0, 100) soil_critical?: number;
  @Setting('soil_wet', 0, 100) soil_wet?: number;
  @Setting('temp_hot', -40, 80) temp_hot?: number;
  @Setting('lux_bright', 0, 200000) lux_bright?: number;
  @Setting('lux_dim', 0, 200000) lux_dim?: number;
  @Setting('tank_empty', 0, 90) tank_empty?: number;
}
