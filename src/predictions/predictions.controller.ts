import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { NeedsApiKey } from '../api-key.guard';
import { PredictionsService } from './predictions.service';
import { CreatePredictionDto } from './dto/create-prediction.dto';
import { QueryReadingsDto } from '../readings/dto/query-readings.dto';

@ApiTags('predictions')
@Controller('predictions')
export class PredictionsController {
  constructor(private predictions: PredictionsService) {}

  @Post()
  @NeedsApiKey()
  @ApiOperation({ summary: 'Python job saves a 30-minute soil forecast (may trigger rule 5)' })
  create(@Body() dto: CreatePredictionDto) {
    return this.predictions.create(dto);
  }

  @Get()
  @ApiOperation({ summary: 'Forecasts for the dashboard (predicted vs actual)' })
  findMany(@Query() q: QueryReadingsDto) {
    return this.predictions.findMany(q);
  }
}
