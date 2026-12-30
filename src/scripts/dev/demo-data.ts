/** Demo accounts for local development (`npm run db:seed:dev`, `npm run postman`). Never production. */
export const DEMO = {
  password: 'Demo-Restaurant-2026',
  adminTotpSecret: 'KRUGKIDROVUWG2ZAMJZG653OEBTG66BAMJ2W24DT',
  /** Extra demo admins for the admin console (one per role worth testing), with fixed TOTP secrets. */
  extraAdmins: [
    {
      local: 'superadmin',
      role: 'super',
      firstName: 'Super',
      totpSecret: '73OI5DTGMC35GUDBIS4NAZMYC2W3OKZ7',
    },
    {
      local: 'support',
      role: 'support',
      firstName: 'Support',
      totpSecret: 'VYQDSO3A3GHICJZWVOEVI76E4ZACKISW',
    },
    {
      local: 'sales',
      role: 'sales',
      firstName: 'Sales',
      totpSecret: '7ZCAFDZ7DMP7E5LOC6Y3CH7MWIMP3H3B',
    },
  ],
  domain: 'demo.test',
  merchantCvr: '12345674',
  applyCvr: '20000007',
  /** F27: Demo Pizzeria's welcome coupon (10 %, from 100 kr., at most 50 kr.). */
  couponCode: 'VELKOMMEN10',
  /** Verified on the demo customer, so the Postman checkout works without an SMS. */
  customerPhone: '+4520202020',
  /**
   * `npm run db:seed:food`: restaurant owners of their own (one merchant each, verified, with a
   * POS terminal), so the merchant portal can be tried as different businesses in other cities.
   */
  cityOwners: [
    {
      local: 'owner.aarhus',
      firstName: 'Mads',
      lastName: 'Kristensen',
      legalName: 'Aarhus Madhus ApS',
      cvr: '43700006',
      street: 'Søndergade 2',
      postcode: '8000',
      city: 'Aarhus C',
    },
    {
      local: 'owner.latiner',
      firstName: 'Ida',
      lastName: 'Poulsen',
      legalName: 'Latinerkvarterets Café ApS',
      cvr: '43700014',
      street: 'Mejlgade 20',
      postcode: '8000',
      city: 'Aarhus C',
    },
    {
      local: 'owner.odense',
      firstName: 'Emil',
      lastName: 'Rasmussen',
      legalName: 'Odense Food ApS',
      cvr: '43700022',
      street: 'Vestergade 30',
      postcode: '5000',
      city: 'Odense C',
    },
    {
      local: 'owner.christianshavn',
      firstName: 'Nanna',
      lastName: 'Thomsen',
      legalName: 'Christianshavn Wok ApS',
      cvr: '43700030',
      street: 'Torvegade 45',
      postcode: '1400',
      city: 'København K',
    },
    {
      local: 'owner.istedgade',
      firstName: 'Omar',
      lastName: 'Hassan',
      legalName: 'Istedgade Burger ApS',
      cvr: '43700049',
      street: 'Istedgade 60',
      postcode: '1650',
      city: 'København V',
    },
  ],
  /** Test customers in other cities (verified phone, a saved address when a provider is set). */
  cityCustomers: [
    {
      local: 'kunde.aarhus',
      firstName: 'Sofie',
      lastName: 'Andersen',
      phone: '+4520303031',
      address: 'Klostergade 20, 8000',
    },
    {
      local: 'kunde.odense',
      firstName: 'Lucas',
      lastName: 'Jørgensen',
      phone: '+4520303032',
      address: 'Overgade 10, 5000',
    },
  ],
  /**
   * `npm run db:seed:ecosystem`: customers behind the demo orders and reviews. Some of them have
   * orders in progress, so to place new orders use `buyers`.
   */
  orderCustomers: [
    { local: 'emma', firstName: 'Emma', lastName: 'Nielsen', phone: '+4520305001' },
    { local: 'noah', firstName: 'Noah', lastName: 'Hansen', phone: '+4520305002' },
    { local: 'freja', firstName: 'Freja', lastName: 'Larsen', phone: '+4520305003' },
    { local: 'oliver', firstName: 'Oliver', lastName: 'Holm', phone: '+4520305004' },
    { local: 'clara', firstName: 'Clara', lastName: 'Schmidt', phone: '+4520305005' },
    { local: 'malik', firstName: 'Malik', lastName: 'Demir', phone: '+4520305006' },
    { local: 'ida', firstName: 'Ida', lastName: 'Winther', phone: '+4520305007' },
    { local: 'viktor', firstName: 'Viktor', lastName: 'Bang', phone: '+4520305008' },
  ],
  /** The customers to order with, one per city; `address` is known to the local address search. */
  buyers: [
    { local: 'customer', postcodes: /^[12]/, address: 'Vesterbrogade 10' },
    { local: 'kunde.aarhus', postcodes: /^8/, address: 'Søndergade 20, 8000' },
    { local: 'kunde.odense', postcodes: /^5/, address: 'Vestergade 10, 5000' },
  ],
} as const;

/** One login per role and restaurant, e.g. `kitchen.sushi@demo.test` for `demo-sushi`. */
export const demoStaffEmail = (role: string, key: string) => `${role}.${key}@${DEMO.domain}`;

/** Serial number of the verified demo POS terminal of a city owner. */
export const cityTerminalSerial = (cvr: string) => `SN-CITY-${cvr}`;
