import type { Media, MediaVariant, MediaVariants } from '../models/media.js';

export type PublicUrl = (key: string) => string;

const variantView = (v: MediaVariant, url: PublicUrl) => ({
  width: v.width,
  height: v.height,
  webp: url(v.webp.key),
  avif: url(v.avif.key),
  ...(v.jpeg ? { jpeg: url(v.jpeg.key) } : {}),
});

/** `{ thumb, card, full }` with CDN URLs; null until processed. */
export function imageView(variants: MediaVariants | null | undefined, url: PublicUrl) {
  if (!variants) return null;
  return Object.fromEntries(
    Object.entries(variants).map(([name, v]) => [name, variantView(v, url)]),
  );
}

export const imageOf = (m: Media | null | undefined, url: PublicUrl) =>
  m && m.status === 'ready' ? imageView(m.variants, url) : null;

export function mediaView(m: Media, url: PublicUrl) {
  return {
    id: m.id,
    purpose: m.purpose,
    status: m.status,
    failureReason: m.failureReason,
    width: m.width,
    height: m.height,
    variants: m.status === 'ready' ? imageView(m.variants, url) : null,
    attached: m.attachedToId !== null,
    createdAt: m.createdAt.toISOString(),
  };
}
