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
} as const;
