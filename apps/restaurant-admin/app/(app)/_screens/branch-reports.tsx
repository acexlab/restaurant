'use client';

import { Card, ErrorBanner, Field, formatPaise, Input, Loading, PageHeader, Table, Td, useLoad } from '@xeva/ui';
import { useState } from 'react';
import { useTenant } from '../tenant';

interface Row { branchId: string | null; code: string; name: string; orders: number; grossSalesPaise: number; discountsPaise: number; netSalesPaise: number; taxPaise: number; totalPaise: number }
interface Report { from: string; to: string; branches: Row[]; combined: Omit<Row, 'branchId' | 'code' | 'name'> }

const today = () => new Date().toISOString().slice(0, 10);

/** Paid sales per branch, with the group total underneath. */
export default function BranchReportsScreen() {
  const { call } = useTenant();
  const [range, setRange] = useState({ from: today(), to: today() });
  const r = useLoad(() => call<Report>(`/multi-branch/reports/sales?from=${range.from}&to=${range.to}`), [range.from, range.to]);

  return (
    <>
      <PageHeader title="Branch reports" description="Paid sales by branch and for the whole group." />
      <ErrorBanner error={r.error} />
      <Card className="mb-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="From"><Input type="date" value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} /></Field>
          <Field label="To"><Input type="date" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} /></Field>
        </div>
      </Card>
      {!r.data ? <Loading /> : (
        <Card title="Sales">
          <Table head={['Branch', 'Orders', 'Gross', 'Discounts', 'Net sales', 'GST', 'Collected']}>
            {[...r.data.branches, { ...r.data.combined, branchId: 'all', code: '', name: 'All branches' }].map((b) => (
              <tr key={b.branchId ?? 'none'} className={b.branchId === 'all' ? 'font-semibold' : ''}>
                <Td className="text-stone-900">{b.name}</Td>
                <Td>{b.orders}</Td>
                <Td>{formatPaise(b.grossSalesPaise)}</Td>
                <Td>{formatPaise(b.discountsPaise)}</Td>
                <Td>{formatPaise(b.netSalesPaise)}</Td>
                <Td>{formatPaise(b.taxPaise)}</Td>
                <Td>{formatPaise(b.totalPaise)}</Td>
              </tr>
            ))}
          </Table>
        </Card>
      )}
    </>
  );
}
