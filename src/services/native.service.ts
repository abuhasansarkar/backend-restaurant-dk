import { expoEnabled } from '../config/mobile-features.js';
import { and, eq, exists, gt, isNull, lt, notExists, or } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../config/db.js';
import { nativeDevices as devices, nativeTickets as tickets } from '../models/mobile.js';
import { refreshTokens as sessions } from '../models/auth.js';
import type { AccessClaims } from './token.service.js';
import { logger } from '../config/logger.js';

export const deviceInput = z.object({
  token: z
    .string()
    .max(256)
    .regex(/^(Expo|Exponent)PushToken\[[\w-]+\]$/),
  locale: z.enum(['da', 'en']),
});
export const exchangeInput = z.object({
  code: z.string().regex(/^[\w-]{43}$/),
  verifier: z.string().regex(/^[\w.~-]{43,128}$/),
});
const current = () =>
  and(isNull(sessions.revokedAt), isNull(sessions.usedAt), gt(sessions.expiresAt, new Date()));
export async function activeSession(db: Db, auth: AccessClaims) {
  const [row] = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.userId, auth.userId), eq(sessions.familyId, auth.sessionId), current()))
    .limit(1);
  return !!row;
}
const valid = (db: Db) =>
  db
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(eq(sessions.userId, devices.userId), eq(sessions.familyId, devices.familyId), current()),
    );
export async function registerDevice(
  db: Db,
  auth: AccessClaims,
  input: z.infer<typeof deviceInput>,
) {
  await db.transaction(async (tx) => {
    await tx
      .delete(devices)
      .where(or(eq(devices.familyId, auth.sessionId), eq(devices.token, input.token)));
    await tx.insert(devices).values({ ...input, userId: auth.userId, familyId: auth.sessionId });
  });
}
export function nativeTargets(db: Db, userId: string) {
  return db
    .select()
    .from(devices)
    .where(and(eq(devices.userId, userId), exists(valid(db))));
}
const result = z.object({
  status: z.enum(['ok', 'error']),
  id: z.string().optional(),
  details: z.object({ error: z.string().optional() }).optional(),
});
async function post(path: string, payload: unknown) {
  const access = process.env.EXPO_ACCESS_TOKEN;
  const response = await fetch('https://exp.host/--/api/v2/push/' + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(access ? { Authorization: 'Bearer ' + access } : {}),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('Expo HTTP ' + response.status);
  return ((await response.json()) as { data: unknown }).data;
}
export async function sendNative(db: Db, userId: string, notificationId: string, url?: string) {
  if (!expoEnabled()) return 0;
  let sent = 0;
  for (const d of await nativeTargets(db, userId)) {
    const [prior] = await db
      .select()
      .from(tickets)
      .where(and(eq(tickets.deviceId, d.id), eq(tickets.notificationId, notificationId)));
    if (prior) {
      sent++;
      continue;
    }
    const safePath = url?.match(/^\/(?:en\/)?(?:orders|delivery\/task)\/[a-f0-9-]{36}$/i)?.[0];
    const ticket = result.parse(
      await post('send', {
        to: d.token,
        title: 'Restaurant DK',
        body: d.locale === 'da' ? 'Ny opdatering i appen' : 'New update in the app',
        data: { notificationId, ...(safePath ? { url: safePath } : {}) },
      }),
    );
    if (ticket.details?.error === 'DeviceNotRegistered') {
      await db.delete(devices).where(eq(devices.id, d.id));
      continue;
    }
    if (ticket.status !== 'ok' || !ticket.id) throw new Error('Expo declined notification');
    await db
      .insert(tickets)
      .values({ deviceId: d.id, notificationId, receipt: ticket.id })
      .onConflictDoNothing();
    sent++;
  }
  return sent;
}
export async function checkReceipts(db: Db) {
  await db.delete(devices).where(notExists(valid(db)));
  await db.delete(tickets).where(lt(tickets.createdAt, new Date(Date.now() - 86400000)));
  if (!expoEnabled()) return;
  const due = await db
    .select()
    .from(tickets)
    .where(lt(tickets.createdAt, new Date(Date.now() - 900000)))
    .orderBy(tickets.createdAt)
    .limit(500);
  if (!due.length) return;
  const receipts = z
    .record(z.string(), result)
    .parse(await post('getReceipts', { ids: due.map((t) => t.receipt) }));
  for (const t of due) {
    const r = receipts[t.receipt];
    if (!r) continue;
    if (r.details?.error === 'DeviceNotRegistered')
      await db.delete(devices).where(eq(devices.id, t.deviceId));
    else if (r.status === 'error') logger.warn({ ticketId: t.id }, 'Expo delivery failed');
    await db.delete(tickets).where(eq(tickets.id, t.id));
  }
}
