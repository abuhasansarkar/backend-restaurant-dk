import { and, desc, eq, ne } from 'drizzle-orm';
import type { AuthConfig } from '../config/app-config.js';
import type { Db } from '../config/db.js';
import { logger } from '../config/logger.js';
import { MERCHANT_TERMS_VERSION, POS_PROVIDERS, type PosProvider } from '../config/onboarding.js';
import {
  CvrUnavailableError,
  type CvrCompany,
  type CvrProvider,
} from '../integrations/cvr/cvr-provider.js';
import { merchantMemberships, merchants, type Merchant } from '../models/merchants.js';
import {
  merchantApplications,
  posDevices,
  soldTerminals,
  termsAcceptances,
  type ApplicationChecklist,
  type PosMatchResult,
} from '../models/onboarding.js';
import { usersRepository, type DbOrTx } from '../repositories/users.repository.js';
import { encrypt } from '../utils/crypto.js';
import { normalizeCvr } from '../utils/cvr.js';
import { AppError, getPgCodeAndConstraint } from '../utils/errors.js';
import { normalizeBusinessPhone } from '../utils/phone.js';
import type { AccessService } from './access.service.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import type { MembershipService } from './membership.service.js';
import { enqueueEvent } from './outbox.service.js';

export const MERCHANT_EVENTS = {
  applied: 'merchant.applied',
  posClaimed: 'merchant.pos_claimed',
  approved: 'merchant.approved',
  rejected: 'merchant.rejected',
  suspended: 'merchant.suspended',
  reinstated: 'merchant.reinstated',
  posGraceStarted: 'merchant.pos_grace_started',
  posGraceExpired: 'merchant.pos_grace_expired',
} as const;

export const Err = {
  cvrInvalid: () => new AppError('CVR_INVALID', 400, 'Enter a valid 8-digit CVR number'),
  cvrNotFound: () => new AppError('CVR_NOT_FOUND', 404, 'No company found with this CVR number'),
  cvrNotActive: () =>
    new AppError('CVR_NOT_ACTIVE', 400, 'This company is not active in the CVR register'),
  cvrUnavailable: () =>
    new AppError(
      'CVR_UNAVAILABLE',
      503,
      'The CVR register is unavailable, enter the details manually',
    ),
  cvrDetailsRequired: () =>
    new AppError(
      'CVR_DETAILS_REQUIRED',
      400,
      'Legal name and address are required when the CVR register is not used or unavailable',
    ),
  termsNotAccepted: () =>
    new AppError('TERMS_NOT_ACCEPTED', 400, 'Accept the current merchant terms to continue', {
      currentVersion: MERCHANT_TERMS_VERSION,
    }),
  emailNotVerified: () =>
    new AppError('EMAIL_NOT_VERIFIED', 403, 'Verify your email address before applying'),
  merchantExists: () =>
    new AppError('MERCHANT_EXISTS', 409, 'This company is already registered. Contact support.'),
  memberElsewhere: () =>
    new AppError('MEMBER_OF_OTHER_MERCHANT', 409, 'You already belong to another merchant'),
  serialInvalid: () =>
    new AppError('POS_SERIAL_INVALID', 400, 'The terminal serial number has an invalid format'),
  serialClaimed: () =>
    new AppError('POS_SERIAL_CLAIMED', 409, 'This terminal is already registered to a merchant'),
  phoneInvalid: () => new AppError('PHONE_INVALID', 400, 'Enter a valid phone number'),
  merchantNotActive: () =>
    new AppError('MERCHANT_NOT_ACTIVE', 403, 'This merchant account is not active'),
};

export interface PosClaimInput {
  provider?: PosProvider;
  serialNo: string;
  invoiceNo: string;
}

