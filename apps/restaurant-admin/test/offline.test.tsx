import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiError } from '@xeva/ui';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { calls, fakeTenant, setRoutes } from './harness';

vi.mock('../app/(app)/tenant', () => ({ useTenant: () => fakeTenant() }));
import { cacheMenu, offlineTotal, type OfflineSale, pendingSales, queueSale, retryParked, syncSales } from '../app/(app)/offline';
import { OfflineBilling } from '../app/(app)/_screens/pos-offline';

const sale = (key: string, billedAt: string): OfflineSale => ({
  idempotencyKey: key, tenantId: 'u1', branchId: 'b1', billedAt, type: 'TAKEAWAY', summary: '1 × Dosa',
  lines: [{ menuItemId: 'i1', quantity: 1 }], discountPaise: 0, offlineTotalPaise: 6300, payments: [{ method: 'CASH', amountPaise: 6300 }],
});

describe('offline queue', () => {
  it('works out the bill the same way as the server', () => {
    // 2 × ₹100 at 5% + 1 × ₹40 at 18%, ₹24 off: GST 17.20 scaled by 216/240 = 15.48.
    expect(offlineTotal([{ unitPricePaise: 10000, quantity: 2, taxRateBps: 500 }, { unitPricePaise: 4000, quantity: 1, taxRateBps: 1800 }], 2400)).toEqual({ subtotal: 24000, discount: 2400, tax: 1548, total: 23148 });
  });

  it('keeps bills while the network is down, sends them oldest first later, and parks refused ones', async () => {
    await queueSale(sale('k2', '2026-12-17T10:05:00Z'));
    await queueSale(sale('k1', '2026-12-17T10:00:00Z'));
    await queueSale(sale('k3', '2026-12-17T10:10:00Z'));
    const down = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await syncSales('u1', down)).toMatchObject({ synced: 0, offline: true });
    expect(down).toHaveBeenCalledTimes(1);
    expect(await pendingSales('u1')).toHaveLength(3);

    const sent: string[] = [];
    const up = vi.fn(async (_path: string, opts?: { body?: unknown; branchId?: string | null }) => {
      const key = (opts!.body as { idempotencyKey: string }).idempotencyKey;
      sent.push(`${key}@${opts!.branchId}`);
      if (key === 'k3') throw new ApiError(400, 'VALIDATION_FAILED', 'Item no longer exists');
      return { order: { label: '#1' }, balancePaise: key === 'k2' ? 700 : 0, differencePaise: 0 };
    });
    const r = await syncSales('u1', up as never);
    expect(sent).toEqual(['k1@b1', 'k2@b1', 'k3@b1']);
    expect(r).toMatchObject({ synced: 2, failed: 1, offline: false });
    expect(r.notes[0]).toContain('₹7.00 still to collect');
    const left = await pendingSales('u1');
    expect(left.map((s) => [s.idempotencyKey, s.error])).toEqual([['k3', 'Item no longer exists']]);
    // The body sent is exactly what the API expects (no local-only fields).
    expect(Object.keys(up.mock.calls[0][1]!.body as object).sort()).toEqual(['billedAt', 'discountPaise', 'idempotencyKey', 'lines', 'offlineTotalPaise', 'payments', 'type']);
  });
});

