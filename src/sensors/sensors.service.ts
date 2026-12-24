import { BadRequestException, ConflictException, HttpException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma, SensorKind } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { LiveGateway } from '../live/live.gateway';
import { DevicesService } from '../devices/devices.service';
import { PutSensorsDto, RegisterSensorDto, RegisterSensorsDto, SensorDto } from './dto/put-sensors.dto';
import { KINDS, SensorColumns } from './sensor-kinds';

/** One value of a reading, sent with the id of the sensor that measured it. */
export type SensorValue = { id: string; raw?: number | null; value?: number | null };

/** What a sensor measures, from the words firmware v9 uses (quantity), its id or its unit. */
const WORDS: [RegExp, SensorKind][] = [
  [/humid|%\s*rh/i, 'HUM'],
  [/temp|degc|°c|celsius/i, 'TEMP'],
  [/soil/i, 'SOIL'],
  [/illumin|light|lux|ldr/i, 'LIGHT'],
  [/tank|water.?level|level/i, 'TANK'],
];
function kindOf(s: RegisterSensorDto): SensorKind | undefined {
  if (s.kind) return s.kind;
  for (const words of [s.quantity, s.id.split('/').pop(), s.unit]) {
    const hit = words && WORDS.find(([re]) => re.test(words));
    if (hit) return hit[1];
  }
}

const RETRY_MS = 30_000;

@Injectable()
export class SensorsService implements OnModuleInit {
  private logger = new Logger(SensorsService.name);
  /** device id -> sensor id -> kind. Readings arrive every second, the list changes only at a start or a calibration. */
  private kinds = new Map<string, Map<string, SensorKind>>();
  /** All lists were loaded at the start: a device that is not in kinds has no list (only replace() changes them). */
  private loadedAll = false;
  /** The newest list POST /sensors/register received and is still saving, per device */
  private saving = new Map<string, PutSensorsDto>();

  constructor(private prisma: PrismaService, private devices: DevicesService, private live: LiveGateway) {}

  /** Load every sensor list once, so the first reading after a start does not wait for the database. */
  async onModuleInit() {
    try {
      const rows = await this.prisma.sensor.findMany({ select: { id: true, deviceId: true, kind: true } });
      for (const r of rows) {
        if (!this.kinds.has(r.deviceId)) this.kinds.set(r.deviceId, new Map());
        this.kinds.get(r.deviceId)!.set(r.id, r.kind);
      }
      this.loadedAll = true;
    } catch (e) {
      this.logger.warn(`Sensor lists not loaded at the start, loaded per device later: ${String((e as Error).message).trim().split('\n').pop()}`);
    }
  }

  /**
   * Firmware v9 lists its sensors with POST /sensors/register at every start, with a 3 s timeout. Saving takes
   * several database trips (seconds with Neon), so the list is checked, used for readings at once, and saved in
   * the background; a save that fails is tried again every 30 s until it works or a newer list arrives.
   */
  register(dto: RegisterSensorsDto) {
    const deviceId = dto.device_id;
    const sensors: SensorDto[] = dto.sensors.map((s) => {
      const kind = kindOf(s);
      if (!kind) {
        throw new BadRequestException(`Cannot tell what sensor ${s.id} measures. Give quantity (air temperature, relative humidity, soil moisture, illuminance, tank level) or kind (TEMP, HUM, SOIL, LIGHT, TANK).`);
      }
      const words = s.name ?? s.quantity ?? kind;
      return {
        id: s.id,
        kind,
        name: (words.charAt(0).toUpperCase() + words.slice(1)).slice(0, 60),
        model: s.model,
        pin: s.pin,
        raw_unit: s.raw_unit,
        unit: s.unit,
        formula: s.formula,
        calibration: s.reference ? { ...s.calibration, reference: s.reference } : s.calibration,
        calibrated_at: s.calibrated_at,
      };
    });
    const list: PutSensorsDto = { sensors };
    this.check(list);
    this.kinds.set(deviceId, new Map(sensors.map((s) => [s.id, s.kind])));
    const first = !this.saving.has(deviceId);
    this.saving.set(deviceId, list);
    if (first) void this.saveRegistered(deviceId);
    return { device_id: deviceId, firmware: dto.firmware ?? null, received: sensors.length, sensors: sensors.map(({ id, kind, name }) => ({ id, kind, name })) };
  }

  /** Saves the newest registered list of a device; one save at a time per device. */
  private async saveRegistered(deviceId: string) {
    for (;;) {
      const list = this.saving.get(deviceId);
      if (!list) return;
      try {
        await this.replace(deviceId, list);
        if (this.saving.get(deviceId) === list) this.saving.delete(deviceId);
        this.logger.log(`Sensor list of ${deviceId} saved: ${list.sensors.length} sensors`);
      } catch (e) {
        if (e instanceof HttpException) {
          // Refused (an id belongs to another device): trying again changes nothing
          this.logger.error(`Sensor list of ${deviceId} not saved: ${e.message}`);
          if (this.saving.get(deviceId) === list) {
            this.saving.delete(deviceId);
            this.kinds.delete(deviceId);
          }
          continue;
        }
        this.logger.warn(`Sensor list of ${deviceId} not saved yet, trying again in 30 s: ${String((e as Error).message).trim().split('\n').pop()}`);
        await new Promise((r) => setTimeout(r, RETRY_MS).unref?.());
      }
    }
  }

