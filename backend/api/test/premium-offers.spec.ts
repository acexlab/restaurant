/** Premium 7: customers' own takeaway orders from the web, and coupon offers (online and at the counter). */
import { randomUUID } from 'node:crypto';
import { premiumSetup, seedMenu, type Premium } from './premium-helpers';

let p: Premium;
let menu: Record<string, string>;
const pub = (path: string) => `/api/v1/public/restaurants/${p.slug}${path}`;
const takeaway = (over: Record<string, unknown> = {}) => ({
  idempotencyKey: randomUUID(), customerName: 'Nisha', customerPhone: '9847011111', lines: [{ menuItemId: menu.Meals, quantity: 3 }], ...over,
});

beforeAll(async () => {
  p = await premiumSetup('ta', ['online_ordering', 'kitchen_display', 'pos_billing'], { integrations: [['online_ordering', 'kitchen_display']] });
  menu = await seedMenu(p, [{ name: 'Meals', pricePaise: 10000, taxRateBps: 500 }]);
});
afterAll(() => p?.close());

describe('Premium: takeaway and offers', () => {
  it('creates coupons with their rules', async () => {
    await p.http().post('/api/v1/offers/coupons').set(p.staff()).send({ code: 'onam20', kind: 'PERCENT', value: 20, maxDiscountPaise: 5000, minOrderPaise: 20000, usageLimit: 2 }).expect(201);
    await p.http().post('/api/v1/offers/coupons').set(p.staff()).send({ code: 'ONAM20', kind: 'FLAT', value: 100 }).expect(409);
    await p.http().post('/api/v1/offers/coupons').set(p.staff()).send({ code: 'FLAT50', kind: 'FLAT', value: 5000, online: false }).expect(201);
    await p.http().post('/api/v1/offers/coupons').set(p.staff()).send({ code: 'BAD', kind: 'PERCENT', value: 150 }).expect(400);
    const list = (await p.http().get('/api/v1/offers/coupons').set(p.staff()).expect(200)).body;
    expect(list.map((c: { code: string }) => c.code).sort()).toEqual(['FLAT50', 'ONAM20']);
  });

  it('says whether takeaway is open and checks a code against the cart without using it', async () => {
    expect((await p.http().get(pub('/takeaway')).expect(200)).body).toMatchObject({ enabled: true, offers: true, branches: [{ code: 'KOC' }] });
    const ok = (await p.http().post(pub('/coupons/check')).send({ code: 'onam20', lines: [{ menuItemId: menu.Meals, quantity: 2 }] }).expect(200)).body;
    expect(ok).toMatchObject({ code: 'ONAM20', subtotalPaise: 20000, discountPaise: 4000 });
    const small = await p.http().post(pub('/coupons/check')).send({ code: 'ONAM20', lines: [{ menuItemId: menu.Meals, quantity: 1 }] }).expect(400);
    expect(small.body.error.message).toContain('at least ₹200');
    // Counter-only code is not offered online.
    await p.http().post(pub('/coupons/check')).send({ code: 'FLAT50', lines: [{ menuItemId: menu.Meals, quantity: 3 }] }).expect(400);
  });

  it('takes a takeaway order with a capped percentage offer, once per idempotency key', async () => {
    const body = takeaway({ couponCode: 'ONAM20', branch: 'KOC', pickupAt: new Date(Date.now() + 30 * 60_000).toISOString(), notes: 'Less spicy' });
    const r = (await p.http().post(pub('/takeaway-orders')).send(body).expect(201)).body;
    // 20% of ₹300 = ₹60, capped at ₹50; GST 5% on ₹250.
    expect(r.totalPaise).toBe(25000 + 1250);
    expect((await p.http().post(pub('/takeaway-orders')).send(body).expect(201)).body.orderId).toBe(r.orderId);
    const order = (await p.http().get(`/api/v1/orders/${r.orderId}`).set(p.staff()).expect(200)).body;
    expect(order).toMatchObject({ type: 'TAKEAWAY', source: 'ONLINE', couponCode: 'ONAM20', discountPaise: 5000, customerPhone: '9847011111' });
    expect(order.branchId).toBeTruthy();
    expect((await p.http().get(pub(`/orders/${r.orderId}`)).expect(200)).body).toMatchObject({ type: 'TAKEAWAY', couponCode: 'ONAM20' });
    const tickets = await p.db.outboxEvent.count({ where: { tenantId: p.tenantId, eventName: 'order.created', entityId: r.orderId } });
    expect(tickets).toBe(1);
  });

  it('stops a code at its usage limit and refuses bad input', async () => {
    await p.http().post(pub('/takeaway-orders')).send(takeaway({ couponCode: 'ONAM20' })).expect(201);
    const used = await p.http().post(pub('/takeaway-orders')).send(takeaway({ couponCode: 'ONAM20' })).expect(400);
    expect(used.body.error.message).toContain('fully used');
    await p.http().post(pub('/takeaway-orders')).send(takeaway({ customerPhone: '12345' })).expect(400);
    await p.http().post(pub('/takeaway-orders')).send(takeaway({ pickupAt: new Date(Date.now() + 3 * 86400_000).toISOString() })).expect(400);
    expect((await p.db.coupon.findFirstOrThrow({ where: { tenantId: p.tenantId, code: 'ONAM20' } })).usedCount).toBe(2);
  });

  it('lets the cashier apply a counter code to an unpaid bill, once', async () => {
    const o = (await p.http().post('/api/v1/orders').set(p.staff()).send({ source: 'POS', type: 'TAKEAWAY', lines: [{ menuItemId: menu.Meals, quantity: 1 }] }).expect(201)).body;
    const after = (await p.http().post(`/api/v1/offers/orders/${o.id}/apply`).set(p.staff()).send({ code: 'flat50' }).expect(200)).body;
    expect(after).toMatchObject({ couponCode: 'FLAT50', discountPaise: 5000, taxPaise: 250, totalPaise: 5250 });
    await p.http().post(`/api/v1/offers/orders/${o.id}/apply`).set(p.staff()).send({ code: 'FLAT50' }).expect(409);
  });

  it('closes takeaway ordering when the feature is off', async () => {
    await p.http().patch(`/api/v1/tenants/${p.tenantId}/modules/online_ordering`).set(p.staff()).send({ features: { takeaway: false } }).expect(200);
    expect((await p.http().get(pub('/takeaway')).expect(200)).body.enabled).toBe(false);
    await p.http().post(pub('/takeaway-orders')).send(takeaway()).expect(403);
  });
});
