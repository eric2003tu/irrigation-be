import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

/**
 * A new connection to Neon takes about 3 seconds over a phone hotspot, and longer while Neon wakes up,
 * but Prisma gives up after 5. And Neon closes its connections when it goes to sleep after 5 quiet minutes,
 * so do not use one again that was idle for 4. DATABASE_URL can set other values.
 */
function databaseUrl() {
  if (!process.env.DATABASE_URL) return undefined; // Prisma explains this one itself
  const url = new URL(process.env.DATABASE_URL);
  for (const [name, value] of [['connect_timeout', '12'], ['max_idle_connection_lifetime', '240']]) {
    if (!url.searchParams.has(name)) url.searchParams.set(name, value);
  }
  return url.toString();
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private logger = new Logger(PrismaService.name);
  private dropping = false;

  constructor() {
    super({ datasourceUrl: databaseUrl() });
  }

  /** Neon sleeps when it is not used and can refuse the first connection, so try a few times. */
  async onModuleInit() {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.$connect();
      } catch (e) {
        if (attempt === 5) throw e;
        this.logger.warn(`Database not reachable, trying again (${attempt}/5)`);
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
  }

  /**
   * After an outage all open connections are dead, and Prisma would fail one request for each of them.
   * Drop them together. The next request connects again.
   */
  async dropConnections() {
    if (this.dropping) return;
    this.dropping = true;
    await this.$disconnect().catch(() => undefined);
    this.dropping = false;
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }

  /** Create the device the first time it is seen, and update its last-seen time. */
  async touchDevice(deviceId: string) {
    return this.device.upsert({
      where: { id: deviceId },
      create: { id: deviceId, lastSeen: new Date() },
      update: { lastSeen: new Date() },
    });
  }

  /** Make sure a device exists without changing its last-seen time. */
  async ensureDevice(deviceId: string) {
    return this.device.upsert({ where: { id: deviceId }, create: { id: deviceId }, update: {} });
  }
}
