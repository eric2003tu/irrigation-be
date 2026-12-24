import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { SensorKind } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsISO8601, IsObject, IsOptional, IsString, Matches, MaxLength, ValidateNested,
} from 'class-validator';
import { SENSOR_KINDS } from '../sensor-kinds';

export const SENSOR_ID = /^[A-Za-z0-9._/-]{1,64}$/;

export class SensorDto {
  @ApiProperty({ example: 'esp32-field-01/soil-cap', description: 'Unique id of this sensor. Letters, digits, "-", "_", "." and "/"' })
  @IsString()
  @Matches(SENSOR_ID, { message: 'id must be 1 to 64 letters, digits, "-", "_", "." or "/"' })
  id: string;

  @ApiProperty({ example: 'SOIL', enum: SENSOR_KINDS, description: 'What it measures, so its values go to the right column' })
  @IsIn(SENSOR_KINDS)
  kind: SensorKind;

  @ApiProperty({ example: 'Soil moisture' })
  @IsString()
  @MaxLength(60)
  name: string;

  @ApiProperty({ example: 'Capacitive soil moisture sensor v1.2' })
  @IsString()
  @MaxLength(80)
  model: string;

  @ApiProperty({ example: 'GPIO 34' })
  @IsString()
  @MaxLength(60)
  pin: string;

  @ApiProperty({ example: 'ADC count 0-4095 (0-3.3 V)' })
  @IsString()
  @MaxLength(60)
  raw_unit: string;

  @ApiProperty({ example: '%' })
  @IsString()
  @MaxLength(12)
  unit: string;

  @ApiProperty({ example: '% = (dry - raw) * 100 / (dry - wet), kept between 0 and 100' })
  @IsString()
  @MaxLength(300)
  formula: string;

  @ApiPropertyOptional({
    example: { method: 'two-point', dry_raw: 3650, dry_ref_pct: 0, wet_raw: 1350, wet_ref_pct: 100 },
    description: 'The reference values used and the raw numbers measured at them',
  })
  @IsOptional()
  @IsObject()
  calibration?: Record<string, unknown>;

  @ApiPropertyOptional({ example: '2026-12-19T10:00:00Z', description: 'When it was calibrated. Missing = values built into the firmware' })
  @IsOptional()
  @IsISO8601()
  calibrated_at?: string;
}

/** The full list: sensors of the device that are not in it are removed. */
export class PutSensorsDto {
  @ApiProperty({ type: [SensorDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(16)
  @ValidateNested({ each: true })
  @Type(() => SensorDto)
  sensors: SensorDto[];
}

/** A sensor as firmware v9 lists it: what it measures in words (quantity) instead of a kind, and its reference. */
export class RegisterSensorDto {
  @ApiProperty({ example: 'esp32-field-01/soil-cap' })
  @IsString()
  @Matches(SENSOR_ID, { message: 'id must be 1 to 64 letters, digits, "-", "_", "." or "/"' })
  id: string;

  @ApiPropertyOptional({ example: 'SOIL', enum: SENSOR_KINDS, description: 'Optional: found from quantity when missing' })
  @IsOptional()
  @IsIn(SENSOR_KINDS)
  kind?: SensorKind;

  @ApiPropertyOptional({ example: 'soil moisture', description: 'air temperature, relative humidity, soil moisture, illuminance or tank level' })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  quantity?: string;

  @ApiPropertyOptional({ example: 'Soil moisture', description: 'Optional: the quantity when missing' })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  name?: string;

  @ApiProperty({ example: 'Capacitive soil moisture v1.2' })
  @IsString()
  @MaxLength(80)
  model: string;

  @ApiProperty({ example: 'GPIO34 (ADC1_CH6)' })
  @IsString()
  @MaxLength(60)
  pin: string;

  @ApiProperty({ example: 'ADC 0-4095' })
  @IsString()
  @MaxLength(60)
  raw_unit: string;

  @ApiProperty({ example: '%' })
  @IsString()
  @MaxLength(12)
  unit: string;

  @ApiProperty({ example: '(raw_dry - raw) / (raw_dry - raw_wet) * 100, clamped 0-100' })
  @IsString()
  @MaxLength(300)
  formula: string;

  @ApiPropertyOptional({ example: { raw_dry: 3650, raw_wet: 1350 } })
  @IsOptional()
  @IsObject()
  calibration?: Record<string, unknown>;

  @ApiPropertyOptional({ example: 'dry air = 0 %, water up to the line = 100 %', description: 'The references of the calibration; kept in calibration.reference' })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reference?: string;

  @ApiPropertyOptional({ example: '2026-12-19T10:00:00Z' })
  @IsOptional()
  @IsISO8601()
  calibrated_at?: string;
}

/** POST /sensors/register: the list of firmware v9, with the device id in the body. */
export class RegisterSensorsDto {
  @ApiProperty({ example: 'esp32-field-01' })
  @IsString()
  @MaxLength(64)
  device_id: string;

  @ApiPropertyOptional({ example: 'v9' })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  firmware?: string;

  @ApiProperty({ type: [RegisterSensorDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(16)
  @ValidateNested({ each: true })
  @Type(() => RegisterSensorDto)
  sensors: RegisterSensorDto[];
}
