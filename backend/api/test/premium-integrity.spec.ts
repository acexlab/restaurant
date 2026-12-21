/**
 * Premium data integrity: coupon rules under concurrency, server-side takeaway totals, and the
 * purchasing / finance writes that must stay consistent when two people press the same button.
 * Dates used here are far in the past or future, so the suite does not depend on today's date.
 */
import { randomUUID } from 'node:crypto';
import { premiumSetup, seedMenu, type Premium } from './premium-helpers';

let p: Premium;
let menu: Record<string, string>;
const pub = (path: string) => `/api/v1/public/restaurants/${p.slug}${path}`;
const takeaway = (over: Record<string, unknown> = {}) => ({
  idempotencyKey: randomUUID(), customerName: 'Nisha', customerPhone: '9847011111', lines: [{ menuItemId: menu.Meals, quantity: 2 }], ...over,
});
const coupon = (body: object) => p.http().post('/api/v1/offers/coupons').set(p.staff()).send(body).expect(201);
const statuses = (rs: { status: number }[]) => rs.map((r) => r.status).sort();

beforeAll(async () => {
  p = await premiumSetup('integ', ['online_ordering', 'pos_billing', 'procurement', 'finance']);
  menu = await seedMenu(p, [{ name: 'Meals', pricePaise: 10000, taxRateBps: 500 }]);
});
afterAll(() => p?.close());

