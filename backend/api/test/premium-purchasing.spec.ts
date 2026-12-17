/** Premium 3: suppliers, purchase orders, goods received updating stock, supplier dues. */
import { premiumSetup, type Premium } from './premium-helpers';

let p: Premium;
const ids: Record<string, string> = {};
const api = (path: string) => `/api/v1/procurement${path}`;

beforeAll(async () => {
  p = await premiumSetup('pu', ['procurement']);
});
afterAll(() => p?.close());

describe('Premium: purchasing', () => {
  it('keeps ingredients and suppliers', async () => {
    ids.rice = (await p.http().post(api('/ingredients')).set(p.staff()).send({ name: 'Basmati rice', unit: 'kg', reorderLevel: 10 }).expect(201)).body.id;
    ids.oil = (await p.http().post(api('/ingredients')).set(p.staff()).send({ name: 'Coconut oil', unit: 'l', reorderLevel: 5 }).expect(201)).body.id;
    ids.sup = (await p.http().post(api('/suppliers')).set(p.staff()).send({ name: 'Ernakulam Traders', phone: '9846000001', gstin: '32ABCDE1234F1Z5' }).expect(201)).body.id;
    await p.http().post(api('/suppliers')).set(p.staff()).send({ name: 'Bad', gstin: 'nope' }).expect(400);
    const list = (await p.http().get(api('/ingredients')).set(p.staff()).expect(200)).body;
    expect(list.map((i: { lowStock: boolean }) => i.lowStock)).toEqual([true, true]);
  });

  it('raises a purchase order and receives it in two deliveries', async () => {
    const po = (await p.http().post(api('/purchase-orders')).set(p.staff())
      .send({ supplierId: ids.sup, lines: [{ ingredientId: ids.rice, quantity: 25, unitCostPaise: 9000 }, { ingredientId: ids.oil, quantity: 10.5, unitCostPaise: 20000 }] }).expect(201)).body;
    expect(po).toMatchObject({ label: 'PO-00001', status: 'DRAFT', totalPaise: 25 * 9000 + 210000 });
    ids.po = po.id;
    // Not sent to the supplier yet: cannot receive against it.
    await p.http().post(api('/goods-receipts')).set(p.staff()).send({ supplierId: ids.sup, purchaseOrderId: ids.po, lines: [{ ingredientId: ids.rice, quantity: 1, unitCostPaise: 9000 }] }).expect(409);
    await p.http().post(api(`/purchase-orders/${ids.po}/send`)).set(p.staff()).expect(200);

    await p.http().post(api('/goods-receipts')).set(p.staff())
      .send({ supplierId: ids.sup, purchaseOrderId: ids.po, invoiceRef: 'ET/101', taxPaise: 11250, lines: [{ ingredientId: ids.rice, quantity: 25, unitCostPaise: 9000 }] }).expect(201);
    expect((await p.http().get(api('/purchase-orders')).set(p.staff()).expect(200)).body[0].status).toBe('PARTIAL');
    await p.http().post(api('/goods-receipts')).set(p.staff())
      .send({ supplierId: ids.sup, purchaseOrderId: ids.po, lines: [{ ingredientId: ids.oil, quantity: 10.5, unitCostPaise: 21000 }] }).expect(201);
    expect((await p.http().get(api('/purchase-orders')).set(p.staff()).expect(200)).body[0].status).toBe('RECEIVED');

    const stock = Object.fromEntries((await p.http().get(api('/ingredients')).set(p.staff()).expect(200)).body.map((i: { name: string; stockQty: string; costPaise: number; lowStock: boolean }) => [i.name, [Number(i.stockQty), i.costPaise, i.lowStock]]));
    expect(stock).toEqual({ 'Basmati rice': [25, 9000, false], 'Coconut oil': [10.5, 21000, false] });
    await p.http().post(api('/goods-receipts')).set(p.staff()).send({ supplierId: ids.sup, purchaseOrderId: ids.po, lines: [{ ingredientId: ids.rice, quantity: 1, unitCostPaise: 1 }] }).expect(409);
  });

  it('tracks what is owed to each supplier and refuses overpayment', async () => {
    const owed = 25 * 9000 + 11250 + 220500;
    expect((await p.http().get(api('/dues')).set(p.staff()).expect(200)).body[0]).toMatchObject({ billedPaise: owed, paidPaise: 0, duePaise: owed });
    await p.http().post(api(`/suppliers/${ids.sup}/payments`)).set(p.staff()).send({ amountPaise: owed + 1, method: 'UPI' }).expect(400);
    await p.http().post(api(`/suppliers/${ids.sup}/payments`)).set(p.staff()).send({ amountPaise: 200000, method: 'UPI', reference: 'UTR123' }).expect(201);
    expect((await p.http().get(api('/dues')).set(p.staff()).expect(200)).body[0].duePaise).toBe(owed - 200000);
  });

  it('corrects stock with an audited adjustment and refuses a goods receipt for an unknown ingredient', async () => {
    const after = (await p.http().post(api(`/ingredients/${ids.rice}/adjust`)).set(p.staff()).send({ quantity: -2.25, reason: 'Spoilage' }).expect(200)).body;
    expect(Number(after.stockQty)).toBe(22.75);
    await p.http().post(api('/goods-receipts')).set(p.staff()).send({ supplierId: ids.sup, lines: [{ ingredientId: ids.po, quantity: 1, unitCostPaise: 1 }] }).expect(400);
    const audit = (await p.http().get('/api/v1/audit-logs').set(p.staff()).expect(200)).body;
    const items = Array.isArray(audit) ? audit : audit.items;
    expect(items.map((a: { action: string }) => a.action)).toEqual(expect.arrayContaining(['inventory.adjusted', 'goods.received', 'supplier.paid']));
  });
});
