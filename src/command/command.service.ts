import { Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import type { PumpCommand } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { LiveGateway } from '../live/live.gateway';
import { DevicesService } from '../devices/devices.service';
import { configOf, isOnline } from '../devices/device-config';
import { AckCommandDto } from './dto/ack-command.dto';
import { CreateCommandDto } from './dto/create-command.dto';

const ON_DEFAULT_EXPIRY_MIN = 10;

@Injectable()
export class CommandService implements OnModuleInit {
  private readonly logger = new Logger(CommandService.name);
  /**
   * The newest command of each device, for GET /command: the ESP32 waits for that answer only 0.8 s, and every
   * question to Neon takes 0.6 s or more. Commands are made and used only through this service, which keeps the
   * copy right. Everything else reads the database.
   */
  private newest = new Map<string, PumpCommand | null>();

  constructor(private prisma: PrismaService, private live: LiveGateway, private devices: DevicesService) {}

  /** Loads the newest command of every device at start, so the first GET /command is fast too. */
  async onModuleInit() {
    try {
      const rows = await this.prisma.pumpCommand.findMany({
        distinct: ['deviceId'],
        orderBy: [{ deviceId: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
      });
      for (const cmd of rows) if (!this.newest.has(cmd.deviceId)) this.newest.set(cmd.deviceId, cmd);
    } catch (e) {
      this.logger.warn(`Commands not loaded at start, they are loaded at the first GET /command: ${(e as Error).message.split('\n').pop()}`);
    }
  }

  private async newestOf(deviceId: string) {
    if (!this.newest.has(deviceId)) {
      const cmd = await this.prisma.pumpCommand.findFirst({ where: { deviceId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
      if (!this.newest.has(deviceId)) this.newest.set(deviceId, cmd); // a command made meanwhile wins
    }
    return this.newest.get(deviceId) ?? null;
  }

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
    this.newest.set(dto.device_id, cmd);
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
    if (this.newest.get(cmd.deviceId)?.id === cmd.id) this.newest.set(cmd.deviceId, cmd);
    if (count) this.live.emitCommand(cmd);
    return cmd;
  }

  /**
   * For the first version of the firmware: "ON", "OFF" or "AUTO".
   * ON is one-shot: it is returned once, then the device falls back to AUTO,
   * so the pump waters once instead of every minute.
   * Answers from memory in a few ms; the database is written right after. Waiting for it made the ESP32 give up
   * (0.8 s) while the ON was already used up, so "Water now" did nothing.
   */
  async forDevice(deviceId: string): Promise<'ON' | 'OFF' | 'AUTO'> {
    // Seen: saved in the background. Without the database it fails here, and POST /readings reports that
    this.devices.markSeen(deviceId).catch(() => undefined);
    const cmd = await this.newestOf(deviceId);
    if (!cmd || (cmd.expiresAt && cmd.expiresAt <= new Date())) return 'AUTO';
    if (cmd.mode !== 'ON') return cmd.mode as 'OFF' | 'AUTO';
    if (cmd.consumedAt) return 'AUTO';
    // Used up in memory first, so a second question can never get the same ON
    const used = { ...cmd, consumedAt: new Date() };
    this.newest.set(deviceId, used);
    this.prisma.pumpCommand
      .updateMany({ where: { id: cmd.id, consumedAt: null }, data: { consumedAt: used.consumedAt } })
      .then(() => this.live.emitCommand(used)) // after the save, so the dashboard reads the new state
      .catch((e) => this.logger.error(`Command ${cmd.id} went to ${deviceId}, but could not be marked as used: ${(e as Error).message.split('\n').pop()}`));
    return 'ON';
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
