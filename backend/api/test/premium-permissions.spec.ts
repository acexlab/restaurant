/**
 * Premium permissions regression.
 *
 * 1. Role matrix: for every premium route, exactly the listed default roles get past the
 *    permission check; every other default role gets 403 PERMISSION_DENIED. The allowed lists are
 *    written out by hand on purpose: granting a role a new permission must change this file.
 * 2. Branch isolation: staff whose roles are scoped to one branch cannot read or change another
 *    branch's staff, stock, purchase orders, expenses, deliveries, bills or branch settings.
 */
import { randomUUID } from 'crypto';
import { JwtService } from '@nestjs/jwt';
import { DEFAULT_ROLES } from '@xeva/contracts';
import { premiumSetup, seedMenu, type Premium } from './premium-helpers';

let p: Premium;
const ROLE_KEYS = DEFAULT_ROLES.map((r) => r.key);
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};

const MODULES = ['pos_billing', 'multi_branch', 'delivery', 'procurement', 'staff', 'finance', 'online_ordering', 'qr_menu'];

async function addEmployee(key: string, roleKey: string, branchId?: string) {
  const email = `${key}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 7)}@xeva.test`;
  const res = await p.http().post(`/api/v1/tenants/${p.tenantId}/employees`).set(p.staff()).send({ email, fullName: key, roleKey, ...(branchId ? { branchId } : {}) }).expect(201);
  const login = await p.http().post('/api/v1/auth/login').send({ email, password: res.body.temporaryPassword }).expect(200);
  tokens[key] = login.body.accessToken;
}
const as = (key: string, branchId?: string) => ({
  Authorization: `Bearer ${tokens[key]}`,
  'X-Xeva-Tenant': p.tenantId,
  ...(branchId ? { 'X-Xeva-Branch': branchId } : {}),
});

beforeAll(async () => {
  p = await premiumSetup('perm', MODULES);
  tokens.owner = p.token;
  const branches = (await p.http().get(`/api/v1/tenants/${p.tenantId}/branches`).set(p.staff()).expect(200)).body;
  ids.koc = branches[0].id;
  ids.tvm = (await p.http().post(`/api/v1/tenants/${p.tenantId}/branches`).set(p.staff()).send({ code: 'TVM', name: 'Trivandrum', city: 'Thiruvananthapuram' }).expect(201)).body.id;
  Object.assign(ids, await seedMenu(p, [{ name: 'Meals', pricePaise: 10000, taxRateBps: 500 }]));

  // Every default role, tenant-wide (owner is the tenant's own owner).
  for (const role of ROLE_KEYS.filter((r) => r !== 'owner')) await addEmployee(role, role);
  // Branch-scoped staff at Kochi.
  await addEmployee('koc_admin', 'administrator', ids.koc);
  await addEmployee('koc_gm', 'general_manager', ids.koc);
  await addEmployee('koc_store', 'storekeeper', ids.koc);
  await addEmployee('koc_accounts', 'accountant', ids.koc);
  await addEmployee('koc_cashier', 'cashier', ids.koc);
}, 120_000);
afterAll(() => p?.close());

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
interface Route { method: Method; path: string; body?: object; allowed: string[] }

const OWNER_ADMIN = ['owner', 'administrator'];
const r = (method: Method, path: string, allowed: string[], body?: object): Route => ({ method, path, allowed: [...OWNER_ADMIN, ...allowed], body });
const X = () => randomUUID();

