import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { calls, fakeTenant, setRoutes } from './harness';

vi.mock('../app/(app)/tenant', () => ({ useTenant: () => fakeTenant() }));
import FinanceScreen from '../app/(app)/_screens/finance';

describe('Finance', () => {
  beforeEach(() => setRoutes([
    [/^\/finance\/profit/, { orders: 12, netSalesPaise: 500000, deliveryFeesPaise: 8000, purchasesPaise: 200000, grossProfitPaise: 308000, expensesPaise: 350000, netProfitPaise: -42000, expensesByCategory: [{ category: 'Rent', amountPaise: 350000 }] }],
    [/^\/finance\/expenses\?/, [{ id: 'e1', spentOn: '2026-12-17', category: 'Gas', description: 'Cylinder', amountPaise: 110000, method: 'CASH' }]],
    [/^\/finance\/cash-up$/, (_: string, o?: { method?: string }) => (o?.method === 'POST' ? {} : { date: '2026-12-17', cashSalesPaise: 300000, cashExpensesPaise: 110000, cashSupplierPaymentsPaise: 0, cashPaidOutPaise: 110000, saved: null })],
    [/^\/finance\/expenses$/, {}],
  ]));

  it('shows the profit view with a loss in red', async () => {
    render(<FinanceScreen />);
    expect(await screen.findByText('Rent')).toBeTruthy();
    expect(screen.getByText('-₹420.00').className).toContain('text-red-700');
  });

  it('records an expense and counts the till against what is expected', async () => {
    render(<FinanceScreen />);
    await screen.findByText('Rent');
    fireEvent.click(screen.getByText('Expenses'));
    expect(screen.getByText('Cylinder')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Amount ₹'), { target: { value: '250' } });
    fireEvent.submit(screen.getByText('Add').closest('form')!);
    await waitFor(() => expect(calls.find((c) => c.path === '/finance/expenses' && c.method === 'POST')?.body).toEqual({ category: 'Gas', amountPaise: 25000, method: 'CASH' }));

    fireEvent.click(screen.getByText('Cash-up'));
    fireEvent.change(screen.getByLabelText('Opening float ₹'), { target: { value: '500' } });
    expect(screen.getByText('₹2,400.00')).toBeTruthy(); // 500 + 3000 − 1100
    fireEvent.change(screen.getByLabelText('Cash counted ₹'), { target: { value: '2390' } });
    fireEvent.click(screen.getByText('Close the day'));
    await waitFor(() => expect(calls.find((c) => c.path === '/finance/cash-up' && c.method === 'POST')?.body).toEqual({ openingFloatPaise: 50000, countedPaise: 239000 }));
  });
});
