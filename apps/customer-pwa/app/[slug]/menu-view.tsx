'use client';

import { Button, ErrorBanner, formatPaise, Input, Sheet, useAction, useLoad } from '@xeva/ui';
import { useRouter } from 'next/navigation';
import { useMemo, useRef, useState } from 'react';
import { publicApi, useRestaurant } from './restaurant';

interface Option { id: string; name: string; pricePaise: number }
interface Item { id: string; name: string; nameMl: string | null; description: string | null; pricePaise: number; isVeg: boolean; isAvailable: boolean; variants: Option[]; addons: Option[] }
interface Category { id: string; name: string; nameMl: string | null; items: Item[] }
interface TableInfo { tableCode: string; canOrder: boolean; canCallWaiter: boolean }
interface TakeawayInfo { enabled: boolean; offers: boolean; branches: { code: string; name: string }[] }
interface Offer { code: string; description: string | null; discountPaise: number }
const PICKUP = [['', 'As soon as it is ready'], ['30', 'In 30 minutes'], ['60', 'In 1 hour'], ['120', 'In 2 hours']];
interface Line { key: string; item: Item; variant?: Option; addons: Option[]; quantity: number }

const unit = (l: Line) => (l.variant?.pricePaise ?? l.item.pricePaise) + l.addons.reduce((s, a) => s + a.pricePaise, 0);
const priceFrom = (i: Item) => (i.variants.length ? Math.min(...i.variants.map((v) => v.pricePaise)) : i.pricePaise);

function VegMark({ veg }: { veg: boolean }) {
  return (
    <span role="img" aria-label={veg ? 'Vegetarian' : 'Non-vegetarian'} className={`inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-sm border ${veg ? 'border-emerald-700' : 'border-red-800'}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${veg ? 'bg-emerald-700' : 'bg-red-800'}`} />
    </span>
  );
}

