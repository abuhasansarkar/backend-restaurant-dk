import { Emitter } from '@socket.io/redis-emitter';
import type { Redis } from 'ioredis';
import { RT_NAMESPACE } from './socket.js';

/** What event handlers need: emit to a room. The worker has no sockets of its own. */
export interface RealtimeEmitter {
  emit(room: string, event: string, payload: Record<string, unknown>): void;
  /** Closes every socket in the room, on every API instance (staff deactivated, F15). */
  disconnect(room: string): void;
}

/** Publishes through Redis to every API instance's Socket.IO server (redis adapter). */
export function createRealtimeEmitter(redis: Redis): RealtimeEmitter {
  const nsp = new Emitter(redis).of(RT_NAMESPACE);
  return {
    emit(room, event, payload) {
      nsp.to(room).emit(event, payload);
    },
    disconnect(room) {
      nsp.in(room).disconnectSockets(true);
    },
  };
}
