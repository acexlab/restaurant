'use client';

import { Badge, Button, Card, Field, formatPaise, Input, Select } from '@xeva/ui';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { cacheMenu, cachedMenu, isNetworkError, offlineTotal, type OfflineSale, pendingSales, queueSale, retryParked, syncSales } from '../offline';
import { rupees, type MenuCategory } from '../shared';
import { useTenant } from '../tenant';

interface Pick { key: string; menuItemId: string; variantId?: string; name: string; unitPricePaise: number; taxRateBps: number }

/**
 * Keeps billing going when the internet drops: bills are made from the cached menu, saved in the
 * browser and synced to the server (one at a time, oldest first) when the connection returns.
 */
export function OfflineBilling({ onSynced }: { onSynced: () => void }) {
  const { call, tenant, branchId } = useTenant();
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  const [forced, setForced] = useState(false);
  const [menu, setMenu] = useState<MenuCategory[] | null>(null);
  const [queue, setQueue] = useState<OfflineSale[]>([]);
  const [cart, setCart] = useState<(Pick & { quantity: number })[]>([]);
  const [pay, setPay] = useState({ method: 'CASH' as OfflineSale['payments'][number]['method'], discount: '', reason: '' });
  const [note, setNote] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  // Held in refs so the sync and menu effects run on mount and on a branch change, not on every render.
  const synced = useRef(onSynced);
  synced.current = onSynced;
  const api = useRef(call);
  api.current = call;

  const refreshQueue = useCallback(() => pendingSales(tenant.id).then(setQueue), [tenant.id]);
  const sync = useCallback(async () => {
    setSyncing(true);
    try {
      const r = await syncSales(tenant.id, (path, opts) => api.current(path, opts));
      if (r.offline) setOnline(false);
      if (r.synced || r.failed || r.notes.length) setNote([r.synced && `${r.synced} offline bill(s) synced.`, r.failed && `${r.failed} need attention.`, ...r.notes].filter(Boolean).join(' '));
      if (r.synced) synced.current();
    } finally {
      setSyncing(false);
      await refreshQueue();
    }
  }, [tenant.id, refreshQueue]);

  useEffect(() => {
    const up = () => (setOnline(true), void sync());
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    void refreshQueue().then(() => (navigator.onLine ? sync() : undefined));
    return () => (window.removeEventListener('online', up), window.removeEventListener('offline', down));
  }, [sync, refreshQueue]);

  // Keep the menu copy fresh while online; fall back to the copy when not.
  useEffect(() => {
    api.current<MenuCategory[]>('/menu')
      .then(async (m) => (setMenu(m), await cacheMenu(tenant.id, branchId, m)))
      .catch(async (e) => {
        if (isNetworkError(e)) setOnline(false);
        setMenu((await cachedMenu(tenant.id, branchId)) ?? []);
      });
  }, [tenant.id, branchId]);

  const picks = useMemo<Pick[]>(
    () => (menu ?? []).filter((c) => c.isActive).flatMap((c) => c.items.filter((i) => i.isAvailable).flatMap((i) =>
      i.variants.length
        ? i.variants.map((v) => ({ key: `${i.id}:${v.id}`, menuItemId: i.id, variantId: v.id, name: `${i.name} (${v.name})`, unitPricePaise: v.pricePaise, taxRateBps: i.taxRateBps }))
        : [{ key: i.id, menuItemId: i.id, name: i.name, unitPricePaise: i.pricePaise, taxRateBps: i.taxRateBps }])),
    [menu],
  );
  const bill = offlineTotal(cart, rupees(pay.discount || '0'));
  const add = (p: Pick) => setCart((c) => (c.some((l) => l.key === p.key) ? c.map((l) => (l.key === p.key ? { ...l, quantity: l.quantity + 1 } : l)) : [...c, { ...p, quantity: 1 }]));

  const save = async () => {
    const sale: OfflineSale = {
      idempotencyKey: crypto.randomUUID(),
      tenantId: tenant.id,
      branchId,
      billedAt: new Date().toISOString(),
      type: 'TAKEAWAY',
      lines: cart.map((l) => ({ menuItemId: l.menuItemId, variantId: l.variantId, quantity: l.quantity })),
      summary: cart.map((l) => `${l.quantity} × ${l.name}`).join(', '),
      discountPaise: bill.discount,
      discountReason: bill.discount ? pay.reason || 'Offline discount' : undefined,
      offlineTotalPaise: bill.total,
      payments: [{ method: pay.method, amountPaise: bill.total }],
    };
    await queueSale(sale);
    setCart([]);
    setPay({ ...pay, discount: '', reason: '' });
    setNote(`Bill saved offline: ${formatPaise(bill.total)} by ${pay.method}. The GST invoice number is given when it syncs.`);
    await refreshQueue();
  };

  const offline = !online || forced;
  return (
    <Card
      className="mb-4"
      title={
        <span className="flex flex-wrap items-center gap-2">
          {offline ? <Badge tone="amber">offline billing</Badge> : <Badge tone="green">online</Badge>}
          {queue.length > 0 && <span className="text-sm font-normal">{queue.length} bill(s) waiting to sync</span>}
          <span className="ml-auto flex gap-2">
            {queue.length > 0 && <Button variant="secondary" disabled={syncing} onClick={() => void sync()}>Sync now</Button>}
            {online && <Button variant="ghost" onClick={() => setForced(!forced)}>{forced ? 'Back to normal billing' : 'Bill offline'}</Button>}
          </span>
        </span>
      }
    >
      {note && <p role="status" className="mb-3 text-sm text-stone-700">{note}</p>}
      {queue.some((q) => q.error) && (
        <div className="mb-3">
          <ul className="text-sm text-red-700">
            {queue.filter((q) => q.error).map((q) => <li key={q.idempotencyKey}>{new Date(q.billedAt).toLocaleTimeString('en-IN')} {q.summary}: {q.error}</li>)}
          </ul>
          <Button variant="secondary" className="mt-2" disabled={syncing} onClick={() => void retryParked(tenant.id).then(() => sync())}>Try these again</Button>
        </div>
      )}
      {offline && (
        menu === null ? <p className="text-sm text-stone-500">Loading the saved menu…</p> : picks.length === 0 ? (
          <p className="text-sm text-stone-600">No saved menu on this device yet. Open the POS once while online to keep a copy.</p>
        ) : (
          <div className="grid gap-4 lg:grid-cols-[1fr_20rem]">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {picks.map((p) => (
                <button key={p.key} onClick={() => add(p)} className="min-h-14 rounded-md border border-stone-200 bg-white p-2 text-left text-sm hover:border-[var(--brand)]">
                  <span className="font-medium">{p.name}</span>
                  <span className="block text-xs text-stone-500">{formatPaise(p.unitPricePaise)}</span>
                </button>
              ))}
            </div>
            <div className="grid content-start gap-2 text-sm">
              {cart.map((l) => (
                <div key={l.key} className="flex items-center justify-between">
                  <span>{l.quantity} × {l.name}</span>
                  <Button variant="ghost" onClick={() => setCart(cart.map((x) => (x.key === l.key ? { ...x, quantity: x.quantity - 1 } : x)).filter((x) => x.quantity > 0))}>−</Button>
                </div>
              ))}
              <Field label="Discount ₹"><Input inputMode="decimal" value={pay.discount} onChange={(e) => setPay({ ...pay, discount: e.target.value })} /></Field>
              {bill.discount > 0 && <Field label="Discount reason"><Input value={pay.reason} onChange={(e) => setPay({ ...pay, reason: e.target.value })} /></Field>}
              <Field label="Paid by">
                <Select value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value as typeof pay.method })}>{['CASH', 'UPI', 'CARD'].map((m) => <option key={m}>{m}</option>)}</Select>
              </Field>
              <p className="flex justify-between font-semibold"><span>Total incl. GST {formatPaise(bill.tax)}</span><span>{formatPaise(bill.total)}</span></p>
              <Button disabled={!cart.length} onClick={() => void save()}>Save paid bill</Button>
            </div>
          </div>
        )
      )}
    </Card>
  );
}
