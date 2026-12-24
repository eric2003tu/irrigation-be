import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma, StopReason } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { LiveGateway } from '../live/live.gateway';
import { AlertsService } from '../alerts/alerts.service';
import { checkRuns } from '../alerts/alert-rules';
import { DevicesService } from '../devices/devices.service';
import { QueryReadingsDto } from '../readings/dto/query-readings.dto';
import { CreateIrrigationDto } from './dto/create-irrigation.dto';

/** uid of a run found in the readings, followed by the time of its first pump_on reading */
export const FROM_READINGS = 'readings:';
/** pump_on readings further apart than this belong to two runs */
const GAP_MS = 15_000;
/** The first run search after an update looks this far back */
const BACKFILL_DAYS = 7;
/** Time between two readings while the pump runs: the pump started about this long before the first pump_on reading */
const STEP_MS = 1000;

/** What a run needs from a reading */
type Point = { ts: Date; pumpOn: boolean; soilPct: number | null; sensorFault: boolean; state: string | null };
const POINT = { ts: true, pumpOn: true, soilPct: true, sensorFault: true, state: true } as const;
const msg = (e: unknown) => String((e as Error)?.message ?? e).trim().split('\n').filter(Boolean).pop();

@Injectable()
export class IrrigationsService implements OnModuleInit {
  private logger = new Logger(IrrigationsService.name);
  /** The newest reading seen per device: was the pump on? */
  private last = new Map<string, { ts: Date; on: boolean }>();
  /** One run check at a time per device */
  private chain = new Map<string, Promise<void>>();

  constructor(
    private prisma: PrismaService,
    private live: LiveGateway,
    private devices: DevicesService,
    private alerts: AlertsService,
  ) {}

  /** Runs that ended before this version (or while the API was restarting) are found in the stored readings. */
  onModuleInit() {
    this.backfill().catch((e) => this.logger.warn(`Pump runs in the stored readings not checked: ${msg(e)}`));
  }

  /** Firmware that reports its runs itself (POST /irrigations). */
  async create(dto: CreateIrrigationDto) {
    const deviceId = dto.device_id;
    await this.devices.markSeen(deviceId);
    const command = dto.command_id
      ? await this.prisma.pumpCommand.findFirst({ where: { id: dto.command_id, deviceId } })
      : null;
    const startedAt = new Date(Date.now() - dto.age_sec * 1000);
    const run = await this.store({
      deviceId,
      startedAt,
      durationSec: dto.duration_sec,
      source: dto.command_id ? (command?.source ?? 'MANUAL') : 'RULE',
      commandId: command?.id,
      soilBefore: dto.soil_before,
      soilAfter: dto.soil_after,
      stopReason: dto.stop_reason,
      uid: dto.uid,
    });
    // Nothing was inserted: the ESP32 sent this run before but missed the answer
    if (!run) return this.prisma.irrigation.findFirst({ where: { deviceId, uid: dto.uid } });
    // The run the ESP32 reported wins over the same run found in its readings
    await this.prisma.irrigation.deleteMany({
      where: {
        deviceId,
        uid: { startsWith: FROM_READINGS },
        startedAt: { gte: new Date(startedAt.getTime() - GAP_MS), lte: new Date(startedAt.getTime() + dto.duration_sec * 1000 + GAP_MS) },
      },
    });
    return run;
  }

  /**
   * Firmware that does not report its runs (the user's v8.5 and v9 sketches) still sends pump_on in every reading,
   * every second while it waters. When a reading says the pump is off after readings that said on, that run is
   * stored, as if the ESP32 had reported it. Called after each save of readings.
   */
  afterReadings(deviceId: string, rows: Point[]) {
    if (!rows.length) return;
    const next = (this.chain.get(deviceId) ?? Promise.resolve())
      .then(() => this.check(deviceId, rows))
      .catch((e) => this.logger.warn(`Pump run of ${deviceId} not stored: ${msg(e)}`));
    this.chain.set(deviceId, next);
    void next.finally(() => this.chain.get(deviceId) === next && this.chain.delete(deviceId));
  }

  private async check(deviceId: string, rows: Point[]) {
    const sorted = [...rows].sort((a, b) => a.ts.getTime() - b.ts.getTime());
    let last = this.last.get(deviceId);
    if (!last) {
      // First readings since the start: was the pump on just before?
      const prev = await this.prisma.reading.findFirst({ where: { deviceId, ts: { lt: sorted[0].ts } }, orderBy: { ts: 'desc' }, select: { ts: true, pumpOn: true } });
      last = { ts: prev?.ts ?? new Date(0), on: prev?.pumpOn ?? false };
    }
    for (const r of sorted) {
      if (r.ts <= last.ts) continue; // older readings (sent late) do not end a run
      if (last.on && !r.pumpOn) await this.ended(deviceId, r);
      last = { ts: r.ts, on: r.pumpOn };
    }
    this.last.set(deviceId, last);
  }

  /** The pump was on and this reading says off: store the run (or runs) since the last off reading. */
  private async ended(deviceId: string, after: Point) {
    const before = await this.prisma.reading.findFirst({
      where: { deviceId, pumpOn: false, ts: { lt: after.ts } }, orderBy: { ts: 'desc' }, select: POINT,
    });
    const from = Math.max(before?.ts.getTime() ?? 0, after.ts.getTime() - 3600_000);
    const on = await this.prisma.reading.findMany({
      where: { deviceId, pumpOn: true, ts: { gt: new Date(from), lt: after.ts } }, orderBy: { ts: 'asc' }, select: POINT,
    });
    const islands = split(on);
    for (let i = 0; i < islands.length; i++) {
      await this.fromReadings(deviceId, islands[i], i === 0 ? before : null, i === islands.length - 1 ? after : null);
    }
  }

