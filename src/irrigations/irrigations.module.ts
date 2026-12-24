import { Module } from '@nestjs/common';
import { AlertsModule } from '../alerts/alerts.module';
import { DevicesModule } from '../devices/devices.module';
import { IrrigationsController } from './irrigations.controller';
import { IrrigationsService } from './irrigations.service';

@Module({
  imports: [DevicesModule, AlertsModule],
  controllers: [IrrigationsController],
  providers: [IrrigationsService],
  exports: [IrrigationsService],
})
export class IrrigationsModule {}
