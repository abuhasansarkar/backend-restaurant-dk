import type { MerchantStatement, StatementFigures } from '../models/reports.js';
import type { CsvOrderRow, StatementHeader } from '../services/report.service.js';
import { csvLine, oreToKrCell, type CsvCell } from '../utils/csv.js';
import { A4, renderPdf, type PdfPage, type PdfText } from '../utils/pdf.js';
import { toCopenhagenParts } from '../utils/time.js';
import { PAYMENT_CSV_LABELS } from './payment.view.js';

// ---------- orders CSV (owner, F20 §6) ----------

const ORDER_STATUS: Record<'da' | 'en', Record<string, string>> = {
  da: {
    placed: 'Modtaget',
    accepted: 'Accepteret',
    preparing: 'Tilberedes',
    ready: 'Klar',
    picked_up: 'Afhentet',
    out_for_delivery: 'Undervejs',
    delivered: 'Leveret',
    delivery_failed: 'Levering mislykkedes',
    completed: 'Gennemført',
    rejected: 'Afvist',
    expired: 'Udløbet',
    cancelled_by_customer: 'Annulleret af kunden',
    cancelled_by_restaurant: 'Annulleret af restauranten',
    cancelled_by_admin: 'Annulleret af platformen',
  },
  en: {},
};

const CSV_HEADERS = {
  da: [
    'Forretningsdag',
    'Dato',
    'Tid',
    'Ordrenr.',
    'Levering/afhentning',
    'Status',
    'Kunde',
    'Varer (kr)',
    'Levering (kr)',
    'Servicegebyr (kr)',
    'Rabat (kr)',
    'Total inkl. moms (kr)',
    'Moms (kr)',
    'Momsfordeling',
    'Betalingsform',
    'Betalingsstatus',
    'Betalt (kr)',
    'Refunderet (kr)',
    'Årsag',
  ],
  en: [
    'Business day',
    'Date',
    'Time',
    'Order no.',
    'Fulfilment',
    'Status',
    'Customer',
    'Items (DKK)',
    'Delivery (DKK)',
    'Service fee (DKK)',
    'Discount (DKK)',
    'Total incl. VAT (DKK)',
    'VAT (DKK)',
    'VAT breakdown',
    'Payment method',
    'Payment status',
    'Paid (DKK)',
    'Refunded (DKK)',
    'Reason',
  ],
};

const percent = (rateBp: number) => `${(rateBp / 100).toString().replace('.', ',')} %`;

export function ordersCsvHeader(lang: 'da' | 'en') {
  return csvLine(CSV_HEADERS[lang]);
}

/** One order: Copenhagen local time, amounts in kroner with a decimal comma, no phone numbers. */
export function ordersCsvLine(r: CsvOrderRow, lang: 'da' | 'en') {
  const l = PAYMENT_CSV_LABELS[lang];
  const local = toCopenhagenParts(r.createdAt);
  const vatTotal = r.vat.reduce((s, v) => s + v.vatOre, 0);
  const cells: CsvCell[] = [
    r.businessDate,
    local.date,
    local.time,
    r.orderNumber,
    l.fulfilment[r.fulfilment] ?? r.fulfilment,
    ORDER_STATUS[lang][r.status] ?? r.status,
    r.customerName,
    oreToKrCell(r.itemsOre),
    oreToKrCell(r.deliveryFeeOre),
    oreToKrCell(r.serviceFeeOre),
    oreToKrCell(r.discountOre),
    oreToKrCell(r.totalOre),
    oreToKrCell(vatTotal),
    r.vat.map((v) => `${percent(v.rateBp)}: ${oreToKrCell(v.vatOre)}`).join(' | '),
    r.paymentMethod ? (l.method[r.paymentMethod] ?? r.paymentMethod) : null,
    r.paymentStatus ? (l.status[r.paymentStatus] ?? r.paymentStatus) : null,
    oreToKrCell(r.paidOre),
    oreToKrCell(r.refundedOre),
    r.cancelReason,
  ];
  return csvLine(cells);
}

// ---------- statements ----------

