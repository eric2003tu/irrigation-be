import { Module } from '@nestjs/common';
import { DevicesModule } from '../devices/devices.module';
import { SensorsController, SensorsRegisterController } from './sensors.controller';
import { SensorsService } from './sensors.service';

@Module({
  imports: [DevicesModule],
  controllers: [SensorsController, SensorsRegisterController],
  providers: [SensorsService],
  exports: [SensorsService],
})
export class SensorsModule {}
