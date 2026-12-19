import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsISO8601, IsOptional, IsString, Max, Min } from 'class-validator';

export class QuerySeriesDto {
  @ApiProperty({ example: 'esp32-field-01' })
  @IsString()
  device_id: string;

  @ApiProperty({ example: '2026-12-10T00:00:00Z' })
  @IsISO8601()
  from: string;

  @ApiPropertyOptional({ example: '2026-12-17T00:00:00Z', description: 'Default: now' })
  @IsOptional()
  @IsISO8601()
  to?: string;

  @ApiPropertyOptional({ example: 300, description: 'About how many points the chart needs (default 300)' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(10)
  @Max(1000)
  points?: number;
}
