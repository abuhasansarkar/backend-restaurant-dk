import { activeSession } from '../services/native.service.js';
import type { Server as HttpServer, IncomingMessage } from 'node:http';
import { createAdapter } from '@socket.io/redis-adapter';
import { eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { Server, type Socket } from 'socket.io';
import type { Db } from '../config/db.js';
import { logger } from '../config/logger.js';
import { ROOM_RECHECK_MS } from '../config/orders.js';
import { WAIT_FOR_REDIS } from '../config/redis.js';
import { roleHasPermission } from '../config/permissions.js';
import { checkouts } from '../models/orders.js';
import type { AccessService } from '../services/access.service.js';
import type { AccessClaims, GuestClaims, TokenService } from '../services/token.service.js';
import { COOKIES } from '../utils/cookies.js';

/*
 * Real-time (F14 §5): Socket.IO namespace /rt. Clients join rooms; the worker emits into them
 * through Redis (@socket.io/redis-emitter), so any API instance delivers. Events carry `version`:
 * clients refetch over REST on (re)connect and ignore events older than what they have.
 */

export const RT_NAMESPACE = '/rt';
export const RT_PATH = '/socket.io';

export const ROOMS = {
  restaurant: (id: string) => `restaurant:${id}`,
  /** The kitchen display (F19): ticket changes only, no customer data. Devices join only this. */
  kitchen: (id: string) => `kitchen:${id}`,
  checkout: (id: string) => `checkout:${id}`,
  /** Joined automatically by signed-in sockets; never joinable by request. Used to kick (F15). */
  user: (id: string) => `user:${id}`,
};

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ROOM_PATTERN = new RegExp(`^(restaurant|kitchen|checkout):(${UUID})$`, 'i');
/** Rooms that need a staff role, re-checked periodically. */
const STAFF_ROOM = /^(restaurant|kitchen):/;

interface SocketData {
  auth: AccessClaims | null;
  guest: GuestClaims | null;
}

export interface RealtimeDeps {
  db: Db;
  redis: Redis | null;
  tokens: TokenService;
  access: AccessService;
  /** Allowed browser origins (same list as CORS); a websocket from elsewhere is refused. */
  origins: string[];
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const key = part.slice(0, i).trim();
    try {
      out[key] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      // malformed cookie: ignore
    }
  }
  return out;
}

/**
 * React Native sends the API's own address as the Origin, so the API's own host is accepted next to
 * the listed websites. A browser never lets a page choose either header, so other sites stay out.
 */
export function originAllowed(
  origin: string | undefined,
  host: string | undefined,
  allowed: readonly string[],
): boolean {
  if (!origin || allowed.includes(origin)) return true;
  return !!host && URL.canParse(origin) && new URL(origin).host === host.toLowerCase();
}

/** May this connection be in this room? Re-checked on every join and periodically. */
export async function canJoin(deps: RealtimeDeps, data: SocketData, room: string) {
  const m = ROOM_PATTERN.exec(room);
  if (!m) return false;
  const [, kind, id] = m as unknown as [string, string, string];
  if (kind === 'restaurant' || kind === 'kitchen') {
    if (!data.auth) return false;
    const acc = await deps.access.get(data.auth.userId);
    // Kitchen screens see tickets, not the restaurant room (delivery and order details, F19).
    if (!acc || (kind === 'restaurant' && acc.isDevice)) return false;
    const r = acc.restaurants.find((x) => x.id === id);
    return !!r && r.roles.some((role) => roleHasPermission(role, 'order.read'));
  }
  const [checkout] = await deps.db
    .select({ customerId: checkouts.customerId, phone: checkouts.contactPhone })
    .from(checkouts)
    .where(eq(checkouts.id, id))
    .limit(1);
  if (!checkout) return false;
  if (data.auth && checkout.customerId === data.auth.userId) return true;
  return !!data.guest && checkout.customerId === null && checkout.phone === data.guest.phone;
}

