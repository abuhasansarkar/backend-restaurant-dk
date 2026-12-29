import type { Request, RequestHandler, Response } from 'express';
import type { SettingKey } from '../config/settings.js';
import type { Db } from '../config/db.js';
import type { PlatformImageSlot } from '../config/media.js';
import type { ImageVariantName } from '../config/media.js';
import type { Complaint } from '../models/admin.js';
import type { Media } from '../models/media.js';
import { imageOf, type PublicUrl } from '../views/media.view.js';
import type { AdminRole } from '../models/users.js';
import {
  activeBanners,
  platformImages,
  serviceAreaFor,
  type AdminCatalogService,
} from '../services/admin-catalog.service.js';
import type { AdminOpsService } from '../services/admin-ops.service.js';
import { adminInviteView, type AdminUsersService } from '../services/admin-users.service.js';
import { auditContextFromRequest } from '../services/audit.service.js';
import type { ComplaintService } from '../services/complaint.service.js';
import type { SettingsAdminService } from '../services/settings.service.js';
import type { SupportSessionService } from '../services/support-session.service.js';
import type { z } from 'zod';
import type * as av from '../validators/admin.validators.js';
import {
  bannerView,
  checkoutOrderAdminView,
  complaintView,
  merchantAdminView,
  platformImagesView,
  publicBannerView,
  restaurantAdminView,
  serviceAreaView,
  supportSessionView,
} from '../views/admin.view.js';

type Q<T extends z.ZodType> = z.infer<T>;

