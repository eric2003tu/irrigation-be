import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

export class QueryAlertsDto {
  @ApiPropertyOptional({ example: 'esp32-field-01' })
  @IsOptional()
  @IsString()
  device_id?: string;

  @ApiPropertyOptional({ enum: ['true', 'false'], description: 'true = only problems that are not solved yet' })
  @IsOptional()
  @IsIn(['true', 'false'])
  open?: 'true' | 'false';

  @ApiPropertyOptional({ example: 100, description: 'Max rows (default 100)' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  limit?: number;
}
