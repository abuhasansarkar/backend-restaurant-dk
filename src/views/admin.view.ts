import type { PlatformImageSlot } from '../config/media.js';
import type { ComplaintPhoto } from '../services/complaint.service.js';
import type { Complaint, ServiceArea, SupportSession } from '../models/admin.js';
import type { Media } from '../models/media.js';
import type { BannerWithImage } from '../services/admin-catalog.service.js';
import { imageOf, type PublicUrl } from './media.view.js';
import type { DeliveryAssignment, PaymentTransaction, Refund } from '../models/delivery.js';
import type { Merchant, Restaurant } from '../models/merchants.js';
import type { OrderWithParts } from '../services/order-read.js';
import { merchantOrderView, transactionView } from './order.view.js';

const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;

export const merchantAdminView = (m: Merchant & { restaurants?: number }) => ({
  id: m.id,
  legalName: m.legalName,
  cvr: m.cvr,
  cvrVerified: m.cvrVerified,
  status: m.status,
  address: { street: m.addressStreet, postcode: m.addressPostcode, city: m.addressCity },
  createdAt: m.createdAt.toISOString(),
  ...(m.restaurants !== undefined ? { restaurants: m.restaurants } : {}),
});

export const restaurantAdminView = (r: Restaurant) => ({
  id: r.id,
  merchantId: r.merchantId,
  name: r.name,
  slug: r.slug,
  status: r.status,
  phone: r.phone,
  address: { street: r.addressStreet, postcode: r.addressPostcode, city: r.addressCity },
  location: r.location,
  deliveryEnabled: r.deliveryEnabled,
  pickupEnabled: r.pickupEnabled,
  currentPrepMinutes: r.currentPrepMinutes,
  pausedUntil: iso(r.pausedUntil),
  pauseReason: r.pauseReason,
  createdAt: r.createdAt.toISOString(),
});

export const assignmentAdminView = (a: DeliveryAssignment) => ({
  id: a.id,
  driverUserId: a.driverUserId,
  status: a.status,
  assignedAt: iso(a.assignedAt),
  acceptedAt: iso(a.acceptedAt),
  pickedUpAt: iso(a.pickedUpAt),
  outForDeliveryAt: iso(a.outForDeliveryAt),
  deliveredAt: iso(a.deliveredAt),
  failedAt: iso(a.failedAt),
  failReason: a.failReason,
  unassignedAt: iso(a.unassignedAt),
});

/** An order inside the admin checkout view: the staff view plus every assignment and money row. */
export const checkoutOrderAdminView = (
  o: OrderWithParts & {
    assignments: DeliveryAssignment[];
    refunds: Refund[];
    transactions: PaymentTransaction[];
  },
) => ({
  ...merchantOrderView({ ...o, delivery: null }, { unmasked: true }),
  restaurantId: o.order.restaurantId,
  assignments: o.assignments.map(assignmentAdminView),
  transactions: o.transactions.map(transactionView),
  refunds: o.refunds.map((r) => ({
    id: r.id,
    amountOre: r.amountOre,
    reason: r.reason,
    recordedBy: r.recordedBy,
    createdAt: r.createdAt.toISOString(),
  })),
});

export const complaintView = (c: Complaint, photos: ComplaintPhoto[] = []) => ({
  id: c.id,
  category: c.category,
  status: c.status,
  source: c.source,
  subject: c.subject,
  restaurantOrderId: c.restaurantOrderId,
  checkoutId: c.checkoutId,
  customerUserId: c.customerUserId,
  restaurantId: c.restaurantId,
  assignedTo: c.assignedTo,
  messages: c.messages,
  /** F32: open one with GET /admin/complaints/{id}/photos/{photoId}. */
  photos: photos.map((p) => ({ id: p.id, ready: p.status === 'ready' })),
  resolution: c.resolution,
  resolvedAt: iso(c.resolvedAt),
  createdBy: c.createdBy,
  version: c.version,
  createdAt: c.createdAt.toISOString(),
  updatedAt: c.updatedAt.toISOString(),
});

const uploadedUrl = (image: ReturnType<typeof imageOf>) =>
  (image as { full?: { webp: string } } | null)?.full?.webp ?? null;

export const bannerView = ({ image: media, ...b }: BannerWithImage, url: PublicUrl) => {
  const image = imageOf(media, url);
  return {
    id: b.id,
    titleDa: b.titleDa,
    titleEn: b.titleEn,
    /** Variants of the uploaded image; null for an external one. */
    image,
    /** One URL that always works, uploaded or external. */
    imageUrl: uploadedUrl(image) ?? b.imageUrl ?? '',
    linkUrl: b.linkUrl,
    startsAt: b.startsAt.toISOString(),
    endsAt: iso(b.endsAt),
    cities: b.cities,
    active: b.active,
    sort: b.sort,
  };
};

/** What the app shows (title per language, no admin fields). */
export const publicBannerView = (b: BannerWithImage, url: PublicUrl) => {
  const { id, titleDa: title, titleEn, image, imageUrl, linkUrl } = bannerView(b, url);
  return { id, title, titleEn, image, imageUrl, linkUrl };
};

export const platformImagesView = (
  images: { slot: PlatformImageSlot; image: Media | null }[],
  url: PublicUrl,
) => ({ items: images.map((i) => ({ slot: i.slot, image: imageOf(i.image, url) })) });

export const serviceAreaView = (a: ServiceArea) => ({
  id: a.id,
  name: a.name,
  postcodes: a.postcodes,
  active: a.active,
  updatedAt: a.updatedAt.toISOString(),
});

export const supportSessionView = (
  s: SupportSession,
  extra: { restaurantName?: string; adminEmail?: string | null } = {},
  now = new Date(),
) => ({
  id: s.id,
  adminUserId: s.adminUserId,
  restaurantId: s.restaurantId,
  merchantId: s.merchantId,
  reason: s.reason,
  startedAt: s.startedAt.toISOString(),
  expiresAt: s.expiresAt.toISOString(),
  endedAt: iso(s.endedAt),
  active: s.endedAt === null && s.expiresAt > now,
  ...(extra.restaurantName !== undefined ? { restaurantName: extra.restaurantName } : {}),
  ...(extra.adminEmail !== undefined ? { adminEmail: extra.adminEmail } : {}),
  /** Send this header on merchant routes of the restaurant while the session runs. */
  header: { name: 'X-Support-Session', value: s.id },
});
