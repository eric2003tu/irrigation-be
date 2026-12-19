import { Body, Controller, Get, Param, Patch } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { NeedsApiKey } from '../api-key.guard';
import { DevicesService } from './devices.service';
import { UpdateConfigDto } from './dto/update-config.dto';

@ApiTags('devices')
@Controller('devices')
export class DevicesController {
  constructor(private devices: DevicesService) {}

  @Get()
  @ApiOperation({ summary: 'All ESP32 nodes: online or not, and their open alerts' })
  findMany() {
    return this.devices.findMany();
  }

  @Get(':id/config')
  @ApiOperation({ summary: 'Settings of one device (soil limits, pump time, ...)' })
  @ApiParam({ name: 'id', example: 'esp32-field-01' })
  getConfig(@Param('id') id: string) {
    return this.devices.getConfig(id);
  }

  @Patch(':id/config')
  @NeedsApiKey()
  @ApiOperation({ summary: 'Change settings without uploading the firmware again' })
  @ApiParam({ name: 'id', example: 'esp32-field-01' })
  updateConfig(@Param('id') id: string, @Body() dto: UpdateConfigDto) {
    return this.devices.updateConfig(id, dto);
  }
}
