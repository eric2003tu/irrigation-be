import { WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import { Server } from 'socket.io';

/**
 * Socket.IO namespace /live.
 * The dashboard connects with: io('http://<laptop-ip>:3000/live')
 * Events: "reading" (new sensor reading), "command" (new or answered pump command),
 * "irrigation" (finished pump run), "alert" (opened or resolved), "config" (settings changed),
 * "sensors" (the ESP32 listed its sensors again, for example after a calibration)
 */
@WebSocketGateway({ namespace: 'live', cors: { origin: '*' } })
export class LiveGateway {
  @WebSocketServer()
  server: Server;

  emitReading(reading: unknown) {
    this.server?.emit('reading', reading);
  }

  emitCommand(command: unknown) {
    this.server?.emit('command', command);
  }

  emitIrrigation(irrigation: unknown) {
    this.server?.emit('irrigation', irrigation);
  }

  emitAlert(alert: unknown) {
    this.server?.emit('alert', alert);
  }

  emitConfig(config: unknown) {
    this.server?.emit('config', config);
  }

  emitSensors(sensors: unknown) {
    this.server?.emit('sensors', sensors);
  }
}
