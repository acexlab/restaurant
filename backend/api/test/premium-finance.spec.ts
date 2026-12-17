/** Premium 5: expenses, daily cash-up, profit view and the GST summary CSV. */
import { localDate } from '../src/modules/digital-token/token.service';
import { premiumSetup, seedMenu, type Premium } from './premium-helpers';

let p: Premium;
let menu: Record<string, string>;
const api = (path: string) => `/api/v1/finance${path}`;
const today = localDate('Asia/Kolkata');

beforeAll(async () => {
  p = await premiumSetup('fi', ['pos_billing', 'kitchen_display', 'procurement', 'delivery', 'finance'], { integrations: [['delivery', 'kitchen_display']] });
  // Meals at 5% GST, a soft drink at 18%.
  menu = await seedMenu(p, [{ name: 'Meals', pricePaise: 10000, taxRateBps: 500 }, { name: 'Cola', pricePaise: 4000, taxRateBps: 1800 }]);
  // Bill 1: 2 Meals + 1 Cola, ₹24 discount, paid in cash.
  const o = (await p.http().post('/api/v1/orders').set(p.staff()).send({ source: 'POS', type: 'TAKEAWAY', lines: [{ menuItemId: menu.Meals, quantity: 2 }, { menuItemId: menu.Cola, quantity: 1 }] }).expect(201)).body;
  const d = (await p.http().post(`/api/v1/pos/orders/${o.id}/discount`).set(p.staff()).send({ discountPaise: 2400, reason: "Regular" }).expect(200)).body;
  await p.http().post(`/api/v1/pos/orders/${o.id}/payments`).set(p.staff()).send({ method: 'CASH', amountPaise: d.totalPaise }).expect(201);
  // Bill 2: a Zomato order (operator pays GST), accepted so it is prepaid.
  const z = (await p.http().post('/api/v1/delivery/aggregator-orders').set(p.staff()).send({ channel: 'ZOMATO', externalOrderId: 'Z-1', lines: [{ name: 'Meals', quantity: 1, unitPricePaise: 11000 }] }).expect(201)).body;
  await p.http().post(`/api/v1/delivery/${z.orderId}/accept`).set(p.staff()).expect(200);
  // Goods bought today: ₹50 + ₹9 GST, paid ₹20 in cash.
  const ing = (await p.http().post('/api/v1/procurement/ingredients').set(p.staff()).send({ name: 'Rice', unit: 'kg' }).expect(201)).body;
  const sup = (await p.http().post('/api/v1/procurement/suppliers').set(p.staff()).send({ name: 'Traders' }).expect(201)).body;
  await p.http().post('/api/v1/procurement/goods-receipts').set(p.staff()).send({ supplierId: sup.id, taxPaise: 900, lines: [{ ingredientId: ing.id, quantity: 1, unitCostPaise: 5000 }] }).expect(201);
  await p.http().post(`/api/v1/procurement/suppliers/${sup.id}/payments`).set(p.staff()).send({ amountPaise: 2000, method: 'CASH' }).expect(201);
});
afterAll(() => p?.close());

describe('Premium: finance', () => {
  it('records expenses and voids them with an audit trail', async () => {
    await p.http().post(api('/expenses')).set(p.staff()).send({ category: 'Gas', amountPaise: 3000, method: 'CASH' }).expect(201);
    await p.http().post(api('/expenses')).set(p.staff()).send({ category: 'Rent', amountPaise: 10000, method: 'UPI' }).expect(201);
    const wrong = (await p.http().post(api('/expenses')).set(p.staff()).send({ category: 'Gas', amountPaise: 99999, method: 'CASH' }).expect(201)).body;
    await p.http().post(api('/expenses')).set(p.staff()).send({ category: 'Gas', amountPaise: 0, method: 'CASH' }).expect(400);
    await p.http().delete(api(`/expenses/${wrong.id}`)).set(p.staff()).expect(204);
    await p.http().delete(api(`/expenses/${wrong.id}`)).set(p.staff()).expect(404);
    expect((await p.http().get(api('/expenses')).set(p.staff()).expect(200)).body).toHaveLength(2);
    const audit = (await p.http().get('/api/v1/audit-logs').set(p.staff()).expect(200)).body;
    expect((Array.isArray(audit) ? audit : audit.items).map((a: { action: string }) => a.action)).toEqual(expect.arrayContaining(['expense.recorded', 'expense.voided']));
  });

  it('cashes up the till: float + cash sales − cash paid out, once a day', async () => {
    const bill = 2 * 10000 + 4000 - 2400; // 21600 taxable
    const tax = Math.round((1000 + 720) * (bill / 24000)); // GST scaled by the discount
    const before = (await p.http().get(api('/cash-up')).set(p.staff()).expect(200)).body;
    expect(before).toMatchObject({ date: today, cashSalesPaise: bill + tax, cashExpensesPaise: 3000, cashSupplierPaymentsPaise: 2000, saved: null });
    const expected = 50000 + bill + tax - 5000;
    const c = (await p.http().post(api('/cash-up')).set(p.staff()).send({ openingFloatPaise: 50000, countedPaise: expected - 500 }).expect(201)).body;
    expect(c).toMatchObject({ expectedPaise: expected, variancePaise: -500 });
    await p.http().post(api('/cash-up')).set(p.staff()).send({ openingFloatPaise: 0, countedPaise: 0 }).expect(409);
  });

  it('shows profit as sales minus purchases minus expenses', async () => {
    const r = (await p.http().get(api(`/profit?from=${today}&to=${today}`)).set(p.staff()).expect(200)).body;
    expect(r).toMatchObject({ orders: 2, netSalesPaise: 21600 + 11000, purchasesPaise: 5000, expensesPaise: 13000, expensesByCategory: [{ category: 'Rent', amountPaise: 10000 }, { category: 'Gas', amountPaise: 3000 }] });
    expect(r.netProfitPaise).toBe(21600 + 11000 + r.deliveryFeesPaise - 5000 - 13000);
  });

  it('exports a GST summary CSV by rate, with aggregator sales under s.9(5)', async () => {
    const res = await p.http().get(api('/gst-summary.csv')).set(p.staff()).expect(200);
    expect(res.headers['content-type']).toContain('text/csv');
    const rows = res.text.trim().split('\n').map((l) => l.split(','));
    expect(rows[0]).toEqual(['Date', 'Supply type', 'GST rate %', 'Bills', 'Taxable value', 'CGST', 'SGST', 'Total tax', 'Invoice value']);
    const byRate = Object.fromEntries(rows.slice(1, -1).map((r) => [`${r[1]} ${r[2]}`, r.slice(4)]));
    // 5% line: 200 × 0.9 = 180 taxable, tax 9 → 4.50 + 4.50. 18% line: 40 × 0.9 = 36, tax 6.48 → 3.24 + 3.24.
    expect(byRate['B2C restaurant 5']).toEqual(['180.00', '4.50', '4.50', '9.00', '189.00']);
    expect(byRate['B2C restaurant 18']).toEqual(['36.00', '3.24', '3.24', '6.48', '42.48']);
    expect(byRate['E-commerce operator s.9(5) (zomato) 0']).toEqual(['110.00', '0.00', '0.00', '0.00', '110.00']);
    expect(rows.at(-1)!.slice(0, 5)).toEqual(['Total', '', '', '2', '326.00']);
  });

  it('honours the GST export switch', async () => {
    await p.http().patch(`/api/v1/tenants/${p.tenantId}/modules/finance`).set(p.staff()).send({ features: { gst_export: false } }).expect(200);
    await p.http().get(api('/gst-summary.csv')).set(p.staff()).expect(403);
  });
});
