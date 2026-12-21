/** Premium 2: own delivery + Swiggy/Zomato orders in one inbox, adapter normalisation, status flow, manual fallback. */
import { swiggyAdapter, zomatoAdapter } from '../src/modules/delivery/adapters';
import { premiumSetup, seedMenu, type Premium } from './premium-helpers';

let p: Premium;
let ids: Record<string, string> = {};
let secret: string;
const hook = (ch: string, q = '') => `/api/v1/public/aggregators/${ch}/${p.slug}/orders${q}`;
const swiggyOrder = (id: string) => ({
  order_id: id, event: 'ORDER_PLACED', customer: { name: 'Anu', phone: '9876543210' }, delivery_address: 'MG Road, Kochi',
  items: [{ id: 'sw-1', name: 'Meals', quantity: 2, price: 120 }, { id: 'sw-9', name: 'Mystery Dish', quantity: 1, price: '50.50' }],
  bill: { delivery_charge: 30, discount: 20 },
});

beforeAll(async () => {
  p = await premiumSetup('dl', ['pos_billing', 'kitchen_display', 'delivery'], { integrations: [['delivery', 'kitchen_display']] });
  ids = await seedMenu(p, [{ name: 'Meals', pricePaise: 10000 }]);
});
afterAll(() => p?.close());

describe('Aggregator adapters', () => {
  it('normalise Swiggy and Zomato payloads to one shape (rupees → paise)', () => {
    expect(swiggyAdapter.normalize(swiggyOrder('S1'))).toMatchObject({
      externalOrderId: 'S1', event: 'placed', customerPhone: '9876543210', deliveryFeePaise: 3000, discountPaise: 2000,
      lines: [{ name: 'Meals', quantity: 2, unitPricePaise: 12000 }, { name: 'Mystery Dish', unitPricePaise: 5050 }],
    });
    expect(zomatoAdapter.normalize({ orderId: 'Z1', status: 'placed', customerDetails: { name: 'Biju', address: 'Kakkanad' }, dishes: [{ dishId: 'd', name: 'meals', quantity: 1, unitCost: 110 }], charges: { deliveryCharge: 25 } }))
      .toMatchObject({ externalOrderId: 'Z1', address: 'Kakkanad', deliveryFeePaise: 2500, lines: [{ name: 'meals', unitPricePaise: 11000 }] });
    expect(zomatoAdapter.normalize({ orderId: 'Z1', status: 'DELIVERED' })).toMatchObject({ event: 'delivered', lines: [] });
    expect(() => swiggyAdapter.normalize({ order_id: 'x', items: [] })).toThrow(/items/);
    expect(() => zomatoAdapter.normalize({ orderId: 'x', status: 'teleported' })).toThrow(/status/);
  });
});

