'use client';

import { Button, Card, Empty, ErrorBanner, Field, formatDate, formatPaise, Input, Loading, PageHeader, Select, Table, Td, useAction, useLoad } from '@xeva/ui';
import { useState } from 'react';
import { useTenant } from '../tenant';
import { rupees } from '../shared';

interface Expense { id: string; spentOn: string; category: string; description: string | null; amountPaise: number; method: string }
interface CashUp { date: string; openingFloatPaise: number; expectedPaise: number; countedPaise: number; variancePaise: number }
interface Till { date: string; cashSalesPaise: number; cashExpensesPaise: number; cashSupplierPaymentsPaise: number; cashPaidOutPaise: number; saved: CashUp | null }
interface Profit { orders: number; netSalesPaise: number; deliveryFeesPaise: number; purchasesPaise: number; grossProfitPaise: number; expensesPaise: number; netProfitPaise: number; expensesByCategory: { category: string; amountPaise: number }[] }

const TABS = ['Profit', 'Expenses', 'Cash-up', 'GST export'] as const;
const CATEGORIES = ['Rent', 'Salaries', 'Electricity', 'Gas', 'Water', 'Repairs', 'Marketing', 'Packaging', 'Other'];
const iso = (d: Date) => d.toISOString().slice(0, 10);
const monthStart = () => iso(new Date(new Date().getFullYear(), new Date().getMonth(), 1, 12));

