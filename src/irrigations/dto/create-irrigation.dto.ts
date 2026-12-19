import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { StopReason } from '@prisma/client';
import { IsEnum, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class CreateIrrigationDto {
  @ApiProperty({ example: 'esp32-field-01' })
  @IsString()
  device_id: string;

  @ApiProperty({ example: 45, description: 'Seconds since the pump started' })
  @IsInt()
  @Min(0)
  @Max(30 * 24 * 3600)
  age_sec: number;

  @ApiProperty({ example: 42, description: 'How long the pump ran' })
  @IsInt()
  @Min(0)
  @Max(3600)
  duration_sec: number;

  @ApiProperty({ enum: StopReason, example: 'TARGET_REACHED' })
  @IsEnum(StopReason)
  stop_reason: StopReason;

  @ApiPropertyOptional({ example: 28.4, nullable: true })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  soil_before?: number | null;

  @ApiPropertyOptional({ example: 45.2, nullable: true })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  soil_after?: number | null;

  @ApiPropertyOptional({ example: 12, description: 'The ON command that caused this run. Missing = the ESP32 decided by itself.' })
  @IsOptional()
  @IsInt()
  command_id?: number;

  @ApiPropertyOptional({ example: 'a1b2c3d4-p3', description: 'Unique id, so a run sent twice is stored once' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  uid?: string;
}
