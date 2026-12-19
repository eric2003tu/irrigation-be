import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsISO8601, IsNumber, IsOptional, IsString, Max, MaxLength, Min, ValidateNested,
} from 'class-validator';

export const STATES = ['NO_ACTION', 'IRRIGATE_SOON', 'IRRIGATE_NOW', 'LOCKED'] as const;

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
