import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsISO8601, IsNumber, IsOptional, IsString, Max, Min } from 'class-validator';

export class CreatePredictionDto {
  @ApiProperty({ example: 'esp32-field-01' })
  @IsString()
  device_id: string;

  @ApiProperty({ example: 27.8, description: 'Predicted soil moisture in %' })
  @IsNumber()
  @Min(0)
  @Max(100)
  soil_pct_pred: number;

  @ApiPropertyOptional({ example: 30, description: 'Minutes ahead (default 30)' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1440)
  horizon_min?: number;

  @ApiPropertyOptional({ example: '2026-12-17T08:30:00Z', description: 'Time the forecast is for. Default: now + horizon' })
  @IsOptional()
  @IsISO8601()
  target_ts?: string;

  @ApiProperty({ example: 'rf-v1' })
  @IsString()
  model_version: string;
}
