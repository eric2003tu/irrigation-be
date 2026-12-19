import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsISO8601, IsOptional, IsString, Max, Min } from 'class-validator';

export class QueryReadingsDto {
  @ApiPropertyOptional({ example: 'esp32-field-01' })
  @IsOptional()
  @IsString()
  device_id?: string;

  @ApiPropertyOptional({ example: '2026-12-17T00:00:00Z' })
  @IsOptional()
  @IsISO8601()
  from?: string;

  @ApiPropertyOptional({ example: '2026-12-18T00:00:00Z' })
  @IsOptional()
  @IsISO8601()
  to?: string;

  @ApiPropertyOptional({ example: 163, description: 'Only readings stored after this one, to fetch just what is new' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  after_id?: number;

  @ApiPropertyOptional({ example: 1440, description: 'Max rows (default 1440 = one day)' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20000)
  limit?: number;
}
