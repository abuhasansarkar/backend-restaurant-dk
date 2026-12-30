/**
 * Demo food catalogue for local development: eight live restaurants around central Copenhagen,
 * each with a menu, dish photos, a cover photo, a generated logo, opening hours and delivery
 * zones. Photos come from a local folder (default `../food-images`) and go through the real
 * image pipeline (original → storage → processImage variants → attach), so the app serves
 * them exactly like uploads made in the back office.
 *
 *   npm run db:seed:food                    # after `npm run db:seed:dev`
 *   npm run db:seed:food -- --images=/path  # another photo folder
 *   npm run db:seed:food -- --always-open   # open all day, every day (testing at night)
 *   npm run db:seed:food -- --normal-hours  # back to 10:00–23:00
 *   npm run db:seed:food -- --refresh-covers # re-process every cover photo
 *
 * Also seven restaurants in Aarhus, Odense and Copenhagen K/V, each run by its own owner account
 * and merchant (`demo-food-cities.ts`, `DEMO.cityOwners`), and two test customers in Aarhus and
 * Odense with a saved address (when an address provider is configured).
 *
 * Idempotent: menus merge by SKU, and a dish, logo or cover that already has an image is kept.
 */
import 'dotenv/config';
import { hash } from '@node-rs/argon2';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { and, eq, isNull } from 'drizzle-orm';
import sharp from 'sharp';
import { v7 as uuidv7 } from 'uuid';
import { createDb, createPool, type Db } from '../../config/db.js';
import { loadEnv } from '../../config/env.js';
import {
  originalKey,
  PUBLIC_PREFIX,
  VARIANT_CACHE_CONTROL,
  type MediaPurpose,
} from '../../config/media.js';
import { createAddressProvider, createObjectStorage } from '../../config/providers.js';
import { createRedis } from '../../config/redis.js';
import { UnconfiguredAddressProvider } from '../../integrations/address/address-provider.js';
import type { ObjectStorage } from '../../integrations/storage/object-storage.js';
import { openingHours, restaurantCuisines } from '../../models/hours.js';
import { banners } from '../../models/admin.js';
import { media, type MediaAttachmentType } from '../../models/media.js';
import { merchants, restaurants } from '../../models/merchants.js';
import { menuItems, modifierGroups } from '../../models/menu.js';
import { posDevices, soldTerminals } from '../../models/onboarding.js';
import { customers, users } from '../../models/users.js';
import { deliveryZones } from '../../models/zones.js';
import { createAccessService } from '../../services/access.service.js';
import { createAddressService } from '../../services/address.service.js';
import { SYSTEM_ACTOR } from '../../services/audit.service.js';
import { createCustomerAddressService } from '../../services/customer-address.service.js';
import { createMembershipService } from '../../services/membership.service.js';
import { processMedia } from '../../services/image-processing.js';
import { attachMedia, mediaFolder } from '../../services/media.service.js';
import { bumpMenuVersion, createMenuService } from '../../services/menu.service.js';
import { createMenuImportService } from '../../services/menu-import.service.js';
import { createZoneService } from '../../services/zone.service.js';
import type { CreateZoneBody } from '../../validators/zone.validators.js';
import { cityTerminalSerial, DEMO } from './demo-data.js';
import { buildCityRestaurants, DEMO_MODIFIER_GROUPS, groupCodesOf } from './demo-food-cities.js';
import { BANNERS, EXTRA_DISHES, EXTRA_RESTAURANTS } from './demo-food-extra.js';

/** One dish: `img` is a file name in the photo folder (null for drinks: they get a drawing). */
interface Dish {
  sku: string;
  category: string;
  da: string;
  en: string;
  descDa?: string;
  descEn?: string;
  price: number;
  allergens?: string;
  dietary?: string;
  variants?: string;
  groups?: string;
  img: string | null;
}

interface DemoRestaurant {
  slug: string;
  name: string;
  cuisines: string[];
  street: string;
  postcode: string;
  city: string;
  lat: number;
  lng: number;
  descDa: string;
  descEn: string;
  color: string;
  initials: string;
  cover: string;
  prepMinutes: number;
  dishes: Dish[];
}

/* eslint-disable no-console -- CLI output */

const P = (n: string) => `5e48b5818af0117f322d7c4ae77977a8${n ? ` (${n})` : ''}.jpg`;
const A = (n: string, ext = 'webp') =>
  `1da9a9e826d15157cea1c5bb8696f248${n ? ` (${n})` : ''}.${ext}`;
const B = (n: string) => `27e61c23ec521f1402b99cf98d1d6682${n ? ` (${n})` : ''}.jpg`;
const C = (n: string, ext = 'jpg') =>
  `9c4d3adb393f25706b737484dc73677e${n ? ` (${n})` : ''}.${ext}`;
const D = (n: string) => `5283d81c664b43c5f57a3a186d273063 (${n}).jpg`;

const COLA = { category: 'Drikke', price: 25, allergens: 'none', img: null };
const drinks = (prefix: string): Dish[] => [
  { ...COLA, sku: `${prefix}-D1`, da: 'Sodavand 0,33 l', en: 'Soft drink 0.33 l' },
  {
    ...COLA,
    sku: `${prefix}-D2`,
    da: 'Danskvand 0,5 l',
    en: 'Sparkling water 0.5 l',
    price: 22,
    dietary: 'vegan',
  },
];

