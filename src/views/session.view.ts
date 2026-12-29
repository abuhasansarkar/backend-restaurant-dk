import type { AdminRole, User } from '../models/users.js';
import type { MembershipSummary } from './merchant.view.js';

/** What the frontend learns about the signed-in user. Never includes hashes or internal fields. */
export function sessionView(
  user: User,
  opts: { adminRole?: AdminRole; mfa: boolean; memberships?: MembershipSummary },
) {
  return {
    user: {
      id: user.id,
      email: user.email,
      emailVerified: user.emailVerifiedAt !== null,
      phone: user.phoneE164,
      phoneVerified: user.phoneVerifiedAt !== null,
      firstName: user.firstName,
      lastName: user.lastName,
      locale: user.locale,
      /** device = a shared kitchen screen login (F15). */
      kind: user.kind,
    },
    admin: opts.adminRole ? { role: opts.adminRole, mfa: opts.mfa } : null,
    memberships: opts.memberships ?? [],
  };
}

export type SessionView = ReturnType<typeof sessionView>;
