'use client';

import { Badge, Button, Card, Empty, ErrorBanner, Field, formatPaise, Input, Loading, PageHeader, Select, Table, Td, useAction, useLoad } from '@xeva/ui';
import { useState } from 'react';
import { useTenant } from '../tenant';
import { type MenuCategory, rupees } from '../shared';

interface Override { menuItemId: string; pricePaise: number | null; isAvailable: boolean | null; variantPrices: Record<string, number> }

/** One central menu; each branch can set its own price or mark an item unavailable. */
export default function BranchMenuScreen() {
  const { call, branches, branchId } = useTenant();
  const action = useAction();
  const [branch, setBranch] = useState(branchId ?? branches[0]?.id ?? '');
  const [prices, setPrices] = useState<Record<string, string>>({});
  const data = useLoad(async () => {
    if (!branch) return null;
    const [menu, overrides] = await Promise.all([
      call<MenuCategory[]>('/menu'),
      call<Override[]>(`/multi-branch/branches/${branch}/overrides`),
    ]);
    return { items: menu.flatMap((c) => c.items.map((i) => ({ ...i, ...(i.base ?? {}), category: c.name }))), overrides };
  }, [branch]);

  const run = async (fn: () => Promise<unknown>) => {
    await action.run(fn);
    data.reload();
  };
  const set = (itemId: string, body: object) => run(() => call(`/multi-branch/branches/${branch}/overrides/${itemId}`, { method: 'PUT', body }));
  const clear = (itemId: string) => run(() => call(`/multi-branch/branches/${branch}/overrides/${itemId}`, { method: 'DELETE' }));

  return (
    <>
      <PageHeader title="Branch menu & prices" description="Items come from the central menu. Set a branch's own price, or take an item off at one branch." />
      <ErrorBanner error={data.error ?? action.error} />
      <Card className="mb-4">
        <Field label="Branch">
          <Select aria-label="Branch to edit" value={branch} onChange={(e) => setBranch(e.target.value)}>
            {branches.map((b) => <option key={b.id} value={b.id}>{b.name} ({b.code})</option>)}
          </Select>
        </Field>
      </Card>
      {!branch ? <Card><Empty>Add a second branch first.</Empty></Card> : !data.data ? <Loading /> : (
        <Card title="Items">
          <Table head={['Item', 'Central price', 'Branch price', 'At this branch', '']}>
            {data.data.items.map((i) => {
              const o = data.data!.overrides.find((x) => x.menuItemId === i.id);
              const off = o?.isAvailable === false;
              return (
                <tr key={i.id}>
                  <Td className="font-medium text-stone-900">{i.name} <span className="text-xs text-stone-500">{i.category}</span></Td>
                  <Td>{formatPaise(i.pricePaise)}</Td>
                  <Td>
                    <span className="flex items-center gap-2">
                      <Input aria-label={`Branch price for ${i.name}`} className="w-24" inputMode="decimal"
                        placeholder={o?.pricePaise != null ? String(o.pricePaise / 100) : '—'}
                        value={prices[i.id] ?? ''} onChange={(e) => setPrices({ ...prices, [i.id]: e.target.value })} />
                      <Button variant="secondary" disabled={action.busy || !prices[i.id]} onClick={() => set(i.id, { pricePaise: rupees(prices[i.id]) })}>Set</Button>
                    </span>
                  </Td>
                  <Td>
                    <Button variant="ghost" disabled={action.busy} onClick={() => set(i.id, { isAvailable: off ? null : false })}>
                      <Badge tone={off ? 'red' : 'green'}>{off ? 'Not sold' : 'Sold'}</Badge>
                    </Button>
                  </Td>
                  <Td>{o && <Button variant="ghost" disabled={action.busy} onClick={() => clear(i.id)}>Use central</Button>}</Td>
                </tr>
              );
            })}
          </Table>
        </Card>
      )}
    </>
  );
}
