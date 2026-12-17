/** Premium 6: bills made while the internet was down are synced later, once, with prices re-checked. */
import { randomUUID } from 'node:crypto';
import { premiumSetup, seedMenu, type Premium } from './premium-helpers';

let p: Premium;
let menu: Record<string, string>;
const sale = (over: Record<string, unknown> = {}) => ({
  idempotencyKey: randomUUID(),
  billedAt: new Date(Date.now() - 3600_000).toISOString(),
  lines: [{ menuItemId: menu.Dosa, quantity: 2 }],
  offlineTotalPaise: 12600,
  payments: [{ method: 'CASH', amountPaise: 13000 }],
  ...over,
});

beforeAll(async () => {
  p = await premiumSetup('of', ['pos_billing', 'kitchen_display']);
  menu = await seedMenu(p, [{ name: 'Dosa', pricePaise: 6000, taxRateBps: 500 }]);
});
afterAll(() => p?.close());

describe('Premium: offline billing sync', () => {
  it('creates a completed, invoiced bill with the cash taken, and ignores a resend', async () => {
    const body = sale();
    const r = (await p.http().post('/api/v1/pos/offline-sales').set(p.staff()).send(body).expect(201)).body;
    expect(r).toMatchObject({ duplicate: false, balancePaise: 0, differencePaise: 0 });
    expect(r.order).toMatchObject({ status: 'COMPLETED', paymentStatus: 'PAID', totalPaise: 12600 });
    expect(r.order.invoiceNumber).toMatch(/^INV\//);
    const again = (await p.http().post('/api/v1/pos/offline-sales').set(p.staff()).send(body).expect(201)).body;
    expect(again).toMatchObject({ duplicate: true, balancePaise: 0 });
    expect(again.order.id).toBe(r.order.id);
    const pays = await p.db.payment.findMany({ where: { orderId: r.order.id } });
    expect(pays.map((x) => [x.method, x.amountPaise])).toEqual([['CASH', 12600]]); // change given back
    expect(pays[0].createdAt.toISOString()).toBe(body.billedAt);
  });

  it('flags a price change made while offline and leaves the balance open', async () => {
    await p.http().patch(`/api/v1/menu/items/${menu.Dosa}`).set(p.staff()).send({ pricePaise: 7000 }).expect(200);
    const r = (await p.http().post('/api/v1/pos/offline-sales').set(p.staff()).send(sale({ type: 'DINE_IN', payments: [{ method: 'UPI', amountPaise: 12600, reference: 'UTR9' }] })).expect(201)).body;
    expect(r).toMatchObject({ differencePaise: 14700 - 12600, balancePaise: 2100 });
    expect(r.order).toMatchObject({ status: 'SERVED', paymentStatus: 'UNPAID' });
    // The cashier settles the rest the usual way and the bill closes.
    await p.http().post(`/api/v1/pos/orders/${r.order.id}/payments`).set(p.staff()).send({ method: 'CASH', amountPaise: 2100 }).expect(201);
    expect((await p.http().get(`/api/v1/orders/${r.order.id}`).set(p.staff()).expect(200)).body.status).toBe('COMPLETED');
  });

  it('needs a reason for an offline discount', async () => {
    await p.http().post('/api/v1/pos/offline-sales').set(p.staff()).send(sale({ discountPaise: 1000 })).expect(400);
    const r = (await p.http().post('/api/v1/pos/offline-sales').set(p.staff()).send(sale({ discountPaise: 1000, discountReason: 'Staff meal', offlineTotalPaise: 13650 })).expect(201)).body;
    expect(r.order).toMatchObject({ discountPaise: 1000, paymentStatus: 'UNPAID' });
  });
});
