import { ArgumentsHost, Catch, Logger, ServiceUnavailableException } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import { PrismaService } from './prisma.service';

// P1001, P1002: not reachable. P1008: too slow. P1017: connection closed. P2024: no free connection in time
const UNREACHABLE = ['P1001', 'P1002', 'P1008', 'P1017', 'P2024'];
const LOG_EVERY_MS = 60_000;

function isUnreachable(e: Error) {
  if (e instanceof Prisma.PrismaClientInitializationError) return true;
  if (e instanceof Prisma.PrismaClientKnownRequestError && UNREACHABLE.includes(e.code)) return true;
  return /reach database server|closed the connection|terminating connection/i.test(e.message);
}

/**
 * While the database is away every request fails. Answer 503, so the ESP32 and the dashboard try again,
 * and write one line a minute to the log instead of a stack trace for every request.
 */
@Catch(Prisma.PrismaClientKnownRequestError, Prisma.PrismaClientUnknownRequestError, Prisma.PrismaClientInitializationError)
export class DatabaseErrorFilter extends BaseExceptionFilter {
  private logger = new Logger('Database');
  private lastLog = 0;

  constructor(private prisma: PrismaService) {
    super();
  }

  catch(e: Error, host: ArgumentsHost) {
    if (!isUnreachable(e)) return super.catch(e, host);
    if (/closed the connection|terminating connection/i.test(e.message)) void this.prisma.dropConnections();
    if (Date.now() - this.lastLog > LOG_EVERY_MS) {
      this.lastLog = Date.now();
      this.logger.error('Not reachable. Check the internet connection of this computer. Trying again at every request.');
    }
    super.catch(new ServiceUnavailableException('The database is not reachable'), host);
  }
}
