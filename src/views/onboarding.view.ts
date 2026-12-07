import type { CvrCompany } from '../integrations/cvr/cvr-provider.js';
import type { Merchant, Restaurant } from '../models/merchants.js';
import type { MerchantApplication, PosDevice, PosMatchResult } from '../models/onboarding.js';
import type { User } from '../models/users.js';
import type { GoLiveBlocker } from '../services/restaurant-setup.service.js';

export const cvrCompanyView = (c: CvrCompany) => ({
  cvr: c.cvr,
  name: c.name,
  address: c.address,
  status: c.status,
  companyType: c.companyType ?? null,
});

/** What the merchant sees about a terminal: no match details (those are for our sales team). */
export const posDeviceView = (d: PosDevice) => ({
  id: d.id,
  provider: d.provider,
  serialNo: d.serialNo,
  status: d.status,
  restaurantId: d.restaurantId,
  /** F24: the vendor's terminal id once connected; transactions are imported only then. */
  terminalId: d.terminalId,
  connected: d.terminalId !== null,
  verifiedAt: d.verifiedAt?.toISOString() ?? null,
  createdAt: d.createdAt.toISOString(),
});

export function myApplicationView(
  a: { application: MerchantApplication; merchant: Merchant; devices: PosDevice[] },
  warnings: string[] = [],
) {
  return {
    application: {
      id: a.application.id,
      status: a.application.status,
      submittedAt: a.application.createdAt.toISOString(),
      reviewedAt: a.application.reviewedAt?.toISOString() ?? null,
      /** Shown only for rejections; approval notes are internal. */
      rejectionReason: a.application.status === 'rejected' ? a.application.reason : null,
    },
    merchant: {
      id: a.merchant.id,
      name: a.merchant.legalName,
      cvr: a.merchant.cvr,
      status: a.merchant.status,
      cvrVerified: a.merchant.cvrVerified,
    },
    posDevices: a.devices.map(posDeviceView),
    warnings,
  };
}

const merchantAdminView = (m: Merchant) => ({
  id: m.id,
  legalName: m.legalName,
  cvr: m.cvr,
  status: m.status,
  cvrVerified: m.cvrVerified,
  companyType: m.companyType,
  address: { street: m.addressStreet, postcode: m.addressPostcode, city: m.addressCity },
  companyPhone: m.companyPhone,
  contactEmail: m.contactEmail,
  bankAccountProvided: m.bankAccountEnc !== null,
  posGraceStartedAt: m.posGraceStartedAt?.toISOString() ?? null,
  verifiedAt: m.verifiedAt?.toISOString() ?? null,
});

export function adminApplicationListItem(r: {
  application: MerchantApplication;
  merchant: Merchant;
}) {
  return {
    id: r.application.id,
    status: r.application.status,
    submittedAt: r.application.createdAt.toISOString(),
    merchant: { id: r.merchant.id, legalName: r.merchant.legalName, cvr: r.merchant.cvr },
    checklist: r.application.checklist,
  };
}

export function adminApplicationView(r: {
  application: MerchantApplication;
  merchant: Merchant;
  applicant: User;
  devices: (PosDevice & { currentMatch: PosMatchResult })[];
  terms: { termsVersion: string; acceptedAt: Date } | null;
}) {
  return {
    id: r.application.id,
    status: r.application.status,
    submittedAt: r.application.createdAt.toISOString(),
    reviewedBy: r.application.reviewedBy,
    reviewedAt: r.application.reviewedAt?.toISOString() ?? null,
    reason: r.application.reason,
    checklist: r.application.checklist,
    merchant: merchantAdminView(r.merchant),
    applicant: {
      id: r.applicant.id,
      name: [r.applicant.firstName, r.applicant.lastName].filter(Boolean).join(' '),
      email: r.applicant.email,
      phone: r.applicant.phoneE164,
    },
    posDevices: r.devices.map((d) => ({
      ...posDeviceView(d),
      invoiceNo: d.invoiceNo,
      matchAtClaim: d.matchResult,
      currentMatch: d.currentMatch,
      statusReason: d.statusReason,
    })),
    terms: r.terms
      ? { version: r.terms.termsVersion, acceptedAt: r.terms.acceptedAt.toISOString() }
      : null,
  };
}

export const createdRestaurantView = (r: Restaurant) => ({
  id: r.id,
  merchantId: r.merchantId,
  name: r.name,
  slug: r.slug,
  status: r.status,
});

export const goLiveCheckView = (c: {
  status: string;
  canGoLive: boolean;
  blockers: GoLiveBlocker[];
}) => c;