/** Every route the premium features add, with the default roles allowed through. Bodies are empty on purpose: allowed roles get a 4xx validation/not-found answer, nothing is written. */
function routes(): Route[] {
  const GM = 'general_manager';
  return [
    // Multi-branch
    r('get', `/multi-branch/branches/${X()}/overrides`, [GM, 'cashier', 'waiter']),
    r('put', `/multi-branch/branches/${X()}/overrides/${X()}`, [GM], { pricePaise: -1 }),
    r('get', '/multi-branch/reports/sales', [GM, 'accountant']),
    r('patch', `/tenants/${p.tenantId}/branches/${X()}`, [], { isActive: 'nope' }),
    // Delivery
    r('get', '/delivery/inbox', [GM]),
    r('get', '/delivery/settings', [GM]),
    r('put', '/delivery/settings', [GM], {}),
    r('post', '/delivery/channels/bogus/secret', [GM]),
    r('post', '/delivery/orders', [], {}),
    r('post', '/delivery/aggregator-orders', [GM], {}),
    ...['accept', 'ready', 'picked-up', 'delivered'].map((a) => r('post', `/delivery/${X()}/${a}`, [GM])),
    r('post', `/delivery/${X()}/reject`, [GM], {}),
    r('post', `/delivery/${X()}/assign`, [GM], {}),
    // Purchasing
    ...['ingredients', 'suppliers', 'dues', 'purchase-orders', 'goods-receipts'].map((x) => r('get', `/procurement/${x}`, [GM, 'storekeeper', 'accountant'])),
    r('post', '/procurement/ingredients', ['storekeeper'], {}),
    r('patch', `/procurement/ingredients/${X()}`, ['storekeeper'], {}),
    r('post', `/procurement/ingredients/${X()}/adjust`, ['storekeeper'], {}),
    r('post', '/procurement/suppliers', ['storekeeper'], {}),
    r('patch', `/procurement/suppliers/${X()}`, ['storekeeper'], {}),
    r('post', '/procurement/purchase-orders', ['storekeeper'], {}),
    r('post', `/procurement/purchase-orders/${X()}/send`, ['storekeeper']),
    r('post', `/procurement/purchase-orders/${X()}/cancel`, ['storekeeper']),
    r('post', '/procurement/goods-receipts', ['storekeeper'], {}),
    r('post', `/procurement/suppliers/${X()}/payments`, ['accountant'], {}),
    // Staff
    ...['members', 'shifts', 'attendance', 'attendance/summary'].map((x) => r('get', `/staff/${x}`, [GM, 'branch_manager'])),
    r('post', '/staff/members', [], {}),
    r('patch', `/staff/members/${X()}`, [], { phone: 'x' }),
    r('post', '/staff/shifts', [], {}),
    r('delete', `/staff/shifts/${X()}`, []),
    r('post', `/staff/attendance/${X()}/check-in`, [GM]),
    r('post', `/staff/attendance/${X()}/check-out`, [GM]),
    r('post', `/staff/attendance/${X()}`, [GM], {}),
    // Finance
    ...['expenses', 'cash-up', 'cash-ups', 'profit', 'gst-summary.csv'].map((x) => r('get', `/finance/${x}`, [GM, 'accountant'])),
    r('post', '/finance/expenses', ['accountant'], {}),
    r('delete', `/finance/expenses/${X()}`, ['accountant']),
    r('post', '/finance/cash-up', ['accountant'], {}),
    // Offers and counter
    r('get', '/offers/coupons', [GM, 'branch_manager', 'cashier', 'accountant', 'marketing_manager']),
    r('post', '/offers/coupons', [GM, 'marketing_manager'], {}),
    r('patch', `/offers/coupons/${X()}`, [GM, 'marketing_manager'], { usageLimit: 0 }),
    r('post', `/offers/orders/${X()}/apply`, ['cashier'], {}),
    r('post', '/pos/offline-sales', ['cashier'], {}),
    r('get', `/pos/orders/${X()}/invoice`, [GM, 'branch_manager', 'cashier', 'accountant']),
  ];
}

const call = (rt: Route, headers: Record<string, string>) => {
  const req = p.http()[rt.method](`/api/v1${rt.path}`).set(headers);
  return rt.body ? req.send(rt.body) : req;
};