describe('Coupons', () => {
  it('refuses expired and not-yet-started codes, online and at the counter', async () => {
    await coupon({ code: 'OLD', kind: 'FLAT', value: 1000, validFrom: '2019-12-01', validTo: '2020-01-01' });
    await coupon({ code: 'LATER', kind: 'FLAT', value: 1000, validFrom: '2999-01-01' });
    for (const code of ['OLD', 'LATER']) {
      const res = await p.http().post(pub('/coupons/check')).send({ code, lines: [{ menuItemId: menu.Meals, quantity: 1 }] }).expect(400);
      expect(res.body.error.message).toMatch(/expired or not started/);
      await p.http().post(pub('/takeaway-orders')).send(takeaway({ couponCode: code })).expect(400);
      const o = (await p.http().post('/api/v1/orders').set(p.staff()).send({ source: 'POS', type: 'TAKEAWAY', lines: [{ menuItemId: menu.Meals, quantity: 1 }] }).expect(201)).body;
      await p.http().post(`/api/v1/offers/orders/${o.id}/apply`).set(p.staff()).send({ code }).expect(400);
    }
    const rows = await p.db.coupon.findMany({ where: { tenantId: p.tenantId, code: { in: ['OLD', 'LATER'] } } });
    expect(rows.map((c) => c.usedCount)).toEqual([0, 0]);
    // A paused code is refused too.
    const paused = (await coupon({ code: 'PAUSED', kind: 'FLAT', value: 1000 })).body;
    await p.http().patch(`/api/v1/offers/coupons/${paused.id}`).set(p.staff()).send({ isActive: false }).expect(200);
    await p.http().post(pub('/coupons/check')).send({ code: 'PAUSED', lines: [{ menuItemId: menu.Meals, quantity: 1 }] }).expect(400);
  });

  it('gives out a single-use online code exactly once when many customers order at the same moment', async () => {
    await coupon({ code: 'ONCE', kind: 'PERCENT', value: 10, usageLimit: 1 });
    const results = await Promise.all(Array.from({ length: 5 }, () => p.http().post(pub('/takeaway-orders')).send(takeaway({ couponCode: 'ONCE' }))));
    expect(statuses(results)).toEqual([201, 400, 400, 400, 400]);
    for (const r of results.filter((x) => x.status === 400)) expect(r.body.error.code).toBe('COUPON_INVALID');
    expect((await p.db.coupon.findFirstOrThrow({ where: { tenantId: p.tenantId, code: 'ONCE' } })).usedCount).toBe(1);
    expect(await p.db.order.count({ where: { tenantId: p.tenantId, couponCode: 'ONCE' } })).toBe(1);
  });

  it('respects a usage limit when cashiers apply the same code to several bills at once', async () => {
    await coupon({ code: 'TWICE', kind: 'FLAT', value: 1000, usageLimit: 2 });
    const bills = await Promise.all(
      [1, 2, 3, 4].map(async () => (await p.http().post('/api/v1/orders').set(p.staff()).send({ source: 'POS', type: 'TAKEAWAY', lines: [{ menuItemId: menu.Meals, quantity: 1 }] }).expect(201)).body.id as string),
    );
    const results = await Promise.all(bills.map((id) => p.http().post(`/api/v1/offers/orders/${id}/apply`).set(p.staff()).send({ code: 'TWICE' })));
    expect(statuses(results)).toEqual([200, 200, 400, 400]);
    expect((await p.db.coupon.findFirstOrThrow({ where: { tenantId: p.tenantId, code: 'TWICE' } })).usedCount).toBe(2);
  });

  it('never takes a bill below zero and caps percentage offers', async () => {
    await coupon({ code: 'HUGE', kind: 'FLAT', value: 10_000_000 });
    const r = (await p.http().post(pub('/takeaway-orders')).send(takeaway({ couponCode: 'HUGE' })).expect(201)).body;
    const o = await p.db.order.findUniqueOrThrow({ where: { id: r.orderId } });
    expect(o).toMatchObject({ subtotalPaise: 20000, discountPaise: 20000, taxPaise: 0, totalPaise: 0 });
    await coupon({ code: 'HALF', kind: 'PERCENT', value: 50, maxDiscountPaise: 3000 });
    const capped = (await p.http().post(pub('/takeaway-orders')).send(takeaway({ couponCode: 'HALF' })).expect(201)).body;
    // 50% of ₹200 = ₹100, capped at ₹30; GST 5% on ₹170.
    expect(capped.totalPaise).toBe(17000 + 850);
  });

  it('keeps a counter coupon from being replaced by a manual discount', async () => {
    await coupon({ code: 'CTR', kind: 'FLAT', value: 2000 });
    const o = (await p.http().post('/api/v1/orders').set(p.staff()).send({ source: 'POS', type: 'TAKEAWAY', lines: [{ menuItemId: menu.Meals, quantity: 1 }] }).expect(201)).body;
    await p.http().post(`/api/v1/offers/orders/${o.id}/apply`).set(p.staff()).send({ code: 'CTR' }).expect(200);
    const res = await p.http().post(`/api/v1/pos/orders/${o.id}/discount`).set(p.staff()).send({ discountPaise: 9000, reason: 'Friend of owner' }).expect(409);
    expect(res.body.error.code).toBe('COUPON_ALREADY_APPLIED');
    expect((await p.db.order.findUniqueOrThrow({ where: { id: o.id } })).discountPaise).toBe(2000);
  });

  it('answers 409, not 500, when the same code is created twice at once', async () => {
    const results = await Promise.all([1, 2, 3].map(() => p.http().post('/api/v1/offers/coupons').set(p.staff()).send({ code: 'RACE', kind: 'FLAT', value: 100 })));
    expect(statuses(results)).toEqual([201, 409, 409]);
  });
});