export interface ApplyInput {
  cvr: string;
  /** The applicant typed the details instead of using the register. */
  manual?: boolean;
  legalName?: string;
  address?: { street: string; postcode: string; city: string };
  companyPhone: string;
  contactEmail?: string;
  pos: PosClaimInput;
  termsVersion: string;
  bankAccount?: { regNo: string; accountNo: string };
}

const normalizeSerial = (serial: string) => serial.trim().toUpperCase().replace(/\s+/g, '');
const normalizeInvoice = (invoice: string) => invoice.trim().toUpperCase();

function parseClaim(input: PosClaimInput) {
  const provider: PosProvider = input.provider ?? 'default';
  const serialNo = normalizeSerial(input.serialNo);
  if (!POS_PROVIDERS[provider].test(serialNo)) throw Err.serialInvalid();
  return { provider, serialNo, invoiceNo: normalizeInvoice(input.invoiceNo) };
}

/** Compares a claimed terminal with our sales records (F05 §3). */
export async function matchTerminal(
  db: DbOrTx,
  claim: { provider: string; serialNo: string; invoiceNo: string },
  cvr: string,
): Promise<PosMatchResult> {
  const [sold] = await db
    .select()
    .from(soldTerminals)
    .where(
      and(eq(soldTerminals.provider, claim.provider), eq(soldTerminals.serialNo, claim.serialNo)),
    )
    .limit(1);
  if (!sold) return 'not_found';
  if (normalizeInvoice(sold.invoiceNo) !== claim.invoiceNo) return 'invoice_mismatch';
  if (sold.soldToCvr && sold.soldToCvr !== cvr) return 'cvr_mismatch';
  return 'match';
}

/** Maps unique violations to the business error for the constraint that was hit. */
function mapOnboardingDbError(err: unknown): never {
  const { code, constraint } = getPgCodeAndConstraint(err);
  if (code === '23505') {
    if (constraint === 'merchants_cvr_uq') throw Err.merchantExists();
    if (constraint === 'merchant_applications_one_pending_uq') throw Err.merchantExists();
    if (constraint === 'pos_devices_provider_serial_uq') throw Err.serialClaimed();
    if (constraint === 'merchant_memberships_one_active_per_user_uq') throw Err.memberElsewhere();
  }
  throw err;
}

export interface OnboardingDeps {
  db: Db;
  cvr: CvrProvider;
  access: AccessService;
  memberships: MembershipService;
  config: AuthConfig;
}