  /** The same sensor or kind twice in a list is refused. */
  private check(dto: PutSensorsDto) {
    const ids = new Set<string>();
    const kinds = new Set<SensorKind>();
    for (const s of dto.sensors) {
      if (ids.has(s.id)) throw new BadRequestException(`Sensor id ${s.id} is in the list twice. Every sensor needs its own id.`);
      if (kinds.has(s.kind)) throw new BadRequestException(`Two sensors measure ${s.kind}. A device has one sensor of each kind.`);
      ids.add(s.id);
      kinds.add(s.kind);
    }
    return ids;
  }

  /** The ESP32 sends its full sensor list at every start and after every calibration. */
  async replace(deviceId: string, dto: PutSensorsDto) {
    const ids = this.check(dto);
    const taken = await this.prisma.sensor.findFirst({ where: { id: { in: [...ids] }, deviceId: { not: deviceId } } });
    if (taken) throw new ConflictException(`Sensor id ${taken.id} already belongs to ${taken.deviceId}. Every sensor needs its own id.`);

    await this.devices.markSeen(deviceId);
    await this.prisma.$transaction([
      this.prisma.sensor.deleteMany({ where: { deviceId } }),
      this.prisma.sensor.createMany({
        data: dto.sensors.map((s) => ({
          id: s.id,
          deviceId,
          kind: s.kind,
          name: s.name,
          model: s.model,
          pin: s.pin,
          rawUnit: s.raw_unit,
          unit: s.unit,
          formula: s.formula,
          calibration: (s.calibration as Prisma.InputJsonObject | undefined) ?? Prisma.DbNull,
          calibratedAt: s.calibrated_at ? new Date(s.calibrated_at) : null,
        })),
      }),
    ]);
    this.kinds.set(deviceId, new Map(dto.sensors.map((s) => [s.id, s.kind])));
    const list = await this.list(deviceId);
    this.live.emitSensors({ device_id: deviceId, sensors: list });
    return list;
  }

  /** The sensors of a device with the newest raw number and value of each. */
  async list(deviceId: string) {
    const [sensors, latest] = await Promise.all([
      this.prisma.sensor.findMany({ where: { deviceId }, orderBy: { kind: 'asc' } }),
      this.prisma.reading.findFirst({ where: { deviceId }, orderBy: { ts: 'desc' } }),
    ]);
    return sensors.map((s) => ({
      id: s.id,
      kind: s.kind,
      name: s.name,
      model: s.model,
      pin: s.pin,
      raw_unit: s.rawUnit,
      unit: s.unit,
      formula: s.formula,
      calibration: s.calibration,
      calibrated_at: s.calibratedAt,
      updated_at: s.updatedAt,
      latest: latest && { ts: latest.ts, raw: latest[KINDS[s.kind].raw], value: latest[KINDS[s.kind].value] },
    }));
  }

  private async kindsOf(deviceId: string) {
    let kinds = this.kinds.get(deviceId);
    if (!kinds && this.loadedAll) {
      kinds = new Map();
      this.kinds.set(deviceId, kinds);
    }
    if (!kinds) {
      const rows = await this.prisma.sensor.findMany({ where: { deviceId }, select: { id: true, kind: true } });
      kinds = new Map(rows.map((r) => [r.id, r.kind]));
      this.kinds.set(deviceId, kinds);
    }
    return kinds;
  }

  /**
   * Puts every value in the column of the sensor that measured it. A sensor id the device has not listed is
   * refused, so a value can never end up in the wrong column.
   */
  async columns(deviceId: string, values: SensorValue[]): Promise<SensorColumns> {
    const kinds = await this.kindsOf(deviceId);
    const out: SensorColumns = {
      tempC: null, humPct: null, soilPct: null, lightLux: null, tankPct: null,
      tempRaw: null, humRaw: null, soilRaw: null, lightRaw: null, tankRaw: null,
    };
    const seen = new Set<SensorKind>();
    for (const s of values) {
      const kind = kinds.get(s.id);
      if (!kind) {
        throw new BadRequestException(`Unknown sensor id ${s.id} for ${deviceId}. The ESP32 must list its sensors first with PUT /devices/${deviceId}/sensors or POST /sensors/register.`);
      }
      if (seen.has(kind)) throw new BadRequestException(`Sensor ${s.id} is in the reading twice`);
      seen.add(kind);
      const k = KINDS[kind];
      if (s.value != null && (s.value < k.min || s.value > k.max)) {
        throw new BadRequestException(`${s.id}: value ${s.value} is outside ${k.min} to ${k.max} ${k.unit}`);
      }
      if (s.raw != null && (s.raw < k.rawMin || s.raw > k.rawMax)) {
        throw new BadRequestException(`${s.id}: raw ${s.raw} is outside ${k.rawMin} to ${k.rawMax}`);
      }
      out[k.value] = s.value ?? null;
      out[k.raw] = s.raw ?? null;
    }
    return out;
  }
}
