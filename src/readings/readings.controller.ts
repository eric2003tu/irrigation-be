import { BadRequestException, Body, Controller, Get, Post, Query, Sse, type MessageEvent } from '@nestjs/common';
import { ApiOperation, ApiProduces, ApiQuery, ApiTags } from '@nestjs/swagger';
import { catchError, defer, EMPTY, filter, interval, map, merge, type Observable } from 'rxjs';
import { NeedsApiKey } from '../api-key.guard';
import { LiveGateway } from '../live/live.gateway';
import { ReadingsService } from './readings.service';
import { CreateReadingDto, CreateReadingsBatchDto } from './dto/create-reading.dto';
import { QueryReadingsDto } from './dto/query-readings.dto';
import { QuerySeriesDto } from './dto/query-series.dto';

@ApiTags('readings')
@Controller('readings')
export class ReadingsController {
  constructor(
    private readings: ReadingsService,
    private live: LiveGateway,
  ) {}

  @Post()
  @NeedsApiKey()
  @ApiOperation({
    summary: 'Save one reading: all sensors at the same time, best with their sensor ids and raw numbers',
    description:
      'Answers 201 at once, with id null, and saves right after (the ESP32 waits only about 1 s, the database can take longer). ' +
      'After a failed save it waits for the database again until a save works, so the ESP32 sees the error. ' +
      'READINGS_WAIT_MS in .env: how long to wait for the save before answering (then the answer has the stored id).',
  })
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

  @Sse('stream')
  @ApiOperation({
    summary: 'Live readings as Server-Sent Events (EventSource)',
    description:
      'Event "reading": first the newest stored reading, then every new reading the moment it is stored ' +
      '(the same JSON as GET /readings/latest). Event "ping" every 15 s, so the dashboard knows the link is alive. ' +
      'Without device_id, the readings of every device.',
  })
  @ApiProduces('text/event-stream')
  @ApiQuery({ name: 'device_id', required: false, example: 'esp32-field-01' })
  stream(@Query('device_id') deviceId?: string): Observable<MessageEvent> {
    // retry: the browser reconnects after 1 s instead of its default 3 s
    // Without the database there is no first reading, but the stream stays open for the next ones
    const first = defer(() => this.readings.newest(deviceId)).pipe(
      filter((r) => r != null),
      map((r) => ({ type: 'reading', data: r, retry: 1000 })),
      catchError(() => EMPTY),
    );
    const next = this.live.readings$.pipe(
      filter((r) => !deviceId || r.deviceId === deviceId),
      map((r) => ({ type: 'reading', data: r })),
    );
    const ping = interval(15_000).pipe(map(() => ({ type: 'ping', data: '' })));
    return merge(first, next, ping);
  }

  @Get('latest')
  @ApiOperation({ summary: 'The most recent reading (live tiles)' })
  @ApiQuery({ name: 'device_id', required: false, example: 'esp32-field-01' })
  latest(@Query('device_id') deviceId?: string) {
    return this.readings.latest(deviceId);
  }
}
