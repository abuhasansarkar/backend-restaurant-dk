import type { AuditRow } from '../services/audit.service.js';

/** Full entry for platform admins. */
export function adminAuditView(row: AuditRow) {
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    actor: { userId: row.actorUserId, role: row.actorRole, name: row.actorName },
    action: row.action,
    entity: row.entity,
    entityId: row.entityId,
    merchantId: row.merchantId,
    restaurantId: row.restaurantId,
    before: row.before,
    after: row.after,
    reason: row.reason,
    metadata: row.metadata,
    ip: row.ip,
    userAgent: row.userAgent,
    requestId: row.requestId,
  };
}

/**
 * Merchant view (F04 §8): no IPs, user agents or request ids, and platform staff are shown as
 * "Restaurant DK support" without their identity.
 */
export function merchantActivityView(row: AuditRow) {
  const isAdmin = row.actorRole.startsWith('admin:');
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    actor: isAdmin
      ? { userId: null, role: 'platform_support', name: 'Restaurant DK support' }
      : { userId: row.actorUserId, role: row.actorRole, name: row.actorName },
    action: row.action,
    entity: row.entity,
    entityId: row.entityId,
    restaurantId: row.restaurantId,
    before: row.before,
    after: row.after,
    reason: row.reason,
  };
}