const RESTAURANTS: DemoRestaurant[] = [
  {
    slug: 'demo-pizzeria',
    name: 'Demo Pizzeria',
    cuisines: ['pizza', 'italian'],
    street: 'Vesterbrogade 10',
    postcode: '1620',
    city: 'København V',
    lat: 55.6736,
    lng: 12.5646,
    descDa: 'Stenovnsbagte pizzaer, frisk pasta og klassiske italienske salater.',
    descEn: 'Stone-baked pizzas, fresh pasta and classic Italian salads.',
    color: '#C2410C',
    initials: 'DP',
    cover: A('12'),
    prepMinutes: 20,
    dishes: [
      {
        sku: 'P1',
        category: 'Pizza',
        da: 'Margherita',
        en: 'Margherita',
        descDa: 'Tomat, mozzarella og frisk basilikum.',
        descEn: 'Tomato, mozzarella and fresh basil.',
        price: 79,
        allergens: 'gluten;milk',
        dietary: 'vegetarian',
        variants: 'Lille=79;Stor=99*;Familie=189',
        groups: 'toppings;dressing',
        img: C('24', 'webp'),
      },
      {
        sku: 'P2',
        category: 'Pizza',
        da: 'Pepperoni',
        en: 'Pepperoni',
        descDa: 'Tomat, mozzarella og rigeligt pepperoni.',
        descEn: 'Tomato, mozzarella and plenty of pepperoni.',
        price: 89,
        allergens: 'gluten;milk',
        dietary: 'spicy_1',
        variants: 'Lille=89;Stor=109*;Familie=199',
        groups: 'toppings;dressing',
        img: B('1'),
      },
      {
        sku: 'P3',
        category: 'Pizza',
        da: 'Vegetariana',
        en: 'Vegetarian',
        descDa: 'Grillede grøntsager, oliven og basilikum.',
        descEn: 'Grilled vegetables, olives and basil.',
        price: 85,
        allergens: 'gluten;milk;celery',
        dietary: 'vegetarian',
        variants: 'Lille=85;Stor=105*',
        groups: 'toppings;dressing',
        img: P('44'),
      },
      {
        sku: 'P4',
        category: 'Pizza',
        da: 'Quattro formaggi',
        en: 'Four cheese',
        descDa: 'Mozzarella, gorgonzola, parmesan og taleggio.',
        descEn: 'Mozzarella, gorgonzola, parmesan and taleggio.',
        price: 95,
        allergens: 'gluten;milk',
        dietary: 'vegetarian',
        variants: 'Lille=95;Stor=115*',
        groups: 'toppings;dressing',
        img: P(''),
      },
      {
        sku: 'P5',
        category: 'Pizza',
        da: 'Rucola e parma',
        en: 'Rocket & Parma ham',
        descDa: 'Parmaskinke, rucola og parmesanflager.',
        descEn: 'Parma ham, rocket and shaved parmesan.',
        price: 105,
        allergens: 'gluten;milk',
        variants: 'Lille=105;Stor=125*',
        groups: 'toppings;dressing',
        img: P('94'),
      },
      {
        sku: 'P6',
        category: 'Pizza',
        da: 'Diavola',
        en: 'Diavola',
        descDa: 'Stærk salami, chili og basilikum.',
        descEn: 'Spicy salami, chili and basil.',
        price: 99,
        allergens: 'gluten;milk',
        dietary: 'spicy_2',
        variants: 'Lille=99;Stor=119*',
        groups: 'toppings;dressing',
        img: P('61'),
      },
      {
        sku: 'P7',
        category: 'Pizza',
        da: 'Funghi bianca',
        en: 'White mushroom pizza',
        descDa: 'Hvid pizza med champignon, trøffelolie og timian.',
        descEn: 'White pizza with mushrooms, truffle oil and thyme.',
        price: 99,
        allergens: 'gluten;milk',
        dietary: 'vegetarian',
        variants: 'Lille=99;Stor=119*',
        groups: 'toppings;dressing',
        img: P('52'),
      },
      {
        sku: 'PA1',
        category: 'Pasta',
        da: 'Spaghetti bolognese',
        en: 'Spaghetti bolognese',
        descDa: 'Langtidssimret kødsauce og parmesan.',
        descEn: 'Slow-cooked meat sauce and parmesan.',
        price: 109,
        allergens: 'gluten;milk;celery',
        img: C('35', 'webp'),
      },
      {
        sku: 'PA2',
        category: 'Pasta',
        da: 'Pasta al limone',
        en: 'Pasta al limone',
        descDa: 'Cremet citronsauce, parmesan og sort peber.',
        descEn: 'Creamy lemon sauce, parmesan and black pepper.',
        price: 105,
        allergens: 'gluten;milk',
        dietary: 'vegetarian',
        img: A('13'),
      },
      {
        sku: 'S1',
        category: 'Salater',
        da: 'Kyllingesalat',
        en: 'Chicken salad',
        descDa: 'Sprød salat, grillet kylling og dressing.',
        descEn: 'Crisp salad, grilled chicken and dressing.',
        price: 75,
        allergens: 'eggs;mustard',
        groups: 'dressing',
        img: D('5'),
      },
      {
        sku: 'D1',
        category: 'Drikke',
        da: 'Coca-Cola 0,5 l',
        en: 'Coca-Cola 0.5 l',
        price: 25,
        allergens: 'none',
        img: null,
      },
      {
        sku: 'D2',
        category: 'Drikke',
        da: 'Danskvand 0,5 l',
        en: 'Sparkling water 0.5 l',
        price: 20,
        allergens: 'none',
        dietary: 'vegan',
        img: null,
      },
    ],
  },
  {
    slug: 'demo-burger',
    name: 'Demo Burger',
    cuisines: ['burger', 'chicken'],
    street: 'Vesterbrogade 20',
    postcode: '1620',
    city: 'København V',
    lat: 55.6731,
    lng: 12.5608,
    descDa: 'Smashede burgere af dansk oksekød, sprød kylling og hjemmeskårne pommes frites.',
    descEn: 'Smashed Danish beef burgers, crispy chicken and hand-cut fries.',
    color: '#B91C1C',
    initials: 'DB',
    cover: P('102'),
    prepMinutes: 15,
    dishes: [
      {
        sku: 'B1',
        category: 'Burgere',
        da: 'Classic cheeseburger',
        en: 'Classic cheeseburger',
        descDa: 'Smashet bøf, cheddar, pickles og husets dressing.',
        descEn: 'Smashed patty, cheddar, pickles and house dressing.',
        price: 99,
        allergens: 'gluten;milk;mustard;eggs',
        img: B(''),
      },
      {
        sku: 'B2',
        category: 'Burgere',
        da: 'Double smash',
        en: 'Double smash',
        descDa: 'To bøffer, dobbelt ost og karamelliserede løg.',
        descEn: 'Two patties, double cheese and caramelised onions.',
        price: 129,
        allergens: 'gluten;milk;mustard;eggs',
        img: P('15'),
      },
      {
        sku: 'B3',
        category: 'Burgere',
        da: 'BBQ bacon burger',
        en: 'BBQ bacon burger',
        descDa: 'Bacon, røget BBQ-sauce og sprøde løgringe.',
        descEn: 'Bacon, smoky BBQ sauce and crispy onion rings.',
        price: 135,
        allergens: 'gluten;milk;mustard',
        img: P('26'),
      },
      {
        sku: 'B4',
        category: 'Burgere',
        da: 'Crispy chicken burger',
        en: 'Crispy chicken burger',
        descDa: 'Sprødstegt kyllingelår, coleslaw og chilimayo.',
        descEn: 'Fried chicken thigh, coleslaw and chili mayo.',
        price: 115,
        allergens: 'gluten;eggs;mustard',
        dietary: 'spicy_1',
        img: P('4'),
      },
      {
        sku: 'B5',
        category: 'Burgere',
        da: 'Veggie burger',
        en: 'Veggie burger',
        descDa: 'Bønnebøf, rødkål, avocado og urtemayo.',
        descEn: 'Bean patty, red cabbage, avocado and herb mayo.',
        price: 109,
        allergens: 'gluten;eggs;soybeans',
        dietary: 'vegetarian',
        img: P('107'),
      },
      {
        sku: 'B6',
        category: 'Menuer',
        da: 'Burgermenu til 2',
        en: 'Burger meal for 2',
        descDa: 'To burgere, stor pommes frites og to sodavand.',
        descEn: 'Two burgers, large fries and two soft drinks.',
        price: 249,
        allergens: 'gluten;milk;mustard;eggs',
        img: P('136'),
      },
      {
        sku: 'B7',
        category: 'Tilbehør',
        da: 'Chicken wings (8 stk.)',
        en: 'Chicken wings (8 pcs)',
        descDa: 'Glaserede wings med dip.',
        descEn: 'Glazed wings with dip.',
        price: 75,
        allergens: 'gluten;soybeans',
        dietary: 'spicy_1',
        img: A('8'),
      },
      {
        sku: 'B8',
        category: 'Tilbehør',
        da: 'Løgringe',
        en: 'Onion rings',
        descDa: 'Sprøde løgringe med aioli.',
        descEn: 'Crispy onion rings with aioli.',
        price: 39,
        allergens: 'gluten;eggs',
        dietary: 'vegetarian',
        img: P('29'),
      },
      ...drinks('B'),
    ],
  },
  {
    slug: 'demo-sushi',
    name: 'Demo Sushi',
    cuisines: ['sushi', 'japanese'],
    street: 'Nørrebrogade 20',
    postcode: '2200',
    city: 'København N',
    lat: 55.6885,
    lng: 12.5565,
    descDa: 'Sushi, sashimi og ramen lavet til bestilling.',
    descEn: 'Sushi, sashimi and ramen made to order.',
    color: '#0F766E',
    initials: 'DS',
    cover: B('13'),
    prepMinutes: 25,
    dishes: [
      {
        sku: 'SU1',
        category: 'Sushi',
        da: 'Laks dragon roll (8 stk.)',
        en: 'Salmon dragon roll (8 pcs)',
        descDa: 'Rejer i tempura, toppet med flamberet laks og rogn.',
        descEn: 'Tempura shrimp topped with seared salmon and roe.',
        price: 129,
        allergens: 'fish;crustaceans;gluten;sesame;soybeans;eggs',
        img: A('16'),
      },
      {
        sku: 'SU2',
        category: 'Sushi',
        da: 'Sushi mix (24 stk.)',
        en: 'Sushi mix (24 pcs)',
        descDa: 'Maki, nigiri og uramaki – til deling.',
        descEn: 'Maki, nigiri and uramaki – for sharing.',
        price: 299,
        allergens: 'fish;crustaceans;gluten;sesame;soybeans;eggs',
        img: P('79'),
      },
      {
        sku: 'SU3',
        category: 'Sushi',
        da: 'Maki-sæt (16 stk.)',
        en: 'Maki set (16 pcs)',
        descDa: 'Laks, tun og agurk.',
        descEn: 'Salmon, tuna and cucumber.',
        price: 149,
        allergens: 'fish;sesame;soybeans',
        img: B('10'),
      },
      {
        sku: 'SU4',
        category: 'Sushi',
        da: 'Avocado roll (8 stk.)',
        en: 'Avocado roll (8 pcs)',
        descDa: 'Avocado, agurk og sesam.',
        descEn: 'Avocado, cucumber and sesame.',
        price: 89,
        allergens: 'sesame;soybeans',
        dietary: 'vegan',
        img: A('17'),
      },
      {
        sku: 'SU5',
        category: 'Sashimi',
        da: 'Sashimi-tallerken',
        en: 'Sashimi platter',
        descDa: 'Laks, tun og hamachi, 15 skiver.',
        descEn: 'Salmon, tuna and hamachi, 15 slices.',
        price: 179,
        allergens: 'fish;soybeans',
        img: A('9'),
      },
      {
        sku: 'SU6',
        category: 'Ramen',
        da: 'Tonkotsu ramen',
        en: 'Tonkotsu ramen',
        descDa: 'Svinebouillon, chashu, æg, majs og nori.',
        descEn: 'Pork broth, chashu, egg, corn and nori.',
        price: 139,
        allergens: 'gluten;eggs;soybeans;sesame',
        img: C('9'),
      },
      {
        sku: 'SU7',
        category: 'Ramen',
        da: 'Spicy miso ramen',
        en: 'Spicy miso ramen',
        descDa: 'Misobouillon med kylling og chiliolie.',
        descEn: 'Miso broth with chicken and chili oil.',
        price: 135,
        allergens: 'gluten;eggs;soybeans;sesame',
        dietary: 'spicy_2',
        img: A('5'),
      },
      {
        sku: 'SU8',
        category: 'Småretter',
        da: 'Gyoza (6 stk.)',
        en: 'Gyoza (6 pcs)',
        descDa: 'Stegte dumplings med svinekød og dip.',
        descEn: 'Pan-fried pork dumplings with dip.',
        price: 65,
        allergens: 'gluten;soybeans;sesame',
        img: B('12'),
      },
      {
        sku: 'SU9',
        category: 'Småretter',
        da: 'Edamame & tempura',
        en: 'Edamame & tempura',
        descDa: 'Saltede edamamebønner og tempura-rejer.',
        descEn: 'Salted edamame and tempura shrimp.',
        price: 79,
        allergens: 'gluten;crustaceans;soybeans',
        img: P('57'),
      },
      {
        sku: 'SU10',
        category: 'Bowls',
        da: 'Poke bowl med laks',
        en: 'Salmon poke bowl',
        descDa: 'Ris, laks, avocado, mango og edamame.',
        descEn: 'Rice, salmon, avocado, mango and edamame.',
        price: 119,
        allergens: 'fish;sesame;soybeans',
        img: C(''),
      },
      ...drinks('SU'),
    ],
  },
  {
    slug: 'demo-thai-wok',
    name: 'Demo Thai & Wok',
    cuisines: ['thai', 'chinese', 'vietnamese'],
    street: 'Østerbrogade 50',
    postcode: '2100',
    city: 'København Ø',
    lat: 55.6985,
    lng: 12.5768,
    descDa: 'Thai karryretter, wok og nudelsupper med friske krydderurter.',
    descEn: 'Thai curries, wok dishes and noodle soups with fresh herbs.',
    color: '#15803D',
    initials: 'TW',
    cover: A('3'),
    prepMinutes: 20,
    dishes: [
      {
        sku: 'T1',
        category: 'Wok & nudler',
        da: 'Pad thai med rejer',
        en: 'Pad thai with shrimp',
        descDa: 'Risnudler, rejer, æg, peanuts og lime.',
        descEn: 'Rice noodles, shrimp, egg, peanuts and lime.',
        price: 125,
        allergens: 'crustaceans;eggs;peanuts;fish;soybeans',
        img: P('110'),
      },
      {
        sku: 'T2',
        category: 'Wok & nudler',
        da: 'Wok med oksekød og broccoli',
        en: 'Beef & broccoli stir-fry',
        descDa: 'Mørt oksekød i østerssauce med jasminris.',
        descEn: 'Tender beef in oyster sauce with jasmine rice.',
        price: 129,
        allergens: 'gluten;soybeans;molluscs',
        img: C('8'),
      },
      {
        sku: 'T3',
        category: 'Wok & nudler',
        da: 'Stegte nudler med kylling',
        en: 'Fried noodles with chicken',
        descDa: 'Ægnudler, kylling og grøntsager.',
        descEn: 'Egg noodles, chicken and vegetables.',
        price: 115,
        allergens: 'gluten;eggs;soybeans',
        img: C('8', 'webp'),
      },
      {
        sku: 'T4',
        category: 'Karry',
        da: 'Grøn karry med kylling',
        en: 'Green curry with chicken',
        descDa: 'Kokosmælk, thai-basilikum og aubergine.',
        descEn: 'Coconut milk, Thai basil and aubergine.',
        price: 129,
        allergens: 'fish',
        dietary: 'spicy_2',
        img: P('54'),
      },
      {
        sku: 'T5',
        category: 'Karry',
        da: 'Rød karry med and',
        en: 'Red curry with duck',
        descDa: 'Rød karry med and, ananas og tomat.',
        descEn: 'Red curry with duck, pineapple and tomato.',
        price: 145,
        allergens: 'fish',
        dietary: 'spicy_2',
        img: B('14'),
      },
      {
        sku: 'T6',
        category: 'Karry',
        da: 'Panang karry med tofu',
        en: 'Panang curry with tofu',
        descDa: 'Cremet panang med tofu og grøntsager.',
        descEn: 'Creamy panang with tofu and vegetables.',
        price: 119,
        allergens: 'soybeans;peanuts',
        dietary: 'vegan;spicy_1',
        img: C('7'),
      },
      {
        sku: 'T7',
        category: 'Supper',
        da: 'Tom yum med rejer',
        en: 'Tom yum with shrimp',
        descDa: 'Syrlig og stærk suppe med citrongræs.',
        descEn: 'Hot and sour soup with lemongrass.',
        price: 99,
        allergens: 'crustaceans;fish',
        dietary: 'spicy_3',
        img: D('12'),
      },
      {
        sku: 'T8',
        category: 'Supper',
        da: 'Pho bo',
        en: 'Pho bo',
        descDa: 'Vietnamesisk oksebouillon med risnudler og urter.',
        descEn: 'Vietnamese beef broth with rice noodles and herbs.',
        price: 119,
        allergens: 'fish;soybeans',
        img: A('6'),
      },
      {
        sku: 'T9',
        category: 'Forretter',
        da: 'Forårsruller (4 stk.)',
        en: 'Spring rolls (4 pcs)',
        descDa: 'Sprøde forårsruller med sød chilisauce.',
        descEn: 'Crispy spring rolls with sweet chili sauce.',
        price: 55,
        allergens: 'gluten;soybeans',
        dietary: 'vegan',
        img: C('6'),
      },
      {
        sku: 'T10',
        category: 'Forretter',
        da: 'Dim sum-kurv',
        en: 'Dim sum basket',
        descDa: 'Har gow, siu mai og grøntsagsdumplings.',
        descEn: 'Har gow, siu mai and vegetable dumplings.',
        price: 89,
        allergens: 'gluten;crustaceans;soybeans;sesame',
        img: D('3'),
      },
      ...drinks('T'),
    ],
  },
  {
    slug: 'demo-mezze',
    name: 'Demo Mezze & Grill',
    cuisines: ['middle_eastern', 'kebab', 'grill'],
    street: 'Falkoner Allé 1',
    postcode: '2000',
    city: 'Frederiksberg',
    lat: 55.6812,
    lng: 12.5342,
    descDa: 'Shawarma fra spyddet, falafel, hummus og grillspyd.',
    descEn: 'Shawarma from the spit, falafel, hummus and grilled skewers.',
    color: '#A16207',
    initials: 'MG',
    cover: A('7'),
    prepMinutes: 15,
    dishes: [
      {
        sku: 'M1',
        category: 'Ruller & pita',
        da: 'Shawarma-rulle',
        en: 'Shawarma wrap',
        descDa: 'Kylling fra spyddet, pickles, hvidløgsdressing.',
        descEn: 'Chicken from the spit, pickles, garlic sauce.',
        price: 79,
        allergens: 'gluten;sesame;eggs',
        dietary: 'halal',
        img: P('30'),
      },
      {
        sku: 'M2',
        category: 'Ruller & pita',
        da: 'Falafel-pita',
        en: 'Falafel pita',
        descDa: 'Falafel, tahin, salat og syltede løg.',
        descEn: 'Falafel, tahini, salad and pickled onions.',
        price: 69,
        allergens: 'gluten;sesame',
        dietary: 'vegan',
        img: P('139'),
      },
      {
        sku: 'M3',
        category: 'Tallerkener',
        da: 'Mixed grill',
        en: 'Mixed grill',
        descDa: 'Lammekofta, kyllingespyd, bulgur og grillede tomater.',
        descEn: 'Lamb kofta, chicken skewer, bulgur and grilled tomatoes.',
        price: 169,
        allergens: 'gluten;milk',
        dietary: 'halal',
        img: A('2', 'jpg'),
      },
      {
        sku: 'M4',
        category: 'Tallerkener',
        da: 'Kebabtallerken',
        en: 'Kebab plate',
        descDa: 'Kebab, ris, salat, hummus og brød.',
        descEn: 'Kebab, rice, salad, hummus and bread.',
        price: 139,
        allergens: 'gluten;sesame;milk',
        dietary: 'halal',
        img: P('96'),
      },
      {
        sku: 'M5',
        category: 'Tallerkener',
        da: 'Grillet kylling med safranris',
        en: 'Grilled chicken with saffron rice',
        descDa: 'Marineret kylling, safranris og salat.',
        descEn: 'Marinated chicken, saffron rice and salad.',
        price: 129,
        allergens: 'milk',
        dietary: 'halal',
        img: A('1'),
      },
      {
        sku: 'M6',
        category: 'Mezze',
        da: 'Mezze til 2',
        en: 'Mezze for 2',
        descDa: 'Hummus, falafel, tabbouleh, vindrueblade og pita.',
        descEn: 'Hummus, falafel, tabbouleh, vine leaves and pita.',
        price: 189,
        allergens: 'gluten;sesame',
        dietary: 'vegetarian',
        img: C('13', 'webp'),
      },
      {
        sku: 'M7',
        category: 'Mezze',
        da: 'Falafeltallerken',
        en: 'Falafel plate',
        descDa: 'Falafel, hummus, tabbouleh og fladbrød.',
        descEn: 'Falafel, hummus, tabbouleh and flatbread.',
        price: 109,
        allergens: 'gluten;sesame',
        dietary: 'vegan',
        img: A('11'),
      },
      {
        sku: 'M8',
        category: 'Mezze',
        da: 'Hummus med kylling og pita',
        en: 'Hummus with chicken and pita',
        descDa: 'Cremet hummus, grillet kylling og varmt brød.',
        descEn: 'Creamy hummus, grilled chicken and warm bread.',
        price: 95,
        allergens: 'gluten;sesame',
        img: C('2'),
      },
      ...drinks('M'),
    ],
  },
  {
    slug: 'demo-curry-house',
    name: 'Demo Curry House',
    cuisines: ['indian'],
    street: 'Amagerbrogade 100',
    postcode: '2300',
    city: 'København S',
    lat: 55.6615,
    lng: 12.6035,
    descDa: 'Nordindiske karryretter fra tandoor-ovnen, biryani og friskbagt naan.',
    descEn: 'North Indian curries from the tandoor, biryani and fresh naan.',
    color: '#9A3412',
    initials: 'CH',
    cover: C('18', 'webp'),
    prepMinutes: 25,
    dishes: [
      {
        sku: 'I1',
        category: 'Karry',
        da: 'Butter chicken',
        en: 'Butter chicken',
        descDa: 'Tandoorikylling i cremet tomat- og smørsauce.',
        descEn: 'Tandoori chicken in a creamy tomato butter sauce.',
        price: 139,
        allergens: 'milk;nuts',
        dietary: 'spicy_1',
        img: P('70'),
      },
      {
        sku: 'I2',
        category: 'Karry',
        da: 'Lam rogan josh',
        en: 'Lamb rogan josh',
        descDa: 'Mørt lam i aromatisk karry.',
        descEn: 'Tender lamb in an aromatic curry.',
        price: 155,
        allergens: 'milk',
        dietary: 'spicy_2;halal',
        img: B('8'),
      },
      {
        sku: 'I3',
        category: 'Karry',
        da: 'Dal tadka',
        en: 'Dal tadka',
        descDa: 'Gule linser med spidskommen og hvidløg.',
        descEn: 'Yellow lentils with cumin and garlic.',
        price: 99,
        allergens: 'none',
        dietary: 'vegan',
        img: P('75'),
      },
      {
        sku: 'I4',
        category: 'Fra tandoor',
        da: 'Tandoori kylling',
        en: 'Tandoori chicken',
        descDa: 'Halv kylling marineret i yoghurt og krydderier.',
        descEn: 'Half chicken marinated in yoghurt and spices.',
        price: 145,
        allergens: 'milk',
        dietary: 'halal',
        img: P('58'),
      },
      {
        sku: 'I5',
        category: 'Ris',
        da: 'Kyllinge-biryani',
        en: 'Chicken biryani',
        descDa: 'Basmatiris med safran, kylling og raita.',
        descEn: 'Saffron basmati rice with chicken and raita.',
        price: 149,
        allergens: 'milk;nuts',
        img: P('67'),
      },
      {
        sku: 'I6',
        category: 'Menuer',
        da: 'Thali for 1',
        en: 'Thali for 1',
        descDa: 'Tre karryretter, ris, naan og raita.',
        descEn: 'Three curries, rice, naan and raita.',
        price: 179,
        allergens: 'gluten;milk',
        img: C('7', 'webp'),
      },
      {
        sku: 'I7',
        category: 'Menuer',
        da: 'Familiebakke til 4',
        en: 'Family tray for 4',
        descDa: 'Fire karryretter, ris, naan og samosaer.',
        descEn: 'Four curries, rice, naan and samosas.',
        price: 549,
        allergens: 'gluten;milk;nuts',
        img: P('81'),
      },
      {
        sku: 'I8',
        category: 'Forretter',
        da: 'Samosa (2 stk.)',
        en: 'Samosa (2 pcs)',
        descDa: 'Sprøde samosaer med kartoffel og ærter.',
        descEn: 'Crispy samosas with potato and peas.',
        price: 49,
        allergens: 'gluten',
        dietary: 'vegan',
        img: P('59'),
      },
      ...drinks('I'),
    ],
  },
  {
    slug: 'demo-taqueria',
    name: 'Demo Taqueria',
    cuisines: ['mexican'],
    street: 'Valby Langgade 50',
    postcode: '2500',
    city: 'Valby',
    lat: 55.6642,
    lng: 12.5105,
    descDa: 'Tacos, burritos og nachos med hjemmelavet salsa og guacamole.',
    descEn: 'Tacos, burritos and nachos with homemade salsa and guacamole.',
    color: '#BE123C',
    initials: 'DT',
    cover: B('3'),
    prepMinutes: 15,
    dishes: [
      {
        sku: 'X1',
        category: 'Tacos',
        da: 'Tacos med pulled pork (3 stk.)',
        en: 'Pulled pork tacos (3 pcs)',
        descDa: 'Majstortillas, pulled pork, guacamole og koriander.',
        descEn: 'Corn tortillas, pulled pork, guacamole and coriander.',
        price: 109,
        allergens: 'none',
        img: P('120'),
      },
      {
        sku: 'X2',
        category: 'Burritos',
        da: 'Burrito med kylling',
        en: 'Chicken burrito',
        descDa: 'Ris, bønner, kylling, ost og salsa.',
        descEn: 'Rice, beans, chicken, cheese and salsa.',
        price: 115,
        allergens: 'gluten;milk',
        img: P('13'),
      },
      {
        sku: 'X3',
        category: 'Til deling',
        da: 'Nachos & taco-bakke',
        en: 'Nachos & taco tray',
        descDa: 'Nachos, tacos, pommes frites og dips – til 2.',
        descEn: 'Nachos, tacos, fries and dips – for 2.',
        price: 219,
        allergens: 'gluten;milk',
        img: B('3'),
      },
      {
        sku: 'X4',
        category: 'Til deling',
        da: 'Grillet kylling med ris og bønner',
        en: 'Grilled chicken with rice and beans',
        descDa: 'Halv kylling, mexicanske ris og sorte bønner.',
        descEn: 'Half chicken, Mexican rice and black beans.',
        price: 149,
        allergens: 'none',
        img: D('7'),
      },
      {
        sku: 'X5',
        category: 'Dessert',
        da: 'Churros med chokolade',
        en: 'Churros with chocolate',
        descDa: 'Kanelsukker og varm chokoladesauce.',
        descEn: 'Cinnamon sugar and warm chocolate sauce.',
        price: 55,
        allergens: 'gluten;milk;eggs',
        dietary: 'vegetarian',
        img: D('11'),
      },
      ...drinks('X'),
    ],
  },
  {
    slug: 'demo-cafe',
    name: 'Demo Café & Bageri',
    cuisines: ['bakery', 'breakfast', 'dessert'],
    street: 'Vesterbrogade 1',
    postcode: '1620',
    city: 'København V',
    lat: 55.6747,
    lng: 12.5655,
    descDa: 'Morgenmad, bagels, sandwiches, kager og specialkaffe hele dagen.',
    descEn: 'Breakfast, bagels, sandwiches, cakes and specialty coffee all day.',
    color: '#7C2D12',
    initials: 'CB',
    cover: P('130'),
    prepMinutes: 10,
    dishes: [
      {
        sku: 'C1',
        category: 'Morgenmad',
        da: 'Brunchtallerken',
        en: 'Brunch plate',
        descDa: 'Croissant, yoghurt, frugt, æg og avocado.',
        descEn: 'Croissant, yoghurt, fruit, egg and avocado.',
        price: 139,
        allergens: 'gluten;milk;eggs',
        dietary: 'vegetarian',
        img: P('90'),
      },
      {
        sku: 'C2',
        category: 'Morgenmad',
        da: 'Vafler med frugt',
        en: 'Waffles with fruit',
        descDa: 'Belgiske vafler, bær og ahornsirup.',
        descEn: 'Belgian waffles, berries and maple syrup.',
        price: 85,
        allergens: 'gluten;milk;eggs',
        dietary: 'vegetarian',
        img: C('1', 'webp'),
      },
      {
        sku: 'C3',
        category: 'Bagels & sandwich',
        da: 'Bagel med laks',
        en: 'Salmon bagel',
        descDa: 'Røget laks, flødeost, agurk og rødløg.',
        descEn: 'Smoked salmon, cream cheese, cucumber and red onion.',
        price: 89,
        allergens: 'gluten;milk;fish;sesame',
        img: P('38'),
      },
      {
        sku: 'C4',
        category: 'Bagels & sandwich',
        da: 'Bagel med bacon og æg',
        en: 'Bacon & egg bagel',
        descDa: 'Sprød bacon, spejlæg og cheddar.',
        descEn: 'Crispy bacon, fried egg and cheddar.',
        price: 85,
        allergens: 'gluten;milk;eggs;sesame',
        img: P('34'),
      },
      {
        sku: 'C5',
        category: 'Bagels & sandwich',
        da: 'Italiensk sandwich',
        en: 'Italian sub',
        descDa: 'Salami, skinke, provolone og grøntsager.',
        descEn: 'Salami, ham, provolone and vegetables.',
        price: 95,
        allergens: 'gluten;milk;mustard',
        img: A('', 'jpg'),
      },
      {
        sku: 'C6',
        category: 'Bagels & sandwich',
        da: 'Toast & salat',
        en: 'Toasted panini & salad',
        descDa: 'Grillet panini med kylling og en lille salat.',
        descEn: 'Grilled chicken panini with a side salad.',
        price: 99,
        allergens: 'gluten;milk;eggs',
        img: P('46'),
      },
      {
        sku: 'C7',
        category: 'Kager',
        da: 'Kanelsnegl',
        en: 'Cinnamon roll',
        descDa: 'Dagens kanelsnegl med glasur.',
        descEn: 'Today’s cinnamon roll with icing.',
        price: 35,
        allergens: 'gluten;milk;eggs',
        dietary: 'vegetarian',
        img: P('125'),
      },
      {
        sku: 'C8',
        category: 'Kager',
        da: 'Red velvet kage',
        en: 'Red velvet cake',
        descDa: 'Et stykke red velvet med flødeostcreme.',
        descEn: 'A slice of red velvet with cream cheese frosting.',
        price: 49,
        allergens: 'gluten;milk;eggs',
        dietary: 'vegetarian',
        img: P('129'),
      },
      {
        sku: 'C9',
        category: 'Kager',
        da: 'Kageboks (6 stk.)',
        en: 'Pastry box (6 pcs)',
        descDa: 'Udvalg af dagens kager og cookies.',
        descEn: 'A selection of today’s pastries and cookies.',
        price: 149,
        allergens: 'gluten;milk;eggs;nuts',
        dietary: 'vegetarian',
        img: P('14'),
      },
      {
        sku: 'C10',
        category: 'Kaffe',
        da: 'Caffè latte',
        en: 'Caffè latte',
        descDa: 'Dobbelt espresso med skummet mælk.',
        descEn: 'Double espresso with steamed milk.',
        price: 42,
        allergens: 'milk',
        dietary: 'vegetarian',
        variants: 'Lille=42*;Stor=49',
        img: P('124'),
      },
      {
        ...COLA,
        sku: 'C-D1',
        category: 'Drikke',
        da: 'Friskpresset juice',
        en: 'Fresh juice',
        price: 45,
        dietary: 'vegan',
      },
    ],
  },
];

