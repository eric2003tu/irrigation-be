import { Module } from '@nestjs/common';
import { DevicesModule } from '../devices/devices.module';
import { CommandController } from './command.controller';
import { CommandService } from './command.service';

@Module({
  imports: [DevicesModule],
  controllers: [CommandController],
  providers: [CommandService],
  exports: [CommandService],
})
export class CommandModule {}
