import { Injectable } from '@nestjs/common';
import { AlertType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { LiveGateway } from '../live/live.gateway';
import { ALERT_MESSAGES, AlertChanges } from './alert-rules';
import { QueryAlertsDto } from './dto/query-alerts.dto';

@Injectable()
export class AlertsService {
  constructor(private prisma: PrismaService, private live: LiveGateway) {}

  /** Open the alerts that started, close the ones that are over, and tell the dashboard. */
  async apply(deviceId: string, changes: AlertChanges) {
    const open = await this.prisma.alert.findMany({ where: { deviceId, resolvedAt: null } });
    for (const [type, present] of Object.entries(changes) as [AlertType, boolean][]) {
      const current = open.filter((a) => a.type === type);
      if (present && !current.length) {
        this.live.emitAlert(
          await this.prisma.alert.create({ data: { deviceId, type, message: ALERT_MESSAGES[type] } }),
        );
      }
      if (!present) {
        for (const a of current) {
          this.live.emitAlert(
            await this.prisma.alert.update({ where: { id: a.id }, data: { resolvedAt: new Date() } }),
          );
        }
      }
    }
  }

  findMany(q: QueryAlertsDto) {
    return this.prisma.alert.findMany({
      where: { deviceId: q.device_id, resolvedAt: q.open === 'true' ? null : undefined },
      orderBy: { openedAt: 'desc' },
      take: q.limit ?? 100,
    });
  }
}