export function attachRealtime(server: HttpServer, deps: RealtimeDeps): Server {
  const io = new Server(server, {
    path: RT_PATH,
    serveClient: false,
    cors: { origin: deps.origins, credentials: true },
    // Cookies authenticate the socket, so a cross-site page must not open one (CSWSH).
    allowRequest: (req: IncomingMessage, done) => {
      done(null, originAllowed(req.headers.origin, req.headers.host, deps.origins));
    },
  });
  if (deps.redis) {
    io.adapter(
      createAdapter(deps.redis.duplicate(WAIT_FOR_REDIS), deps.redis.duplicate(WAIT_FOR_REDIS)),
    );
  }

  const nsp = io.of(RT_NAMESPACE);
  nsp.use(async (socket, next) => {
    try {
      const cookies = parseCookies(socket.handshake.headers.cookie);
      const bearer =
        typeof socket.handshake.auth?.token === 'string' ? socket.handshake.auth.token : undefined;
      const accessToken = bearer ?? cookies[COOKIES.access];
      const auth = accessToken ? await deps.tokens.verifyAccess(accessToken) : null;
      if ((bearer && !auth) || (auth?.managed && !(await activeSession(deps.db, auth))))
        return next(new Error('UNAUTHORIZED'));
      const guestToken =
        typeof socket.handshake.auth?.guestToken === 'string'
          ? socket.handshake.auth.guestToken
          : cookies[COOKIES.guest];
      const guest = guestToken ? await deps.tokens.verifyGuest(guestToken) : null;
      if (!auth && !guest) return next(new Error('UNAUTHORIZED'));
      (socket.data as SocketData) = { auth, guest };
      next();
    } catch (err) {
      next(err instanceof Error ? err : new Error('UNAUTHORIZED'));
    }
  });

  nsp.on('connection', (socket: Socket) => {
    const data = socket.data as SocketData;
    if (data.auth) void socket.join(ROOMS.user(data.auth.userId));
    type Ack = (r: { ok: boolean; error?: string }) => void;

    socket.on('join', async (payload: { room?: unknown } | undefined, ack?: Ack) => {
      const room = typeof payload?.room === 'string' ? payload.room : '';
      try {
        if (await canJoin(deps, data, room)) {
          await socket.join(room);
          ack?.({ ok: true });
        } else {
          ack?.({ ok: false, error: 'FORBIDDEN' });
        }
      } catch (err) {
        logger.warn({ err }, 'Socket join failed');
        ack?.({ ok: false, error: 'UNAVAILABLE' });
      }
    });
    socket.on('leave', async (payload: { room?: unknown } | undefined, ack?: Ack) => {
      // The personal room stays: it is how a deactivated user's sockets are closed.
      if (typeof payload?.room === 'string' && ROOM_PATTERN.test(payload.room)) {
        await socket.leave(payload.room);
      }
      ack?.({ ok: true });
    });

    // Staff removed or demoted (F03): leave restaurant rooms within a minute.
    const timer = setInterval(() => {
      if (data.auth?.managed && !socket.handshake.auth?.token)
        void activeSession(deps.db, data.auth)
          .then((active) => {
            if (!active) socket.disconnect(true);
          })
          .catch(() => socket.disconnect(true));
      const token: unknown = socket.handshake.auth?.token;
      if (typeof token === 'string' && data.auth) {
        void deps.tokens
          .verifyAccess(token)
          .then(async (claims) => {
            if (!claims || (claims.managed && !(await activeSession(deps.db, claims))))
              socket.disconnect(true);
          })
          .catch(() => socket.disconnect(true));
      }
      const guest: unknown = socket.handshake.auth?.guestToken;
      if (typeof guest === 'string')
        void deps.tokens.verifyGuest(guest).then((c) => {
          if (!c) socket.disconnect(true);
        });
      for (const room of socket.rooms) {
        if (!STAFF_ROOM.test(room)) continue;
        canJoin(deps, data, room)
          .then(async (ok) => {
            if (!ok) {
              await socket.leave(room);
              socket.emit('room.revoked', { room });
            }
          })
          .catch((err: unknown) => logger.warn({ err }, 'Socket room re-check failed'));
      }
    }, ROOM_RECHECK_MS);
    timer.unref();
    socket.on('disconnect', () => clearInterval(timer));
  });

  return io;
}
