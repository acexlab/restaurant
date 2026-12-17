'use client';

import { Badge, Button, Card, Empty, ErrorBanner, Field, formatPaise, Input, Loading, PageHeader, SecretNotice, Select, useAction, useLoad } from '@xeva/ui';
import { useState, type FormEvent } from 'react';
import { useTenant } from '../tenant';
import { itemLine, minutesSince, rupees, type MenuCategory, type Order, usePolling } from '../shared';

type Channel = 'OWN' | 'SWIGGY' | 'ZOMATO';
interface Delivery {
  id: string; orderId: string; channel: Channel; externalOrderId: string | null; status: string;
  customerName: string | null; customerPhone: string | null; address: string | null; riderName: string | null; riderPhone: string | null;
  partnerSync: { status: string; sent: boolean; reason?: string }[]; createdAt: string; order?: Order & { deliveryFeePaise: number };
}
interface Settings { deliveryFeePaise: number; channels: { channel: string; enabled: boolean; secretSet: boolean; webhookPath: string }[] }

const TONE: Record<Channel, 'gray' | 'amber' | 'red'> = { OWN: 'gray', SWIGGY: 'amber', ZOMATO: 'red' };

/** "Meals x2 @120, Parotta x3 @15" → partner lines. */
const parseLines = (s: string) =>
  s.split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
    const m = /^(.+?)\s*x\s*(\d+)\s*@\s*([\d.]+)$/i.exec(x);
    if (!m) throw new Error(`Write each item as "Name x2 @120": ${x}`);
    return { name: m[1], quantity: Number(m[2]), unitPricePaise: rupees(m[3]) };
  });