describe('Takeaway totals', () => {
  // Its own restaurant: web orders are rate limited per restaurant and caller (10 a minute).
  let main: Premium;
  beforeAll(async () => {
    main = p;
    p = await premiumSetup('integ2', ['online_ordering', 'pos_billing']);
    menu = await seedMenu(p, [{ name: 'Meals', pricePaise: 10000, taxRateBps: 500 }]);
  });
  afterAll(async () => {
    await p.close();
    p = main;
  });

  it('prices the order on the server and ignores prices sent by the browser', async () => {
    const body = takeaway({
      lines: [{ menuItemId: menu.Meals, quantity: 2, unitPricePaise: 1, lineTotalPaise: 1 }],
      totalPaise: 1, subtotalPaise: 1, discountPaise: 99999, deliveryFeePaise: -500, couponCode: undefined,
    });
    const r = (await p.http().post(pub('/takeaway-orders')).send(body).expect(201)).body;
    expect(r.totalPaise).toBe(20000 + 1000);
    const o = await p.db.order.findUniqueOrThrow({ where: { id: r.orderId }, include: { items: true } });
    expect(o).toMatchObject({ subtotalPaise: 20000, discountPaise: 0, deliveryFeePaise: 0, taxPaise: 1000, totalPaise: 21000, paymentStatus: 'UNPAID' });
    expect(o.items[0]).toMatchObject({ unitPricePaise: 10000, lineTotalPaise: 20000 });
  });

  it('checking a code uses nothing up, and a retried order with a code counts it once', async () => {
    await coupon({ code: 'RETRY', kind: 'FLAT', value: 500, usageLimit: 5 });
    for (let i = 0; i < 3; i++) await p.http().post(pub('/coupons/check')).send({ code: 'RETRY', lines: [{ menuItemId: menu.Meals, quantity: 1 }] }).expect(200);
    const body = takeaway({ couponCode: 'RETRY' });
    // A double tap: both requests arrive together with the same key.
    const ok = await Promise.all([p.http().post(pub('/takeaway-orders')).send(body), p.http().post(pub('/takeaway-orders')).send(body)]);
    expect(statuses(ok)).toEqual([201, 201]);
    expect(new Set(ok.map((x) => x.body.orderId)).size).toBe(1);
    expect((await p.db.coupon.findFirstOrThrow({ where: { tenantId: p.tenantId, code: 'RETRY' } })).usedCount).toBe(1);
    // A later retry of the same key returns the same order and still counts once.
    expect((await p.http().post(pub('/takeaway-orders')).send(body).expect(201)).body.orderId).toBe(ok[0].body.orderId);
    expect((await p.db.coupon.findFirstOrThrow({ where: { tenantId: p.tenantId, code: 'RETRY' } })).usedCount).toBe(1);
  });
});

