/** Premium 1: several branches — branch prices over a central menu, branch-scoped orders, per-branch and combined reports. */
import { premiumSetup, seedMenu, type Premium } from './premium-helpers';

let p: Premium;
const ids: Record<string, string> = {};

beforeAll(async () => {
  p = await premiumSetup('mb', ['pos_billing', 'multi_branch', 'qr_menu']);
  const branches = (await p.http().get(`/api/v1/tenants/${p.tenantId}/branches`).set(p.staff()).expect(200)).body;
  ids.kochi = branches[0].id;
  ids.tvm = (await p.http().post(`/api/v1/tenants/${p.tenantId}/branches`).set(p.staff()).send({ code: 'TVM', name: 'Thiruvananthapuram', city: 'Thiruvananthapuram' }).expect(201)).body.id;
  Object.assign(ids, await seedMenu(p, [
    { name: 'Meals', pricePaise: 10000 },
    { name: 'Biryani', pricePaise: 20000, variants: [{ name: 'Half', pricePaise: 12000 }, { name: 'Full', pricePaise: 20000 }] },
  ]));
});
afterAll(() => p?.close());

const sell = async (branchId: string, lines: object[]) => {
  const o = (await p.http().post('/api/v1/orders').set(p.staff(branchId)).send({ source: 'POS', type: 'TAKEAWAY', lines }).expect(201)).body;
  await p.http().post(`/api/v1/pos/orders/${o.id}/payments`).set(p.staff(branchId)).send({ method: 'CASH', amountPaise: o.totalPaise }).expect(201);
  return o;
};

describe('Premium: several branches', () => {
  it('sets a branch price, variant price and availability over the central menu', async () => {
    const menu = (await p.http().get('/api/v1/menu').set(p.staff()).expect(200)).body;
    const full = menu[0].items.find((i: { name: string }) => i.name === 'Biryani').variants.find((v: { name: string }) => v.name === 'Full').id;
    ids.full = full;
    await p.http().put(`/api/v1/multi-branch/branches/${ids.tvm}/overrides/${ids.Meals}`).set(p.staff()).send({ pricePaise: 12000 }).expect(200);
    await p.http().put(`/api/v1/multi-branch/branches/${ids.tvm}/overrides/${ids.Biryani}`).set(p.staff()).send({ variantPrices: { [full]: 22000 } }).expect(200);
    await p.http().put(`/api/v1/multi-branch/branches/${ids.kochi}/overrides/${ids.Biryani}`).set(p.staff()).send({ isAvailable: false }).expect(200);
    await p.http().put(`/api/v1/multi-branch/branches/${ids.tvm}/overrides/${ids.Biryani}`).set(p.staff()).send({ variantPrices: { [ids.Meals]: 1 } }).expect(400);

    const tvm = (await p.http().get('/api/v1/menu').set(p.staff(ids.tvm)).expect(200)).body[0].items;
    expect(tvm.find((i: { name: string }) => i.name === 'Meals')).toMatchObject({ pricePaise: 12000, base: { pricePaise: 10000 } });
    const central = (await p.http().get('/api/v1/menu').set(p.staff()).expect(200)).body[0].items;
    expect(central.find((i: { name: string }) => i.name === 'Meals').pricePaise).toBe(10000);
    const kochi = (await p.http().get('/api/v1/menu').set(p.staff(ids.kochi)).expect(200)).body[0].items;
    expect(kochi.find((i: { name: string }) => i.name === 'Biryani').isAvailable).toBe(false);

    const pub = (await p.http().get(`/api/v1/public/restaurants/${p.slug}/menu?branch=TVM`).expect(200)).body[0].items;
    expect(pub.find((i: { name: string }) => i.name === 'Meals').pricePaise).toBe(12000);
  });

  it('prices orders with the selected branch and refuses what that branch does not sell', async () => {
    const a = await sell(ids.tvm, [{ menuItemId: ids.Meals, quantity: 1 }, { menuItemId: ids.Biryani, variantId: ids.full, quantity: 1 }]);
    expect(a).toMatchObject({ branchId: ids.tvm, subtotalPaise: 34000 });
    const b = await sell(ids.kochi, [{ menuItemId: ids.Meals, quantity: 2 }]);
    expect(b).toMatchObject({ branchId: ids.kochi, subtotalPaise: 20000 });
    await p.http().post('/api/v1/orders').set(p.staff(ids.kochi)).send({ source: 'POS', lines: [{ menuItemId: ids.Biryani, variantId: ids.full, quantity: 1 }] }).expect(409);

    const tvmOrders = (await p.http().get('/api/v1/orders?view=today').set(p.staff(ids.tvm)).expect(200)).body;
    expect(tvmOrders.map((o: { id: string }) => o.id)).toEqual([a.id]);
    expect((await p.http().get('/api/v1/orders?view=today').set(p.staff()).expect(200)).body).toHaveLength(2);
  });

  it('reports sales per branch and combined', async () => {
    const r = (await p.http().get('/api/v1/multi-branch/reports/sales').set(p.staff()).expect(200)).body;
    const by = Object.fromEntries(r.branches.map((b: { code: string; netSalesPaise: number }) => [b.code, b.netSalesPaise]));
    expect(by).toEqual({ KOC: 20000, TVM: 34000 });
    expect(r.combined).toMatchObject({ orders: 2, netSalesPaise: 54000 });
    expect((await p.http().get('/api/v1/pos/closing-report').set(p.staff(ids.tvm)).expect(200)).body.ordersPaid).toBe(1);
    await p.http().get('/api/v1/multi-branch/reports/sales?from=2026-12-02&to=2026-12-01').set(p.staff()).expect(400);
  });

  it('lets the owner rename and close a branch; a closed branch cannot be selected', async () => {
    await p.http().patch(`/api/v1/tenants/${p.tenantId}/branches/${ids.tvm}`).set(p.staff()).send({ name: 'Trivandrum', isActive: false }).expect(200);
    await p.http().get('/api/v1/menu').set(p.staff(ids.tvm)).expect(403);
  });
});
