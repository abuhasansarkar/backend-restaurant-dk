import { v7 as uuidv7 } from 'uuid';
import type { Db } from '../../src/config/db.js';
import { originalKey, variantKey } from '../../src/config/media.js';
import { media, type MediaVariants } from '../../src/models/media.js';

const fakeVariants = (id: string): MediaVariants =>
  Object.fromEntries(
    (['thumb', 'card', 'full'] as const).map((name) => [
      name,
      {
        width: 100,
        height: 100,
        webp: { key: variantKey(id, name, 'webp'), bytes: 1 },
        avif: { key: variantKey(id, name, 'avif'), bytes: 1 },
      },
    ]),
  );

/** A processed logo attached to the restaurant (satisfies the NO_LOGO go-live check). */
export async function insertReadyLogo(db: Db, restaurantId: string) {
  const id = uuidv7();
  await db.insert(media).values({
    id,
    restaurantId,
    purpose: 'logo',
    status: 'ready',
    contentType: 'image/png',
    declaredBytes: 1,
    originalKey: originalKey(restaurantId, id),
    variants: fakeVariants(id),
    width: 100,
    height: 100,
    processedAt: new Date(),
    attachedToType: 'restaurant_logo',
    attachedToId: restaurantId,
    attachedAt: new Date(),
  });
  return id;
}
