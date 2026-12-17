'use client';

import { Badge, Button, Card, Empty, ErrorBanner, Field, formatDate, formatPaise, Input, Loading, PageHeader, Select, Table, Td, useAction, useLoad } from '@xeva/ui';
import { useState } from 'react';
import { useTenant } from '../tenant';
import { rupees } from '../shared';

interface Coupon {
  id: string; code: string; description: string | null; kind: 'PERCENT' | 'FLAT'; value: number; minOrderPaise: number; maxDiscountPaise: number | null;
  validFrom: string | null; validTo: string | null; usageLimit: number | null; usedCount: number; online: boolean; counter: boolean; isActive: boolean;
}
const blank = { code: '', description: '', kind: 'PERCENT', value: '', minOrder: '', maxDiscount: '', validTo: '', usageLimit: '', where: 'both' };

export const offerText = (c: Pick<Coupon, 'kind' | 'value' | 'minOrderPaise' | 'maxDiscountPaise'>) =>
  [c.kind === 'PERCENT' ? `${c.value}% off` : `${formatPaise(c.value)} off`, c.maxDiscountPaise && `up to ${formatPaise(c.maxDiscountPaise)}`, c.minOrderPaise > 0 && `on ${formatPaise(c.minOrderPaise)}+`].filter(Boolean).join(' ');

/** Coupon codes for counter bills and online takeaway orders. */
export default function OffersScreen() {
  const { call } = useTenant();
  const action = useAction();
  const coupons = useLoad(() => call<Coupon[]>('/offers/coupons'), []);
  const [f, setF] = useState(blank);
  const run = async (fn: () => Promise<unknown>) => {
    await action.run(fn);
    coupons.reload();
  };
  const create = () => run(async () => {
    await call('/offers/coupons', {
      method: 'POST',
      body: {
        code: f.code, description: f.description || undefined, kind: f.kind,
        value: f.kind === 'PERCENT' ? Number(f.value) : rupees(f.value),
        minOrderPaise: f.minOrder ? rupees(f.minOrder) : 0,
        maxDiscountPaise: f.kind === 'PERCENT' && f.maxDiscount ? rupees(f.maxDiscount) : undefined,
        validTo: f.validTo || undefined,
        usageLimit: f.usageLimit ? Number(f.usageLimit) : undefined,
        online: f.where !== 'counter', counter: f.where !== 'online',
      },
    });
    setF(blank);
  });

  return (
    <>
      <PageHeader title="Offers" description="Coupon codes customers can use at the counter or on online takeaway orders." />
      <ErrorBanner error={coupons.error ?? action.error} />
      <Card title="New offer" className="mb-4">
        <form className="grid gap-3 sm:grid-cols-4" onSubmit={(e) => { e.preventDefault(); void create(); }}>
          <Field label="Code"><Input required value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} placeholder="ONAM20" /></Field>
          <Field label="Type"><Select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}><option value="PERCENT">Percent off</option><option value="FLAT">Rupees off</option></Select></Field>
          <Field label={f.kind === 'PERCENT' ? 'Percent' : 'Amount ₹'}><Input required inputMode="decimal" value={f.value} onChange={(e) => setF({ ...f, value: e.target.value })} /></Field>
          {f.kind === 'PERCENT' && <Field label="Up to ₹"><Input inputMode="decimal" value={f.maxDiscount} onChange={(e) => setF({ ...f, maxDiscount: e.target.value })} /></Field>}
          <Field label="Minimum order ₹"><Input inputMode="decimal" value={f.minOrder} onChange={(e) => setF({ ...f, minOrder: e.target.value })} /></Field>
          <Field label="Last day"><Input type="date" value={f.validTo} onChange={(e) => setF({ ...f, validTo: e.target.value })} /></Field>
          <Field label="Uses allowed"><Input inputMode="numeric" value={f.usageLimit} onChange={(e) => setF({ ...f, usageLimit: e.target.value })} placeholder="No limit" /></Field>
          <Field label="Where"><Select value={f.where} onChange={(e) => setF({ ...f, where: e.target.value })}><option value="both">Counter and online</option><option value="counter">Counter only</option><option value="online">Online only</option></Select></Field>
          <Field label="Description"><Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
          <Button type="submit" className="self-end" disabled={action.busy}>Create offer</Button>
        </form>
      </Card>
      <Card title="Offers">
        {!coupons.data ? <Loading /> : coupons.data.length === 0 ? <Empty>No offers yet.</Empty> : (
          <Table head={['Code', 'Offer', 'Where', 'Used', 'Ends', 'Status', '']}>
            {coupons.data.map((c) => (
              <tr key={c.id}>
                <Td className="font-mono font-medium text-stone-900">{c.code}</Td>
                <Td>{offerText(c)}{c.description ? <span className="block text-xs text-stone-500">{c.description}</span> : null}</Td>
                <Td>{c.online && c.counter ? 'Counter, online' : c.online ? 'Online' : 'Counter'}</Td>
                <Td>{c.usedCount}{c.usageLimit ? ` / ${c.usageLimit}` : ''}</Td>
                <Td>{c.validTo ? formatDate(c.validTo) : '–'}</Td>
                <Td><Badge tone={c.isActive ? 'green' : 'gray'}>{c.isActive ? 'active' : 'paused'}</Badge></Td>
                <Td><Button variant="ghost" disabled={action.busy} onClick={() => run(() => call(`/offers/coupons/${c.id}`, { method: 'PATCH', body: { isActive: !c.isActive } }))}>{c.isActive ? 'Pause' : 'Resume'}</Button></Td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
    </>
  );
}
