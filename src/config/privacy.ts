/*
 * Privacy & GDPR (F22). ⚖️ The retention periods and the anonymisation rules below are the
 * plan's defaults and must be confirmed by a Danish lawyer or DPO before launch.
 */

/** Restaurant and driver views show the customer's phone and full address until this long after the order ended (D15). */
export const CONTACT_VISIBLE_HOURS = 24;

/** What a deleted account's name becomes (users, order snapshots). */
export const DELETED_NAME = 'Slettet bruger';

/** "Download my data": the file can be downloaded this long. */
export const EXPORT_TTL_HOURS = 24;
/** At most one new export per user per this many minutes. */
export const EXPORT_COOLDOWN_MINUTES = 60;
/** Export format id, in the file. */
export const EXPORT_FORMAT = 'restaurant-dk-export/1';

export const PRIVACY_EVENTS = {
  exportRequested: 'account.export_requested',
  exportReady: 'account.export_ready',
  /** F36: an account with Apple sign-in was deleted: revoke our access at Apple. */
  appleRevoke: 'account.apple_revoke',
} as const;

/** Retention (⚖️ confirm). The nightly sweep applies these; "days" from the row's own date. */
export const RETENTION = {
  /** Guest checkouts: contact data, address and notes (orders stay for bookkeeping). */
  guestContactDays: 365,
  /** Sent and in-app messages. */
  notificationDays: 365,
  /** Published outbox events (their payloads carry ids, sometimes a reason). */
  outboxDays: 30,
  /** Guest push subscriptions not used for this long. */
  guestPushDays: 90,
  /** F32: photos of a solved complaint. */
  complaintPhotoDays: 365,
  /** F38: messages about an order (longer than problems can be reported). */
  orderMessageDays: 180,
  /** Expired exports: the row (the content is dropped at expiry). */
  exportRowDays: 30,
  /** Finished deletion requests (proof that the request was handled). */
  deletionRequestDays: 365 * 5,
} as const;

/** Re-authentication for export and deletion: OTP purpose (an SMS code to the account's verified phone). */
export const REAUTH_OTP_PURPOSE = 'reauth' as const;

// ---------- PII registry ----------

/**
 * What happens to a column with personal data:
 * - `wipe`: cleared (or replaced by "Slettet bruger") when the account is deleted;
 * - `delete`: the whole row is deleted when the account is deleted;
 * - `keep`: kept after deletion, for the reason given (usually bookkeeping, fraud or legal proof).
 * `retention` says when it goes regardless of deletion.
 */
export interface PiiColumn {
  onAccountDeletion: 'wipe' | 'delete' | 'keep';
  retention: string;
  why?: string;
}

export interface PiiTable {
  /** Columns with personal data. Empty: the table holds none. */
  personal: Record<string, PiiColumn>;
  /** Columns whose names look personal but are not (business or menu data, codes). */
  notPersonal?: readonly string[];
}

const SESSION = '24 h after expiry (hourly)';
const ACCOUNT = 'until the account is deleted';
const BOOKKEEPING = 'Bookkeeping Act: 5 years after the financial year';
const STAFF_TEXT = 'written by staff about the order; no customer identifiers expected';

/**
 * Every table and its personal columns. `tests/unit/privacy.test.ts` reads the Drizzle schema and
 * fails when a table is missing here or a column that looks personal is not classified.
 */