/** /api/v1/admin back-office handlers (F21). Every response is private and never cached. */
export function createAdminOpsController(deps: {
  db: Db;
  ops: AdminOpsService;
  complaints: ComplaintService;
  catalog: AdminCatalogService;
  settings: SettingsAdminService;
  adminUsers: AdminUsersService;
  support: SupportSessionService;
  publicUrl: PublicUrl;
}) {
  const { ops, complaints, catalog, settings, adminUsers, support, publicUrl } = deps;
  const cuisineView = <T extends { image: Media | null }>(c: T) => ({
    ...c,
    image: imageOf(c.image, publicUrl),
  });
  const params = <T>(req: Request) => req.valid.params as T;
  const query = <T>(req: Request) => req.valid.query as T;
  const body = <T>(req: Request) => req.valid.body as T;
  const id = (req: Request) => params<{ id: string }>(req).id;
  const ctx = auditContextFromRequest;
  const send = (res: Response, value: unknown, status = 200) => {
    res.set('Cache-Control', 'private, no-store');
    res.status(status).json(value);
  };
  const role = (req: Request) => req.auth!.adminRole as AdminRole;
  const h = (fn: (req: Request, res: Response) => Promise<void>): RequestHandler => fn;
  const withPhotos = async (c: Complaint) => complaintView(c, await complaints.photosOf([c.id]));

  return {
    metrics: h(async (_req, res) => send(res, await ops.metrics())),
    search: h(async (req, res) =>
      send(res, await ops.search(query<Q<typeof av.searchQuery>>(req).q, role(req))),
    ),

    // merchants and restaurants
    merchants: h(async (req, res) => {
      const items = await ops.merchants(query<Q<typeof av.merchantListQuery>>(req));
      send(res, { items: items.map(merchantAdminView) });
    }),
    merchant: h(async (req, res) => {
      const m = await ops.merchant(id(req));
      send(res, {
        ...merchantAdminView(m.merchant),
        restaurants: m.restaurants.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
        members: m.members,
        posDevices: m.posDevices.map((d) => ({
          id: d.id,
          restaurantId: d.restaurantId,
          provider: d.provider,
          serialNo: d.serialNo,
          terminalId: d.terminalId,
          status: d.status,
          matchResult: d.matchResult,
          statusReason: d.statusReason,
          verifiedAt: d.verifiedAt?.toISOString() ?? null,
        })),
      });
    }),
    restaurants: h(async (req, res) =>
      send(res, { items: await ops.restaurants(query<Q<typeof av.restaurantListQuery>>(req)) }),
    ),
    restaurant: h(async (req, res) => {
      const r = await ops.restaurant(id(req));
      send(res, { ...r, restaurant: restaurantAdminView(r.restaurant) });
    }),

    // checkouts
    checkouts: h(async (req, res) =>
      send(res, { items: await ops.checkouts(query<Q<typeof av.checkoutsQuery>>(req)) }),
    ),
    checkout: h(async (req, res) => {
      const c = await ops.checkout(id(req));
      send(res, {
        id: c.checkout.id,
        createdAt: c.checkout.createdAt.toISOString(),
        totalOre: c.checkout.totalOre,
        contact: c.checkout.contact,
        locale: c.checkout.locale,
        customer: c.customer,
        orders: c.orders.map(checkoutOrderAdminView),
        timeline: c.timeline,
      });
    }),

    // customers
    customers: h(async (req, res) =>
      send(res, { items: await ops.customers(query<Q<typeof av.pagedSearchQuery>>(req)) }),
    ),
    customer: h(async (req, res) => send(res, await ops.customer(id(req)))),
    block: h(async (req, res) => {
      await ops.block(id(req), body<Q<typeof av.blockBody>>(req), ctx(req));
      send(res, await ops.customer(id(req)));
    }),
    unblock: h(async (req, res) => {
      await ops.unblock(id(req), body<Q<typeof av.adminReasonBody>>(req), ctx(req));
      send(res, await ops.customer(id(req)));
    }),

    // complaints
    complaints: h(async (req, res) => {
      const q = query<Q<typeof av.complaintListQuery>>(req);
      const items = await complaints.list({
        ...q,
        assignedTo: q.assignedTo === 'me' ? req.auth!.userId : q.assignedTo,
      });
      const photos = await complaints.photosOf(items.map((c) => c.id));
      send(res, {
        items: items.map((c) =>
          complaintView(
            c,
            photos.filter((p) => p.complaintId === c.id),
          ),
        ),
      });
    }),
    complaint: h(async (req, res) => send(res, await withPhotos(await complaints.get(id(req))))),
    complaintPhoto: h(async (req, res) => {
      const { photoId } = params<{ photoId: string }>(req);
      const { size } = query<{ size: ImageVariantName }>(req);
      const image = await complaints.photoFile(id(req), photoId, size);
      res.set('Cache-Control', 'private, no-store');
      res.type('image/webp').send(image);
    }),
    createComplaint: h(async (req, res) =>
      send(
        res,
        await withPhotos(await complaints.create(body<av.CreateComplaintBody>(req), ctx(req))),
        201,
      ),
    ),
    updateComplaint: h(async (req, res) =>
      send(
        res,
        await withPhotos(
          await complaints.update(id(req), body<av.UpdateComplaintBody>(req), ctx(req)),
        ),
      ),
    ),
    addComplaintMessage: h(async (req, res) =>
      send(
        res,
        await withPhotos(
          await complaints.addMessage(
            id(req),
            body<Q<typeof av.complaintMessageBody>>(req),
            ctx(req),
          ),
        ),
        201,
      ),
    ),

    // catalog
    cuisines: h(async (_req, res) =>
      send(res, { items: (await catalog.cuisines()).map(cuisineView) }),
    ),
    createCuisine: h(async (req, res) =>
      send(
        res,
        cuisineView(
          await catalog.createCuisine(body<Q<typeof av.createCuisineBody>>(req), ctx(req)),
        ),
        201,
      ),
    ),
    updateCuisine: h(async (req, res) =>
      send(
        res,
        cuisineView(
          await catalog.updateCuisine(
            params<{ code: string }>(req).code,
            body<Q<typeof av.updateCuisineBody>>(req),
            ctx(req),
          ),
        ),
      ),
    ),
    deleteCuisine: h(async (req, res) => {
      await catalog.deleteCuisine(params<{ code: string }>(req).code, ctx(req));
      res.status(204).end();
    }),
    banners: h(async (_req, res) =>
      send(res, { items: (await catalog.banners()).map((b) => bannerView(b, publicUrl)) }),
    ),
    createBanner: h(async (req, res) =>
      send(
        res,
        bannerView(
          await catalog.createBanner(body<Q<typeof av.createBannerBody>>(req), ctx(req)),
          publicUrl,
        ),
        201,
      ),
    ),
    updateBanner: h(async (req, res) =>
      send(
        res,
        bannerView(
          await catalog.updateBanner(id(req), body<Q<typeof av.updateBannerBody>>(req), ctx(req)),
          publicUrl,
        ),
      ),
    ),
    deleteBanner: h(async (req, res) => {
      await catalog.deleteBanner(id(req), ctx(req));
      res.status(204).end();
    }),
    serviceAreas: h(async (_req, res) =>
      send(res, { items: (await catalog.serviceAreas()).map(serviceAreaView) }),
    ),
    createArea: h(async (req, res) =>
      send(
        res,
        serviceAreaView(await catalog.createArea(body<Q<typeof av.createAreaBody>>(req), ctx(req))),
        201,
      ),
    ),
    updateArea: h(async (req, res) =>
      send(
        res,
        serviceAreaView(
          await catalog.updateArea(id(req), body<Q<typeof av.updateAreaBody>>(req), ctx(req)),
        ),
      ),
    ),
    deleteArea: h(async (req, res) => {
      await catalog.deleteArea(id(req), ctx(req));
      res.status(204).end();
    }),

    // settings and admins
    settings: h(async (_req, res) => send(res, { items: await settings.list() })),
    saveSetting: h(async (req, res) =>
      send(
        res,
        await settings.save(
          params<{ key: SettingKey }>(req).key,
          body<Q<typeof av.saveSettingBody>>(req),
          ctx(req),
        ),
      ),
    ),
    adminUsers: h(async (_req, res) => send(res, { items: await adminUsers.list() })),
    setAdminRole: h(async (req, res) => {
      await adminUsers.setRole(
        params<{ userId: string }>(req).userId,
        body<Q<typeof av.setRoleBody>>(req),
        ctx(req),
      );
      send(res, { items: await adminUsers.list() });
    }),
    adminInvites: h(async (_req, res) =>
      send(res, { items: (await adminUsers.listInvites()).map(adminInviteView) }),
    ),
    inviteAdmin: h(async (req, res) =>
      send(
        res,
        adminInviteView(await adminUsers.invite(body<Q<typeof av.inviteAdminBody>>(req), ctx(req))),
        201,
      ),
    ),
    resendAdminInvite: h(async (req, res) =>
      send(res, adminInviteView(await adminUsers.resendInvite(id(req), ctx(req)))),
    ),
    revokeAdminInvite: h(async (req, res) => {
      await adminUsers.revokeInvite(id(req), body<Q<typeof av.adminReasonBody>>(req), ctx(req));
      res.status(204).end();
    }),
    /** Public with the link token (SA02). */
    enrolAdminInvite: h(async (req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json(await adminUsers.enrolInvite(body<Q<typeof av.adminInviteTokenBody>>(req).token));
    }),
    acceptAdminInvite: h(async (req, res) => {
      res.set('Cache-Control', 'no-store');
      res
        .status(201)
        .json(await adminUsers.acceptInvite(body<Q<typeof av.acceptAdminInviteBody>>(req)));
    }),
    revokeAdmin: h(async (req, res) => {
      await adminUsers.revoke(
        params<{ userId: string }>(req).userId,
        body<Q<typeof av.adminReasonBody>>(req),
        ctx(req),
      );
      res.status(204).end();
    }),

    // support sessions
    supportSessions: h(async (req, res) => {
      const q = query<Q<typeof av.supportSessionListQuery>>(req);
      const rows = await support.list(req.auth!.userId, {
        ...q,
        all: q.all && role(req) === 'super',
      });
      send(res, {
        items: rows.map((r) =>
          supportSessionView(r.session, {
            restaurantName: r.restaurantName,
            adminEmail: r.adminEmail,
          }),
        ),
      });
    }),
    startSupportSession: h(async (req, res) =>
      send(
        res,
        supportSessionView(
          await support.start(
            req.auth!.userId,
            body<Q<typeof av.startSupportSessionBody>>(req),
            ctx(req),
          ),
        ),
        201,
      ),
    ),
    endSupportSession: h(async (req, res) =>
      send(
        res,
        supportSessionView(
          await support.end(
            { userId: req.auth!.userId, isSuper: role(req) === 'super' },
            id(req),
            ctx(req),
          ),
        ),
      ),
    ),

    platformImages: h(async (_req, res) =>
      send(res, platformImagesView(await catalog.platformImages(), publicUrl)),
    ),
    setPlatformImage: h(async (req, res) => {
      const { slot } = params<{ slot: PlatformImageSlot }>(req);
      const { imageMediaId } = body<Q<typeof av.platformImageBody>>(req);
      const images = await catalog.setPlatformImage(slot, imageMediaId, ctx(req));
      send(res, platformImagesView(images, publicUrl));
    }),

    // public
    publicPlatformImages: h(async (_req, res) => {
      res.set('Cache-Control', 'public, max-age=60');
      res.json(platformImagesView(await platformImages(deps.db), publicUrl));
    }),
    publicBanners: h(async (req, res) => {
      const items = await activeBanners(deps.db, query<Q<typeof av.bannersQuery>>(req).city);
      res.set('Cache-Control', 'public, max-age=60');
      res.json({ items: items.map((b) => publicBannerView(b, publicUrl)) });
    }),
    serviceAreaCheck: h(async (req, res) => {
      const { postcode } = query<Q<typeof av.serviceAreaCheckQuery>>(req);
      res.set('Cache-Control', 'public, max-age=60');
      res.json({ postcode, ...(await serviceAreaFor(deps.db, postcode)) });
    }),
  };
}

export type AdminOpsController = ReturnType<typeof createAdminOpsController>;
