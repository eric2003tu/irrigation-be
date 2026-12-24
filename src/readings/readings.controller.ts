import { BadRequestException, Body, Controller, Get, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { NeedsApiKey } from '../api-key.guard';
import { ReadingsService } from './readings.service';
import { CreateReadingDto, CreateReadingsBatchDto } from './dto/create-reading.dto';
import { QueryReadingsDto } from './dto/query-readings.dto';
import { QuerySeriesDto } from './dto/query-series.dto';

@ApiTags('readings')
@Controller('readings')
export class ReadingsController {
  constructor(private readings: ReadingsService) {}

  @Post()
  @NeedsApiKey()
  @ApiOperation({ summary: 'Save one reading: all sensors at the same time, best with their sensor ids and raw numbers' })
  create(@Body() dto: CreateReadingDto) {
    return this.readings.create(dto);
  }

  @Post('batch')
  @NeedsApiKey()
  @ApiOperation({ summary: 'ESP32 sends its newest reading, plus any it saved while offline' })
  createBatch(@Body() dto: CreateReadingsBatchDto) {
    return this.readings.createBatch(dto);
  }

  @Get()
  @ApiOperation({ summary: 'History for charts, filtered by device and date range' })
  findMany(@Query() q: QueryReadingsDto) {
    return this.readings.findMany(q);
  }

  @Get('series')
  @ApiOperation({ summary: 'One real reading per time step, for charts over days or weeks, with the lowest, average and highest value of all readings. null = no data in that step' })
  series(@Query() q: QuerySeriesDto) {
    return this.readings.series(q);
  }

  @Get('summary')
  @ApiOperation({ summary: 'How many readings are stored, from when to when, and how many came with sensor ids and raw numbers' })
  @ApiQuery({ name: 'device_id', required: true, example: 'esp32-field-01' })
  summary(@Query('device_id') deviceId: string) {
    if (!deviceId) throw new BadRequestException('device_id is required');
    return this.readings.summary(deviceId);
  }

  @Get('latest')
  @ApiOperation({ summary: 'The most recent reading (live tiles)' })
  @ApiQuery({ name: 'device_id', required: false, example: 'esp32-field-01' })
  latest(@Query('device_id') deviceId?: string) {
    return this.readings.latest(deviceId);
  }
}
