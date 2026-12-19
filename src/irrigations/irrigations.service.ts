import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { LiveGateway } from '../live/live.gateway';
import { AlertsService } from '../alerts/alerts.service';
import { checkRuns } from '../alerts/alert-rules';
import { DevicesService } from '../devices/devices.service';
import { QueryReadingsDto } from '../readings/dto/query-readings.dto';
import { CreateIrrigationDto } from './dto/create-irrigation.dto';

@Injectable()
export class IrrigationsService {
  constructor(
    private prisma: PrismaService,
    private live: LiveGateway,
    private devices: DevicesService,
    private alerts: AlertsService,
  ) {}

  async create(dto: CreateIrrigationDto) {
    const deviceId = dto.device_id;
    await this.devices.markSeen(deviceId);
    const command = dto.command_id
      ? await this.prisma.pumpCommand.findFirst({ where: { id: dto.command_id, deviceId } })
      : null;
    const [run] = await this.prisma.irrigation.createManyAndReturn({
      data: [
        {
          deviceId,
          startedAt: new Date(Date.now() - dto.age_sec * 1000),
          durationSec: dto.duration_sec,
          source: dto.command_id ? (command?.source ?? 'MANUAL') : 'RULE',
          commandId: command?.id,
          soilBefore: dto.soil_before,
          soilAfter: dto.soil_after,
          stopReason: dto.stop_reason,
          uid: dto.uid,
        },
      ],
      skipDuplicates: true,
    });
    // Nothing was inserted: the ESP32 sent this run before but missed the answer
    if (!run) return this.prisma.irrigation.findFirst({ where: { deviceId, uid: dto.uid } });

    this.live.emitIrrigation(run);
    const newest = await this.prisma.irrigation.findMany({ where: { deviceId }, orderBy: { startedAt: 'desc' }, take: 2 });
    await this.alerts.apply(deviceId, checkRuns(newest));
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
