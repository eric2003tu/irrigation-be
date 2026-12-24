import { Body, Controller, Get, Param, Post, Put } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { NeedsApiKey } from '../api-key.guard';
import { SensorsService } from './sensors.service';
import { PutSensorsDto, RegisterSensorsDto } from './dto/put-sensors.dto';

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

/** Firmware v9 lists its sensors here, with the device id in the body. */
@ApiTags('sensors')
@Controller('sensors')
export class SensorsRegisterController {
  constructor(private sensors: SensorsService) {}

  @Post('register')
  @NeedsApiKey()
  @ApiOperation({
    summary: 'ESP32 (firmware v9) lists its sensors at every start. Replaces the list',
    description:
      'Same as PUT /devices/:id/sensors, with quantity (air temperature, relative humidity, soil moisture, illuminance, tank level) ' +
      'instead of kind and the reference kept in calibration.reference. Answers 201 at once; the list is used for readings at once ' +
      'and saved in the background (tried again every 30 s if the database fails).',
  })
  register(@Body() dto: RegisterSensorsDto) {
    return this.sensors.register(dto);
  }
}
