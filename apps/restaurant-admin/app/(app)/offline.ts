import { ApiError, type RequestOptions } from '@xeva/ui';
import type { MenuCategory } from './shared';

/**
 * Offline billing store (IndexedDB). The POS keeps a copy of the menu, and bills made while the
 * internet is down wait in a queue until /pos/offline-sales accepts them. Each bill carries its
 * own idempotency key, so a resend after a dropped reply never makes a second bill.
 */
export interface OfflineSale {
  idempotencyKey: string;
  tenantId: string;
  branchId: string | null;
  billedAt: string;
  type: 'TAKEAWAY' | 'DINE_IN';
  customerName?: string;
  lines: { menuItemId: string; variantId?: string; quantity: number }[];
  /** For the queue list only; the server keeps its own copy of names. */
  summary: string;
  discountPaise: number;
  discountReason?: string;
  offlineTotalPaise: number;
  payments: { method: 'CASH' | 'UPI' | 'CARD'; amountPaise: number; reference?: string }[];
  /** Set when the server refused the bill (not for network errors): needs a person to look. */
  error?: string;
}
export interface SyncResult { synced: number; failed: number; offline: boolean; notes: string[] }
type Send = <T>(path: string, opts?: Omit<RequestOptions, 'tenantId'>) => Promise<T>;

const DB = 'xeva-pos';
let dbp: Promise<IDBDatabase> | null = null;

function db() {
  dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('sales', { keyPath: 'idempotencyKey' });
      req.result.createObjectStore('menu');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function store<T>(name: 'sales' | 'menu', mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>) {
  const tx = (await db()).transaction(name, mode);
  const req = fn(tx.objectStore(name));
  return new Promise<T>((resolve, reject) => {
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error);
    // A full disk (QuotaExceededError) aborts the transaction: say so instead of never answering,
    // so the cashier is not told a bill was saved when it was not.
    tx.onabort = () => reject(tx.error ?? new Error('The bill could not be saved on this device'));
  });
}

const menuKey = (tenantId: string, branchId: string | null) => `${tenantId}:${branchId ?? 'central'}`;
export const cacheMenu = (tenantId: string, branchId: string | null, menu: MenuCategory[]) => store('menu', 'readwrite', (s) => s.put(menu, menuKey(tenantId, branchId)));
export const cachedMenu = (tenantId: string, branchId: string | null) => store<MenuCategory[] | undefined>('menu', 'readonly', (s) => s.get(menuKey(tenantId, branchId)));

export const queueSale = (sale: OfflineSale) => store('sales', 'readwrite', (s) => s.put(sale));
/** Anything else in the store (an older app version's record, a damaged entry) is left untouched, never deleted. */
const isSale = (x: unknown): x is OfflineSale => {
  const s = x as Partial<OfflineSale> | null;
  return !!s && typeof s.idempotencyKey === 'string' && typeof s.tenantId === 'string' && typeof s.billedAt === 'string' && Array.isArray(s.lines) && Array.isArray(s.payments);
};
export const pendingSales = async (tenantId: string) =>
  ((await store<unknown[]>('sales', 'readonly', (s) => s.getAll())) ?? []).filter(isSale).filter((x) => x.tenantId === tenantId).sort((a, b) => a.billedAt.localeCompare(b.billedAt));
const removeSale = (key: string) => store('sales', 'readwrite', (s) => s.delete(key));

/**
 * Worth trying again later, as opposed to the server refusing this bill: the fetch never got
 * through, the server failed, the session expired while offline (401: sign in again and the queue
 * goes), or the server asked us to slow down.
 */
export const isNetworkError = (e: unknown) => !(e instanceof ApiError) || e.status >= 500 || e.status === 0 || e.status === 401 || e.status === 408 || e.status === 429;

/** Puts bills the server refused back in line, e.g. after the menu item or permission was fixed. */
export async function retryParked(tenantId: string) {
  const parked = (await pendingSales(tenantId)).filter((s) => s.error);
  for (const { error: _e, ...sale } of parked) await queueSale(sale);
  return parked.length;
}

/** Sends queued bills oldest first; stops at the first network failure and keeps the rest. */
export async function syncSales(tenantId: string, send: Send): Promise<SyncResult> {
  const result: SyncResult = { synced: 0, failed: 0, offline: false, notes: [] };
  for (const sale of await pendingSales(tenantId)) {
    if (sale.error) {
      result.failed++;
      continue;
    }
    const { tenantId: _t, branchId, summary: _s, error: _e, ...body } = sale;
    try {
      const r = await send<{ order: { label: string }; balancePaise: number; differencePaise: number }>('/pos/offline-sales', { method: 'POST', body, branchId });
      await removeSale(sale.idempotencyKey);
      result.synced++;
      if (r.balancePaise > 0) result.notes.push(`Bill ${r.order.label}: prices changed while offline, ₹${(r.balancePaise / 100).toFixed(2)} still to collect.`);
    } catch (e) {
      if (isNetworkError(e)) {
        result.offline = true;
        break;
      }
      await queueSale({ ...sale, error: (e as Error).message });
      result.failed++;
    }
  }
  return result;
}

/** Bill maths as the server does it (core/orders/pricing.ts): GST per line, scaled by the discount. */
export function offlineTotal(lines: { unitPricePaise: number; quantity: number; taxRateBps: number }[], discountPaise = 0) {
  const subtotal = lines.reduce((s, l) => s + l.unitPricePaise * l.quantity, 0);
  const discount = Math.min(Math.max(0, discountPaise), subtotal);
  const grossTax = lines.reduce((s, l) => s + Math.round((l.unitPricePaise * l.quantity * l.taxRateBps) / 10_000), 0);
  const tax = subtotal === 0 ? 0 : Math.round((grossTax * (subtotal - discount)) / subtotal);
  return { subtotal, discount, tax, total: subtotal - discount + tax };
}