const address = (street: string | null, postcode: string | null, city: string | null) =>
  [street, [postcode, city].filter(Boolean).join(' ')].filter(Boolean).join(', ') || null;

function headerView(h: StatementHeader) {
  return {
    merchant: {
      legalName: h.legalName,
      cvr: h.cvr,
      address: address(h.merchantStreet, h.merchantPostcode, h.merchantCity),
    },
    restaurant: {
      name: h.restaurantName,
      address: address(h.restaurantStreet, h.restaurantPostcode, h.restaurantCity),
    },
  };
}

export function statementView({
  header,
  statement,
}: {
  header: StatementHeader;
  statement: MerchantStatement;
}) {
  return {
    period: statement.period,
    generatedAt: statement.generatedAt.toISOString(),
    ...headerView(header),
    ...statement.figures,
  };
}

export function statementListView(
  items: { period: string; from: string; to: string; stored: MerchantStatement | null }[],
) {
  return {
    items: items.map((s) => ({
      period: s.period,
      from: s.from,
      to: s.to,
      generated: s.stored !== null,
      generatedAt: s.stored?.generatedAt.toISOString() ?? null,
      orders: s.stored?.figures.orders.completed ?? null,
      grossOre: s.stored?.figures.grossOre ?? null,
      netOre: s.stored?.figures.netOre ?? null,
    })),
  };
}

const PDF_LABELS = {
  da: {
    title: 'Månedsopgørelse',
    period: 'Periode',
    generated: 'Dannet',
    cvr: 'CVR',
    restaurant: 'Restaurant',
    orders: 'Ordrer',
    completed: 'Gennemførte ordrer',
    lost: 'Afviste, udløbne og annullerede',
    sales: 'Salg',
    gross: 'Omsætning inkl. moms',
    items: 'heraf varer',
    delivery: 'heraf leveringsgebyrer',
    service: 'heraf servicegebyrer',
    discounts: 'Rabatter (fratrukket)',
    refunds: 'Refunderet (uden for platformen)',
    processing: 'Betalingsgebyrer',
    commission: 'Kommission',
    net: 'Netto til restauranten',
    vat: 'Moms',
    rate: 'Sats',
    base: 'Omsætning',
    vatAmount: 'Moms',
    payments: 'Betalinger (gennemførte ordrer)',
    cash: 'Kontant',
    terminal: 'Kort/terminal',
    tips: 'Drikkepenge',
    uncollected: 'Ikke opkrævet',
    unpaid: 'Ikke betalt',
    note: 'Beløb i kr. Forretningsdag kl. 04.00–04.00 (dansk tid). Opgørelsen er låst, når den er dannet.',
  },
  en: {
    title: 'Monthly statement',
    period: 'Period',
    generated: 'Generated',
    cvr: 'CVR',
    restaurant: 'Restaurant',
    orders: 'Orders',
    completed: 'Completed orders',
    lost: 'Rejected, expired and cancelled',
    sales: 'Sales',
    gross: 'Gross sales incl. VAT',
    items: 'of which items',
    delivery: 'of which delivery fees',
    service: 'of which service fees',
    discounts: 'Discounts (deducted)',
    refunds: 'Refunded (outside the platform)',
    processing: 'Processing fees',
    commission: 'Commission',
    net: 'Net to the restaurant',
    vat: 'VAT',
    rate: 'Rate',
    base: 'Sales',
    vatAmount: 'VAT',
    payments: 'Payments (completed orders)',
    cash: 'Cash',
    terminal: 'Card/terminal',
    tips: 'Tips',
    uncollected: 'Uncollected',
    unpaid: 'Unpaid',
    note: 'Amounts in DKK. Business day 04:00–04:00 (Danish time). The statement is frozen once generated.',
  },
};

