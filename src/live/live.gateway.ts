import { WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import { Subject } from 'rxjs';
import { Server } from 'socket.io';

/** A reading as it is sent to the dashboard: the stored row, as JSON. */
export type LiveReading = { id: number; deviceId: string; ts: string } & Record<string, unknown>;

/**
 * Socket.IO namespace /live.
 * The dashboard connects with: io('http://<laptop-ip>:3000/live')
 * Events: "reading" (new sensor reading), "command" (new or answered pump command),
 * "irrigation" (finished pump run), "alert" (opened or resolved), "config" (settings changed),
 * "sensors" (the ESP32 listed its sensors again, for example after a calibration)
 * New readings also go to readings$, which feeds the Server-Sent Events of GET /readings/stream.
 */
@WebSocketGateway({ namespace: 'live', cors: { origin: '*' } })
export class LiveGateway {
  @WebSocketServer()
  server: Server;

  /** Every new live reading, the moment it is stored */
  readonly readings$ = new Subject<LiveReading>();

  emitReading(reading: LiveReading) {
    this.server?.emit('reading', reading);
    this.readings$.next(reading);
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
