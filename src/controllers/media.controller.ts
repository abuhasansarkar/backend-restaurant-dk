import type { Request, RequestHandler, Response } from 'express';
import type { MerchantPermission } from '../config/permissions.js';
import type { RestaurantMediaPurpose } from '../config/media.js';
import type { ObjectStorage } from '../integrations/storage/object-storage.js';
import { hasPermission, restaurantTenant } from '../middlewares/tenant.js';
import type { MediaOwner, MediaService } from '../services/media.service.js';
import { AppError } from '../utils/errors.js';
import type { PlatformPresignBody, PresignBody } from '../validators/media.validators.js';
import { mediaView } from '../views/media.view.js';

/** Uploading an image for a purpose needs the permission to change what it is for. */
const PURPOSE_PERMISSION: Record<RestaurantMediaPurpose, MerchantPermission> = {
  logo: 'restaurant.write',
  cover: 'restaurant.write',
  menu_item: 'menu.write',
  combo: 'menu.write',
};

export function createMediaController({
  media,
  storage,
}: {
  media: MediaService;
  storage: ObjectStorage;
}) {
  const url = (key: string) => storage.publicUrl(key);

  /** The platform's own uploads (super admins; the route checks the permission). */
  const platform: MediaOwner = { restaurantId: null };

  const presign: RequestHandler = async (req, res) => {
    const tenant = restaurantTenant(req);
    const body = req.valid.body as PresignBody;
    const permission = PURPOSE_PERMISSION[body.purpose];
    if (!hasPermission(tenant, permission)) {
      throw new AppError('FORBIDDEN', 403, 'Your role does not allow this action', { permission });
    }
    await sendSlot(req, res, tenant, body);
  };

  async function sendSlot(
    req: Request,
    res: Response,
    owner: MediaOwner,
    body: PresignBody | PlatformPresignBody,
  ) {
    const result = await media.presign(owner, req.auth!.userId, body);
    res.status(201).json({
      media: mediaView(result.media, url),
      upload: { ...result.upload, expiresAt: result.upload.expiresAt.toISOString() },
    });
  }

  const completeFor =
    (owner: (req: Request) => MediaOwner): RequestHandler =>
    async (req, res) => {
      const { mediaId } = req.valid.params as { mediaId: string };
      const row = await media.complete(owner(req), mediaId);
      res.status(row.status === 'processing' ? 202 : 200).json(mediaView(row, url));
    };

  const getFor =
    (owner: (req: Request) => MediaOwner): RequestHandler =>
    async (req, res) => {
      const { mediaId } = req.valid.params as { mediaId: string };
      res.json(mediaView(await media.get(owner(req), mediaId), url));
    };

  return {
    presign,
    complete: completeFor(restaurantTenant),
    get: getFor(restaurantTenant),
    platformPresign: (async (req, res) =>
      sendSlot(req, res, platform, req.valid.body as PlatformPresignBody)) as RequestHandler,
    platformComplete: completeFor(() => platform),
    platformGet: getFor(() => platform),
  };
}

export type MediaController = ReturnType<typeof createMediaController>;
