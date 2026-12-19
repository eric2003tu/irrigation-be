import { Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { AlertsService } from './alerts.service';
import { QueryAlertsDto } from './dto/query-alerts.dto';

@ApiTags('alerts')
@Controller('alerts')
export class AlertsController {
  constructor(private alerts: AlertsService) {}

  @Get()
  @ApiOperation({ summary: 'Problems found by the API, newest first (tank empty, sensor fault, device offline, ...)' })
  findMany(@Query() q: QueryAlertsDto) {
    return this.alerts.findMany(q);
  }
}