/** Expenses, the daily cash count, profit for a period and the GST summary CSV. */
export default function FinanceScreen() {
  const { call, branchId } = useTenant();
  const action = useAction();
  const [tab, setTab] = useState<(typeof TABS)[number]>('Profit');
  const [range, setRange] = useState({ from: monthStart(), to: iso(new Date()) });
  const qs = `from=${range.from}&to=${range.to}`;
  const data = useLoad(async () => {
    const [profit, expenses, till] = await Promise.all([
      call<Profit>(`/finance/profit?${qs}`),
      call<Expense[]>(`/finance/expenses?${qs}`),
      call<Till>('/finance/cash-up'),
    ]);
    return { profit, expenses, till };
  }, [branchId, qs]);
  const [exp, setExp] = useState({ category: 'Gas', description: '', amount: '', method: 'CASH' });
  const [count, setCount] = useState({ float: '', counted: '' });
  const run = async (fn: () => Promise<unknown>) => {
    await action.run(fn);
    data.reload();
  };
  const download = () => run(async () => {
    const csv = await call<string>(`/finance/gst-summary.csv?${qs}`);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = `gst-summary-${range.from}-to-${range.to}.csv`;
    a.click();
  });
  const d = data.data;
  const expected = d ? rupees(count.float || '0') + d.till.cashSalesPaise - d.till.cashPaidOutPaise : 0;

  return (
    <>
      <PageHeader title="Finance" description="Expenses, daily cash-up, profit and the GST summary." />
      <ErrorBanner error={data.error ?? action.error} />
      <div className="mb-4 flex flex-wrap items-end gap-2">
        {TABS.map((t) => <Button key={t} variant={t === tab ? 'primary' : 'secondary'} onClick={() => setTab(t)}>{t}</Button>)}
        <span className="ml-auto flex gap-2">
          <Field label="From"><Input type="date" value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} /></Field>
          <Field label="To"><Input type="date" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} /></Field>
        </span>
      </div>
      {!d ? <Loading /> : tab === 'Profit' ? (
        <Card title="Profit for the period">
          <Table head={['', 'Amount']}>
            <tr><Td>Sales ({d.profit.orders} paid bills, after discounts, before GST)</Td><Td>{formatPaise(d.profit.netSalesPaise)}</Td></tr>
            <tr><Td>Delivery charges</Td><Td>{formatPaise(d.profit.deliveryFeesPaise)}</Td></tr>
            <tr><Td>Goods purchased (before GST)</Td><Td>− {formatPaise(d.profit.purchasesPaise)}</Td></tr>
            <tr><Td className="font-medium text-stone-900">Gross profit</Td><Td className="font-medium text-stone-900">{formatPaise(d.profit.grossProfitPaise)}</Td></tr>
            {d.profit.expensesByCategory.map((e) => <tr key={e.category}><Td>{e.category}</Td><Td>− {formatPaise(e.amountPaise)}</Td></tr>)}
            <tr><Td className="font-semibold text-stone-900">Net profit</Td><Td className={d.profit.netProfitPaise < 0 ? 'font-semibold text-red-700' : 'font-semibold text-emerald-800'}>{formatPaise(d.profit.netProfitPaise)}</Td></tr>
          </Table>
        </Card>
      ) : tab === 'Expenses' ? (
        <>
          <Card title="Record an expense (today)" className="mb-4">
            <form className="grid gap-3 sm:grid-cols-[9rem_1fr_8rem_8rem_auto] sm:items-end" onSubmit={(e) => { e.preventDefault(); void run(async () => { await call('/finance/expenses', { method: 'POST', body: { category: exp.category, description: exp.description || undefined, amountPaise: rupees(exp.amount), method: exp.method } }); setExp({ ...exp, description: '', amount: '' }); }); }}>
              <Field label="Category"><Select value={exp.category} onChange={(e) => setExp({ ...exp, category: e.target.value })}>{CATEGORIES.map((c) => <option key={c}>{c}</option>)}</Select></Field>
              <Field label="Note"><Input value={exp.description} onChange={(e) => setExp({ ...exp, description: e.target.value })} /></Field>
              <Field label="Amount ₹"><Input required inputMode="decimal" value={exp.amount} onChange={(e) => setExp({ ...exp, amount: e.target.value })} /></Field>
              <Field label="Paid by"><Select value={exp.method} onChange={(e) => setExp({ ...exp, method: e.target.value })}>{['CASH', 'UPI', 'CARD'].map((m) => <option key={m}>{m}</option>)}</Select></Field>
              <Button type="submit" disabled={action.busy}>Add</Button>
            </form>
          </Card>
          <Card title="Expenses">
            {d.expenses.length === 0 ? <Empty>No expenses in this period.</Empty> : (
              <Table head={['Date', 'Category', 'Note', 'Paid by', 'Amount', '']}>
                {d.expenses.map((e) => (
                  <tr key={e.id}>
                    <Td>{formatDate(e.spentOn)}</Td>
                    <Td>{e.category}</Td>
                    <Td>{e.description ?? ''}</Td>
                    <Td>{e.method}</Td>
                    <Td>{formatPaise(e.amountPaise)}</Td>
                    <Td><Button variant="ghost" disabled={action.busy} onClick={() => confirm('Void this expense?') && run(() => call(`/finance/expenses/${e.id}`, { method: 'DELETE' }))}>Void</Button></Td>
                  </tr>
                ))}
              </Table>
            )}
          </Card>
        </>
      ) : tab === 'Cash-up' ? (
        <Card title={`Cash count for ${formatDate(d.till.date)}`}>
          <Table head={['', 'Amount']}>
            <tr><Td>Cash taken on bills</Td><Td>{formatPaise(d.till.cashSalesPaise)}</Td></tr>
            <tr><Td>Cash expenses</Td><Td>− {formatPaise(d.till.cashExpensesPaise)}</Td></tr>
            {d.till.cashSupplierPaymentsPaise > 0 && <tr><Td>Cash paid to suppliers</Td><Td>− {formatPaise(d.till.cashSupplierPaymentsPaise)}</Td></tr>}
          </Table>
          {d.till.saved ? (
            <p className="mt-3 text-sm">
              Counted {formatPaise(d.till.saved.countedPaise)} against {formatPaise(d.till.saved.expectedPaise)} expected:{' '}
              <span className={d.till.saved.variancePaise < 0 ? 'font-semibold text-red-700' : 'font-semibold text-emerald-800'}>{d.till.saved.variancePaise < 0 ? 'short' : 'over'} {formatPaise(Math.abs(d.till.saved.variancePaise))}</span>
            </p>
          ) : (
            <form className="mt-3 grid gap-3 sm:grid-cols-[10rem_10rem_1fr_auto] sm:items-end" onSubmit={(e) => { e.preventDefault(); void run(() => call('/finance/cash-up', { method: 'POST', body: { openingFloatPaise: rupees(count.float || '0'), countedPaise: rupees(count.counted) } })); }}>
              <Field label="Opening float ₹"><Input inputMode="decimal" value={count.float} onChange={(e) => setCount({ ...count, float: e.target.value })} /></Field>
              <Field label="Cash counted ₹"><Input required inputMode="decimal" value={count.counted} onChange={(e) => setCount({ ...count, counted: e.target.value })} /></Field>
              <p className="text-sm text-stone-600">Expected in the till: <strong>{formatPaise(expected)}</strong></p>
              <Button type="submit" disabled={action.busy}>Close the day</Button>
            </form>
          )}
        </Card>
      ) : (
        <Card title="GST summary">
          <p className="mb-3 text-sm text-stone-600">Sales by day and GST rate (taxable value, CGST, SGST) for the period above, ready for your accountant&apos;s GSTR-1 and 3B. Swiggy and Zomato orders are listed separately: the platform pays their GST under section 9(5).</p>
          <Button disabled={action.busy} onClick={download}>Download CSV</Button>
        </Card>
      )}
    </>
  );
}
