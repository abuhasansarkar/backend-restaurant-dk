import type { RequestHandler } from 'express';
import type { MerchantPermission } from '../config/permissions.js';
import type { MediaPurpose } from '../config/media.js';
import type { ObjectStorage } from '../integrations/storage/object-storage.js';
import { hasPermission, restaurantTenant } from '../middlewares/tenant.js';
import type { MediaService } from '../services/media.service.js';
import { AppError } from '../utils/errors.js';
import type { PresignBody } from '../validators/media.validators.js';
import { mediaView } from '../views/media.view.js';

/** Uploading an image for a purpose needs the permission to change what it is for. */
const PURPOSE_PERMISSION: Record<MediaPurpose, MerchantPermission> = {
  logo: 'restaurant.write',
  cover: 'restaurant.write',
  menu_item: 'menu.write',
};

export function createMediaController({
  media,
  storage,
}: {
  media: MediaService;
  storage: ObjectStorage;
}) {
  const url = (key: string) => storage.publicUrl(key);

  const presign: RequestHandler = async (req, res) => {
    const tenant = restaurantTenant(req);
    const body = req.valid.body as PresignBody;
    const permission = PURPOSE_PERMISSION[body.purpose];
    if (!hasPermission(tenant, permission)) {
      throw new AppError('FORBIDDEN', 403, 'Your role does not allow this action', { permission });
    }
    const result = await media.presign(tenant, req.auth!.userId, body);
    res.status(201).json({
      media: mediaView(result.media, url),
      upload: { ...result.upload, expiresAt: result.upload.expiresAt.toISOString() },
    });
  };

  const complete: RequestHandler = async (req, res) => {
    const { mediaId } = req.valid.params as { mediaId: string };
    const row = await media.complete(restaurantTenant(req), mediaId);
    res.status(row.status === 'processing' ? 202 : 200).json(mediaView(row, url));
  };

  const get: RequestHandler = async (req, res) => {
    const { mediaId } = req.valid.params as { mediaId: string };
    res.json(mediaView(await media.get(restaurantTenant(req), mediaId), url));
  };

  return { presign, complete, get };
}
