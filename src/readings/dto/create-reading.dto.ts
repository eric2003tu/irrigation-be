import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsISO8601, IsNumber, IsOptional, IsString, Max, MaxLength, Min, ValidateNested,
} from 'class-validator';

export const STATES = ['NO_ACTION', 'IRRIGATE_SOON', 'IRRIGATE_NOW', 'LOCKED'] as const;

/** One value with the id of the sensor that measured it. */
export class SensorValueDto {
  @ApiProperty({ example: 'esp32-field-01/soil-cap', description: 'An id the device listed (PUT /devices/:id/sensors or POST /sensors/register)' })
  @IsString()
  @MaxLength(64)
  id: string;

  @ApiPropertyOptional({ example: 1520, nullable: true, description: 'What the sensor gave before conversion (ADC count, or tenths for the DHT22)' })
  @IsOptional()
  @IsInt()
  raw?: number | null;

  @ApiPropertyOptional({ example: 92.6, nullable: true, description: 'The value in its unit. null = sensor failed or not calibrated' })
  @IsOptional()
  @IsNumber()
  value?: number | null;

  @ApiPropertyOptional({ example: 'ok', description: 'What the ESP32 thinks of the value (ok, stale, missing, fault: ...). Not stored' })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  quality?: string;
}

/** The sensor values of one reading (snake_case). null = sensor failed. */
export class ReadingValuesDto {
  @ApiPropertyOptional({ example: 'a1b2c3d4-17', description: 'Unique id, so a reading sent twice is stored once' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  uid?: string;

  @ApiPropertyOptional({ example: 0, description: 'Seconds since the reading was taken. Used for readings saved while offline.' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(30 * 24 * 3600)
  age_sec?: number;

  @ApiPropertyOptional({ example: '2026-12-17T08:00:00Z', description: 'Optional. The server time is used if missing.' })
  @IsOptional()
  @IsISO8601()
  ts?: string;

  @ApiPropertyOptional({
    type: [SensorValueDto],
    description: 'All values with their sensor ids and raw numbers. Instead of temp_c, hum_pct, light_lux, soil_pct and tank_pct',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(16)
  @ValidateNested({ each: true })
  @Type(() => SensorValueDto)
  sensors?: SensorValueDto[];

  @ApiPropertyOptional({ example: 27.4, nullable: true })
  @IsOptional()
  @IsNumber()
  @Min(-40)
  @Max(80)
  temp_c?: number | null;

  @ApiPropertyOptional({ example: 58.2, nullable: true })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  hum_pct?: number | null;

  @ApiPropertyOptional({ example: 18400, nullable: true })
  @IsOptional()
  @IsNumber()
  @Min(0)
  light_lux?: number | null;

  @ApiPropertyOptional({ example: 41.5, nullable: true })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  soil_pct?: number | null;

  @ApiPropertyOptional({ example: 76, nullable: true })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  tank_pct?: number | null;

  @ApiProperty({ example: false })
  @IsBoolean()
  pump_on: boolean;

  @ApiPropertyOptional({ example: 'NO_ACTION', enum: STATES })
  @IsOptional()
  @IsIn(STATES as unknown as string[])
  state?: string;

  @ApiPropertyOptional({ example: false })
  @IsOptional()
  @IsBoolean()
  sensor_fault?: boolean;
}

export class CreateReadingDto extends ReadingValuesDto {
  @ApiProperty({ example: 'esp32-field-01' })
  @IsString()
  device_id: string;
}

/** Readings the ESP32 collected, oldest first. */
export class CreateReadingsBatchDto {
  @ApiProperty({ example: 'esp32-field-01' })
  @IsString()
  device_id: string;

  @ApiProperty({ type: [ReadingValuesDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ReadingValuesDto)
  readings: ReadingValuesDto[];
}