export const PII_REGISTRY: Record<string, PiiTable> = {
  users: {
    personal: {
      email: { onAccountDeletion: 'wipe', retention: ACCOUNT },
      email_verified_at: { onAccountDeletion: 'wipe', retention: ACCOUNT },
      phone_e164: { onAccountDeletion: 'wipe', retention: ACCOUNT },
      phone_verified_at: { onAccountDeletion: 'wipe', retention: ACCOUNT },
      first_name: { onAccountDeletion: 'wipe', retention: ACCOUNT, why: '→ "Slettet bruger"' },
      last_name: { onAccountDeletion: 'wipe', retention: ACCOUNT },
      password_hash: { onAccountDeletion: 'wipe', retention: ACCOUNT },
      pending_email: { onAccountDeletion: 'wipe', retention: ACCOUNT },
    },
  },
  customers: {
    personal: { marketing_consent_at: { onAccountDeletion: 'wipe', retention: ACCOUNT } },
  },
  admin_users: {
    personal: {
      totp_secret_enc: { onAccountDeletion: 'delete', retention: 'until admin access ends' },
    },
  },
  customer_addresses: {
    personal: {
      label: { onAccountDeletion: 'delete', retention: ACCOUNT },
      dar_id: { onAccountDeletion: 'delete', retention: ACCOUNT },
      street: { onAccountDeletion: 'delete', retention: ACCOUNT },
      house_no: { onAccountDeletion: 'delete', retention: ACCOUNT },
      floor: { onAccountDeletion: 'delete', retention: ACCOUNT },
      door: { onAccountDeletion: 'delete', retention: ACCOUNT },
      postcode: { onAccountDeletion: 'delete', retention: ACCOUNT },
      city: { onAccountDeletion: 'delete', retention: ACCOUNT },
      location: { onAccountDeletion: 'delete', retention: ACCOUNT },
      instructions: { onAccountDeletion: 'delete', retention: ACCOUNT },
    },
  },
  carts: {
    personal: {
      guest_token_hash: { onAccountDeletion: 'delete', retention: '7 days without a change' },
      address_id: { onAccountDeletion: 'delete', retention: '7 days without a change' },
      address: { onAccountDeletion: 'delete', retention: '7 days without a change' },
      address_point: { onAccountDeletion: 'delete', retention: '7 days without a change' },
    },
  },
  cart_items: {
    personal: { note: { onAccountDeletion: 'delete', retention: 'with the cart' } },
  },
  cart_restaurant_prefs: {
    personal: { note: { onAccountDeletion: 'delete', retention: 'with the cart' } },
  },
  checkouts: {
    personal: {
      contact: {
        onAccountDeletion: 'wipe',
        retention: 'guests: 12 months',
        why: 'name → "Slettet bruger"',
      },
      contact_phone: { onAccountDeletion: 'wipe', retention: 'guests: 12 months' },
      idempotency_scope: {
        onAccountDeletion: 'keep',
        retention: BOOKKEEPING,
        why: 'u:{id} or a hash of the phone: no readable data',
      },
    },
  },
  restaurant_orders: {
    personal: {
      contact: { onAccountDeletion: 'wipe', retention: 'guests: 12 months' },
      address: { onAccountDeletion: 'wipe', retention: 'guests: 12 months' },
      address_point: { onAccountDeletion: 'wipe', retention: 'guests: 12 months' },
      note: { onAccountDeletion: 'wipe', retention: 'guests: 12 months' },
      cancel_note: { onAccountDeletion: 'keep', retention: BOOKKEEPING, why: STAFF_TEXT },
    },
    notPersonal: ['restaurant_snapshot', 'cancel_reason'],
  },
  order_items: {
    personal: {
      note: { onAccountDeletion: 'wipe', retention: 'guests: 12 months' },
      // F39: the people of a group order.
      for_name: { onAccountDeletion: 'wipe', retention: 'guests: 12 months' },
    },
    notPersonal: ['name_da', 'name_en'],
  },
  order_item_modifiers: { personal: {}, notPersonal: ['name_da', 'name_en'] },
  order_status_history: { personal: {}, notPersonal: ['reason'] },
  order_item_progress: { personal: {} },
  // F34: dish names and amounts.
  order_changes: { personal: {} },
  // F38: the chat about an order; staff stop seeing it 24 h after the order ended.
  order_messages: {
    personal: { text: { onAccountDeletion: 'delete', retention: '180 days' } },
  },
  payments: { personal: {} },
  payment_transactions: { personal: {}, notPersonal: ['reason'] },
  refunds: { personal: {}, notPersonal: ['reason'] },
  delivery_assignments: {
    personal: {
      fail_note: { onAccountDeletion: 'keep', retention: BOOKKEEPING, why: STAFF_TEXT },
    },
    notPersonal: ['fail_reason', 'unassign_reason'],
  },
  delivery_status_history: { personal: {}, notPersonal: ['reason'] },
  driver_shifts: {
    personal: {
      reconciliation_note: { onAccountDeletion: 'keep', retention: BOOKKEEPING, why: STAFF_TEXT },
    },
  },
  notifications: {
    personal: {
      recipient: { onAccountDeletion: 'delete', retention: '12 months' },
      payload: { onAccountDeletion: 'delete', retention: '12 months' },
    },
  },
  native_devices: {
    personal: {
      token: { onAccountDeletion: 'delete', retention: SESSION },
      family_id: { onAccountDeletion: 'delete', retention: SESSION },
    },
  },
  native_tickets: {
    personal: { receipt: { onAccountDeletion: 'delete', retention: 'up to 24 hours' } },
  },
  push_subscriptions: {
    personal: {
      guest_key: { onAccountDeletion: 'delete', retention: 'guests: 90 days unused' },
      endpoint: {
        onAccountDeletion: 'delete',
        retention: 'until it fails or 90 days unused (guests)',
      },
      p256dh: { onAccountDeletion: 'delete', retention: 'with the subscription' },
      auth: { onAccountDeletion: 'delete', retention: 'with the subscription' },
      user_agent: { onAccountDeletion: 'delete', retention: 'with the subscription' },
    },
  },
  refresh_tokens: {
    personal: {
      token_hash: { onAccountDeletion: 'delete', retention: SESSION },
      ip: { onAccountDeletion: 'delete', retention: SESSION },
      user_agent: { onAccountDeletion: 'delete', retention: SESSION },
    },
  },
  email_tokens: {
    personal: { token_hash: { onAccountDeletion: 'delete', retention: SESSION } },
  },
  /** Sign in with Google (F02 §13) or Apple (F36): the link from that account to the user. */
  user_identities: {
    personal: {
      subject: { onAccountDeletion: 'delete', retention: 'while the account exists' },
      email: { onAccountDeletion: 'delete', retention: 'while the account exists' },
      refresh_token_enc: { onAccountDeletion: 'delete', retention: 'while the account exists' },
    },
  },
  otp_codes: {
    personal: {
      phone_e164: { onAccountDeletion: 'delete', retention: SESSION },
      ip: { onAccountDeletion: 'delete', retention: SESSION },
    },
  },
  idempotency_keys: {
    personal: {
      scope: { onAccountDeletion: 'delete', retention: '24 hours' },
      response_body: { onAccountDeletion: 'delete', retention: '24 hours' },
    },
  },
  outbox: {
    personal: {
      payload: {
        onAccountDeletion: 'keep',
        retention: '30 days after publishing',
        why: 'ids only',
      },
    },
  },
  audit_logs: {
    personal: {
      before: {
        onAccountDeletion: 'keep',
        retention: '5 years (monthly partitions)',
        why: 'immutable security log',
      },
      after: {
        onAccountDeletion: 'keep',
        retention: '5 years (monthly partitions)',
        why: 'immutable security log',
      },
      metadata: {
        onAccountDeletion: 'keep',
        retention: '5 years (monthly partitions)',
        why: 'immutable security log',
      },
      ip: {
        onAccountDeletion: 'keep',
        retention: '5 years (monthly partitions)',
        why: 'immutable security log',
      },
      user_agent: {
        onAccountDeletion: 'keep',
        retention: '5 years (monthly partitions)',
        why: 'immutable security log',
      },
    },
    notPersonal: ['reason'],
  },
  blocked_phones: {
    personal: {
      phone_e164: {
        onAccountDeletion: 'keep',
        retention: 'until unblocked',
        why: 'fraud prevention',
      },
    },
    notPersonal: ['reason'],
  },
  complaints: {
    personal: {
      subject: { onAccountDeletion: 'keep', retention: 'legal claims: 3 years', why: 'disputes' },
      messages: { onAccountDeletion: 'keep', retention: 'legal claims: 3 years', why: 'disputes' },
      resolution: {
        onAccountDeletion: 'keep',
        retention: 'legal claims: 3 years',
        why: 'disputes',
      },
    },
  },
  // F32: the picture is a private media row; both go with the account.
  complaint_photos: { personal: {} },
  staff_invites: {
    personal: {
      email: { onAccountDeletion: 'wipe', retention: 'until accepted or revoked' },
      phone_e164: { onAccountDeletion: 'wipe', retention: 'until accepted or revoked' },
      first_name: { onAccountDeletion: 'wipe', retention: 'until accepted or revoked' },
      token_hash: { onAccountDeletion: 'wipe', retention: 'until accepted or revoked' },
    },
  },
  // F39: group orders live in a cart and go with it (7 days unused, or ordered).
  group_orders: {
    personal: {
      host_name: { onAccountDeletion: 'delete', retention: 'with the cart' },
      token: { onAccountDeletion: 'delete', retention: 'with the cart' },
    },
  },
  group_order_participants: {
    personal: {
      name: { onAccountDeletion: 'delete', retention: 'with the cart' },
      key_hash: { onAccountDeletion: 'delete', retention: 'with the cart' },
    },
  },
  staff_devices: { personal: {}, notPersonal: ['name'] },
  // SA02: an admin invitation; the account itself lives in users/admin_users.
  admin_invites: {
    personal: {
      email: { onAccountDeletion: 'wipe', retention: 'until accepted or revoked' },
      first_name: { onAccountDeletion: 'wipe', retention: 'until accepted or revoked' },
      last_name: { onAccountDeletion: 'wipe', retention: 'until accepted or revoked' },
      token_hash: { onAccountDeletion: 'wipe', retention: 'until accepted or revoked' },
      totp_secret_enc: { onAccountDeletion: 'wipe', retention: 'until accepted or revoked' },
    },
  },
  terms_acceptances: {
    personal: {
      ip: {
        onAccountDeletion: 'keep',
        retention: 'contract term + 5 years',
        why: 'proof of the merchant terms',
      },
    },
  },
  consents: { personal: {}, notPersonal: [] },
  data_exports: {
    personal: {
      content_enc: { onAccountDeletion: 'delete', retention: '24 hours' },
    },
  },
  deletion_requests: { personal: {} },
  // Reviews (F23): the text stays public after deletion, shown as "Anonym kunde".
  reviews: {
    personal: {
      comment: {
        onAccountDeletion: 'keep',
        retention: 'while the restaurant is listed',
        why: 'public review of a verified purchase; the author is shown as "Anonym kunde" after deletion and an admin can hide it on request',
      },
    },
    notPersonal: ['moderation_reason'],
  },
  review_reports: {
    personal: {
      note: {
        onAccountDeletion: 'delete',
        retention: 'with the review',
        why: 'the reporter’s own reports go with their account',
      },
    },
    notPersonal: ['reason'],
  },
  restaurant_rating_stats: { personal: {} },
  // POS terminal integration (F24): the restaurant's own card transactions, no customer link.
  terminal_transactions: {
    personal: {
      masked_pan: {
        onAccountDeletion: 'keep',
        retention: BOOKKEEPING,
        why: 'last digits of the card only; part of the restaurant’s payment records',
      },
    },
  },
  payment_matches: { personal: {} },
  pos_credentials: { personal: {}, notPersonal: [] },
  // Online payments (F25): PSP ids and amounts only; card data never reaches us (hosted pages).
  payment_accounts: { personal: {} },
  // F27: discount codes are restaurant data; a use is tied to a hashed phone, never the number.
  coupons: { personal: {}, notPersonal: ['code'] },
  // F40: stamp cards go with the account; rewards are the restaurant's coupons.
  loyalty_programs: { personal: {} },
  loyalty_cards: { personal: {} },
  loyalty_stamps: { personal: {} },
  // F28: combos describe the menu, never a person.
  combos: { personal: {}, notPersonal: ['name_da', 'name_en', 'description_da', 'description_en'] },
  combo_slots: { personal: {}, notPersonal: ['name_da', 'name_en'] },
  combo_slot_choices: { personal: {} },
  // F42: offers and prices describe the menu, never a person.
  offers: { personal: {}, notPersonal: ['name_da', 'name_en'] },
  offer_windows: { personal: {} },
  offer_items: { personal: {} },
  menu_price_history: { personal: {} },
  coupon_redemptions: {
    personal: {
      customer_key: {
        onAccountDeletion: 'keep',
        retention: BOOKKEEPING,
        why: 'a one-way hash of the phone, needed to enforce per-customer coupon limits; part of the order’s price records',
      },
    },
  },
  payment_sessions: { personal: {} },
  webhook_events: { personal: {} },
  favorites: { personal: {} },
  support_sessions: { personal: {}, notPersonal: ['reason'] },
  app_settings: { personal: {} },
  feature_flags: { personal: {} },
  // Businesses and their menus (company data, not personal).
  merchants: {
    // A sole trader's bank account identifies a person. F29: the DAC7 export decrypts it.
    personal: {
      bank_account_enc: {
        onAccountDeletion: 'keep',
        retention:
          '⚖️ while the merchant has a contract, then as long as DAC7 records must be kept',
        why: 'DAC7 (Directive 2021/514): reported to Skattestyrelsen in the yearly seller file (F29), a legal obligation (GDPR art. 6(1)(c)); AES-GCM encrypted, super admins only',
      },
    },
    notPersonal: [
      'legal_name',
      'address_street',
      'address_postcode',
      'address_city',
      'company_phone',
      'contact_email',
    ],
  },
  merchant_applications: { personal: {}, notPersonal: ['reason'] },
  merchant_memberships: { personal: {} },
  membership_restaurant_roles: { personal: {} },
  merchant_statements: { personal: {} },
  restaurants: {
    personal: {},
    notPersonal: [
      'name',
      'phone',
      'address_street',
      'address_postcode',
      'address_city',
      'location',
      'geocoded_location',
      'pause_reason',
    ],
  },
  restaurant_cuisines: { personal: {} },
  restaurant_order_counters: { personal: {} },
  opening_hours: { personal: {} },
  special_hours: { personal: {}, notPersonal: ['note'] },
  delivery_zones: { personal: {}, notPersonal: ['name'] },
  media: { personal: {}, notPersonal: ['failure_reason', 'content_type'] },
  menu_categories: { personal: {}, notPersonal: ['name_da', 'name_en'] },
  menu_items: { personal: {}, notPersonal: ['name_da', 'name_en'] },
  item_variants: { personal: {}, notPersonal: ['name_da', 'name_en'] },
  modifier_groups: { personal: {}, notPersonal: ['name_da', 'name_en'] },
  modifier_options: { personal: {}, notPersonal: ['name_da', 'name_en'] },
  menu_item_allergens: { personal: {} },
  menu_item_modifier_groups: { personal: {} },
  menu_imports: { personal: {} },
  pos_devices: { personal: {}, notPersonal: ['status_reason'] },
  sold_terminals: { personal: {} },
  // Platform catalog.
  allergens: { personal: {}, notPersonal: ['name_da', 'name_en'] },
  cuisines: { personal: {}, notPersonal: ['name_da', 'name_en'] },
  postcodes: { personal: {}, notPersonal: ['name'] },
  banners: { personal: {} },
  service_areas: { personal: {}, notPersonal: ['name', 'postcodes'] },
  notification_templates: { personal: {}, notPersonal: ['subject', 'body'] },
};

/** Column names that look personal: such a column must be classified in the registry. */
export const PII_NAME_PATTERN =
  /email|phone|(^|_)name$|first_name|last_name|street|house_no|floor|door|address|contact|note|instructions|^ip$|user_agent|location|_point$|recipient|payload|endpoint|p256dh|^auth$|messages|subject|resolution|reason|label|guest|postcode|^city$|token|secret|^before$|^after$|metadata|body$|password|dar_id|scope|content/;
