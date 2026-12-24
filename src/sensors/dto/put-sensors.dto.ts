import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { SensorKind } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsISO8601, IsObject, IsOptional, IsString, Matches, MaxLength, ValidateNested,
} from 'class-validator';
import { SENSOR_KINDS } from '../sensor-kinds';

export class SensorDto {
  @ApiProperty({ example: 'SOIL-01', description: 'Unique id of this sensor. Letters, digits, "-", "_" and "."' })
  @IsString()
  @Matches(/^[A-Za-z0-9._-]{1,32}$/, { message: 'id must be 1 to 32 letters, digits, "-", "_" or "."' })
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
  @MaxLength(20)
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
