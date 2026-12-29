/**
 * Demo restaurants outside the Copenhagen catalogue for `seed-food.ts`: Aarhus, Odense and two more
 * in Copenhagen, each owned by its own merchant (`DEMO.cityOwners`). Their menus reuse dishes (and
 * photos) of the core catalogue. Addresses and coordinates are real access addresses from the
 * address register (looked up on 2026-12-11), so address search, zones and discovery line up.
 */

/** The fields of a catalogue dish this file needs. */
interface DishLike {
  sku: string;
  groups?: string;
}

interface RestaurantLike<D extends DishLike> {
  slug: string;
  cover: string;
  dishes: D[];
}

export interface CityRestaurantSpec {
  slug: string;
  name: string;
  /** `local` part of the owner's email in `DEMO.cityOwners`. */
  owner: string;
  /** Dishes taken from catalogue restaurants (all of them, or the listed SKUs). */
  from: { slug: string; skus?: string[] }[];
  /** Cover photo of this catalogue restaurant. */
  coverFrom: string;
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
  prepMinutes: number;
}

export const CITY_RESTAURANTS: CityRestaurantSpec[] = [
  {
    slug: 'aarhus-pizza-bar',
    name: 'Aarhus Pizza Bar',
    owner: 'owner.aarhus',
    from: [{ slug: 'demo-pizzeria' }],
    coverFrom: 'demo-pizzeria',
    cuisines: ['pizza', 'italian'],
    street: 'Søndergade 2',
    postcode: '8000',
    city: 'Aarhus C',
    lat: 56.15563186,
    lng: 10.20779505,
    descDa: 'Stenovnsbagt pizza midt på strøget i Aarhus.',
    descEn: 'Stone-baked pizza on the main pedestrian street of Aarhus.',
    color: '#C2410C',
    initials: 'AP',
    prepMinutes: 20,
  },
  {
    slug: 'frederiksbjerg-curry',
    name: 'Frederiksbjerg Curry',
    owner: 'owner.aarhus',
    from: [{ slug: 'demo-curry-house' }],
    coverFrom: 'demo-curry-house',
    cuisines: ['indian'],
    street: 'Jægergårdsgade 50',
    postcode: '8000',
    city: 'Aarhus C',
    lat: 56.14801383,
    lng: 10.19978439,
    descDa: 'Indiske karryretter og tandoori fra Frederiksbjerg.',
    descEn: 'Indian curries and tandoori from Frederiksbjerg.',
    color: '#9A3412',
    initials: 'FC',
    prepMinutes: 25,
  },
  {
    slug: 'latinerkvarterets-cafe',
    name: 'Latinerkvarterets Café',
    owner: 'owner.latiner',
    from: [{ slug: 'demo-cafe' }, { slug: 'demo-salat' }],
    coverFrom: 'demo-cafe',
    cuisines: ['bakery', 'breakfast', 'salad'],
    street: 'Mejlgade 20',
    postcode: '8000',
    city: 'Aarhus C',
    lat: 56.15826221,
    lng: 10.21216951,
    descDa: 'Morgenmad, kager, salater og bowls i Latinerkvarteret.',
    descEn: 'Breakfast, cakes, salads and bowls in the Latin Quarter.',
    color: '#7C2D12',
    initials: 'LC',
    prepMinutes: 10,
  },
  {
    slug: 'odense-kebab-grill',
    name: 'Odense Kebab & Grill',
    owner: 'owner.odense',
    from: [{ slug: 'demo-mezze' }, { slug: 'demo-grill' }],
    coverFrom: 'demo-mezze',
    cuisines: ['kebab', 'grill', 'middle_eastern'],
    street: 'Vestergade 30',
    postcode: '5000',
    city: 'Odense C',
    lat: 55.395737,
    lng: 10.38615728,
    descDa: 'Kebab, shawarma og grillretter på Vestergade.',
    descEn: 'Kebab, shawarma and grill dishes on Vestergade.',
    color: '#A16207',
    initials: 'OK',
    prepMinutes: 15,
  },
  {
    slug: 'odense-sushi',
    name: 'Odense Sushi',
    owner: 'owner.odense',
    from: [{ slug: 'demo-sushi' }],
    coverFrom: 'demo-sushi',
    cuisines: ['sushi', 'japanese'],
    street: 'Kongensgade 20',
    postcode: '5000',
    city: 'Odense C',
    lat: 55.39566947,
    lng: 10.38232582,
    descDa: 'Frisklavet sushi og poke bowls i Odense C.',
    descEn: 'Freshly made sushi and poke bowls in Odense C.',
    color: '#0F766E',
    initials: 'OS',
    prepMinutes: 25,
  },
  {
    slug: 'christianshavn-thai',
    name: 'Christianshavn Thai',
    owner: 'owner.christianshavn',
    from: [{ slug: 'demo-thai-wok' }],
    coverFrom: 'demo-thai-wok',
    cuisines: ['thai', 'vietnamese'],
    street: 'Torvegade 45',
    postcode: '1400',
    city: 'København K',
    lat: 55.6724731,
    lng: 12.59167518,
    descDa: 'Thailandsk wok og karry ved kanalerne på Christianshavn.',
    descEn: 'Thai wok and curry by the canals of Christianshavn.',
    color: '#15803D',
    initials: 'CT',
    prepMinutes: 20,
  },
  {
    slug: 'istedgade-burger',
    name: 'Istedgade Burger',
    owner: 'owner.istedgade',
    from: [{ slug: 'demo-burger' }],
    coverFrom: 'demo-burger',
    cuisines: ['burger', 'chicken'],
    street: 'Istedgade 60',
    postcode: '1650',
    city: 'København V',
    lat: 55.66979623,
    lng: 12.55491806,
    descDa: 'Smash burgers, kylling og pommes frites på Vesterbro.',
    descEn: 'Smash burgers, chicken and fries in Vesterbro.',
    color: '#B91C1C',
    initials: 'IB',
    prepMinutes: 15,
  },
];

