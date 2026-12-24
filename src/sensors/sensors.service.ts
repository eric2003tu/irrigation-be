import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { Prisma, SensorKind } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { LiveGateway } from '../live/live.gateway';
import { DevicesService } from '../devices/devices.service';
import { PutSensorsDto } from './dto/put-sensors.dto';
import { KINDS, SensorColumns } from './sensor-kinds';

/** One value of a reading, sent with the id of the sensor that measured it. */
export type SensorValue = { id: string; raw?: number | null; value?: number | null };

@Injectable()
export class SensorsService {
  /** device id -> sensor id -> kind. Readings arrive every few seconds, the list changes only at a start or a calibration. */
  private kinds = new Map<string, Map<string, SensorKind>>();

  constructor(private prisma: PrismaService, private devices: DevicesService, private live: LiveGateway) {}

  /** The ESP32 sends its full sensor list at every start and after every calibration. */
  async replace(deviceId: string, dto: PutSensorsDto) {
    const ids = new Set<string>();
    const kinds = new Set<SensorKind>();
    for (const s of dto.sensors) {
      if (ids.has(s.id)) throw new BadRequestException(`Sensor id ${s.id} is in the list twice. Every sensor needs its own id.`);
      if (kinds.has(s.kind)) throw new BadRequestException(`Two sensors measure ${s.kind}. A device has one sensor of each kind.`);
      ids.add(s.id);
      kinds.add(s.kind);
    }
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
        throw new BadRequestException(`Unknown sensor id ${s.id} for ${deviceId}. The ESP32 must list its sensors first with PUT /devices/${deviceId}/sensors.`);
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
