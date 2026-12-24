import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { LiveGateway } from '../live/live.gateway';
import { toJson } from '../common';
import { AlertsService } from '../alerts/alerts.service';
import { checkReading } from '../alerts/alert-rules';
import { DevicesService } from '../devices/devices.service';
import { SensorsService } from '../sensors/sensors.service';
import { CreateReadingDto, CreateReadingsBatchDto, ReadingValuesDto } from './dto/create-reading.dto';
import { QueryReadingsDto } from './dto/query-readings.dto';
import { QuerySeriesDto } from './dto/query-series.dto';

/** Older readings are history: they are stored, but do not change live tiles or alerts. */
const LIVE_MS = 3 * 60_000;
/** A reading time further ahead than this means the clock of the ESP32 is wrong. */
const FUTURE_MS = 5 * 60_000;

const VALUES = { tempC: true, humPct: true, lightLux: true, soilPct: true, tankPct: true } as const;
const RAWS = { tempRaw: null, humRaw: null, lightRaw: null, soilRaw: null, tankRaw: null };
const NO_VALUES = { tempC: null, humPct: null, lightLux: null, soilPct: null, tankPct: null, ...RAWS, sensorFault: false };
type SeriesRow = Record<keyof typeof VALUES | keyof typeof RAWS, number | null> & { t: number; ts: Date; sensorFault: boolean };
const FLAT = ['temp_c', 'hum_pct', 'light_lux', 'soil_pct', 'tank_pct'] as const;
/** A reading sent with sensor ids and raw numbers. */
const HAS_RAW = { OR: Object.keys(RAWS).map((k) => ({ [k]: { not: null } })) };

@Injectable()
export class ReadingsService {
  constructor(
    private prisma: PrismaService,
    private live: LiveGateway,
    private devices: DevicesService,
    private alerts: AlertsService,
    private sensors: SensorsService,
  ) {}

  async create(dto: CreateReadingDto) {
    const [row] = await this.save(dto.device_id, [dto]);
    return toJson(row ?? (await this.prisma.reading.findFirst({ where: { deviceId: dto.device_id, uid: dto.uid } })));
  }

  async createBatch(dto: CreateReadingsBatchDto) {
    const rows = await this.save(dto.device_id, dto.readings);
    return { received: dto.readings.length, saved: rows.length };
  }

  /** Returns the rows that were new. Readings that were already stored are skipped. */
  private async save(deviceId: string, values: ReadingValuesDto[]) {
    const config = await this.devices.markSeen(deviceId);
    const now = Date.now();
    const data: Prisma.ReadingCreateManyInput[] = [];
    for (const v of values) {
      // Every value of one reading gets this same time: when the ESP32 took it, or when it arrived
      const ts = v.ts ? new Date(v.ts) : new Date(now - (v.age_sec ?? 0) * 1000);
      if (ts.getTime() > now + FUTURE_MS) throw new BadRequestException(`ts ${v.ts} is in the future. Is the clock of the ESP32 right?`);
      data.push({
        deviceId,
        uid: v.uid,
        ts,
        ...(await this.columns(deviceId, v)),
        pumpOn: v.pump_on,
        state: v.state ?? null,
        sensorFault: v.sensor_fault ?? false,
      });
    }
    const rows = await this.prisma.reading.createManyAndReturn({ data, skipDuplicates: true });
    const newest = rows.reduce((a, b) => (b.ts > a.ts ? b : a), rows[0]);
    if (newest && now - newest.ts.getTime() < LIVE_MS) {
      this.live.emitReading(toJson(newest));
      await this.alerts.apply(deviceId, checkReading(newest, config));
    }
    return rows;
  }

  /** The values of a reading by column: from the sensor list with ids, or from the older flat fields. */
  private columns(deviceId: string, v: ReadingValuesDto) {
    if (!v.sensors) {
      return {
        tempC: v.temp_c ?? null, humPct: v.hum_pct ?? null, lightLux: v.light_lux ?? null, soilPct: v.soil_pct ?? null, tankPct: v.tank_pct ?? null,
      };
    }
    if (FLAT.some((f) => v[f] !== undefined)) {
      throw new BadRequestException('Send the values either in sensors or as temp_c, hum_pct, light_lux, soil_pct and tank_pct, not both');
    }
    return this.sensors.columns(deviceId, v.sensors);
  }

