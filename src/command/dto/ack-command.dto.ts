import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export class AckCommandDto {
  @ApiProperty({ enum: ['STARTED', 'REFUSED'], example: 'STARTED' })
  @IsIn(['STARTED', 'REFUSED'])
  result: 'STARTED' | 'REFUSED';

  @ApiPropertyOptional({ example: 'TANK_EMPTY', description: 'Why the ON was refused: TANK_EMPTY, SENSOR_FAULT or SOIL_WET' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  reason?: string;
}
