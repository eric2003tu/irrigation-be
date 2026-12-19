import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { NeedsApiKey } from '../api-key.guard';
import { QueryReadingsDto } from '../readings/dto/query-readings.dto';
import { CreateIrrigationDto } from './dto/create-irrigation.dto';
import { IrrigationsService } from './irrigations.service';

@ApiTags('irrigations')
@Controller('irrigations')
export class IrrigationsController {
  constructor(private irrigations: IrrigationsService) {}

  @Post()
  @NeedsApiKey()
  @ApiOperation({ summary: 'ESP32 reports a finished pump run' })
  create(@Body() dto: CreateIrrigationDto) {
    return this.irrigations.create(dto);
  }

  @Get()
  @ApiOperation({ summary: 'Pump runs: when, how long, why they started and stopped, soil before and after' })
  findMany(@Query() q: QueryReadingsDto) {
    return this.irrigations.findMany(q);
  }
}