describe('Purchasing and finance writes', () => {
  const ing: Record<string, string> = {};
  let supplierId: string;

  beforeAll(async () => {
    ing.rice = (await p.http().post('/api/v1/procurement/ingredients').set(p.staff()).send({ name: 'Rice', unit: 'kg' }).expect(201)).body.id;
    supplierId = (await p.http().post('/api/v1/procurement/suppliers').set(p.staff()).send({ name: 'Grain House' }).expect(201)).body.id;
  });

  it('receives goods in one transaction: a bad line leaves stock and dues untouched', async () => {
    await p.http().post('/api/v1/procurement/goods-receipts').set(p.staff())
      .send({ supplierId, receivedOn: '2030-01-10', lines: [{ ingredientId: ing.rice, quantity: 4, unitCostPaise: 5000 }, { ingredientId: randomUUID(), quantity: 1, unitCostPaise: 1 }] })
      .expect(400);
    expect(Number((await p.db.ingredient.findUniqueOrThrow({ where: { id: ing.rice } })).stockQty)).toBe(0);
    expect(await p.db.goodsReceipt.count({ where: { tenantId: p.tenantId } })).toBe(0);
    await p.http().post('/api/v1/procurement/goods-receipts').set(p.staff()).send({ supplierId, receivedOn: '2030-01-10', taxPaise: 1000, lines: [{ ingredientId: ing.rice, quantity: 4, unitCostPaise: 5000 }] }).expect(201);
    expect(Number((await p.db.ingredient.findUniqueOrThrow({ where: { id: ing.rice } })).stockQty)).toBe(4);
    const due = (await p.http().get('/api/v1/procurement/dues').set(p.staff()).expect(200)).body.find((d: { supplierId: string }) => d.supplierId === supplierId);
    expect(due).toMatchObject({ billedPaise: 21000, paidPaise: 0, duePaise: 21000 });
  });

  it('never pays a supplier more than is due, even with two payments at once', async () => {
    const pay = () => p.http().post(`/api/v1/procurement/suppliers/${supplierId}/payments`).set(p.staff()).send({ amountPaise: 15000, method: 'UPI', paidOn: '2030-01-11' });
    const results = await Promise.all([pay(), pay(), pay()]);
    expect(statuses(results)).toEqual([201, 400, 400]);
    const due = (await p.http().get('/api/v1/procurement/dues').set(p.staff()).expect(200)).body.find((d: { supplierId: string }) => d.supplierId === supplierId);
    expect(due).toMatchObject({ paidPaise: 15000, duePaise: 6000 });
  });

  it('does not let wastage take stock below zero', async () => {
    const res = await p.http().post(`/api/v1/procurement/ingredients/${ing.rice}/adjust`).set(p.staff()).send({ quantity: -5, reason: 'Spoilt' }).expect(409);
    expect(res.body.error.code).toBe('INSUFFICIENT_STOCK');
    await p.http().post(`/api/v1/procurement/ingredients/${ing.rice}/adjust`).set(p.staff()).send({ quantity: -4, reason: 'Spoilt' }).expect(200);
    expect(Number((await p.db.ingredient.findUniqueOrThrow({ where: { id: ing.rice } })).stockQty)).toBe(0);
  });

  it('moves a purchase order once when two people press the same button', async () => {
    const po = (await p.http().post('/api/v1/procurement/purchase-orders').set(p.staff()).send({ supplierId, lines: [{ ingredientId: ing.rice, quantity: 10, unitCostPaise: 5000 }] }).expect(201)).body;
    const results = await Promise.all([1, 2, 3].map(() => p.http().post(`/api/v1/procurement/purchase-orders/${po.id}/send`).set(p.staff())));
    expect(statuses(results)).toEqual([200, 409, 409]);
    // Received in full, it can no longer be cancelled.
    await p.http().post('/api/v1/procurement/goods-receipts').set(p.staff()).send({ supplierId, purchaseOrderId: po.id, receivedOn: '2030-01-12', lines: [{ ingredientId: ing.rice, quantity: 10, unitCostPaise: 5000 }] }).expect(201);
    await p.http().post(`/api/v1/procurement/purchase-orders/${po.id}/cancel`).set(p.staff()).expect(409);
    expect((await p.db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).status).toBe('RECEIVED');
  });

  it('counts the till once per day, even when closed from two screens at once', async () => {
    const close = () => p.http().post('/api/v1/finance/cash-up').set(p.staff()).send({ date: '2030-02-01', openingFloatPaise: 100000, countedPaise: 100000 });
    const results = await Promise.all([close(), close(), close()]);
    expect(statuses(results)).toEqual([201, 409, 409]);
    expect(await p.db.cashUp.count({ where: { tenantId: p.tenantId, date: new Date('2030-02-01') } })).toBe(1);
  });

  it('voids an expense once, keeps the row, and leaves it out of profit', async () => {
    const e = (await p.http().post('/api/v1/finance/expenses').set(p.staff()).send({ spentOn: '2030-02-02', category: 'Gas', amountPaise: 90000, method: 'CASH' }).expect(201)).body;
    const results = await Promise.all([1, 2].map(() => p.http().delete(`/api/v1/finance/expenses/${e.id}`).set(p.staff())));
    expect(statuses(results)).toEqual([204, 404]);
    const row = await p.db.expense.findUniqueOrThrow({ where: { id: e.id } });
    expect(row.voidedAt).not.toBeNull();
    expect(await p.db.auditLog.count({ where: { tenantId: p.tenantId, action: 'expense.voided', entityId: e.id } })).toBe(1);
    const profit = (await p.http().get('/api/v1/finance/profit?from=2030-02-02&to=2030-02-02').set(p.staff()).expect(200)).body;
    expect(profit.expensesPaise).toBe(0);
  });
});