describe('Premium permissions: default roles', () => {
  it('lets exactly the intended roles through every premium route', async () => {
    const wrong: string[] = [];
    for (const rt of routes()) {
      for (const role of ROLE_KEYS) {
        const res = await call(rt, as(role));
        const denied = res.status === 403 && res.body.error?.code === 'PERMISSION_DENIED';
        const expectAllowed = rt.allowed.includes(role);
        if (res.status === 401 || res.status >= 500) wrong.push(`${rt.method.toUpperCase()} ${rt.path} as ${role}: unexpected ${res.status}`);
        else if (expectAllowed && denied) wrong.push(`${rt.method.toUpperCase()} ${rt.path} as ${role}: denied but should be allowed`);
        else if (!expectAllowed && !denied) wrong.push(`${rt.method.toUpperCase()} ${rt.path} as ${role}: got ${res.status} but should be 403`);
      }
    }
    expect(wrong).toEqual([]);
  }, 180_000);

  it('rejects missing, malformed and expired tokens on premium routes', async () => {
    await p.http().get('/api/v1/finance/profit').set({ 'X-Xeva-Tenant': p.tenantId }).expect(401);
    await p.http().get('/api/v1/finance/profit').set({ Authorization: 'Bearer not-a-jwt', 'X-Xeva-Tenant': p.tenantId }).expect(401);
    const expired = p.app.get(JwtService).sign({ sub: randomUUID(), adm: false }, { expiresIn: -10 });
    await p.http().get('/api/v1/finance/profit').set({ Authorization: `Bearer ${expired}`, 'X-Xeva-Tenant': p.tenantId }).expect(401);
  });

  it('hides salaries from managers who only view attendance', async () => {
    await p.http().post('/api/v1/staff/members').set(p.staff(ids.koc)).send({ fullName: 'Salaried Cook', role: 'Cook', monthlySalaryPaise: 2_500_000 }).expect(201);
    const byOwner = (await p.http().get('/api/v1/staff/members').set(p.staff()).expect(200)).body;
    expect(byOwner.find((m: { fullName: string }) => m.fullName === 'Salaried Cook').monthlySalaryPaise).toBe(2_500_000);
    for (const role of ['general_manager', 'branch_manager']) {
      const list = (await p.http().get('/api/v1/staff/members').set(as(role)).expect(200)).body;
      expect(list.find((m: { fullName: string }) => m.fullName === 'Salaried Cook').monthlySalaryPaise).toBeNull();
      const reg = (await p.http().get('/api/v1/staff/attendance').set(as(role)).expect(200)).body;
      expect(reg.find((m: { fullName: string }) => m.fullName === 'Salaried Cook').monthlySalaryPaise).toBeNull();
    }
  });
});

