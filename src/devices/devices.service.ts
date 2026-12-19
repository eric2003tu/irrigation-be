import { BadRequestException, Injectable, Logger, NotFoundException, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { LiveGateway } from '../live/live.gateway';
import { AlertsService } from '../alerts/alerts.service';
import { configError, configOf, DeviceConfig, isOnline, offlineAfterMs } from './device-config';
import { UpdateConfigDto } from './dto/update-config.dto';

@Injectable()
export class DevicesService implements OnApplicationBootstrap, OnModuleDestroy {
  private logger = new Logger(DevicesService.name);
  private timers = new Map<string, NodeJS.Timeout>();

  constructor(private prisma: PrismaService, private alerts: AlertsService, private live: LiveGateway) {}

  /** After a restart, give every known device a full period to report before it counts as offline. */
  async onApplicationBootstrap() {
    const devices = await this.prisma.device.findMany({ where: { lastSeen: { not: null } } });
    for (const d of devices) this.watch(d.id, configOf(d));
  }

  onModuleDestroy() {
    for (const t of this.timers.values()) clearTimeout(t);
  }

  /** Call this whenever the ESP32 contacts the API. Returns its settings. */
  async markSeen(deviceId: string): Promise<DeviceConfig> {
    const [device] = await Promise.all([
      this.prisma.touchDevice(deviceId),
      this.alerts.apply(deviceId, { DEVICE_OFFLINE: false }),
    ]);
    const config = configOf(device);
    this.watch(deviceId, config);
    return config;
  }

  /**
   * One timer per device, restarted at every contact. Checking the database every minute instead
   * would stop Neon from going to sleep when no device is running.
   */
  private watch(deviceId: string, config: DeviceConfig) {
    clearTimeout(this.timers.get(deviceId));
    const timer = setTimeout(() => {
      this.alerts
        .apply(deviceId, { DEVICE_OFFLINE: true })
        .catch((e) => this.logger.error(`Could not save the offline alert for ${deviceId}: ${e.message}`));
    }, offlineAfterMs(config));
    this.timers.set(deviceId, timer);
  }

  async findMany() {
    const devices = await this.prisma.device.findMany({
      include: { alerts: { where: { resolvedAt: null }, orderBy: { openedAt: 'desc' } } },
      orderBy: { id: 'asc' },
    });
    return devices.map((d) => ({
      id: d.id,
      name: d.name,
      last_seen: d.lastSeen,
      online: isOnline(d.lastSeen, configOf(d)),
      open_alerts: d.alerts.map((a) => ({ id: a.id, type: a.type, message: a.message, opened_at: a.openedAt })),
    }));
  }

  async getConfig(deviceId: string): Promise<DeviceConfig> {
    const device = await this.prisma.device.findUnique({ where: { id: deviceId } });
    if (!device) throw new NotFoundException(`Unknown device ${deviceId}`);
    return configOf(device);
  }

  async updateConfig(deviceId: string, dto: UpdateConfigDto): Promise<DeviceConfig> {
    const device = await this.prisma.device.findUnique({ where: { id: deviceId } });
    if (!device) throw new NotFoundException(`Unknown device ${deviceId}`);
    const overrides = JSON.parse(JSON.stringify({ ...(device.config as object | null), ...dto })); // drops undefined
    const config = configOf({ config: overrides });
    const error = configError(config);
    if (error) throw new BadRequestException(error);
    await this.prisma.device.update({ where: { id: deviceId }, data: { config: overrides } });
    this.live.emitConfig({ device_id: deviceId, config });
    return config;
  }
}
