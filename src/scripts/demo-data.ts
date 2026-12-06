/** Demo accounts for local development (`npm run db:seed:dev`, `npm run postman`). Never production. */
export const DEMO = {
  password: 'Demo-Restaurant-2026',
  adminTotpSecret: 'KRUGKIDROVUWG2ZAMJZG653OEBTG66BAMJ2W24DT',
  domain: 'demo.test',
  merchantCvr: '12345674',
  applyCvr: '20000007',
  /** Verified on the demo customer, so the Postman checkout works without an SMS. */
  customerPhone: '+4520202020',
} as const;
