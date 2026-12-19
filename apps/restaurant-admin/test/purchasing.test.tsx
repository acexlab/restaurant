import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { calls, fakeTenant, setRoutes } from './harness';

let canFinance = true;
vi.mock('../app/(app)/tenant', () => ({ useTenant: () => ({ ...fakeTenant(), can: (k: string) => k !== 'finance' || canFinance }) }));
import PurchasingScreen from '../app/(app)/_screens/purchasing';

describe('Purchasing', () => {
  beforeEach(() => setRoutes([
    [/ingredients$/, [{ id: 'g1', name: 'Basmati rice', unit: 'kg', stockQty: '4.500', reorderLevel: '10.000', costPaise: 9000, lowStock: true }]],
    [/suppliers$/, [{ id: 's1', name: 'Ernakulam Traders', phone: null, gstin: null }]],
    [/dues$/, [{ supplierId: 's1', name: 'Ernakulam Traders', billedPaise: 236250, paidPaise: 0, duePaise: 236250 }]],
    [/purchase-orders$/, [{ id: 'p1', label: 'PO-00001', status: 'ORDERED', supplierId: 's1', totalPaise: 225000, createdAt: '2026-12-17T10:00:00Z', supplier: { name: 'Ernakulam Traders' }, lines: [{ ingredientId: 'g1', quantity: '25.000', receivedQty: '10.000', unitCostPaise: 9000 }] }]],
    [/goods-receipts$/, {}],
  ]));

  it('shows stock with a low-stock flag', async () => {
    render(<PurchasingScreen />);
    expect(await screen.findByText('Basmati rice')).toBeTruthy();
    expect(screen.getByText('4.5 kg')).toBeTruthy();
    expect(screen.getByText('low')).toBeTruthy();
  });

  it('receives the rest of a purchase order', async () => {
    render(<PurchasingScreen />);
    await screen.findByText('Basmati rice');
    fireEvent.click(screen.getByText('Purchase orders'));
    fireEvent.click(await screen.findByText('Receive'));
    expect(await screen.findByText(/15 × Basmati rice/)).toBeTruthy();
    fireEvent.click(screen.getByText('Receive and add to stock'));
    await waitFor(() => expect(calls.find((c) => c.path === '/procurement/goods-receipts')?.body).toMatchObject({
      supplierId: 's1', purchaseOrderId: 'p1', lines: [{ ingredientId: 'g1', quantity: 15, unitCostPaise: 9000 }],
    }));
  });

  it('shows supplier dues', async () => {
    render(<PurchasingScreen />);
    await screen.findByText('Basmati rice');
    fireEvent.click(screen.getByText('Suppliers & dues'));
    expect(screen.getAllByText('₹2,362.50').length).toBe(2);
    expect(screen.getByText('Record UPI')).toBeTruthy();
  });

  it('shows dues without the pay controls to staff without finance access', async () => {
    canFinance = false;
    try {
      render(<PurchasingScreen />);
      await screen.findByText('Basmati rice');
      fireEvent.click(screen.getByText('Suppliers & dues'));
      expect(screen.getAllByText('₹2,362.50').length).toBe(2);
      expect(screen.queryByText('Record UPI')).toBeNull();
    } finally {
      canFinance = true;
    }
  });
});
