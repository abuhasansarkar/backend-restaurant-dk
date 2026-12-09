import type { Request, RequestHandler, Response } from 'express';
import type { AuthConfig } from '../config/app-config.js';
import { merchantTenant, restaurantTenant } from '../middlewares/tenant.js';
import type { AccessService } from '../services/access.service.js';
import { auditContextFromRequest } from '../services/audit.service.js';
import type { RequestMeta, SessionResult } from '../services/auth.service.js';
import type { MembershipService } from '../services/membership.service.js';
import type { StaffService } from '../services/staff.service.js';
import { setSessionCookies } from '../utils/cookies.js';
import type { User } from '../models/users.js';
import type {
  AcceptInviteBody,
  CreateDeviceBody,
  InviteBody,
  PairDeviceBody,
  RolesBody,
} from '../validators/staff.validators.js';
import { membershipSummary } from '../views/merchant.view.js';
import { sessionView } from '../views/session.view.js';

const meta = (req: Request): RequestMeta => ({
  requestId: req.requestId,
  ...(req.ip ? { ip: req.ip } : {}),
  ...(req.get('user-agent') ? { userAgent: req.get('user-agent') } : {}),
});

export function createStaffController({
  staff,
  memberships,
  access,
  config,
}: {
  staff: StaffService;
  memberships: MembershipService;
  access: AccessService;
  config: AuthConfig;
}) {
  const ctx = auditContextFromRequest;
  const actor = (req: Request) => merchantTenant(req).access;
  const param = <K extends string>(req: Request, key: K) =>
    (req.valid.params as Record<K, string>)[key];

  async function respond(res: Response, user: User, session: SessionResult | null) {
    if (session) setSessionCookies(res, config, session);
    res.json(
      sessionView(user, {
        mfa: false,
        memberships: membershipSummary(await access.get(user.id)),
      }),
    );
  }

  const list: RequestHandler = async (req, res) => {
    res.json(await staff.listRestaurantStaff(restaurantTenant(req)));
  };

  const invite: RequestHandler = async (req, res) => {
    res.status(201).json(await staff.invite(actor(req), req.valid.body as InviteBody, ctx(req)));
  };

  const resendInvite: RequestHandler = async (req, res) => {
    res.json(await staff.resend(actor(req), param(req, 'inviteId'), ctx(req)));
  };

  const revokeInvite: RequestHandler = async (req, res) => {
    await staff.revokeInvite(actor(req), param(req, 'inviteId'), ctx(req));
    res.status(204).end();
  };

  const setRoles: RequestHandler = async (req, res) => {
    await memberships.setRoles(
      actor(req),
      param(req, 'membershipId'),
      (req.valid.body as RolesBody).roles,
      ctx(req),
    );
    res.status(204).end();
  };

  const deactivate: RequestHandler = async (req, res) => {
    await memberships.deactivate(actor(req), param(req, 'membershipId'), ctx(req));
    res.status(204).end();
  };

  const reactivate: RequestHandler = async (req, res) => {
    await memberships.reactivate(actor(req), param(req, 'membershipId'), ctx(req));
    res.status(204).end();
  };

  const createDevice: RequestHandler = async (req, res) => {
    const out = await staff.createDevice(
      restaurantTenant(req),
      (req.valid.body as CreateDeviceBody).name,
      ctx(req),
    );
    res.status(201).json({ ...out, expiresAt: out.expiresAt.toISOString() });
  };

  const newPairingCode: RequestHandler = async (req, res) => {
    const out = await staff.newPairingCode(restaurantTenant(req), param(req, 'deviceId'), ctx(req));
    res.json({ ...out, expiresAt: out.expiresAt.toISOString() });
  };

  const renameDevice: RequestHandler = async (req, res) => {
    res.json(
      await staff.renameDevice(
        restaurantTenant(req),
        param(req, 'deviceId'),
        (req.valid.body as CreateDeviceBody).name,
        ctx(req),
      ),
    );
  };

  const revokeDevice: RequestHandler = async (req, res) => {
    await staff.revokeDevice(restaurantTenant(req), param(req, 'deviceId'), ctx(req));
    res.status(204).end();
  };

  /** Public. New accounts are signed in; existing ones must already be signed in. */
  const acceptInvite: RequestHandler = async (req, res) => {
    const { user, session } = await staff.acceptInvite(
      req.valid.body as AcceptInviteBody,
      req.auth?.userId,
      meta(req),
    );
    await respond(res, user, session);
  };

  const pairDevice: RequestHandler = async (req, res) => {
    const session = await staff.pairDevice((req.valid.body as PairDeviceBody).code, meta(req));
    await respond(res, session.user, session);
  };

  return {
    list,
    invite,
    resendInvite,
    revokeInvite,
    setRoles,
    deactivate,
    reactivate,
    createDevice,
    newPairingCode,
    renameDevice,
    revokeDevice,
    acceptInvite,
    pairDevice,
  };
}
