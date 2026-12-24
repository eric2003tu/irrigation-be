import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from './prisma/prisma.module';
import { DatabaseErrorFilter } from './prisma/database-error.filter';
import { LiveModule } from './live/live.module';
import { ReadingsModule } from './readings/readings.module';
import { DevicesModule } from './devices/devices.module';
import { AlertsModule } from './alerts/alerts.module';
import { IrrigationsModule } from './irrigations/irrigations.module';
import { CommandModule } from './command/command.module';
import { PredictionsModule } from './predictions/predictions.module';
import { StatsModule } from './stats/stats.module';
import { SensorsModule } from './sensors/sensors.module';
import { HealthController } from './health.controller';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PrismaModule,
    LiveModule,
    DevicesModule,
    AlertsModule,
    ReadingsModule,
    IrrigationsModule,
    CommandModule,
    PredictionsModule,
    StatsModule,
    SensorsModule,
  ],
  controllers: [HealthController],
  providers: [{ provide: APP_FILTER, useClass: DatabaseErrorFilter }],
})
export class AppModule {}
