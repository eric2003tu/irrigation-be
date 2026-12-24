import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { NeedsApiKey } from '../api-key.guard';
import { SensorsService } from './sensors.service';
import { PutSensorsDto } from './dto/put-sensors.dto';

@ApiTags('sensors')
@Controller('devices')
export class SensorsController {
  constructor(private sensors: SensorsService) {}

  @Get(':id/sensors')
  @ApiOperation({ summary: 'The sensors of a device: unique id, pin, conversion formula, calibration and newest value' })
  @ApiParam({ name: 'id', example: 'esp32-field-01' })
  list(@Param('id') id: string) {
    return this.sensors.list(id);
  }

  @Put(':id/sensors')
  @NeedsApiKey()
  @ApiOperation({ summary: 'ESP32 lists its sensors (at every start and after a calibration). Replaces the list' })
  @ApiParam({ name: 'id', example: 'esp32-field-01' })
  replace(@Param('id') id: string, @Body() dto: PutSensorsDto) {
    return this.sensors.replace(id, dto);
  }
}