const DEMO_ZONES: CreateZoneBody[] = [
  {
    kind: 'radius',
    name: 'Nærzone (3 km)',
    radiusM: 3000,
    deliveryFeeOre: 2900,
    minOrderOre: 10000,
    extraMinutes: 0,
    priority: 0,
    active: true,
  },
  {
    kind: 'radius',
    name: 'Ydre zone (7 km)',
    radiusM: 7000,
    deliveryFeeOre: 4900,
    minOrderOre: 20000,
    extraMinutes: 10,
    priority: 1,
    active: true,
  },
];

const csvCell = (v: string | number | undefined) => {
  const s = v === undefined ? '' : String(v);
  return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

function menuCsv(dishes: Dish[]): string {
  const head =
    'category;sku;name_da;name_en;description_da;description_en;price;allergens;dietary;variants;modifier_groups';
  const rows = dishes.map((d) =>
    [
      d.category,
      d.sku,
      d.da,
      d.en,
      d.descDa,
      d.descEn,
      d.price,
      d.allergens ?? 'none',
      d.dietary,
      d.variants,
      d.groups,
    ]
      .map(csvCell)
      .join(';'),
  );
  return [head, ...rows].join('\n');
}

/** Drinks have no photo in the folder: a drawn can of soda or bottle of sparkling water. */
function drinkPng(name: string): Promise<Buffer> {
  const water = /danskvand/i.test(name);
  const bubbles = [
    [330, 560, 9],
    [452, 610, 7],
    [380, 660, 11],
    [430, 500, 6],
    [350, 440, 7],
  ]
    .map(([x, y, r]) => `<circle cx="${x}" cy="${y}" r="${r}" fill="#fff" opacity=".7"/>`)
    .join('');
  const bottle = `
    <rect x="362" y="130" width="76" height="44" rx="8" fill="#1D4ED8"/>
    <path d="M368 174h64v70c0 40 48 60 48 120v270c0 24-16 40-40 40h-80c-24 0-40-16-40-40V364c0-60 48-80 48-120z" fill="#BAE6FD" stroke="#7DD3FC" stroke-width="6"/>
    <path d="M320 430h160v110H320z" fill="#fff" opacity=".9"/>
    <path d="M400 446c18 24 28 38 28 52a28 28 0 0 1-56 0c0-14 10-28 28-52z" fill="#0EA5E9"/>`;
  const can = `
    <path d="M318 190h164l18 40v400l-18 40H318l-18-40V230z" fill="#EA580C"/>
    <path d="M318 190h164l18 40H300zM300 630h200l-18 40H318z" fill="#D6D3D1"/>
    <ellipse cx="400" cy="190" rx="82" ry="14" fill="#E7E5E4"/>
    <path d="M300 500c70-70 130 40 200-40v90c-70 80-130-30-200 40z" fill="#FED7AA"/>
    <path d="M324 240h22v380h-22z" fill="#fff" opacity=".35"/>`;
  return sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1200" viewBox="0 0 800 800">
        <rect width="800" height="800" fill="${water ? '#E0F2FE' : '#FFEDD5'}"/>
        <ellipse cx="400" cy="690" rx="170" ry="22" fill="#1C1917" opacity=".12"/>
        ${water ? bottle + bubbles : can}
      </svg>`,
    ),
  )
    .png()
    .toBuffer();
}

/** A round logo with the restaurant's initials (no third-party branding). */
async function logoPng(color: string, initials: string): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512">
    <rect width="512" height="512" fill="${color}"/>
    <circle cx="256" cy="256" r="200" fill="none" stroke="#fff" stroke-width="14" opacity="0.9"/>
    <text x="256" y="300" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="150" font-weight="700" fill="#fff">${initials}</text>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

/** Upload → process → ready, as the back office does, but in-process. Returns the media id. */
async function insetCrop(input: Buffer): Promise<Buffer> {
  const cut = await sharp(input).rotate().trim({ background: '#ffffff', threshold: 40 }).toBuffer();
  const { width = 0, height = 0 } = await sharp(cut).metadata();
  const dx = Math.round(width * 0.04);
  const dy = Math.round(height * 0.04);
  return sharp(cut)
    .extract({ left: dx, top: dy, width: width - 2 * dx, height: height - 2 * dy })
    .toBuffer();
}

async function storeImage(
  db: Db,
  storage: ObjectStorage,
  restaurantId: string,
  purpose: MediaPurpose,
  input: Buffer,
): Promise<string> {
  // A sensible upload: at most 1600 px and a high-quality JPEG (originals here are up to 2880 px).
  // Covers: cut away the plain white/grey borders some photos have, or the banner shows bands.
  // Then a 4 % inset removes the textured edges (marble, table cloth) that trim leaves behind.
  const trimmed = purpose === 'cover' ? await insetCrop(input) : input;
  const body = await sharp(trimmed)
    .rotate()
    .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 86 })
    .toBuffer();
  const id = uuidv7();
  const key = originalKey(await mediaFolder(db, restaurantId), purpose, id);
  await storage.put(key, body, 'image/jpeg');
  await db.insert(media).values({
    id,
    restaurantId,
    purpose,
    status: 'processing',
    contentType: 'image/jpeg',
    declaredBytes: body.length,
    uploadedBytes: body.length,
    originalKey: key,
  });
  const outcome = await processMedia({ db, storage }, id);
  if (outcome !== 'ready')
    throw new Error(`Image processing ${outcome} for ${purpose} of ${restaurantId}`);
  return id;
}

/** The core catalogue plus the extra dishes and restaurants from `demo-food-extra.ts`. */
const CATALOGUE: DemoRestaurant[] = [
  ...RESTAURANTS.map((r) => ({ ...r, dishes: [...r.dishes, ...(EXTRA_DISHES[r.slug] ?? [])] })),
  ...EXTRA_RESTAURANTS,
];

/** `owner`: a city owner's `local` (own merchant); without it the demo merchant runs it. */
const ALL: (DemoRestaurant & { owner?: string })[] = [
  ...CATALOGUE,
  ...buildCityRestaurants<Dish, DemoRestaurant>(CATALOGUE),
];

type Membership = { merchantId: string; ownerId: string };

/**
 * The city owners: user (verified email), merchant (verified, CVR verified) with a verified POS
 * terminal, and the owner membership. Existing ones are reused.
 */
async function ensureCityOwners(
  db: Db,
  memberships: ReturnType<typeof createMembershipService>,
): Promise<Map<string, Membership>> {
  const passwordHash = await hash(DEMO.password);
  const out = new Map<string, Membership>();
  for (const o of DEMO.cityOwners) {
    const email = `${o.local}@${DEMO.domain}`;
    let [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    user ??= (
      await db
        .insert(users)
        .values({
          email,
          emailVerifiedAt: new Date(),
          passwordHash,
          firstName: o.firstName,
          lastName: o.lastName,
        })
        .returning()
    )[0]!;
    let [merchant] = await db.select().from(merchants).where(eq(merchants.cvr, o.cvr)).limit(1);
    if (!merchant) {
      [merchant] = await db
        .insert(merchants)
        .values({
          legalName: o.legalName,
          cvr: o.cvr,
          cvrVerified: true,
          status: 'verified',
          verifiedAt: new Date(),
          addressStreet: o.street,
          addressPostcode: o.postcode,
          addressCity: o.city,
          contactEmail: email,
        })
        .returning();
      const serialNo = cityTerminalSerial(o.cvr);
      const invoiceNo = `INV-CITY-${o.cvr}`;
      await db.insert(soldTerminals).values({
        provider: 'default',
        serialNo,
        invoiceNo,
        soldToCvr: o.cvr,
        importedBatchId: uuidv7(),
      });
      await db.insert(posDevices).values({
        merchantId: merchant!.id,
        provider: 'default',
        serialNo,
        invoiceNo,
        status: 'verified',
        matchResult: 'match',
      });
      await memberships.addMember({ merchantId: merchant!.id, userId: user.id, isOwner: true });
    }
    out.set(o.local, { merchantId: merchant!.id, ownerId: user.id });
  }
  return out;
}

/** Test customers in Aarhus and Odense: verified phone, and a saved address when possible. */
async function ensureCityCustomers(
  db: Db,
  addresses: ReturnType<typeof createAddressService> | null,
): Promise<string[]> {
  const passwordHash = await hash(DEMO.password);
  const lines: string[] = [];
  for (const c of DEMO.cityCustomers) {
    const email = `${c.local}@${DEMO.domain}`;
    let [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    if (!user) {
      [user] = await db
        .insert(users)
        .values({
          email,
          emailVerifiedAt: new Date(),
          passwordHash,
          firstName: c.firstName,
          lastName: c.lastName,
          phoneE164: c.phone,
          phoneVerifiedAt: new Date(),
        })
        .returning();
      await db.insert(customers).values({ userId: user!.id });
      if (addresses) {
        try {
          const [hit] = await addresses.autocomplete(c.address);
          if (hit) {
            await createCustomerAddressService({ db, addresses }).create(user!.id, {
              providerId: hit.id,
              label: 'Hjem',
            });
          }
        } catch (err) {
          console.warn(`  (no saved address for ${email}: ${(err as Error).message})`);
        }
      }
    }
    lines.push(`  ${email.padEnd(28)} phone ${c.phone}   home: ${c.address}`);
  }
  return lines;
}

/** Offer banners for the home page: a 16:9 webp in public storage plus a row in `banners`. */
async function seedBanners(
  db: Db,
  storage: ObjectStorage,
  read: (file: string) => Promise<Buffer>,
  publicBase: string,
): Promise<number> {
  let added = 0;
  for (const [i, b] of BANNERS.entries()) {
    const [existing] = await db
      .select({ id: banners.id })
      .from(banners)
      .where(eq(banners.titleDa, b.titleDa))
      .limit(1);
    if (existing) continue;
    const key = `${PUBLIC_PREFIX}platform/banners/demo-${i + 1}.webp`;
    const body = await sharp(await read(b.image))
      .rotate()
      .resize(1600, 900, { fit: 'cover' })
      .webp({ quality: 80 })
      .toBuffer();
    await storage.put(key, body, 'image/webp', VARIANT_CACHE_CONTROL);
    await db.insert(banners).values({
      titleDa: b.titleDa,
      titleEn: b.titleEn,
      imageUrl: `${publicBase.replace(/\/$/, '')}/${key}`,
      linkUrl: b.link,
      startsAt: new Date(Date.now() - 60_000),
      sort: i,
    });
    added++;
  }
  return added;
}

/** The ready image attached to an entity whose files really exist (the dev seed's logo is a placeholder). */
async function hasRealImage(
  db: Db,
  storage: ObjectStorage,
  type: MediaAttachmentType,
  entityId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: media.id, variants: media.variants })
    .from(media)
    .where(
      and(
        eq(media.attachedToType, type),
        eq(media.attachedToId, entityId),
        eq(media.status, 'ready'),
      ),
    )
    .limit(1);
  if (!row) return false;
  const thumb = row.variants?.thumb?.webp.key;
  return !!thumb && (await storage.head(thumb)) !== null;
}

async function main() {
  const env = loadEnv();
  if (env.NODE_ENV === 'production') {
    console.error('Refusing to seed demo data in production.');
    process.exit(1);
  }
  const alwaysOpen = process.argv.includes('--always-open');
  const refreshCovers = process.argv.includes('--refresh-covers');
  const resetHours = alwaysOpen || process.argv.includes('--normal-hours');
  const folderArg = process.argv.find((a) => a.startsWith('--images='));
  const folder = resolve(
    folderArg ? folderArg.slice('--images='.length) : join(process.cwd(), '..', 'food-images'),
  );
  const pool = createPool(env.DATABASE_URL, 2);
  const db = createDb(pool);
  const redis = createRedis(env.REDIS_URL, 'seed-food');
  const storage = createObjectStorage(env);
  const menu = createMenuService({ db, redis });
  const imports = createMenuImportService({ db, menu });
  const zones = createZoneService({ db });
  const memberships = createMembershipService({
    db,
    access: createAccessService({ db, redis }),
  });
  const addressProvider = createAddressProvider(env);
  const addresses =
    addressProvider instanceof UnconfiguredAddressProvider
      ? null
      : createAddressService({ db, redis, provider: addressProvider });

  try {
    const [owner] = await db
      .select()
      .from(users)
      .where(eq(users.email, `owner@${DEMO.domain}`))
      .limit(1);
    const [merchant] = await db
      .select()
      .from(merchants)
      .where(eq(merchants.cvr, DEMO.merchantCvr))
      .limit(1);
    if (!owner || !merchant) {
      console.error('Run `npm run db:seed:dev` first (the demo merchant and owner are missing).');
      process.exit(1);
    }
    const read = (file: string) => readFile(join(folder, file));
    // Fail before writing anything if a photo is missing.
    const missing: string[] = [];
    for (const file of [
      ...ALL.flatMap((r) => [r.cover, ...r.dishes.map((d) => d.img)]),
      ...BANNERS.map((b) => b.image),
    ]) {
      if (file) await read(file).catch(() => missing.push(file));
    }
    if (missing.length) {
      console.error(`Missing photos in ${folder}:\n  ${missing.join('\n  ')}`);
      process.exit(1);
    }
    let photos = 0;
    const cityOwners = await ensureCityOwners(db, memberships);
    const demoMembership: Membership = { merchantId: merchant.id, ownerId: owner.id };

    for (const r of ALL) {
      const runBy = r.owner ? cityOwners.get(r.owner)! : demoMembership;
      let [row] = await db.select().from(restaurants).where(eq(restaurants.slug, r.slug)).limit(1);
      if (!row) {
        [row] = await db
          .insert(restaurants)
          .values({
            merchantId: runBy.merchantId,
            name: r.name,
            slug: r.slug,
            phone: '+4533123456',
            addressStreet: r.street,
            addressPostcode: r.postcode,
            addressCity: r.city,
            location: { lng: r.lng, lat: r.lat },
          })
          .returning();
        await db.insert(openingHours).values(
          [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
            restaurantId: row!.id,
            weekday,
            opensAt: '10:00',
            closesAt: '23:00',
          })),
        );
      }
      const restaurant = row!;
      await db
        .update(restaurants)
        .set({
          name: r.name,
          descriptionDa: r.descDa,
          descriptionEn: r.descEn,
          addressStreet: r.street,
          addressPostcode: r.postcode,
          addressCity: r.city,
          location: { lng: r.lng, lat: r.lat },
          currentPrepMinutes: r.prepMinutes,
        })
        .where(eq(restaurants.id, restaurant.id));
      await db
        .insert(restaurantCuisines)
        .values(r.cuisines.map((cuisineCode) => ({ restaurantId: restaurant.id, cuisineCode })))
        .onConflictDoNothing();
      const hours = await db
        .select()
        .from(openingHours)
        .where(eq(openingHours.restaurantId, restaurant.id));
      // `--always-open`: all day, every day (for testing at any hour; 00:00–24:00 means all day).
      if (alwaysOpen)
        await db.delete(openingHours).where(eq(openingHours.restaurantId, restaurant.id));
      if (hours.length === 0 || resetHours) {
        await db.insert(openingHours).values(
          [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
            restaurantId: restaurant.id,
            weekday,
            opensAt: alwaysOpen ? '00:00' : '10:00',
            closesAt: alwaysOpen ? '24:00' : '23:00',
          })),
        );
      }

      const scope = { restaurantId: restaurant.id, merchantId: restaurant.merchantId };
      // Modifier groups the dishes refer to (the CSV import cannot create them).
      for (const code of groupCodesOf(r.dishes)) {
        const [group] = await db
          .select({ id: modifierGroups.id })
          .from(modifierGroups)
          .where(and(eq(modifierGroups.restaurantId, restaurant.id), eq(modifierGroups.code, code)))
          .limit(1);
        const def = DEMO_MODIFIER_GROUPS.find((g) => g.code === code);
        if (!group && def) await menu.createGroup(scope, def, SYSTEM_ACTOR);
      }
      // Throws IMPORT_INVALID (nothing changed) if a row is wrong.
      await imports.run(
        scope,
        { format: 'csv', body: menuCsv(r.dishes), dryRun: false, mode: 'merge' },
        SYSTEM_ACTOR,
        runBy.ownerId,
      );

      // Dish photos.
      const items = await db
        .select({ id: menuItems.id, sku: menuItems.sku })
        .from(menuItems)
        .where(and(eq(menuItems.restaurantId, restaurant.id), isNull(menuItems.deletedAt)));
      for (const dish of r.dishes) {
        const drawn = !dish.img && dish.category === 'Drikke';
        if (!dish.img && !drawn) continue;
        const item = items.find((i) => i.sku === dish.sku);
        if (!item || (await hasRealImage(db, storage, 'menu_item', item.id))) continue;
        const id = await storeImage(
          db,
          storage,
          restaurant.id,
          'menu_item',
          dish.img ? await read(dish.img) : await drinkPng(dish.da),
        );
        await db.transaction((tx) =>
          attachMedia(tx, {
            mediaId: id,
            restaurantId: restaurant.id,
            type: 'menu_item',
            entityId: item.id,
          }),
        );
        photos++;
      }
      // Cover and logo.
      if (refreshCovers || !(await hasRealImage(db, storage, 'restaurant_cover', restaurant.id))) {
        const id = await storeImage(db, storage, restaurant.id, 'cover', await read(r.cover));
        await db.transaction((tx) =>
          attachMedia(tx, {
            mediaId: id,
            restaurantId: restaurant.id,
            type: 'restaurant_cover',
            entityId: restaurant.id,
          }),
        );
        photos++;
      }
      if (!(await hasRealImage(db, storage, 'restaurant_logo', restaurant.id))) {
        const id = await storeImage(
          db,
          storage,
          restaurant.id,
          'logo',
          await logoPng(r.color, r.initials),
        );
        await db.transaction((tx) =>
          attachMedia(tx, {
            mediaId: id,
            restaurantId: restaurant.id,
            type: 'restaurant_logo',
            entityId: restaurant.id,
          }),
        );
      }

      if (
        (
          await db
            .select({ id: deliveryZones.id })
            .from(deliveryZones)
            .where(eq(deliveryZones.restaurantId, restaurant.id))
        ).length === 0
      ) {
        for (const zone of DEMO_ZONES) await zones.create(scope, zone, SYSTEM_ACTOR);
      }
      await db.update(restaurants).set({ status: 'live' }).where(eq(restaurants.id, restaurant.id));
      await bumpMenuVersion(redis, restaurant.id);
      const city = `${r.postcode} ${r.city}`;
      console.log(
        `  ${r.name.padEnd(24)} live  ${String(r.dishes.length).padStart(2)} dishes  ${city.padEnd(18)} /r/${r.slug}`,
      );
    }
    const customerLines = await ensureCityCustomers(db, addresses);
    const bannerCount = env.MEDIA_PUBLIC_BASE_URL
      ? await seedBanners(db, storage, read, env.MEDIA_PUBLIC_BASE_URL)
      : 0;
    console.log(
      `\nFood catalogue ready: ${ALL.length} restaurants, ${photos} new photos processed, ${bannerCount} new banners.`,
    );
    console.log(`\nRestaurant owners (password ${DEMO.password}):`);
    console.log(
      `  ${`owner@${DEMO.domain}`.padEnd(28)} Demo Restaurant ApS (the Copenhagen catalogue)`,
    );
    for (const o of DEMO.cityOwners) {
      const names = ALL.filter((r) => r.owner === o.local)
        .map((r) => r.name)
        .join(', ');
      console.log(`  ${`${o.local}@${DEMO.domain}`.padEnd(28)} ${o.legalName}: ${names}`);
    }
    console.log(`\nTest customers (password ${DEMO.password}):`);
    console.log(`  ${`customer@${DEMO.domain}`.padEnd(28)} phone ${DEMO.customerPhone}`);
    for (const line of customerLines) console.log(line);
  } finally {
    await pool.end();
    redis.disconnect();
  }
}

await main();