/** One inbox for own delivery, Swiggy and Zomato orders. */
export default function DeliveryScreen() {
  const { call, can } = useTenant();
  const action = useAction();
  const [view, setView] = useState('active');
  const inbox = useLoad(() => call<Delivery[]>(`/delivery/inbox?view=${view}`), [view]);
  const settings = useLoad(() => call<Settings>('/delivery/settings'), []);
  const menu = useLoad(() => call<MenuCategory[]>('/menu'), []);
  // Riders come from the Staff module when it is on; otherwise the rider's name is typed.
  const riders = useLoad(() => (can('staff') ? call<{ id: string; fullName: string }[]>('/staff/members?role=rider') : Promise.resolve([])), []);
  usePolling(inbox.reload);
  const [own, setOwn] = useState({ name: '', phone: '', address: '', itemId: '', qty: '1' });
  const [lines, setLines] = useState<{ menuItemId: string; name: string; quantity: number }[]>([]);
  const [manual, setManual] = useState({ channel: 'SWIGGY', externalOrderId: '', lines: '' });
  const [secret, setSecret] = useState<{ channel: string; secret: string } | null>(null);
  const [fee, setFee] = useState('');

  const items = (menu.data ?? []).flatMap((c) => c.items).filter((i) => i.isAvailable && !i.variants.length);
  const run = async (fn: () => Promise<unknown>) => {
    await action.run(fn);
    inbox.reload();
  };
  const act = (d: Delivery, step: string, body?: object) => run(() => call(`/delivery/${d.orderId}/${step}`, { method: 'POST', body }));
  const reject = (d: Delivery) => {
    const reason = prompt('Why are you rejecting this order?');
    if (reason && reason.trim().length >= 2) void act(d, 'reject', { reason: reason.trim() });
  };
  const assign = (d: Delivery) => {
    const riderName = prompt('Rider name');
    if (riderName?.trim()) void act(d, 'assign', { riderName: riderName.trim() });
  };
  const addOwn = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await call('/delivery/orders', { method: 'POST', body: { customerName: own.name, customerPhone: own.phone, address: own.address, lines: lines.map(({ menuItemId, quantity }) => ({ menuItemId, quantity })), idempotencyKey: crypto.randomUUID() } });
      setOwn({ name: '', phone: '', address: '', itemId: '', qty: '1' });
      setLines([]);
    });
  };
  const addManual = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await call('/delivery/aggregator-orders', { method: 'POST', body: { channel: manual.channel, externalOrderId: manual.externalOrderId, lines: parseLines(manual.lines) } });
      setManual({ ...manual, externalOrderId: '', lines: '' });
    });
  };

  return (
    <>
      <PageHeader
        title="Delivery"
        description="Own delivery, Swiggy and Zomato orders in one place. Updates every few seconds."
        actions={
          <Select aria-label="Show" value={view} onChange={(e) => setView(e.target.value)} className="w-40">
            <option value="active">Open</option>
            <option value="today">Today</option>
          </Select>
        }
      />
      <ErrorBanner error={inbox.error ?? action.error} />
      {secret && <SecretNotice label={`New ${secret.channel} webhook secret`} value={secret.secret} onDismiss={() => setSecret(null)} />}

      {!inbox.data ? <Loading /> : inbox.data.length === 0 ? <Card className="mb-4"><Empty>No delivery orders here.</Empty></Card> : (
        <div className="mb-4 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {inbox.data.map((d) => (
            <Card key={d.id} title={
              <span className="flex flex-wrap items-center gap-2">
                {d.order?.label}
                <Badge tone={TONE[d.channel]}>{d.channel}</Badge>
                <Badge>{d.status}</Badge>
                {d.externalOrderId && <span className="font-mono text-xs text-stone-500">{d.externalOrderId}</span>}
              </span>
            }>
              <ul className="space-y-1 text-sm">
                {d.order?.items.map((i) => <li key={i.id}><span className="font-medium tabular-nums">{i.quantity}×</span> {itemLine(i)}</li>)}
              </ul>
              <p className="mt-2 text-sm text-stone-700">{[d.customerName, d.customerPhone].filter(Boolean).join(' · ')}</p>
              {d.address && <p className="text-sm text-stone-500">{d.address}</p>}
              {d.riderName && <p className="text-sm">Rider: {d.riderName}</p>}
              <p className="mt-1 text-xs text-stone-500">
                {d.order && formatPaise(d.order.totalPaise)} incl. delivery {d.order && formatPaise(d.order.deliveryFeePaise)} · {d.order?.paymentStatus.toLowerCase()} · {minutesSince(d.createdAt)} min ago
              </p>
              {d.partnerSync.some((s) => !s.sent) && <p className="mt-1 text-xs text-amber-800">Status not sent to {d.channel.toLowerCase()}: update it on the partner tablet too.</p>}
              <div className="mt-3 flex flex-wrap gap-2">
                {d.status === 'PENDING' && <><Button disabled={action.busy} onClick={() => act(d, 'accept')}>Accept</Button><Button variant="ghost" disabled={action.busy} onClick={() => reject(d)}>Reject</Button></>}
                {d.status === 'ACCEPTED' && <Button disabled={action.busy} onClick={() => act(d, 'ready')}>Food ready</Button>}
                {d.channel === 'OWN' && ['ACCEPTED', 'READY', 'ASSIGNED'].includes(d.status) && riders.data?.length ? (
                  <Select aria-label="Rider" className="w-40" value="" disabled={action.busy} onChange={(e) => act(d, 'assign', { riderStaffId: e.target.value })}>
                    <option value="">{d.riderName ? 'Change rider…' : 'Assign rider…'}</option>
                    {riders.data.map((r) => <option key={r.id} value={r.id}>{r.fullName}</option>)}
                  </Select>
                ) : d.channel === 'OWN' && ['ACCEPTED', 'READY', 'ASSIGNED'].includes(d.status) && <Button variant="secondary" disabled={action.busy} onClick={() => assign(d)}>{d.riderName ? 'Change rider' : 'Assign rider'}</Button>}
                {['READY', 'ASSIGNED'].includes(d.status) && <Button disabled={action.busy} onClick={() => act(d, 'picked-up')}>Picked up</Button>}
                {d.status === 'PICKED_UP' && <Button disabled={action.busy} onClick={() => act(d, 'delivered')}>Delivered</Button>}
              </div>
            </Card>
          ))}
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="New own delivery order">
          <form onSubmit={addOwn} className="grid gap-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Customer"><Input required value={own.name} onChange={(e) => setOwn({ ...own, name: e.target.value })} /></Field>
              <Field label="Phone"><Input required inputMode="tel" value={own.phone} onChange={(e) => setOwn({ ...own, phone: e.target.value })} /></Field>
            </div>
            <Field label="Address"><Input required minLength={5} value={own.address} onChange={(e) => setOwn({ ...own, address: e.target.value })} /></Field>
            <div className="grid grid-cols-[1fr_5rem_auto] items-end gap-2">
              <Field label="Item">
                <Select value={own.itemId} onChange={(e) => setOwn({ ...own, itemId: e.target.value })}>
                  <option value="">Choose…</option>
                  {items.map((i) => <option key={i.id} value={i.id}>{i.name} ({formatPaise(i.pricePaise)})</option>)}
                </Select>
              </Field>
              <Field label="Qty"><Input type="number" min={1} value={own.qty} onChange={(e) => setOwn({ ...own, qty: e.target.value })} /></Field>
              <Button type="button" variant="secondary" disabled={!own.itemId} onClick={() => {
                const it = items.find((i) => i.id === own.itemId)!;
                setLines([...lines, { menuItemId: it.id, name: it.name, quantity: Math.max(1, Number(own.qty) || 1) }]);
              }}>Add</Button>
            </div>
            {lines.length > 0 && <p className="text-sm">{lines.map((l) => `${l.quantity}× ${l.name}`).join(', ')}</p>}
            <Button type="submit" disabled={action.busy || lines.length === 0}>Place delivery order</Button>
          </form>
        </Card>

        <Card title="Enter a Swiggy / Zomato order by hand">
          <form onSubmit={addManual} className="grid gap-3">
            <p className="text-sm text-stone-500">Use when the partner tablet shows an order that did not arrive here.</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Channel">
                <Select value={manual.channel} onChange={(e) => setManual({ ...manual, channel: e.target.value })}><option>SWIGGY</option><option>ZOMATO</option></Select>
              </Field>
              <Field label="Partner order id"><Input required value={manual.externalOrderId} onChange={(e) => setManual({ ...manual, externalOrderId: e.target.value })} /></Field>
            </div>
            <Field label="Items" hint='e.g. "Meals x2 @120, Parotta x3 @15"'><Input required value={manual.lines} onChange={(e) => setManual({ ...manual, lines: e.target.value })} /></Field>
            <Button type="submit" disabled={action.busy}>Add to inbox</Button>
          </form>
        </Card>

        <Card title="Delivery settings">
          {!settings.data ? <Loading /> : (
            <div className="grid gap-3 text-sm">
              <div className="flex items-end gap-2">
                <Field label={`Delivery fee (now ${formatPaise(settings.data.deliveryFeePaise)})`}><Input inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value)} /></Field>
                <Button variant="secondary" disabled={!fee || action.busy} onClick={() => void action.run(async () => { await call('/delivery/settings', { method: 'PUT', body: { deliveryFeePaise: rupees(fee) } }); setFee(''); settings.reload(); })}>Save</Button>
              </div>
              {settings.data.channels.map((c) => (
                <div key={c.channel} className="rounded-md border border-stone-200 p-2">
                  <p className="font-medium capitalize">{c.channel} <Badge tone={c.enabled ? 'green' : 'gray'}>{c.enabled ? 'on' : 'off'}</Badge></p>
                  <p className="break-all font-mono text-xs text-stone-500">POST {c.webhookPath}</p>
                  <Button variant="ghost" disabled={action.busy} onClick={() => void action.run(async () => { setSecret(await call(`/delivery/channels/${c.channel}/secret`, { method: 'POST' })); settings.reload(); })}>
                    {c.secretSet ? 'New webhook secret' : 'Create webhook secret'}
                  </Button>
                </div>
              ))}
              <p className="text-xs text-stone-500">Switch Swiggy / Zomato on under Product Modules. Live order sync needs partner onboarding with each aggregator.</p>
            </div>
          )}
        </Card>
      </div>
    </>
  );
}