/**
 * Modifier groups the catalogue dishes refer to (`groups`). The CSV import cannot create them, so
 * the seed creates the missing ones per restaurant (same definitions as the dev seed's pizzeria).
 */
export const DEMO_MODIFIER_GROUPS = [
  {
    code: 'toppings',
    nameDa: 'Ekstra fyld',
    nameEn: 'Extra toppings',
    minSelect: 0,
    maxSelect: 5,
    options: ['Skinke', 'Pepperoni', 'Champignon', 'Oliven', 'Jalapeño'].map((nameDa) => ({
      nameDa,
      priceDeltaOre: 1000,
    })),
  },
  {
    code: 'dressing',
    nameDa: 'Vælg dressing',
    nameEn: 'Choose dressing',
    minSelect: 1,
    maxSelect: 1,
    options: [
      { nameDa: 'Hvidløg', priceDeltaOre: 0 },
      { nameDa: 'Chili', priceDeltaOre: 0 },
      { nameDa: 'Uden dressing', priceDeltaOre: 0 },
    ],
  },
];

/**
 * The city restaurants in the catalogue's own shape: dishes copied from their source restaurants
 * (first SKU wins when two sources share one), cover from `coverFrom`.
 */
export function buildCityRestaurants<D extends DishLike, R extends RestaurantLike<D>>(
  catalogue: R[],
): (Omit<CityRestaurantSpec, 'from' | 'coverFrom'> & { cover: string; dishes: D[] })[] {
  const bySlug = new Map(catalogue.map((r) => [r.slug, r]));
  const need = (slug: string) => {
    const r = bySlug.get(slug);
    if (!r) throw new Error(`demo-food-cities: no catalogue restaurant "${slug}"`);
    return r;
  };
  return CITY_RESTAURANTS.map(({ from, coverFrom, ...spec }) => {
    const dishes = new Map<string, D>();
    for (const source of from) {
      for (const dish of need(source.slug).dishes) {
        if (source.skus && !source.skus.includes(dish.sku)) continue;
        if (!dishes.has(dish.sku)) dishes.set(dish.sku, dish);
      }
    }
    return { ...spec, cover: need(coverFrom).cover, dishes: [...dishes.values()] };
  });
}

/** Group codes the dishes of a restaurant refer to. */
export const groupCodesOf = (dishes: DishLike[]) =>
  new Set(
    dishes.flatMap((d) =>
      (d.groups ?? '')
        .split(';')
        .map((g) => g.trim())
        .filter(Boolean),
    ),
  );
