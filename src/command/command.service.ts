import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { LiveGateway } from '../live/live.gateway';
import { DevicesService } from '../devices/devices.service';
import { configOf, isOnline } from '../devices/device-config';
import { AckCommandDto } from './dto/ack-command.dto';
import { CreateCommandDto } from './dto/create-command.dto';

const ON_DEFAULT_EXPIRY_MIN = 10;

@Injectable()
export class CommandService {
  constructor(private prisma: PrismaService, private live: LiveGateway, private devices: DevicesService) {}

  async create(dto: CreateCommandDto) {
    await this.prisma.ensureDevice(dto.device_id);
    const minutes = dto.expires_in_min ?? (dto.mode === 'ON' ? ON_DEFAULT_EXPIRY_MIN : undefined);
    const cmd = await this.prisma.pumpCommand.create({
      data: {
        deviceId: dto.device_id,
        mode: dto.mode,
        source: dto.source ?? 'MANUAL',
        expiresAt: minutes ? new Date(Date.now() + minutes * 60_000) : null,
      },
    });
    this.live.emitCommand(cmd);
    return cmd;
  }

  /**
   * The newest command, or null if it has expired.
   * Older commands never count: an OFF that was replaced by an ON must not come back
   * when the ON expires.
   */
  async current(deviceId: string) {
    const cmd = await this.prisma.pumpCommand.findFirst({
      where: { deviceId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return cmd?.expiresAt && cmd.expiresAt <= new Date() ? null : cmd;
  }

  /**
   * Everything the ESP32 needs in one call: the command and its settings, as "name=value" lines
   * because that is easy to read in C++ without a JSON library.
   * An ON is repeated until the ESP32 answers it with ack(), so it is not lost when Wi-Fi drops.
   */
  async sync(deviceId: string): Promise<string> {
    const [config, cmd] = await Promise.all([this.devices.markSeen(deviceId), this.current(deviceId)]);
    const active = cmd && !(cmd.mode === 'ON' && cmd.consumedAt) ? cmd : null;
    const values = { cmd: active?.mode ?? 'AUTO', cmd_id: active?.id ?? 0, ...config };
    return Object.entries(values).map(([name, value]) => `${name}=${value}\n`).join('');
  }

  /** The ESP32 says what it did with an ON. Only the first answer counts. */
  async ack(id: number, dto: AckCommandDto) {
    const { count } = await this.prisma.pumpCommand.updateMany({
      where: { id, mode: 'ON', consumedAt: null },
      data: { consumedAt: new Date(), result: dto.result, reason: dto.reason },
    });
    const cmd = await this.prisma.pumpCommand.findUnique({ where: { id } });
    if (!cmd) throw new NotFoundException(`Unknown command ${id}`);
    if (count) this.live.emitCommand(cmd);
    return cmd;
  }

  /**
   * For the first version of the firmware: "ON", "OFF" or "AUTO".
   * ON is one-shot: it is returned once, then the device falls back to AUTO,
   * so the pump waters once instead of every minute.
   */
  async forDevice(deviceId: string): Promise<'ON' | 'OFF' | 'AUTO'> {
    const [, cmd] = await Promise.all([this.devices.markSeen(deviceId), this.current(deviceId)]);
    if (!cmd) return 'AUTO';
    if (cmd.mode === 'ON') {
      const { count } = await this.prisma.pumpCommand.updateMany({
        where: { id: cmd.id, consumedAt: null },
        data: { consumedAt: new Date() },
      });
      return count ? 'ON' : 'AUTO';
    }
    return cmd.mode as 'OFF' | 'AUTO';
  }

  /** For the dashboard: the active command and the pump state the ESP32 last reported. */
  async status(deviceId: string) {
    const [device, cmd, irrigation, last] = await Promise.all([
      this.prisma.device.findUnique({ where: { id: deviceId } }),
      this.current(deviceId),
      this.prisma.irrigation.findFirst({ where: { deviceId }, orderBy: { startedAt: 'desc' } }),
      this.prisma.reading.findFirst({ where: { deviceId }, orderBy: { ts: 'desc' } }),
    ]);
    return {
      device_id: deviceId,
      online: isOnline(device?.lastSeen, configOf(device)),
      active_command: cmd,
      mode: cmd ? (cmd.mode === 'ON' && cmd.consumedAt ? 'AUTO' : cmd.mode) : 'AUTO',
      last_reported_pump_on: last?.pumpOn ?? null,
      last_state: last?.state ?? null,
      last_reading_at: last?.ts ?? null,
      last_irrigation: irrigation,
    };
  }
}