/** kr. with thousands dots and a decimal comma: 1234550 → "12.345,50". */
export function formatKr(ore: number) {
  const sign = ore < 0 ? '-' : '';
  const abs = Math.abs(ore);
  const kr = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${sign}${kr},${String(abs % 100).padStart(2, '0')}`;
}

/** The statement as a one-page A4 PDF. */
export function statementPdf(
  { header, statement }: { header: StatementHeader; statement: MerchantStatement },
  lang: 'da' | 'en',
): Buffer {
  const l = PDF_LABELS[lang];
  const f: StatementFigures = statement.figures;
  const h = headerView(header);
  const left = 56;
  const right = A4.width - 56;
  const texts: PdfText[] = [];
  const lines: PdfPage['lines'] = [];
  let y = 64;
  const text = (t: Omit<PdfText, 'y'>, dy = 16) => {
    texts.push({ ...t, y });
    y += dy;
  };
  const row = (label: string, ore: number | string, bold = false) => {
    texts.push({ x: left, y, text: label, font: bold ? 'bold' : 'regular', size: 10 });
    texts.push({
      x: right,
      y,
      text: typeof ore === 'number' ? formatKr(ore) : ore,
      font: 'mono',
      size: 10,
      align: 'right',
    });
    y += 15;
  };
  const section = (title: string) => {
    y += 8;
    text({ x: left, text: title, font: 'bold', size: 11 }, 6);
    lines.push({ x1: left, y1: y, x2: right, y2: y });
    y += 14;
  };
  const generated = toCopenhagenParts(statement.generatedAt);

  text({ x: left, text: `${l.title} ${statement.period}`, font: 'bold', size: 18 }, 26);
  text({ x: left, text: h.merchant.legalName, font: 'bold', size: 11 }, 14);
  text({ x: left, text: `${l.cvr} ${h.merchant.cvr}`, size: 10 }, 14);
  if (h.merchant.address) text({ x: left, text: h.merchant.address, size: 10 }, 14);
  text(
    {
      x: left,
      text: `${l.restaurant}: ${h.restaurant.name}${h.restaurant.address ? `, ${h.restaurant.address}` : ''}`,
      size: 10,
    },
    14,
  );
  text({ x: left, text: `${l.period}: ${f.from} – ${f.to}`, size: 10 }, 14);
  text({ x: left, text: `${l.generated}: ${generated.date} ${generated.time}`, size: 10 }, 8);

  section(l.orders);
  row(l.completed, String(f.orders.completed));
  row(l.lost, String(f.orders.lost));

  section(l.sales);
  row(l.gross, f.grossOre, true);
  row(`  ${l.items}`, f.itemsOre);
  row(`  ${l.delivery}`, f.deliveryFeesOre);
  if (f.serviceFeesOre) row(`  ${l.service}`, f.serviceFeesOre);
  if (f.discountsOre) row(l.discounts, f.discountsOre);
  row(l.refunds, -f.refundsOre);
  row(l.processing, -f.processingFeesOre);
  row(l.commission, -f.commissionOre);
  lines.push({ x1: right - 120, y1: y - 9, x2: right, y2: y - 9 });
  y += 2;
  row(l.net, f.netOre, true);

  section(l.vat);
  texts.push({ x: left, y, text: l.rate, font: 'bold', size: 9 });
  texts.push({ x: right - 140, y, text: l.base, font: 'bold', size: 9, align: 'right' });
  texts.push({ x: right, y, text: l.vatAmount, font: 'bold', size: 9, align: 'right' });
  y += 15;
  for (const v of f.vat) {
    texts.push({ x: left, y, text: percent(v.rateBp), size: 10 });
    texts.push({
      x: right - 140,
      y,
      text: formatKr(v.grossOre),
      font: 'mono',
      size: 10,
      align: 'right',
    });
    texts.push({ x: right, y, text: formatKr(v.vatOre), font: 'mono', size: 10, align: 'right' });
    y += 15;
  }

  section(l.payments);
  row(l.cash, f.payments.cashOre);
  row(l.terminal, f.payments.terminalOre);
  if (f.payments.tipsOre) row(l.tips, f.payments.tipsOre);
  if (f.payments.uncollectedOre) row(l.uncollected, f.payments.uncollectedOre);
  if (f.payments.unpaidOre) row(l.unpaid, f.payments.unpaidOre);

  texts.push({ x: left, y: A4.height - 48, text: l.note, size: 8 });

  return renderPdf([{ texts, lines }], {
    title: `${l.title} ${statement.period} – ${h.restaurant.name}`,
  });
}
