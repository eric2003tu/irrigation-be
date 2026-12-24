import { Module } from '@nestjs/common';
import { AlertsModule } from '../alerts/alerts.module';
import { DevicesModule } from '../devices/devices.module';
import { IrrigationsModule } from '../irrigations/irrigations.module';
import { SensorsModule } from '../sensors/sensors.module';
import { ReadingsController } from './readings.controller';
import { ReadingsService } from './readings.service';

@Module({
  imports: [DevicesModule, AlertsModule, SensorsModule, IrrigationsModule],
  controllers: [ReadingsController],
  providers: [ReadingsService],
})
export class ReadingsModule {}
