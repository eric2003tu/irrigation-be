import { Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { StatsService } from './stats.service';
import { QueryReadingsDto } from '../readings/dto/query-readings.dto';

@ApiTags('stats')
@Controller('stats')
export class StatsController {
  constructor(private stats: StatsService) {}

  @Get('correlation')
  @ApiOperation({ summary: 'Pearson correlation matrix of the sensors (default: last 7 days)' })
  correlation(@Query() q: QueryReadingsDto) {
    return this.stats.correlation(q);
  }
}
