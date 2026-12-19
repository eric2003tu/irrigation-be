import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

export class CreateCommandDto {
  @ApiProperty({ example: 'esp32-field-01' })
  @IsString()
  device_id: string;

  @ApiProperty({ enum: ['ON', 'OFF', 'AUTO'], example: 'ON', description: 'ON = water once, OFF = keep pump off, AUTO = ESP32 decides' })
  @IsIn(['ON', 'OFF', 'AUTO'])
  mode: 'ON' | 'OFF' | 'AUTO';

  @ApiPropertyOptional({ enum: ['MANUAL', 'PREDICTION'], example: 'MANUAL' })
  @IsOptional()
  @IsIn(['MANUAL', 'PREDICTION'])
  source?: 'MANUAL' | 'PREDICTION';

  @ApiPropertyOptional({ example: 10, description: 'Minutes until the command expires. Default: 10 for ON, never for OFF/AUTO.' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10080)
  expires_in_min?: number;
}
