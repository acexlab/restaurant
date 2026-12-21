'use client';

import { Badge, Button, Card, Empty, ErrorBanner, Field, formatDate, formatPaise, Input, Loading, PageHeader, Select, Table, Td, useAction, useLoad } from '@xeva/ui';
import { useState, type FormEvent } from 'react';
import { useTenant } from '../tenant';
import { rupees } from '../shared';

interface Ingredient { id: string; name: string; unit: string; stockQty: string; reorderLevel: string; costPaise: number; lowStock: boolean }
interface Supplier { id: string; name: string; phone: string | null; gstin: string | null }
interface Due { supplierId: string; name: string; billedPaise: number; paidPaise: number; duePaise: number }
interface PoLine { ingredientId: string; quantity: string; receivedQty: string; unitCostPaise: number }
interface Po { id: string; label: string; status: string; supplierId: string; totalPaise: number; createdAt: string; supplier: { name: string }; lines: PoLine[] }
type Line = { ingredientId: string; quantity: number; unitCostPaise: number };

const TABS = ['Stock', 'Purchase orders', 'Receive goods', 'Suppliers & dues'] as const;

/** Suppliers, purchase orders, goods received (adds stock) and what is owed. */
export default function PurchasingScreen() {
  const { call, branchId, can } = useTenant();
  const action = useAction();
  const [tab, setTab] = useState<(typeof TABS)[number]>('Stock');
  const data = useLoad(async () => {
    const [ingredients, suppliers, dues, pos] = await Promise.all([
      call<Ingredient[]>('/procurement/ingredients'),
      call<Supplier[]>('/procurement/suppliers'),
      call<Due[]>('/procurement/dues'),
      call<Po[]>('/procurement/purchase-orders'),
    ]);
    return { ingredients, suppliers, dues, pos };
  }, [branchId]);
  const [ing, setIng] = useState({ name: '', unit: 'kg', reorderLevel: '' });
  const [sup, setSup] = useState({ name: '', phone: '', gstin: '' });
  const [draft, setDraft] = useState({ supplierId: '', purchaseOrderId: '', invoiceRef: '', tax: '', ingredientId: '', qty: '', cost: '' });
  const [lines, setLines] = useState<Line[]>([]);
  const [pay, setPay] = useState<Record<string, string>>({});
  // Paying a supplier needs finance access (the API checks finance.manage); storekeepers only see dues.
  const canPay = can('finance');

  const run = async (fn: () => Promise<unknown>) => {
    await action.run(fn);
    data.reload();
  };
  const d = data.data;
  const name = (id: string) => d?.ingredients.find((i) => i.id === id)?.name ?? '?';
  const addLine = () => {
    if (!draft.ingredientId || !Number(draft.qty)) return;
    setLines([...lines, { ingredientId: draft.ingredientId, quantity: Number(draft.qty), unitCostPaise: rupees(draft.cost || '0') }]);
    setDraft({ ...draft, ingredientId: '', qty: '', cost: '' });
  };
  const usePo = (po: Po) => {
    setTab('Receive goods');
    setDraft({ ...draft, supplierId: po.supplierId, purchaseOrderId: po.id });
    setLines(po.lines.map((l) => ({ ingredientId: l.ingredientId, quantity: Math.max(0, Number(l.quantity) - Number(l.receivedQty)), unitCostPaise: l.unitCostPaise })).filter((l) => l.quantity > 0));
  };
  const submit = (kind: 'po' | 'grn') => (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      if (kind === 'po') await call('/procurement/purchase-orders', { method: 'POST', body: { supplierId: draft.supplierId, lines } });
      else await call('/procurement/goods-receipts', { method: 'POST', body: { supplierId: draft.supplierId, purchaseOrderId: draft.purchaseOrderId || undefined, invoiceRef: draft.invoiceRef || undefined, taxPaise: rupees(draft.tax || '0'), lines } });
      setLines([]);
      setDraft({ supplierId: '', purchaseOrderId: '', invoiceRef: '', tax: '', ingredientId: '', qty: '', cost: '' });
    });
  };

  const lineEditor = d && (
    <>
      <div className="grid grid-cols-2 items-end gap-2 sm:grid-cols-[1fr_6rem_7rem_auto]">
        <Field label="Ingredient" className="col-span-2 sm:col-span-1">
          <Select value={draft.ingredientId} onChange={(e) => setDraft({ ...draft, ingredientId: e.target.value })}>
            <option value="">Choose…</option>
            {d.ingredients.map((i) => <option key={i.id} value={i.id}>{i.name} ({i.unit})</option>)}
          </Select>
        </Field>
        <Field label="Qty"><Input inputMode="decimal" value={draft.qty} onChange={(e) => setDraft({ ...draft, qty: e.target.value })} /></Field>
        <Field label="Cost / unit ₹"><Input inputMode="decimal" value={draft.cost} onChange={(e) => setDraft({ ...draft, cost: e.target.value })} /></Field>
        <Button type="button" variant="secondary" className="col-span-2 sm:col-span-1" onClick={addLine}>Add</Button>
      </div>
      <ul className="text-sm">
        {lines.map((l, i) => (
          <li key={i} className="flex justify-between py-1">
            <span>{l.quantity} × {name(l.ingredientId)} @ {formatPaise(l.unitCostPaise)}</span>
            <Button type="button" variant="ghost" onClick={() => setLines(lines.filter((_, j) => j !== i))}>Remove</Button>
          </li>
        ))}
      </ul>
    </>
  );
  const supplierPick = d && (
    <Field label="Supplier">
      <Select required value={draft.supplierId} onChange={(e) => setDraft({ ...draft, supplierId: e.target.value })}>
        <option value="">Choose…</option>
        {d.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
      </Select>
    </Field>
  );

  return (
    <>
      <PageHeader title="Purchasing" description="Suppliers, purchase orders, goods received and supplier dues." />
      <ErrorBanner error={data.error ?? action.error} />
      <div className="mb-4 flex flex-wrap gap-1">
        {TABS.map((t) => <Button key={t} variant={t === tab ? 'primary' : 'secondary'} onClick={() => setTab(t)}>{t}</Button>)}
      </div>
      {!d ? <Loading /> : tab === 'Stock' ? (
        <>
          <Card title="Add an ingredient" className="mb-4">
            <form className="grid gap-3 sm:grid-cols-[1fr_6rem_8rem_auto] sm:items-end" onSubmit={(e) => { e.preventDefault(); void run(async () => { await call('/procurement/ingredients', { method: 'POST', body: { name: ing.name, unit: ing.unit, reorderLevel: Number(ing.reorderLevel) || 0 } }); setIng({ name: '', unit: 'kg', reorderLevel: '' }); }); }}>
              <Field label="Name"><Input required value={ing.name} onChange={(e) => setIng({ ...ing, name: e.target.value })} /></Field>
              <Field label="Unit"><Input required value={ing.unit} onChange={(e) => setIng({ ...ing, unit: e.target.value })} /></Field>
              <Field label="Reorder at"><Input inputMode="decimal" value={ing.reorderLevel} onChange={(e) => setIng({ ...ing, reorderLevel: e.target.value })} /></Field>
              <Button type="submit" disabled={action.busy}>Add</Button>
            </form>
          </Card>
          <Card title="Stock">
            {d.ingredients.length === 0 ? <Empty>No ingredients yet.</Empty> : (
              <Table head={['Ingredient', 'In stock', 'Reorder at', 'Last cost', '']}>
                {d.ingredients.map((i) => (
                  <tr key={i.id}>
                    <Td className="font-medium text-stone-900">{i.name}</Td>
                    <Td>{Number(i.stockQty)} {i.unit}</Td>
                    <Td>{Number(i.reorderLevel)} {i.unit}</Td>
                    <Td>{formatPaise(i.costPaise)}</Td>
                    <Td>{i.lowStock && <Badge tone="amber">low</Badge>}</Td>
                  </tr>
                ))}
              </Table>
            )}
          </Card>
        </>
      ) : tab === 'Purchase orders' ? (
        <>
          <Card title="New purchase order" className="mb-4">
            <form className="grid gap-3" onSubmit={submit('po')}>{supplierPick}{lineEditor}<Button type="submit" disabled={action.busy || !lines.length}>Create order</Button></form>
          </Card>
          <Card title="Purchase orders">
            {d.pos.length === 0 ? <Empty>No purchase orders yet.</Empty> : (
              <Table head={['Order', 'Supplier', 'Value', 'Status', 'Date', '']}>
                {d.pos.map((po) => (
                  <tr key={po.id}>
                    <Td className="font-mono text-xs">{po.label}</Td>
                    <Td>{po.supplier.name}</Td>
                    <Td>{formatPaise(po.totalPaise)}</Td>
                    <Td><Badge>{po.status}</Badge></Td>
                    <Td>{formatDate(po.createdAt)}</Td>
                    <Td>
                      {po.status === 'DRAFT' && <Button variant="ghost" disabled={action.busy} onClick={() => run(() => call(`/procurement/purchase-orders/${po.id}/send`, { method: 'POST' }))}>Mark sent</Button>}
                      {['ORDERED', 'PARTIAL'].includes(po.status) && <Button variant="ghost" onClick={() => usePo(po)}>Receive</Button>}
                    </Td>
                  </tr>
                ))}
              </Table>
            )}
          </Card>
        </>
      ) : tab === 'Receive goods' ? (
        <Card title="Goods received">
          <form className="grid gap-3" onSubmit={submit('grn')}>
            {draft.purchaseOrderId && <p className="text-sm">Against {d.pos.find((p) => p.id === draft.purchaseOrderId)?.label}</p>}
            {supplierPick}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Supplier bill no."><Input value={draft.invoiceRef} onChange={(e) => setDraft({ ...draft, invoiceRef: e.target.value })} /></Field>
              <Field label="GST on the bill ₹"><Input inputMode="decimal" value={draft.tax} onChange={(e) => setDraft({ ...draft, tax: e.target.value })} /></Field>
            </div>
            {lineEditor}
            <Button type="submit" disabled={action.busy || !lines.length}>Receive and add to stock</Button>
          </form>
        </Card>
      ) : (
        <>
          <Card title="Add a supplier" className="mb-4">
            <form className="grid gap-3 sm:grid-cols-[1fr_10rem_12rem_auto] sm:items-end" onSubmit={(e) => { e.preventDefault(); void run(async () => { await call('/procurement/suppliers', { method: 'POST', body: { name: sup.name, phone: sup.phone || undefined, gstin: sup.gstin || undefined } }); setSup({ name: '', phone: '', gstin: '' }); }); }}>
              <Field label="Name"><Input required value={sup.name} onChange={(e) => setSup({ ...sup, name: e.target.value })} /></Field>
              <Field label="Phone"><Input value={sup.phone} onChange={(e) => setSup({ ...sup, phone: e.target.value })} /></Field>
              <Field label="GSTIN"><Input value={sup.gstin} onChange={(e) => setSup({ ...sup, gstin: e.target.value.toUpperCase() })} /></Field>
              <Button type="submit" disabled={action.busy}>Add</Button>
            </form>
          </Card>
          <Card title="Supplier dues">
            {d.dues.length === 0 ? <Empty>No suppliers yet.</Empty> : (
              <Table head={canPay ? ['Supplier', 'Billed', 'Paid', 'Due', 'Pay'] : ['Supplier', 'Billed', 'Paid', 'Due']}>
                {d.dues.map((s) => (
                  <tr key={s.supplierId}>
                    <Td className="font-medium text-stone-900">{s.name}</Td>
                    <Td>{formatPaise(s.billedPaise)}</Td>
                    <Td>{formatPaise(s.paidPaise)}</Td>
                    <Td className={s.duePaise > 0 ? 'font-semibold text-amber-800' : ''}>{formatPaise(s.duePaise)}</Td>
                    {canPay && <Td>
                      {s.duePaise > 0 && (
                        <span className="flex gap-2">
                          <Input aria-label={`Pay ${s.name}`} className="w-24" inputMode="decimal" value={pay[s.supplierId] ?? ''} onChange={(e) => setPay({ ...pay, [s.supplierId]: e.target.value })} />
                          <Button variant="secondary" disabled={action.busy || !pay[s.supplierId]} onClick={() => run(async () => { await call(`/procurement/suppliers/${s.supplierId}/payments`, { method: 'POST', body: { amountPaise: rupees(pay[s.supplierId]), method: 'UPI' } }); setPay({ ...pay, [s.supplierId]: '' }); })}>Record UPI</Button>
                        </span>
                      )}
                    </Td>}
                  </tr>
                ))}
              </Table>
            )}
          </Card>
        </>
      )}
    </>
  );
}