/** Menu for guests. With a table QR token it also takes orders and service requests; in takeaway mode, pickup orders. */
export function MenuView({ slug, qrToken, takeaway, branch: askedBranch }: { slug: string; qrToken?: string; takeaway?: boolean; branch?: string }) {
  const router = useRouter();
  const { restaurant, style } = useRestaurant(slug);
  const [branch, setBranch] = useState(askedBranch ?? '');
  const data = useLoad(async () => {
    const [info, table] = await Promise.all([
      takeaway ? publicApi<TakeawayInfo>(slug, '/takeaway') : Promise.resolve(null),
      qrToken ? publicApi<TableInfo>(slug, `/tables/${encodeURIComponent(qrToken)}`) : Promise.resolve(null),
    ]);
    // A takeaway order goes to one outlet: the one asked for, or the only one.
    const outlet = branch || (info?.branches.length === 1 ? info.branches[0].code : '');
    const menu = await publicApi<Category[]>(slug, outlet ? `/menu?branch=${encodeURIComponent(outlet)}` : '/menu');
    return { menu: menu.filter((c) => c.items.length), table, info, outlet };
  }, [slug, qrToken, takeaway, branch]);
  const action = useAction();
  const [cart, setCart] = useState<Line[]>([]);
  const [picking, setPicking] = useState<{ item: Item; variant?: Option; addons: Option[] } | null>(null);
  const [review, setReview] = useState(false);
  const [notes, setNotes] = useState('');
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [toast, setToast] = useState<string | null>(null);
  const [guest, setGuest] = useState({ name: '', phone: '', pickup: '', code: '' });
  const [offer, setOffer] = useState<Offer | null>(null);

  // Keep the last item on screen while its sheet slides away.
  const lastPick = useRef(picking);
  if (picking) lastPick.current = picking;
  const shown = picking ?? lastPick.current;

  const info = data.data?.info;
  const needsBranch = !!takeaway && !!info && info.branches.length > 1 && !data.data?.outlet;
  const canOrder = takeaway ? !!info?.enabled && !needsBranch : !!data.data?.table?.canOrder;
  const count = cart.reduce((s, l) => s + l.quantity, 0);
  const total = useMemo(() => cart.reduce((s, l) => s + unit(l) * l.quantity, 0), [cart]);

  const add = (item: Item, variant?: Option, addons: Option[] = []) => {
    const k = [item.id, variant?.id, ...addons.map((a) => a.id).sort()].join('|');
    setCart((c) => (c.some((l) => l.key === k) ? c.map((l) => (l.key === k ? { ...l, quantity: l.quantity + 1 } : l)) : [...c, { key: k, item, variant, addons, quantity: 1 }]));
    setPicking(null);
    setOffer(null);
  };
  const qty = (k: string, d: number) => (setOffer(null), setCart((c) => c.map((l) => (l.key === k ? { ...l, quantity: l.quantity + d } : l)).filter((l) => l.quantity > 0)));
  const lines = () => cart.map((l) => ({ menuItemId: l.item.id, variantId: l.variant?.id, addonIds: l.addons.map((a) => a.id), quantity: l.quantity }));
  const checkOffer = () =>
    action.run(async () => {
      setOffer(await publicApi<Offer>(slug, '/coupons/check', { method: 'POST', body: { code: guest.code, branch: data.data?.outlet || undefined, lines: lines() } }));
    });

  const place = () =>
    action.run(async () => {
      const { orderId } = await publicApi<{ orderId: string }>(slug, takeaway ? '/takeaway-orders' : '/orders', {
        method: 'POST',
        body: takeaway
          ? {
              idempotencyKey: key, branch: data.data?.outlet || undefined, lines: lines(), notes: notes.trim() || undefined,
              customerName: guest.name.trim(), customerPhone: guest.phone.trim(), couponCode: offer?.code,
              pickupAt: guest.pickup ? new Date(Date.now() + Number(guest.pickup) * 60_000).toISOString() : undefined,
            }
          : { qrToken, idempotencyKey: key, notes: notes.trim() || undefined, lines: lines() },
      });
      setCart([]);
      setKey(crypto.randomUUID());
      router.push(`/${slug}/order/${orderId}`);
    });
  const ask = (type: 'WAITER' | 'BILL' | 'WATER', text: string) =>
    action.run(async () => {
      await publicApi(slug, `/tables/${encodeURIComponent(qrToken!)}/requests`, { method: 'POST', body: { type } });
      setToast(text);
      setTimeout(() => setToast(null), 4000);
    });

  if (data.error) return <main className="p-6 text-center text-stone-600">This menu is not available.</main>;

  return (
    <main style={style} className="mx-auto min-h-screen max-w-md pb-28">
      <header className="material edge-fade sticky top-0 z-10 px-4 py-3">
        <h1 className="text-lg font-semibold text-stone-900">{restaurant?.name ?? ' '}</h1>
        <p className="text-sm text-stone-500">
          {takeaway ? (info && !info.enabled ? 'Takeaway orders are closed right now' : 'Takeaway · order now, pay when you pick it up') : data.data?.table ? `Table ${data.data.table.tableCode}` : 'Menu'}
          {data.data?.table && !canOrder ? ' · please order with our staff' : ''}
        </p>
        {needsBranch && (
          <label className="mt-2 block text-sm">
            <span className="text-stone-600">Pick up from</span>
            <select className="mt-1 block min-h-11 w-full rounded-md border border-stone-300 bg-white px-3" value={branch} onChange={(e) => setBranch(e.target.value)}>
              <option value="">Choose an outlet…</option>
              {info!.branches.map((b) => <option key={b.code} value={b.code}>{b.name}</option>)}
            </select>
          </label>
        )}
        {data.data?.menu && data.data.menu.length > 1 && (
          <nav aria-label="Categories" className="-mx-4 mt-2 flex gap-2 overflow-x-auto px-4">
            {data.data.menu.map((c) => (
              <a key={c.id} href={`#c-${c.id}`} className="shrink-0 rounded-full border border-stone-300 px-3 py-1 text-sm text-stone-700">{c.name}</a>
            ))}
          </nav>
        )}
      </header>

      {toast && <p role="status" className="mx-4 mt-3 rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{toast}</p>}
      <div className="px-4"><ErrorBanner error={action.error} /></div>

      {!data.data ? <p className="p-6 text-center text-stone-500">Loading menu…</p> : data.data.menu.map((c) => (
        <section key={c.id} id={`c-${c.id}`} className="scroll-mt-28 px-4 pt-5">
          <h2 className="text-base font-semibold text-stone-900">{c.name}{c.nameMl && <span lang="ml" className="ml-2 font-normal text-stone-500">{c.nameMl}</span>}</h2>
          <ul className="mt-2 divide-y divide-stone-100">
            {c.items.map((i) => (
              <li key={i.id} className={`flex gap-3 py-3 ${i.isAvailable ? '' : 'opacity-50'}`}>
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-2 font-medium text-stone-900"><VegMark veg={i.isVeg} />{i.name}</p>
                  {i.nameMl && <p lang="ml" className="text-sm text-stone-500">{i.nameMl}</p>}
                  {i.description && <p className="mt-0.5 text-sm text-stone-500">{i.description}</p>}
                  <p className="mt-1 text-sm tabular-nums text-stone-800">{i.variants.length ? 'from ' : ''}{formatPaise(priceFrom(i))}</p>
                </div>
                {canOrder && (
                  i.isAvailable ? (
                    <Button variant="secondary" className="min-h-10 self-center" aria-label={`Add ${i.name}`} onClick={() => (i.variants.length || i.addons.length ? setPicking({ item: i, variant: i.variants[0], addons: [] }) : add(i))}>Add</Button>
                  ) : <span className="self-center text-xs text-stone-500">Sold out</span>
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}

      {qrToken && data.data?.table?.canCallWaiter && (
        <div className="mx-4 mt-6 flex gap-2">
          <Button variant="secondary" className="min-h-11 flex-1" disabled={action.busy} onClick={() => ask('WAITER', 'A waiter is on the way.')}>Call waiter</Button>
          <Button variant="secondary" className="min-h-11 flex-1" disabled={action.busy} onClick={() => ask('BILL', 'We’ll bring your bill.')}>Ask for bill</Button>
        </div>
      )}

      <Sheet open={!!picking} onClose={() => setPicking(null)} label={shown?.item.name ?? 'Item options'}>
        {shown && (() => {
          const picking = shown;
          return (
          <div>
            <p className="font-display text-xl font-semibold">{picking.item.name}</p>
            {picking.item.variants.length > 0 && (
              <fieldset className="mt-3 space-y-2">
                <legend className="text-sm text-stone-500">Choose one</legend>
                {picking.item.variants.map((v) => (
                  <label key={v.id} className="flex min-h-11 items-center justify-between rounded-md border border-stone-200 px-3">
                    <span><input type="radio" name="variant" className="mr-2" checked={picking.variant?.id === v.id} onChange={() => setPicking({ ...picking, variant: v })} />{v.name}</span>
                    <span className="tabular-nums">{formatPaise(v.pricePaise)}</span>
                  </label>
                ))}
              </fieldset>
            )}
            {picking.item.addons.length > 0 && (
              <fieldset className="mt-3 space-y-2">
                <legend className="text-sm text-stone-500">Add extra</legend>
                {picking.item.addons.map((a) => (
                  <label key={a.id} className="flex min-h-11 items-center justify-between rounded-md border border-stone-200 px-3">
                    <span>
                      <input type="checkbox" className="mr-2" checked={picking.addons.some((x) => x.id === a.id)}
                        onChange={(e) => setPicking({ ...picking, addons: e.target.checked ? [...picking.addons, a] : picking.addons.filter((x) => x.id !== a.id) })} />
                      {a.name}
                    </span>
                    <span className="tabular-nums">+{formatPaise(a.pricePaise)}</span>
                  </label>
                ))}
              </fieldset>
            )}
            <Button className="mt-4 min-h-12 w-full text-base" onClick={() => add(picking.item, picking.variant, picking.addons)}>Add to order</Button>
          </div>
          );
        })()}
      </Sheet>

      <Sheet open={review} onClose={() => setReview(false)} label="Your order">
          <div>
            <p className="font-display text-xl font-semibold">Your order</p>
            <ul className="mt-3 divide-y divide-stone-100">
              {cart.map((l) => (
                <li key={l.key} className="flex items-center justify-between gap-3 py-2.5">
                  <div className="min-w-0 text-sm">
                    <p className="font-medium">{l.item.name}{l.variant ? ` (${l.variant.name})` : ''}</p>
                    {l.addons.length > 0 && <p className="text-stone-500">+ {l.addons.map((a) => a.name).join(', ')}</p>}
                    <p className="tabular-nums text-stone-600">{formatPaise(unit(l) * l.quantity)}</p>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button variant="secondary" className="min-h-10 min-w-10" aria-label={`One less ${l.item.name}`} onClick={() => qty(l.key, -1)}>−</Button>
                    <span className="w-6 text-center tabular-nums">{l.quantity}</span>
                    <Button variant="secondary" className="min-h-10 min-w-10" aria-label={`One more ${l.item.name}`} onClick={() => qty(l.key, 1)}>+</Button>
                  </div>
                </li>
              ))}
            </ul>
            <label className="mt-3 block text-sm">
              <span className="text-stone-600">Anything the kitchen should know?</span>
              <Input className="mt-1" maxLength={300} placeholder="Less spicy, no onion…" value={notes} onChange={(e) => setNotes(e.target.value)} />
            </label>
            {takeaway && (
              <div className="mt-3 grid gap-2 text-sm">
                <label><span className="text-stone-600">Your name</span><Input className="mt-1" autoComplete="name" value={guest.name} onChange={(e) => setGuest({ ...guest, name: e.target.value })} /></label>
                <label><span className="text-stone-600">Mobile number</span><Input className="mt-1" inputMode="tel" autoComplete="tel" value={guest.phone} onChange={(e) => setGuest({ ...guest, phone: e.target.value })} /></label>
                <label>
                  <span className="text-stone-600">Pickup</span>
                  <select className="mt-1 block min-h-11 w-full rounded-md border border-stone-300 bg-white px-3" value={guest.pickup} onChange={(e) => setGuest({ ...guest, pickup: e.target.value })}>
                    {PICKUP.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select>
                </label>
                {info?.offers && (
                  <div className="flex items-end gap-2">
                    <label className="flex-1"><span className="text-stone-600">Offer code</span><Input className="mt-1" value={guest.code} onChange={(e) => (setOffer(null), setGuest({ ...guest, code: e.target.value.toUpperCase() }))} /></label>
                    <Button variant="secondary" className="min-h-11" disabled={action.busy || !guest.code.trim() || !cart.length} onClick={checkOffer}>Apply</Button>
                  </div>
                )}
              </div>
            )}
            <p className="mt-3 flex justify-between text-sm"><span>Items</span><span className="tabular-nums">{formatPaise(total)}</span></p>
            {offer && <p className="flex justify-between text-sm text-emerald-800"><span>Offer {offer.code}</span><span className="tabular-nums">−{formatPaise(offer.discountPaise)}</span></p>}
            <p className="text-xs text-stone-500">GST is added on your bill.</p>
            <Button className="mt-4 min-h-12 w-full text-base" disabled={action.busy || cart.length === 0 || (!!takeaway && (!guest.name.trim() || !guest.phone.trim()))} onClick={place}>
              {action.busy ? 'Sending…' : takeaway ? 'Place takeaway order' : 'Send order to kitchen'}
            </Button>
          </div>
      </Sheet>

      {count > 0 && !review && (
        <div className="fixed inset-x-0 bottom-0 z-10 mx-auto max-w-md p-4" style={{ paddingBottom: 'max(1rem, env(safe-area-inset-bottom))' }}>
          <Button className="min-h-12 w-full justify-between px-5 text-base shadow-lg" onClick={() => setReview(true)}>
            <span>{count} item{count > 1 ? 's' : ''}</span><span>View order · {formatPaise(total)}</span>
          </Button>
        </div>
      )}
    </main>
  );
}