export function createOnboardingService({ db, cvr, access, memberships, config }: OnboardingDeps) {
  async function lookupCompany(
    rawCvr: string,
  ): Promise<{ cvr: string; company: CvrCompany | 'unavailable' | null }> {
    const normalized = normalizeCvr(rawCvr);
    if (!normalized) throw Err.cvrInvalid();
    try {
      const company = await cvr.lookup(normalized);
      return { cvr: normalized, company };
    } catch (err) {
      if (!(err instanceof CvrUnavailableError)) throw err;
      // Applicants carry on by hand, so without this line wrong credentials would go unnoticed.
      if (cvr.name !== 'manual') {
        logger.warn({ provider: cvr.name, reason: err.message }, 'CVR register unavailable');
      }
      return { cvr: normalized, company: 'unavailable' };
    }
  }

  async function latestApplicationOf(userId: string) {
    const [row] = await db
      .select({ application: merchantApplications, merchant: merchants })
      .from(merchantApplications)
      .innerJoin(merchants, eq(merchants.id, merchantApplications.merchantId))
      .where(eq(merchantApplications.submittedBy, userId))
      .orderBy(desc(merchantApplications.createdAt))
      .limit(1);
    if (!row) return null;
    const devices = await db
      .select()
      .from(posDevices)
      .where(eq(posDevices.merchantId, row.merchant.id))
      .orderBy(posDevices.createdAt);
    return { ...row, devices };
  }

  return {
    /** For the application form: prefill company name and address. */
    async lookupCvr(rawCvr: string): Promise<CvrCompany> {
      const { company } = await lookupCompany(rawCvr);
      if (!company) throw Err.cvrNotFound();
      if (company === 'unavailable') throw Err.cvrUnavailable();
      return company;
    },

    /**
     * Owner signup: creates the merchant (applied), the owner membership, the terminal claim, the
     * terms acceptance and the application, in one transaction (F05 §5).
     * Applying twice returns the existing pending application.
     */
    async apply(userId: string, input: ApplyInput, ctx: AuditContext) {
      const user = await usersRepository.findById(db, userId);
      if (!user?.emailVerifiedAt) throw Err.emailNotVerified();
      if (input.termsVersion !== MERCHANT_TERMS_VERSION) throw Err.termsNotAccepted();

      // Already a member somewhere: return the pending application if it is theirs.
      const [membership] = await db
        .select({ merchantId: merchantMemberships.merchantId })
        .from(merchantMemberships)
        .where(
          and(eq(merchantMemberships.userId, userId), eq(merchantMemberships.status, 'active')),
        )
        .limit(1);
      if (membership) {
        const existing = await latestApplicationOf(userId);
        if (
          existing &&
          existing.merchant.id === membership.merchantId &&
          existing.application.status === 'pending'
        ) {
          return { created: false, ...existing, warnings: [] as string[] };
        }
        throw Err.memberElsewhere();
      }

      const claim = parseClaim(input.pos);
      const phone = normalizeBusinessPhone(input.companyPhone);
      if (!phone) throw Err.phoneInvalid();

      const { cvr: cvrNo, company } = await lookupCompany(input.cvr);
      const registered = company === 'unavailable' ? null : company;
      // A ceased company cannot apply, also not with typed details (F05 §3).
      if (registered && registered.status !== 'active') throw Err.cvrNotActive();
      // With typed details an unknown CVR is allowed (e.g. a brand-new company): an admin checks it.
      if (company === null && !input.manual) throw Err.cvrNotFound();
      const source = input.manual ? null : registered;
      if (!source && (!input.legalName || !input.address)) throw Err.cvrDetailsRequired();
      const address = source?.address ?? input.address!;
      const details = {
        legalName: source?.name ?? input.legalName!,
        cvrVerified: source !== null,
        companyType: registered?.companyType ?? null,
        addressStreet: address.street,
        addressPostcode: address.postcode,
        addressCity: address.city,
        companyPhone: phone,
        contactEmail: input.contactEmail ?? user.email,
        bankAccountEnc: input.bankAccount
          ? encrypt(
              config.encryptionKey,
              `${input.bankAccount.regNo} ${input.bankAccount.accountNo}`,
            )
          : null,
      };

      let result;
      try {
        result = await db.transaction(async (tx) => {
          // A rejected company may apply again (after fixing the problem); anything else exists.
          const [existing] = await tx
            .select()
            .from(merchants)
            .where(eq(merchants.cvr, cvrNo))
            .limit(1)
            .for('update');
          let merchant: Merchant;
          if (existing) {
            if (existing.status !== 'rejected') throw Err.merchantExists();
            [merchant] = (await tx
              .update(merchants)
              .set({ ...details, status: 'applied' })
              .where(eq(merchants.id, existing.id))
              .returning()) as [Merchant];
          } else {
            [merchant] = (await tx
              .insert(merchants)
              .values({ ...details, cvr: cvrNo })
              .returning()) as [Merchant];
          }

          const [claimed] = await tx
            .select({ id: posDevices.id })
            .from(posDevices)
            .where(
              and(
                eq(posDevices.provider, claim.provider),
                eq(posDevices.serialNo, claim.serialNo),
                ne(posDevices.status, 'rejected'),
              ),
            )
            .limit(1);
          if (claimed) throw Err.serialClaimed();

          const matchResult = await matchTerminal(tx, claim, cvrNo);
          const [device] = await tx
            .insert(posDevices)
            .values({ merchantId: merchant.id, ...claim, matchResult })
            .returning();

          await memberships.addMemberInTx(
            tx,
            { merchantId: merchant.id, userId, isOwner: true },
            ctx,
          );
          await tx.insert(termsAcceptances).values({
            merchantId: merchant.id,
            userId,
            termsVersion: input.termsVersion,
            ip: ctx.ip ?? null,
          });

          const checklist: ApplicationChecklist = {
            cvrVerified: details.cvrVerified,
            cvrActive: registered ? true : null,
            companyName: details.legalName,
            enteredManually: !details.cvrVerified,
            register: {
              result: registered ? 'found' : company === null ? 'not_found' : 'unavailable',
              name: registered?.name ?? null,
            },
            posMatches: [{ posDeviceId: device!.id, serialNo: claim.serialNo, matchResult }],
          };
          const [application] = await tx
            .insert(merchantApplications)
            .values({ merchantId: merchant.id, submittedBy: userId, checklist })
            .returning();

          await enqueueEvent(tx, {
            aggregate: 'merchant',
            aggregateId: merchant.id,
            eventType: MERCHANT_EVENTS.applied,
            payload: { merchantId: merchant.id, applicationId: application!.id },
          });
          await recordAudit(tx, ctx, {
            action: 'merchant.applied',
            entity: 'merchant',
            entityId: merchant.id,
            merchantId: merchant.id,
            after: { status: 'applied', legalName: details.legalName, cvr: cvrNo },
            metadata: {
              applicationId: application!.id,
              cvrVerified: details.cvrVerified,
              enteredManually: !details.cvrVerified,
              termsVersion: input.termsVersion,
              posMatch: matchResult,
            },
          });

          return { merchant, application: application!, devices: [device!] };
        });
      } catch (err) {
        mapOnboardingDbError(err);
      }

      await access.invalidateUsers([userId]);
      const warnings = result.devices[0]!.matchResult === 'not_found' ? ['POS_NOT_FOUND'] : [];
      return { created: true, ...result, warnings };
    },

    /** The applicant's latest application (also after a rejection, when they are no longer a member). */
    async myApplication(userId: string) {
      return latestApplicationOf(userId);
    },

    /** Owner claims an additional terminal. An admin verifies it (F21 / admin endpoints). */
    async claimPos(merchantId: string, input: PosClaimInput, ctx: AuditContext) {
      const claim = parseClaim(input);
      try {
        return await db.transaction(async (tx) => {
          const [merchant] = await tx
            .select()
            .from(merchants)
            .where(eq(merchants.id, merchantId))
            .limit(1);
          if (!merchant || (merchant.status !== 'applied' && merchant.status !== 'verified')) {
            throw Err.merchantNotActive();
          }
          const matchResult = await matchTerminal(tx, claim, merchant.cvr);
          const [device] = await tx
            .insert(posDevices)
            .values({ merchantId, ...claim, matchResult })
            .returning();
          await enqueueEvent(tx, {
            aggregate: 'merchant',
            aggregateId: merchantId,
            eventType: MERCHANT_EVENTS.posClaimed,
            payload: { merchantId, posDeviceId: device!.id },
          });
          await recordAudit(tx, ctx, {
            action: 'pos.claimed',
            entity: 'pos_device',
            entityId: device!.id,
            merchantId,
            after: { serialNo: claim.serialNo, provider: claim.provider, status: 'pending' },
            metadata: { matchResult },
          });
          return {
            device: device!,
            warnings: matchResult === 'not_found' ? ['POS_NOT_FOUND'] : [],
          };
        });
      } catch (err) {
        mapOnboardingDbError(err);
      }
    },

    async listPos(merchantId: string) {
      return db
        .select()
        .from(posDevices)
        .where(eq(posDevices.merchantId, merchantId))
        .orderBy(posDevices.createdAt);
    },
  };
}

export type OnboardingService = ReturnType<typeof createOnboardingService>;
