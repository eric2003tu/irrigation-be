import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma, type Reading } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { LiveGateway, type LiveReading } from '../live/live.gateway';
import { toJson } from '../common';
import { AlertsService } from '../alerts/alerts.service';
import { checkReading } from '../alerts/alert-rules';
import { DevicesService } from '../devices/devices.service';
import { SensorsService } from '../sensors/sensors.service';
import { IrrigationsService } from '../irrigations/irrigations.service';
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

type Queued = { row: Prisma.ReadingCreateManyInput; sentLive: boolean; done: (row: Reading | null) => void; failed: (e: unknown) => void };

@Injectable()
export class ReadingsService {
  private readonly logger = new Logger(ReadingsService.name);
  /** Readings waiting for the database, per device */
  private queues = new Map<string, Queued[]>();
  /** The last save failed: until one works again, every reading waits for the database before the answer. */
  private failing = false;
  /** When the last "stored without raw numbers" warning was logged, per device */
  private warned = new Map<string, number>();

  constructor(
    private prisma: PrismaService,
    private live: LiveGateway,
    private devices: DevicesService,
    private alerts: AlertsService,
    private sensors: SensorsService,
    private irrigations: IrrigationsService,
  ) {}

  /**
   * One reading from the ESP32. The checks come first, so a wrong reading is still refused, and the dashboards get
   * the reading at once. The answer goes back before the database is done (READINGS_WAIT_MS): Neon is far away and
   * takes over a second, while the ESP32 waits for its answer only about one second.
   */
  async create(dto: CreateReadingDto) {
    const [row] = await this.prepare(dto.device_id, [dto]);
    const reading = { id: null, ...row, uid: row.uid ?? null, ts: (row.ts as Date).toISOString() };
    const fast = !this.failing; // after a failed save every reading waits, so the ESP32 hears about it
    if (fast && Date.now() - (row.ts as Date).getTime() < LIVE_MS) this.live.emitReading(reading as unknown as LiveReading);
    const saved = this.enqueue(dto.device_id, row, fast);
    saved.catch(() => undefined); // logged in drain()

    const wait = fast ? Number(process.env.READINGS_WAIT_MS) || 0 : Infinity;
    if (wait <= 0) return reading;
    let timer: NodeJS.Timeout | undefined;
    const late = Symbol('late');
    const stored = wait === Infinity ? await saved
      : await Promise.race([saved, new Promise<typeof late>((r) => (timer = setTimeout(() => r(late), wait)))]).finally(() => clearTimeout(timer));
    if (stored === late) return reading;
    return toJson(stored ?? (await this.prisma.reading.findFirst({ where: { deviceId: dto.device_id, uid: dto.uid } })));
  }

  async createBatch(dto: CreateReadingsBatchDto) {
    const rows = await this.prepare(dto.device_id, dto.readings);
    const saved = await Promise.all(rows.map((row) => this.enqueue(dto.device_id, row, false)));
    return { received: dto.readings.length, saved: saved.filter(Boolean).length };
  }

  /** Checks the readings and fixes their time on arrival, so a later save does not move it. */
  private async prepare(deviceId: string, values: ReadingValuesDto[]) {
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
    return data;
  }

  /** The stored row, or null when it was stored before (same uid). */
  private enqueue(deviceId: string, row: Prisma.ReadingCreateManyInput, sentLive: boolean) {
    return new Promise<Reading | null>((done, failed) => {
      const item = { row, sentLive, done, failed };
      const queue = this.queues.get(deviceId);
      if (queue) return void queue.push(item);
      this.queues.set(deviceId, [item]);
      void this.drain(deviceId);
    });
  }

  /**
   * Saves the readings of one device one after the other. What arrives during a save is saved next, together, so
   * slow saves never pile up and two saves never open the same alert twice.
   */
  private async drain(deviceId: string) {
    const queue = this.queues.get(deviceId)!;
    while (queue.length) {
      const items = queue.splice(0);
      try {
        const rows = await this.save(deviceId, items.map((i) => i.row), items.every((i) => i.sentLive));
        this.failing = false;
        const key = (ts: Date | string, uid?: string | null) => `${new Date(ts).getTime()} ${uid ?? ''}`;
        const byKey = new Map(rows.map((r) => [key(r.ts, r.uid), r]));
        for (const i of items) i.done(byKey.get(key(i.row.ts!, i.row.uid)) ?? null);
      } catch (e) {
        this.failing = true;
        const why = String((e as Error)?.message ?? e).trim().split('\n').filter(Boolean).pop(); // Prisma: the last line says why
        this.logger.error(`Could not save ${items.length} ${items.length === 1 ? 'reading' : 'readings'} of ${deviceId}: ${why}`);
        for (const i of items) i.failed(e);
      }
    }
    this.queues.delete(deviceId);
  }

  /** Returns the rows that were new. Readings that were already stored are skipped. */
  private async save(deviceId: string, data: Prisma.ReadingCreateManyInput[], sentLive: boolean) {
    const config = await this.devices.markSeen(deviceId);
    const rows = await this.prisma.reading.createManyAndReturn({ data, skipDuplicates: true });
    this.irrigations.afterReadings(deviceId, rows); // a pump run that just ended is stored, in the background
    const newest = rows.reduce((a, b) => (b.ts > a.ts ? b : a), rows[0]);
    if (newest && Date.now() - newest.ts.getTime() < LIVE_MS) {
      if (!sentLive) this.live.emitReading(toJson(newest) as unknown as LiveReading);
      await this.alerts.apply(deviceId, checkReading(newest, config));
    }
    return rows;
  }

  /**
   * The values of a reading by column. With a sensor list (ids), each value goes to the column of the sensor that
   * measured it, with its raw number. Firmware v9 sends both: the plain values are stored as sent (same decimals as
   * its Serial Monitor) and the list adds the raw numbers. When the ids cannot be used (list not there yet), the
   * plain values are stored without raw numbers instead of losing the reading.
   */
  private async columns(deviceId: string, v: ReadingValuesDto) {
    const flat = { tempC: v.temp_c ?? null, humPct: v.hum_pct ?? null, lightLux: v.light_lux ?? null, soilPct: v.soil_pct ?? null, tankPct: v.tank_pct ?? null };
    if (!v.sensors) return flat;
    if (!FLAT.some((f) => v[f] !== undefined)) return this.sensors.columns(deviceId, v.sensors);
    try {
      const byId = await this.sensors.columns(deviceId, v.sensors);
      return { ...byId, ...Object.fromEntries(Object.entries(flat).map(([k, x]) => [k, x ?? byId[k as keyof typeof flat]])) };
    } catch (e) {
      const now = Date.now();
      if (now - (this.warned.get(deviceId) ?? 0) > 60_000) {
        this.warned.set(deviceId, now);
        this.logger.warn(`Readings of ${deviceId} are stored without raw numbers: ${String((e as Error).message).trim().split('\n').pop()}`);
      }
      return flat;
    }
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
    const row = await this.newest(deviceId);
    if (!row) throw new NotFoundException('No readings yet');
    return row;
  }

  /** The newest stored reading, or null when there is none. */
  async newest(deviceId?: string) {
    const row = await this.prisma.reading.findFirst({ where: { deviceId }, orderBy: { ts: 'desc' } });
    return row ? (toJson(row) as unknown as LiveReading) : null;
  }
}
