import { v7 as uuidv7 } from 'uuid';
import type { Db } from '../../src/config/db.js';
import { originalKey, variantFolder, variantKey } from '../../src/config/media.js';
import { media, type MediaVariants } from '../../src/models/media.js';
import { mediaFolder } from '../../src/services/media.service.js';

const fakeVariants = (folder: string): MediaVariants =>
  Object.fromEntries(
    (['thumb', 'card', 'full'] as const).map((name) => [
      name,
      {
        width: 100,
        height: 100,
        webp: { key: variantKey(folder, name, 'webp'), bytes: 1 },
        avif: { key: variantKey(folder, name, 'avif'), bytes: 1 },
      },
    ]),
  );

/** A processed logo attached to the restaurant (satisfies the NO_LOGO go-live check). */
export async function insertReadyLogo(db: Db, restaurantId: string) {
  const id = uuidv7();
  const key = originalKey(await mediaFolder(db, restaurantId), 'logo', id);
  await db.insert(media).values({
    id,
    restaurantId,
    purpose: 'logo',
    status: 'ready',
    contentType: 'image/png',
    declaredBytes: 1,
    originalKey: key,
    variants: fakeVariants(variantFolder(key, 'logo')),
    width: 100,
    height: 100,
    processedAt: new Date(),
    attachedToType: 'restaurant_logo',
    attachedToId: restaurantId,
    attachedAt: new Date(),
  });
  return id;
}