describe('offline queue: no lost bills', () => {
  const ok = async () => ({ order: { label: '#1' }, balancePaise: 0, differencePaise: 0 });

  it('keeps bills waiting (not parked) when the session expired while offline', async () => {
    await queueSale({ ...sale('s1', '2026-12-18T09:00:00Z'), tenantId: 'exp' });
    await queueSale({ ...sale('s2', '2026-12-18T09:01:00Z'), tenantId: 'exp' });
    const expired = vi.fn().mockRejectedValue(new ApiError(401, 'UNAUTHENTICATED', 'Invalid or expired token'));
    expect(await syncSales('exp', expired)).toMatchObject({ synced: 0, failed: 0, offline: true });
    expect((await pendingSales('exp')).map((s) => s.error)).toEqual([undefined, undefined]);
    for (const status of [408, 429, 503]) {
      const busy = vi.fn().mockRejectedValue(new ApiError(status, 'BUSY', 'Try later'));
      expect(await syncSales('exp', busy)).toMatchObject({ offline: true, failed: 0 });
    }
    expect(await syncSales('exp', vi.fn(ok) as never)).toMatchObject({ synced: 2 });
    expect(await pendingSales('exp')).toHaveLength(0);
  });

  it('lets refused bills be tried again instead of sitting in the queue for ever', async () => {
    await queueSale({ ...sale('r1', '2026-12-18T10:00:00Z'), tenantId: 'ret' });
    await syncSales('ret', vi.fn().mockRejectedValue(new ApiError(403, 'PERMISSION_DENIED', 'Missing permission: pos.operate')));
    expect((await pendingSales('ret'))[0].error).toContain('pos.operate');
    expect(await retryParked('ret')).toBe(1);
    expect((await pendingSales('ret'))[0].error).toBeUndefined();
    expect(await syncSales('ret', vi.fn(ok) as never)).toMatchObject({ synced: 1 });
    expect(await pendingSales('ret')).toHaveLength(0);
  });

  it('ignores a damaged or old-format record without deleting it or blocking the others', async () => {
    const raw = await new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open('xeva-pos', 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    await new Promise<void>((res, rej) => { const tx = raw.transaction('sales', 'readwrite'); tx.objectStore('sales').put({ idempotencyKey: 'junk', tenantId: 'dmg' }); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); });
    await queueSale({ ...sale('d1', '2026-12-18T11:00:00Z'), tenantId: 'dmg' });
    expect((await pendingSales('dmg')).map((s) => s.idempotencyKey)).toEqual(['d1']);
    expect(await syncSales('dmg', vi.fn(ok) as never)).toMatchObject({ synced: 1 });
    const left = await new Promise<unknown>((res) => { const r = raw.transaction('sales').objectStore('sales').get('junk'); r.onsuccess = () => res(r.result); });
    expect(left).toMatchObject({ idempotencyKey: 'junk' });
  });

  it('reports a bill that could not be saved (full storage) instead of hanging', async () => {
    const put = IDBObjectStore.prototype.put;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
      const req = put.apply(this, args);
      this.transaction.abort();
      return req;
    });
    try {
      const outcome = await Promise.race([queueSale({ ...sale('q1', '2026-12-18T12:00:00Z'), tenantId: 'full' }).then(() => 'saved', () => 'rejected'), new Promise((r) => setTimeout(() => r('hung'), 1000))]);
      expect(outcome).toBe('rejected');
    } finally {
      spy.mockRestore();
    }
    expect(await pendingSales('full')).toHaveLength(0);
  });
});

describe('POS offline billing', () => {
  let online = false;
  beforeEach(async () => {
    online = false;
    await cacheMenu('t1', null, [{ id: 'c1', name: 'Mains', nameMl: null, isActive: true, items: [
      { id: 'i1', categoryId: 'c1', name: 'Dosa', nameMl: null, description: null, pricePaise: 6000, taxRateBps: 500, isVeg: true, isAvailable: true, variants: [], addons: [] },
      { id: 'i2', categoryId: 'c1', name: 'Biryani', nameMl: null, description: null, pricePaise: 20000, taxRateBps: 500, isVeg: false, isAvailable: true, variants: [{ id: 'v1', name: 'Half', pricePaise: 15000 }], addons: [] },
    ] }]);
    setRoutes([
      [/^\/menu$/, () => { if (!online) throw new TypeError('Failed to fetch'); return []; }],
      [/^\/pos\/offline-sales$/, () => ({ order: { label: '#9' }, balancePaise: 0, differencePaise: 0 })],
    ]);
  });

  it('bills from the saved menu when the internet is down and syncs when it is back', async () => {
    const onSynced = vi.fn();
    render(<OfflineBilling onSynced={onSynced} />);
    fireEvent.click(await screen.findByText('Dosa'));
    fireEvent.click(screen.getByText('Dosa'));
    fireEvent.click(screen.getByText('Biryani (Half)'));
    expect(screen.getByText('offline billing')).toBeTruthy();
    expect(screen.getByText('₹283.50')).toBeTruthy(); // 120 + 150 + 5% GST
    fireEvent.change(screen.getByLabelText('Paid by'), { target: { value: 'UPI' } });
    fireEvent.click(screen.getByText('Save paid bill'));
    expect(await screen.findByText('1 bill(s) waiting to sync')).toBeTruthy();

    online = true;
    fireEvent.click(screen.getByText('Sync now'));
    await waitFor(() => expect(onSynced).toHaveBeenCalled());
    const body = calls.find((c) => c.path === '/pos/offline-sales')!.body as Record<string, unknown>;
    expect(body).toMatchObject({ type: 'TAKEAWAY', offlineTotalPaise: 28350, payments: [{ method: 'UPI', amountPaise: 28350 }], lines: [{ menuItemId: 'i1', quantity: 2 }, { menuItemId: 'i2', variantId: 'v1', quantity: 1 }] });
    expect(await pendingSales('t1')).toHaveLength(0);
  });
});
