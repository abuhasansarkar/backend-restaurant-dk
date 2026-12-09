import { MAX_RESTAURANTS_PER_CHECKOUT, MAX_RESTAURANTS_SETTING } from './cart.js';
import {
  COD_MAX_OPEN_CHECKOUTS,
  COD_MAX_OPEN_SETTING,
  FIRST_ORDER_MAX_ORE,
  FIRST_ORDER_MAX_SETTING,
} from './checkout.js';
import { DELIVERY_SPEED_KMH, PICKUP_BROWSE_RADIUS_M } from './discovery.js';
import {
  DAC7_CONSIDERATION_SETTING,
  DAC7_EXCLUSIONS_SETTING,
  DAC7_PERIOD_SETTING,
} from './dac7.js';
import { ONLINE_ENABLED_SETTING } from './online-payments.js';
import { ACK_ESCALATION_MINUTES, AUTO_EXPIRE_MINUTES } from './orders.js';

/** SA03: 1 = maintenance (new checkouts refused with 503 MAINTENANCE; everything else works). */
export const MAINTENANCE_SETTING = 'platform.maintenance';

/*
 * Platform settings super admins change without a deploy (F21 §3), stored in `app_settings`.
 * Each key is a whole number with bounds; a missing or out-of-range value falls back to the code
 * default, so a bad row can never break ordering.
 */

export interface SettingSpec {
  default: number;
  min: number;
  max: number;
  unit: string;
  description: string;
}

export const SETTINGS = {
  [MAX_RESTAURANTS_SETTING]: {
    default: MAX_RESTAURANTS_PER_CHECKOUT,
    min: 1,
    max: 10,
    unit: 'restaurants',
    description: 'Restaurants per cart and checkout (D5)',
  },
  [COD_MAX_OPEN_SETTING]: {
    default: COD_MAX_OPEN_CHECKOUTS,
    min: 1,
    max: 20,
    unit: 'checkouts',
    description: 'Unfinished unpaid cash-on-delivery checkouts per customer or phone (D10)',
  },
  [FIRST_ORDER_MAX_SETTING]: {
    default: FIRST_ORDER_MAX_ORE,
    min: 0,
    max: 100_000_000,
    unit: 'øre',
    description: 'Largest restaurant order for a customer without a completed order (D10)',
  },
  'orders.ack_escalation_minutes': {
    default: ACK_ESCALATION_MINUTES,
    min: 1,
    max: 30,
    unit: 'minutes',
    description: 'Unaccepted orders: SMS to owner and managers after this long (F14)',
  },
  'orders.auto_expire_minutes': {
    default: AUTO_EXPIRE_MINUTES,
    min: 2,
    max: 60,
    unit: 'minutes',
    description: 'Unaccepted orders expire after this long; must be longer than the escalation',
  },
  'discovery.pickup_radius_m': {
    default: PICKUP_BROWSE_RADIUS_M,
    min: 500,
    max: 50_000,
    unit: 'metres',
    description: 'Pickup mode lists restaurants within this distance (F11)',
  },
  'discovery.delivery_speed_kmh': {
    default: DELIVERY_SPEED_KMH,
    min: 5,
    max: 60,
    unit: 'km/h',
    description: 'Average travel speed for delivery ETAs (F11, F14)',
  },
  [MAINTENANCE_SETTING]: {
    default: 0,
    min: 0,
    max: 1,
    unit: 'on/off',
    description:
      'Maintenance mode: new orders are paused (checkout answers 503) and customers see a banner; tracking, merchants and admin keep working (SA03)',
  },
  [ONLINE_ENABLED_SETTING]: {
    default: 0,
    min: 0,
    max: 1,
    unit: 'on/off',
    description: 'Online card and MobilePay payments at checkout (F25; needs a payment provider)',
  },
  // F29 ⚖️ open DAC7 choices, until legal review: each number names an option.
  [DAC7_CONSIDERATION_SETTING]: {
    default: 0,
    min: 0,
    max: 1,
    unit: 'option',
    description:
      'DAC7 consideration: 0 = all methods (COD cash, COD terminal, online), 1 = online only',
  },
  [DAC7_PERIOD_SETTING]: {
    default: 0,
    min: 0,
    max: 1,
    unit: 'option',
    description: 'DAC7 quarter of an order: 0 = completion time, 1 = placement time (Copenhagen)',
  },
  [DAC7_EXCLUSIONS_SETTING]: {
    default: 0,
    min: 0,
    max: 1,
    unit: 'option',
    description: 'DAC7 exclusions: 0 = none, 1 = flag small sellers (< 30 orders and < EUR 2,000)',
  },
} as const satisfies Record<string, SettingSpec>;

export type SettingKey = keyof typeof SETTINGS;
export const SETTING_KEYS = Object.keys(SETTINGS) as SettingKey[];
export type Settings = Record<SettingKey, number>;

/** How long a process keeps settings before reading them again (the worker and API both cache). */
export const SETTINGS_CACHE_MS = 15_000;
