import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CommandService } from '../command/command.service';
import { configOf } from '../devices/device-config';
import { QueryReadingsDto } from '../readings/dto/query-readings.dto';
import { CreatePredictionDto } from './dto/create-prediction.dto';

/** An older reading says nothing about the soil now. */
const FRESH_MS = 10 * 60_000;

@Injectable()
export class PredictionsService {
  constructor(private prisma: PrismaService, private commands: CommandService) {}

  async create(dto: CreatePredictionDto) {
    await this.prisma.ensureDevice(dto.device_id);
    const horizon = dto.horizon_min ?? 30;
    const prediction = await this.prisma.prediction.create({
      data: {
        deviceId: dto.device_id,
        horizonMin: horizon,
        targetTs: dto.target_ts ? new Date(dto.target_ts) : new Date(Date.now() + horizon * 60_000),
        soilPctPred: dto.soil_pct_pred,
        modelVersion: dto.model_version,
      },
    });
    const command = await this.applyRule5(dto.device_id, dto.soil_pct_pred);
    return { prediction, command_issued: command };
  }

  /**
   * Rule 5 (slide 13): soil is OPTIMAL now, but the model predicts it will drop
   * below 30 % → water now. Skipped when:
   * - the user switched the pump OFF
   * - the last reading is old, has a sensor fault, or shows an empty tank
   * - the field was watered, or a watering command was sent, within the cooldown (15 min)
   */
  private async applyRule5(deviceId: string, predicted: number) {
    const config = configOf(await this.prisma.device.findUnique({ where: { id: deviceId } }));
    if (predicted >= config.soil_start) return null;

    const last = await this.prisma.reading.findFirst({ where: { deviceId }, orderBy: { ts: 'desc' } });
    if (!last || last.sensorFault || Date.now() - last.ts.getTime() > FRESH_MS) return null;
    if (last.soilPct == null || last.soilPct < config.soil_start || last.soilPct > config.soil_wet) return null;
    if (last.tankPct != null && last.tankPct < config.tank_empty) return null;

    if ((await this.commands.current(deviceId))?.mode === 'OFF') return null;

    const since = new Date(Date.now() - config.cooldown_min * 60_000);
    const recentOn = await this.prisma.pumpCommand.findFirst({ where: { deviceId, mode: 'ON', createdAt: { gt: since } } });
    const recentRun = await this.prisma.irrigation.findFirst({ where: { deviceId, startedAt: { gt: since } } });
    if (recentOn || recentRun) return null;

    return this.commands.create({ device_id: deviceId, mode: 'ON', source: 'PREDICTION' });
  }

  findMany(q: QueryReadingsDto) {
    return this.prisma.prediction.findMany({
      where: {
        deviceId: q.device_id,
        targetTs: { gte: q.from ? new Date(q.from) : undefined, lte: q.to ? new Date(q.to) : undefined },
      },
      orderBy: { targetTs: 'asc' },
      take: q.limit ?? 500,
    });
  }
}