  /** How many readings a device has stored, and how many of them came with sensor ids and raw numbers. */
  async summary(deviceId: string) {
    const span = (where: object) =>
      this.prisma.reading.aggregate({ where: { deviceId, ...where }, _count: { _all: true }, _min: { ts: true }, _max: { ts: true } });
    const [all, raw] = await Promise.all([span({}), span(HAS_RAW)]);
    const out = (a: typeof all) => ({ total: a._count._all, first_ts: a._min.ts, last_ts: a._max.ts });
    return { device_id: deviceId, ...out(all), with_raw: out(raw) };
  }

  async findMany(q: QueryReadingsDto) {
    const rows = await this.prisma.reading.findMany({
      where: {
        deviceId: q.device_id,
        ts: { gte: q.from ? new Date(q.from) : undefined, lte: q.to ? new Date(q.to) : undefined },
        id: { gt: q.after_id },
      },
      orderBy: { ts: 'desc' },
      take: q.limit ?? 1440,
    });
    return toJson(rows.reverse()); // oldest first, ready for charts
  }

  /** Real readings, never averages: the newest one of every time step, exactly as the ESP32 sent it. */
  async series(q: QuerySeriesDto) {
    const from = new Date(q.from);
    const to = q.to ? new Date(q.to) : new Date();
    if (from >= to) throw new BadRequestException('from must be before to');
    const { sample_sec } = await this.devices.getConfig(q.device_id);
    // At least two readings per step, so a step is only empty when readings are really missing
    const step = Math.max(Math.ceil((to.getTime() - from.getTime()) / 1000 / (q.points ?? 300) / 60) * 60, 2 * sample_sec);

    // The ts column holds UTC without a time zone, so compare it with UTC and not with the zone of the database
    const [rows, all] = await Promise.all([
      this.prisma.$queryRaw<SeriesRow[]>`
        SELECT DISTINCT ON (1) (floor(extract(epoch FROM ts) / ${step}::int) * ${step}::int)::float8 AS t, ts,
               temp_c AS "tempC", hum_pct AS "humPct", light_lux AS "lightLux", soil_pct AS "soilPct", tank_pct AS "tankPct",
               temp_raw AS "tempRaw", hum_raw AS "humRaw", light_raw AS "lightRaw", soil_raw AS "soilRaw", tank_raw AS "tankRaw",
               sensor_fault AS "sensorFault"
        FROM readings
        WHERE device_id = ${q.device_id}
          AND ts >= to_timestamp(${from.getTime() / 1000}::float8) AT TIME ZONE 'UTC'
          AND ts <= to_timestamp(${to.getTime() / 1000}::float8) AT TIME ZONE 'UTC'
        ORDER BY 1, ts DESC`,
      this.prisma.reading.aggregate({
        where: { deviceId: q.device_id, ts: { gte: from, lte: to } },
        _count: { _all: true }, _min: VALUES, _avg: VALUES, _max: VALUES,
      }),
    ]);
    const byTime = new Map(rows.map(({ t, ...reading }) => [t, reading]));
    const points: Omit<SeriesRow, 't'>[] = [];
    for (let t = Math.floor(from.getTime() / 1000 / step) * step; t * 1000 <= to.getTime(); t += step) {
      points.push(byTime.get(t) ?? { ts: new Date(t * 1000), ...NO_VALUES });
    }
    return { step_sec: step, total: all._count._all, min: all._min, avg: all._avg, max: all._max, points };
  }

  async latest(deviceId?: string) {
    const row = await this.prisma.reading.findFirst({
      where: { deviceId },
      orderBy: { ts: 'desc' },
    });
    if (!row) throw new NotFoundException('No readings yet');
    return toJson(row);
  }
}