describe('Premium: delivery', () => {
  it('takes an own delivery order with address and default fee, then dispatches it to a rider', async () => {
    await p.http().put('/api/v1/delivery/settings').set(p.staff()).send({ deliveryFeePaise: 4000 }).expect(200);
    const d = (await p.http().post('/api/v1/delivery/orders').set(p.staff())
      .send({ lines: [{ menuItemId: ids.Meals, quantity: 1 }], customerName: 'Ravi', customerPhone: '9847012345', address: '12 Beach Rd, Fort Kochi' }).expect(201)).body;
    expect(d).toMatchObject({ channel: 'OWN', status: 'ACCEPTED', address: '12 Beach Rd, Fort Kochi' });
    ids.own = d.orderId;
    const order = (await p.http().get(`/api/v1/orders/${d.orderId}`).set(p.staff()).expect(200)).body;
    expect(order).toMatchObject({ type: 'DELIVERY', source: 'DELIVERY', status: 'ACCEPTED', subtotalPaise: 10000, taxPaise: 500, deliveryFeePaise: 4000, totalPaise: 14500 });

    await p.http().post(`/api/v1/delivery/${d.orderId}/delivered`).set(p.staff()).expect(409); // not picked up yet
    await p.http().post(`/api/v1/delivery/${d.orderId}/ready`).set(p.staff()).expect(200);
    expect((await p.http().post(`/api/v1/delivery/${d.orderId}/assign`).set(p.staff()).send({ riderName: 'Shaji', riderPhone: '9447000000' }).expect(200)).body).toMatchObject({ status: 'ASSIGNED', riderName: 'Shaji' });
    await p.http().post(`/api/v1/delivery/${d.orderId}/picked-up`).set(p.staff()).expect(200);
    expect((await p.http().get(`/api/v1/orders/${d.orderId}`).set(p.staff()).expect(200)).body.status).toBe('SERVED');
    // Cash on delivery settled at the POS closes the order.
    await p.http().post(`/api/v1/pos/orders/${d.orderId}/payments`).set(p.staff()).send({ method: 'CASH', amountPaise: 14500 }).expect(201);
    expect((await p.http().get(`/api/v1/orders/${d.orderId}`).set(p.staff()).expect(200)).body.status).toBe('COMPLETED');
    expect((await p.http().post(`/api/v1/delivery/${d.orderId}/delivered`).set(p.staff()).expect(200)).body.status).toBe('DELIVERED');
  });

  it('refuses webhooks until the channel is switched on and has a secret', async () => {
    await p.http().post(hook('swiggy')).send(swiggyOrder('S-100')).expect(404);
    await p.http().patch(`/api/v1/tenants/${p.tenantId}/modules/delivery`).set(p.staff()).send({ features: { swiggy: true, zomato: true } }).expect(200);
    await p.http().post(hook('swiggy')).send(swiggyOrder('S-100')).expect(404);
    secret = (await p.http().post('/api/v1/delivery/channels/swiggy/secret').set(p.staff()).expect(201)).body.secret;
    await p.http().post(hook('swiggy')).set('X-Xeva-Webhook-Secret', 'wrong').send(swiggyOrder('S-100')).expect(401);
    await p.http().post(hook('ubereats')).set('X-Xeva-Webhook-Secret', secret).send(swiggyOrder('S-100')).expect(404);
    const bad = await p.http().post(hook('swiggy')).set('X-Xeva-Webhook-Secret', secret).send({ order_id: 'S-1', items: 'nope' }).expect(400);
    expect(bad.body.error.code).toBe('BAD_PAYLOAD');
  });

  it('puts a Swiggy order in the inbox beside own orders, idempotently, and reaches the kitchen', async () => {
    const first = (await p.http().post(hook('swiggy', '?branch=KOC')).set('X-Xeva-Webhook-Secret', secret).send(swiggyOrder('S-100')).expect(200)).body;
    const again = (await p.http().post(hook('swiggy', '?branch=KOC')).set('X-Xeva-Webhook-Secret', secret).send(swiggyOrder('S-100')).expect(200)).body;
    expect(again.deliveryId).toBe(first.deliveryId);
    expect(first.status).toBe('PENDING');

    const inbox = (await p.http().get('/api/v1/delivery/inbox').set(p.staff()).expect(200)).body;
    const sw = inbox.find((d: { channel: string }) => d.channel === 'SWIGGY');
    expect(sw).toMatchObject({ externalOrderId: 'S-100', address: 'MG Road, Kochi', status: 'PENDING' });
    expect(sw.rawPayload).toBeUndefined();
    // Partner prices, GST left to the aggregator (s. 9(5)), unknown dishes kept by name.
    expect(sw.order).toMatchObject({ source: 'SWIGGY', subtotalPaise: 29050, discountPaise: 2000, taxPaise: 0, deliveryFeePaise: 3000, totalPaise: 30050 });
    expect(sw.order.items.map((i: { menuItemId: string | null }) => i.menuItemId)).toEqual([ids.Meals, null]);
    ids.swiggy = sw.orderId;
    expect((await p.http().get('/api/v1/delivery/inbox?view=today').set(p.staff()).expect(200)).body).toHaveLength(2);

    await p.dispatcher.drain();
    const tickets = (await p.http().get('/api/v1/kitchen/tickets').set(p.staff()).expect(200)).body;
    expect(tickets.map((t: { orderId: string }) => t.orderId)).toContain(ids.swiggy);
  });

  it('accept → ready → partner pickup completes a prepaid aggregator order; pushes are logged, not sent', async () => {
    const acc = (await p.http().post(`/api/v1/delivery/${ids.swiggy}/accept`).set(p.staff()).expect(200)).body;
    expect(acc.partnerSync).toEqual([expect.objectContaining({ status: 'ACCEPTED', sent: false })]);
    expect((await p.http().get(`/api/v1/orders/${ids.swiggy}`).set(p.staff()).expect(200)).body).toMatchObject({ status: 'ACCEPTED', paymentStatus: 'PAID' });
    await p.http().post(`/api/v1/delivery/${ids.swiggy}/assign`).set(p.staff()).send({ riderName: 'X' }).expect(409); // partner's own rider
    await p.http().post(`/api/v1/delivery/${ids.swiggy}/ready`).set(p.staff()).expect(200);
    await p.http().post(hook('swiggy')).set('X-Xeva-Webhook-Secret', secret).send({ order_id: 'S-100', event: 'PICKED_UP' }).expect(200);
    expect((await p.http().get(`/api/v1/orders/${ids.swiggy}`).set(p.staff()).expect(200)).body.status).toBe('COMPLETED');
    expect((await p.http().post(hook('swiggy')).set('X-Xeva-Webhook-Secret', secret).send({ order_id: 'S-100', event: 'DELIVERED' }).expect(200)).body.status).toBe('DELIVERED');
  });

  it('manual entry for Zomato, rejected by the restaurant; a partner cancel after accept refunds', async () => {
    const z = (await p.http().post('/api/v1/delivery/aggregator-orders').set(p.staff())
      .send({ channel: 'ZOMATO', externalOrderId: 'Z-7', lines: [{ name: 'Meals', quantity: 1, unitPricePaise: 11000 }] }).expect(201)).body;
    await p.http().post(`/api/v1/delivery/${z.orderId}/reject`).set(p.staff()).send({ reason: 'Kitchen closing' }).expect(200);
    expect((await p.http().get(`/api/v1/orders/${z.orderId}`).set(p.staff()).expect(200)).body.status).toBe('CANCELLED');

    const z2 = (await p.http().post('/api/v1/delivery/aggregator-orders').set(p.staff())
      .send({ channel: 'ZOMATO', externalOrderId: 'Z-8', lines: [{ name: 'Meals', quantity: 1, unitPricePaise: 11000 }] }).expect(201)).body;
    await p.http().post(`/api/v1/delivery/${z2.orderId}/accept`).set(p.staff()).expect(200);
    const zsecret = (await p.http().post('/api/v1/delivery/channels/zomato/secret').set(p.staff()).expect(201)).body.secret;
    await p.http().post(hook('zomato')).set('X-Xeva-Webhook-Secret', zsecret).send({ orderId: 'Z-8', status: 'cancelled' }).expect(200);
    expect((await p.http().get(`/api/v1/orders/${z2.orderId}`).set(p.staff()).expect(200)).body).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUNDED' });
  });
});
