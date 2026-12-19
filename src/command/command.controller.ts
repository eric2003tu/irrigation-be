import { Body, Controller, Get, Header, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiProduces, ApiQuery, ApiTags } from '@nestjs/swagger';
import { NeedsApiKey } from '../api-key.guard';
import { CommandService } from './command.service';
import { AckCommandDto } from './dto/ack-command.dto';
import { CreateCommandDto } from './dto/create-command.dto';

@ApiTags('pump control')
@Controller()
export class CommandController {
  constructor(private commands: CommandService) {}

  @Get('devices/:id/sync')
  @NeedsApiKey()
  @Header('Content-Type', 'text/plain')
  @ApiProduces('text/plain')
  @ApiOperation({ summary: 'ESP32 asks for the pump command and its settings (name=value lines)' })
  @ApiParam({ name: 'id', example: 'esp32-field-01' })
  sync(@Param('id') id: string) {
    return this.commands.sync(id);
  }

  @Post('command/:id/ack')
  @NeedsApiKey()
  @ApiOperation({ summary: 'ESP32 answers an ON: pump started, or refused and why' })
  ack(@Param('id', ParseIntPipe) id: number, @Body() dto: AckCommandDto) {
    return this.commands.ack(id, dto);
  }

  @Get('command')
  @NeedsApiKey()
  @Header('Content-Type', 'text/plain')
  @ApiProduces('text/plain')
  @ApiOperation({ summary: 'First firmware version: plain text ON, OFF or AUTO. Reading an ON uses it up!' })
  @ApiQuery({ name: 'device_id', example: 'esp32-field-01' })
  getCommand(@Query('device_id') deviceId = 'esp32-field-01') {
    return this.commands.forDevice(deviceId);
  }

  @Post('pump')
  @NeedsApiKey()
  @ApiOperation({ summary: 'Dashboard (or Python) sets the pump: ON once, OFF, or back to AUTO' })
  setPump(@Body() dto: CreateCommandDto) {
    return this.commands.create(dto);
  }

  @Get('pump/status')
  @ApiOperation({ summary: 'Current mode and the pump state last reported by the ESP32' })
  @ApiQuery({ name: 'device_id', example: 'esp32-field-01' })
  status(@Query('device_id') deviceId = 'esp32-field-01') {
    return this.commands.status(deviceId);
  }
}
