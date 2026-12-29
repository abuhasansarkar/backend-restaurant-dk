/** F07 upload and image settings. */

/** Images a restaurant uploads for itself (owner or manager). */
export const RESTAURANT_MEDIA_PURPOSES = ['logo', 'cover', 'menu_item', 'combo'] as const;
export type RestaurantMediaPurpose = (typeof RESTAURANT_MEDIA_PURPOSES)[number];
/** Images of the marketplace itself: they belong to no restaurant, only super admins upload them. */
export const PLATFORM_MEDIA_PURPOSES = ['banner', 'cuisine', 'platform'] as const;
export type PlatformMediaPurpose = (typeof PLATFORM_MEDIA_PURPOSES)[number];
/** F32: photos with a customer's problem report. Private: only support sees them, through the API. */
export const COMPLAINT_MEDIA_PURPOSE = 'complaint' as const;
export const MEDIA_PURPOSES = [
  ...RESTAURANT_MEDIA_PURPOSES,
  ...PLATFORM_MEDIA_PURPOSES,
  COMPLAINT_MEDIA_PURPOSE,
] as const;
/** Purposes of images that belong to no restaurant. */
export const OWNERLESS_MEDIA_PURPOSES = [
  ...PLATFORM_MEDIA_PURPOSES,
  COMPLAINT_MEDIA_PURPOSE,
] as const;
export type MediaPurpose = (typeof MEDIA_PURPOSES)[number];

/**
 * The fixed places in the web and mobile apps whose image super admins choose. The id is what the
 * image is attached to (`platform_slot`): constant, so it never changes. Without an image the
 * apps show their built-in look.
 */
export const PLATFORM_IMAGE_SLOTS = {
  /** Web: behind the address search on the home page. */
  home_hero: '00000000-0000-7000-8000-000000000001',
  /** Web and mobile: cover of a restaurant that has none of its own. */
  restaurant_cover: '00000000-0000-7000-8000-000000000002',
  /** Mobile: the three welcome screens. */
  app_welcome_1: '00000000-0000-7000-8000-000000000003',
  app_welcome_2: '00000000-0000-7000-8000-000000000004',
  app_welcome_3: '00000000-0000-7000-8000-000000000005',
  /** Mobile: login and sign-up. */
  app_login: '00000000-0000-7000-8000-000000000006',
  app_signup: '00000000-0000-7000-8000-000000000007',
} as const;
export type PlatformImageSlot = keyof typeof PLATFORM_IMAGE_SLOTS;
export const PLATFORM_IMAGE_SLOT_NAMES = Object.keys(PLATFORM_IMAGE_SLOTS) as [
  PlatformImageSlot,
  ...PlatformImageSlot[],
];

/** Accepted upload types; HEIC/HEIF is converted (if the sharp build can decode it). */
export const UPLOAD_CONTENT_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
] as const;
export type UploadContentType = (typeof UPLOAD_CONTENT_TYPES)[number];

export const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
export const PRESIGN_EXPIRES_SECONDS = 10 * 60;
/** Decompression-bomb guard: larger images are rejected before decoding. */
export const MAX_INPUT_PIXELS = 50_000_000;
export const MIN_IMAGE_SIDE = 64;
export const PROCESSING_TIMEOUT_MS = 60_000;

/** Longest side in pixels. `full` also gets a JPEG fallback. */
export const IMAGE_VARIANTS = { thumb: 160, card: 480, full: 1200 } as const;
export type ImageVariantName = keyof typeof IMAGE_VARIANTS;
/** Banners and app images can fill the screen, so their `full` is larger. */
export const imageVariantsFor = (purpose: MediaPurpose): Record<ImageVariantName, number> =>
  purpose === 'banner' || purpose === 'platform'
    ? { ...IMAGE_VARIANTS, full: 1920 }
    : IMAGE_VARIANTS;

/** Unattached uploads are deleted after this; originals of processed images after ORIGINAL_RETENTION. */
export const ORPHAN_AFTER_MS = 24 * 3600 * 1000;
export const ORIGINAL_RETENTION_MS = 7 * 24 * 3600 * 1000;

/** Everything under this may be read by everyone. */
export const PUBLIC_PREFIX = 'public/';

/** Variants never change (new upload = new key), so the CDN may cache them forever. */
export const VARIANT_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/**
 * How the storage is organised. Every restaurant has one folder with its own name, the platform
 * has `platform/`:
 *
 *   public/restaurants/demo-pizzeria-33818bd1/{logo,cover,menu,combos}/<image>/card.webp
 *   public/platform/{banners,cuisines,app}/<image>/full.webp
 *   originals/…  the file as uploaded, deleted after a week
 *   private/…    complaint photos, never public
 *
 * Only keys under `public/` may be read by everyone (see `S3ObjectStorage`).
 */
const PURPOSE_FOLDER: Record<MediaPurpose, string> = {
  logo: 'logo',
  cover: 'cover',
  menu_item: 'menu',
  combo: 'combos',
  complaint: 'complaints',
  banner: 'banners',
  cuisine: 'cuisines',
  platform: 'app',
};
/** The name keeps the storage readable; the end of the id keeps two restaurants apart for good. */
export const restaurantFolder = (slug: string, restaurantId: string) =>
  `${slug}-${restaurantId.slice(-8)}`;
/** `folder`: the restaurant's (`mediaFolder`), or null for an image of the platform. */
export const originalKey = (folder: string | null, purpose: MediaPurpose, mediaId: string) =>
  `originals/${folder === null ? 'platform' : `restaurants/${folder}`}/${PURPOSE_FOLDER[purpose]}/${mediaId}`;
/** F32: the order in the key ties an upload to the order it is a complaint about. */
export const complaintKeyEnd = (orderId: string, mediaId: string) =>
  `/complaints/${orderId}/${mediaId}`;
export const complaintOriginalKey = (folder: string, orderId: string, mediaId: string) =>
  `originals/restaurants/${folder}${complaintKeyEnd(orderId, mediaId)}`;
/** Where the processed sizes go: next to the original, but public (complaint photos: private). */
export const variantFolder = (original: string, purpose: MediaPurpose) =>
  original.replace(
    /^originals\//,
    purpose === COMPLAINT_MEDIA_PURPOSE ? 'private/' : PUBLIC_PREFIX,
  );
export const variantKey = (folder: string, variant: string, ext: string) =>
  `${folder}/${variant}.${ext}`;
export const COMPLAINT_PHOTOS_MAX = 3;
export const PRIVATE_VARIANT_CACHE_CONTROL = 'private, no-store';