describe('Premium permissions: branch isolation', () => {
  const tvm: Record<string, string> = {};
  const koc: Record<string, string> = {};

  beforeAll(async () => {
    const owner = (b: string) => p.staff(b);
    const post = async (path: string, b: string, body: object) => (await p.http().post(`/api/v1${path}`).set(owner(b)).send(body).expect(201)).body;
    for (const [bag, b] of [[tvm, ids.tvm], [koc, ids.koc]] as const) {
      bag.staff = (await post('/staff/members', b, { fullName: `Rider ${b.slice(0, 4)}`, role: 'Rider', monthlySalaryPaise: 1_200_000 })).id;
      bag.shift = (await post('/staff/shifts', b, { staffId: bag.staff, date: '2030-01-15', startTime: '09:00', endTime: '17:00' })).id;
      bag.ingredient = (await post('/procurement/ingredients', b, { name: `Rice ${b.slice(0, 4)}`, unit: 'kg' })).id;
      bag.order = (await post('/orders', b, { source: 'POS', type: 'TAKEAWAY', lines: [{ menuItemId: ids.Meals, quantity: 1 }] })).id;
      bag.delivery = (await post('/delivery/orders', b, { lines: [{ menuItemId: ids.Meals, quantity: 1 }], customerName: 'Anu', customerPhone: '9876543210', address: 'MG Road, near the bus stand' })).orderId;
    }
    tvm.supplier = (await post('/procurement/suppliers', ids.tvm, { name: 'Veg Traders' })).id;
    tvm.po = (await post('/procurement/purchase-orders', ids.tvm, { supplierId: tvm.supplier, lines: [{ ingredientId: tvm.ingredient, quantity: 5, unitCostPaise: 4000 }] })).id;
    await p.http().post(`/api/v1/procurement/ingredients/${tvm.ingredient}/adjust`).set(owner(ids.tvm)).send({ quantity: 10, reason: 'Opening count' }).expect(200);
    tvm.expense = (await post('/finance/expenses', ids.tvm, { category: 'Gas', amountPaise: 90000, method: 'CASH' })).id;
    await post('/offers/coupons', ids.tvm, { code: 'TEN', kind: 'PERCENT', value: 10 });
  }, 120_000);

  it('only lets branch-scoped staff in with their own branch selected', async () => {
    const res = await p.http().get('/api/v1/staff/members').set(as('koc_admin', ids.tvm)).expect(403);
    expect(res.body.error.code).toBe('TENANT_ACCESS_DENIED');
    const none = await p.http().get('/api/v1/staff/members').set(as('koc_admin')).expect(403);
    expect(none.body.error.code).toBe('PERMISSION_DENIED');
    await p.http().get('/api/v1/staff/members').set(as('koc_admin', ids.koc)).expect(200);
  });

  it('does not show another branch in lists or reports', async () => {
    const h = as('koc_admin', ids.koc);
    const has = (rows: { id?: string; orderId?: string }[], id: string) => rows.some((x) => x.id === id || x.orderId === id);
    expect(has((await p.http().get('/api/v1/staff/members').set(h).expect(200)).body, tvm.staff)).toBe(false);
    expect(has((await p.http().get('/api/v1/staff/members').set(h).expect(200)).body, koc.staff)).toBe(true);
    expect(has((await p.http().get('/api/v1/staff/shifts?from=2030-01-15&to=2030-01-15').set(h).expect(200)).body, tvm.shift)).toBe(false);
    expect(has((await p.http().get('/api/v1/procurement/ingredients').set(h).expect(200)).body, tvm.ingredient)).toBe(false);
    expect(has((await p.http().get('/api/v1/procurement/purchase-orders').set(h).expect(200)).body, tvm.po)).toBe(false);
    expect(has((await p.http().get('/api/v1/finance/expenses').set(h).expect(200)).body, tvm.expense)).toBe(false);
    expect(has((await p.http().get('/api/v1/delivery/inbox').set(h).expect(200)).body, tvm.delivery)).toBe(false);
    expect(has((await p.http().get('/api/v1/pos/orders').set(h).expect(200)).body, tvm.order)).toBe(false);
    const report = (await p.http().get('/api/v1/multi-branch/reports/sales').set(as('koc_gm', ids.koc)).expect(200)).body;
    expect(report.branches.map((b: { code: string }) => b.code)).toEqual(['KOC']);
  });

  it('refuses to change or read another branch’s records by id', async () => {
    const admin = as('koc_admin', ids.koc);
    const expectBlocked = async (method: Method, path: string, body?: object, headers = admin) => {
      const req = p.http()[method](`/api/v1${path}`).set(headers);
      const res = await (body ? req.send(body) : req);
      if (![403, 404].includes(res.status) && !(res.status === 400 && /NOT_FOUND/.test(res.body.error?.code))) {
        throw new Error(`${method.toUpperCase()} ${path} returned ${res.status} ${JSON.stringify(res.body)}`);
      }
    };
    // Branch settings and prices
    await expectBlocked('patch', `/tenants/${p.tenantId}/branches/${ids.tvm}`, { name: 'Taken over' });
    await expectBlocked('get', `/multi-branch/branches/${ids.tvm}/overrides`);
    await expectBlocked('put', `/multi-branch/branches/${ids.tvm}/overrides/${ids.Meals}`, { pricePaise: 1 });
    await expectBlocked('delete', `/multi-branch/branches/${ids.tvm}/overrides/${ids.Meals}`);
    // Staff
    await expectBlocked('patch', `/staff/members/${tvm.staff}`, { monthlySalaryPaise: 1 });
    await expectBlocked('post', '/staff/members', { fullName: 'Planted', role: 'Waiter', branchId: ids.tvm });
    await expectBlocked('patch', `/staff/members/${koc.staff}`, { branchId: ids.tvm });
    await expectBlocked('post', '/staff/shifts', { staffId: tvm.staff, date: '2030-01-16', startTime: '09:00', endTime: '10:00' });
    await expectBlocked('delete', `/staff/shifts/${tvm.shift}`);
    await expectBlocked('post', `/staff/attendance/${tvm.staff}/check-in`);
    await expectBlocked('post', `/staff/attendance/${tvm.staff}`, { status: 'ABSENT' });
    // Purchasing
    const store = as('koc_store', ids.koc);
    await expectBlocked('patch', `/procurement/ingredients/${tvm.ingredient}`, { name: 'Renamed' }, store);
    await expectBlocked('post', `/procurement/ingredients/${tvm.ingredient}/adjust`, { quantity: -10, reason: 'Wastage' }, store);
    await expectBlocked('post', `/procurement/purchase-orders/${tvm.po}/send`, undefined, store);
    await expectBlocked('post', `/procurement/purchase-orders/${tvm.po}/cancel`, undefined, store);
    await expectBlocked('post', '/procurement/goods-receipts', { supplierId: tvm.supplier, lines: [{ ingredientId: tvm.ingredient, quantity: 1, unitCostPaise: 100 }] }, store);
    await expectBlocked('post', '/procurement/purchase-orders', { supplierId: tvm.supplier, lines: [{ ingredientId: tvm.ingredient, quantity: 1, unitCostPaise: 100 }] }, store);
    // Finance
    await expectBlocked('delete', `/finance/expenses/${tvm.expense}`, undefined, as('koc_accounts', ids.koc));
    // Delivery, bills and offers
    for (const a of ['accept', 'ready', 'picked-up']) await expectBlocked('post', `/delivery/${tvm.delivery}/${a}`, undefined, as('koc_gm', ids.koc));
    await expectBlocked('post', `/delivery/${tvm.delivery}/reject`, { reason: 'Not ours' }, as('koc_gm', ids.koc));
    await expectBlocked('post', `/delivery/${koc.delivery}/assign`, { riderStaffId: tvm.staff }, as('koc_gm', ids.koc));
    const cashier = as('koc_cashier', ids.koc);
    await expectBlocked('get', `/orders/${tvm.order}`, undefined, cashier);
    await expectBlocked('get', `/pos/orders/${tvm.order}/invoice`, undefined, cashier);
    await expectBlocked('post', `/pos/orders/${tvm.order}/payments`, { method: 'CASH', amountPaise: 100 }, cashier);
    await expectBlocked('post', `/offers/orders/${tvm.order}/apply`, { code: 'TEN' }, cashier);
    await expectBlocked('post', `/pos/orders/${tvm.order}/discount`, { discountPaise: 100, reason: 'Regular' }, admin);
    await expectBlocked('patch', `/orders/${tvm.order}/status`, { status: 'ACCEPTED' }, admin);
    await expectBlocked('post', `/orders/${tvm.order}/cancel`, { reason: 'Mischief' }, admin);

    // Nothing at Trivandrum changed.
    const t = p.staff(ids.tvm);
    expect((await p.http().get(`/api/v1/tenants/${p.tenantId}/branches`).set(p.staff()).expect(200)).body.find((b: { id: string }) => b.id === ids.tvm).name).toBe('Trivandrum');
    expect((await p.http().get('/api/v1/multi-branch/branches/' + ids.tvm + '/overrides').set(p.staff()).expect(200)).body).toEqual([]);
    const member = (await p.http().get('/api/v1/staff/members').set(t).expect(200)).body.find((m: { id: string }) => m.id === tvm.staff);
    expect(member).toMatchObject({ monthlySalaryPaise: 1_200_000, branchId: ids.tvm });
    expect((await p.http().get('/api/v1/staff/shifts?from=2030-01-15&to=2030-01-15').set(t).expect(200)).body.map((s: { id: string }) => s.id)).toContain(tvm.shift);
    const rice = (await p.http().get('/api/v1/procurement/ingredients').set(t).expect(200)).body.find((i: { id: string }) => i.id === tvm.ingredient);
    expect(Number(rice.stockQty)).toBe(10);
    expect(rice.name).toMatch(/^Rice/);
    expect((await p.http().get('/api/v1/procurement/purchase-orders').set(t).expect(200)).body.find((o: { id: string }) => o.id === tvm.po).status).toBe('DRAFT');
    expect((await p.http().get('/api/v1/finance/expenses').set(t).expect(200)).body.map((e: { id: string }) => e.id)).toContain(tvm.expense);
    const bill = (await p.http().get(`/api/v1/orders/${tvm.order}`).set(t).expect(200)).body;
    expect(bill).toMatchObject({ status: 'PLACED', paymentStatus: 'UNPAID', discountPaise: 0, couponCode: null });
    expect(bill.payments).toEqual([]);
    const inbox = (await p.http().get('/api/v1/delivery/inbox').set(t).expect(200)).body.find((d: { orderId: string }) => d.orderId === tvm.delivery);
    expect(inbox.status).toBe('ACCEPTED');
    expect((await p.http().get('/api/v1/staff/attendance').set(t).expect(200)).body.find((m: { id: string }) => m.id === tvm.staff)?.attendance ?? null).toBeNull();
  }, 120_000);
});