  /** Looks through the stored readings for runs not stored yet: since the newest one, or the last 7 days. */
  private async backfill() {
    const devices = await this.prisma.device.findMany({ select: { id: true } });
    for (const { id: deviceId } of devices) {
      const newest = await this.prisma.irrigation.findFirst({ where: { deviceId, uid: { startsWith: FROM_READINGS } }, orderBy: { startedAt: 'desc' } });
      const since = newest ? new Date(newest.startedAt.getTime() + newest.durationSec * 1000) : new Date(Date.now() - BACKFILL_DAYS * 86_400_000);
      const on = await this.prisma.reading.findMany({ where: { deviceId, pumpOn: true, ts: { gt: since } }, orderBy: { ts: 'asc' }, select: POINT });
      let found = 0;
      for (const island of split(on)) {
        const first = island[0], end = island[island.length - 1];
        const [before, after] = await Promise.all([
          this.prisma.reading.findFirst({ where: { deviceId, ts: { lt: first.ts } }, orderBy: { ts: 'desc' }, select: POINT }),
          this.prisma.reading.findFirst({ where: { deviceId, ts: { gt: end.ts } }, orderBy: { ts: 'asc' }, select: POINT }),
        ]);
        // Still running (no off reading yet): stored when it ends
        if (!after || after.pumpOn) continue;
        if (await this.fromReadings(deviceId, island, before?.pumpOn ? null : before, after.ts.getTime() - end.ts.getTime() > GAP_MS ? null : after, false)) found++;
      }
      if (found) this.logger.log(`${found} pump runs of ${deviceId} found in the stored readings`);
    }
  }

  /**
   * One run from its pump_on readings. The ESP32 sends the first one about a second after the pump started, and
   * one more right after it stopped, so the run lasts from one step before the first to the last. A run of one
   * reading cannot be measured and is left out.
   */
  private async fromReadings(deviceId: string, on: Point[], before: Point | null, after: Point | null, live = true) {
    if (on.length < 2) return null;
    const first = on[0], last = on[on.length - 1];
    const startedAt = new Date(Math.max(first.ts.getTime() - STEP_MS, before?.ts.getTime() ?? 0));
    const end = last.ts;
    const near = (ms: number, d: Date) => new Date(d.getTime() + ms);

    // A run the ESP32 reported itself (POST /irrigations) is not stored twice
    const reported = await this.prisma.irrigation.findMany({
      where: { deviceId, OR: [{ uid: null }, { NOT: { uid: { startsWith: FROM_READINGS } } }], startedAt: { gte: near(-3600_000, startedAt), lte: near(GAP_MS, end) } },
    });
    if (reported.some((r) => r.startedAt.getTime() + r.durationSec * 1000 >= startedAt.getTime() - GAP_MS)) return null;

    const [command, off, config] = await Promise.all([
      // 'Water now' (or rule 5): the ON the ESP32 took just before
      this.prisma.pumpCommand.findFirst({
        where: { deviceId, mode: 'ON', consumedAt: { gte: near(-10_000, startedAt), lte: near(STEP_MS, first.ts) } }, orderBy: { consumedAt: 'desc' },
      }),
      // 'Switch off' while it ran
      this.prisma.pumpCommand.findFirst({ where: { deviceId, mode: 'OFF', createdAt: { gte: startedAt, lte: after?.ts ?? end } } }),
      this.devices.getConfig(deviceId),
    ]);
    const stop = after ?? last;
    const stopReason: StopReason = off
      ? 'CANCELLED'
      : stop.sensorFault || last.sensorFault
        ? 'SENSOR_FAULT'
        : stop.state === 'LOCKED'
          ? 'TANK_EMPTY'
          : !command && last.soilPct != null && last.soilPct >= config.soil_stop
            ? 'TARGET_REACHED'
            : 'MAX_TIME';
    return this.store(
      {
        deviceId,
        startedAt,
        durationSec: Math.max(1, Math.round((end.getTime() - startedAt.getTime()) / 1000)),
        source: command ? command.source : 'RULE',
        commandId: command?.id,
        soilBefore: before?.soilPct ?? first.soilPct,
        soilAfter: after?.soilPct ?? last.soilPct,
        stopReason,
        uid: `${FROM_READINGS}${first.ts.getTime()}`,
      },
      live,
    );
  }

  /** Stores a run once (uid), tells the dashboard and checks whether watering still wets the soil. */
  private async store(data: Prisma.IrrigationUncheckedCreateInput, live = true) {
    const [run] = await this.prisma.irrigation.createManyAndReturn({ data: [data], skipDuplicates: true });
    if (!run) return null;
    if (live) this.live.emitIrrigation(run);
    const newest = await this.prisma.irrigation.findMany({ where: { deviceId: run.deviceId }, orderBy: { startedAt: 'desc' }, take: 2 });
    await this.alerts.apply(run.deviceId, checkRuns(newest));
    return run;
  }

  async findMany(q: QueryReadingsDto) {
    const rows = await this.prisma.irrigation.findMany({
      where: {
        deviceId: q.device_id,
        startedAt: { gte: q.from ? new Date(q.from) : undefined, lte: q.to ? new Date(q.to) : undefined },
      },
      orderBy: { startedAt: 'desc' },
      take: q.limit ?? 500,
    });
    return rows.reverse(); // oldest first, like /readings
  }
}

/** pump_on readings in a row, split where they are more than GAP_MS apart */
function split(on: Point[]) {
  const out: Point[][] = [];
  for (const p of on) {
    const cur = out[out.length - 1];
    if (cur && p.ts.getTime() - cur[cur.length - 1].ts.getTime() <= GAP_MS) cur.push(p);
    else out.push([p]);
  }
  return out;
}
