import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { calls, fakeTenant, setRoutes } from './harness';

vi.mock('../app/(app)/tenant', () => ({ useTenant: () => fakeTenant() }));

import BranchMenuScreen from '../app/(app)/_screens/branch-menu';
import BranchReportsScreen from '../app/(app)/_screens/branch-reports';

const menu = [{ id: 'c1', name: 'Mains', nameMl: null, isActive: true, items: [
  { id: 'i1', categoryId: 'c1', name: 'Meals', nameMl: null, description: null, pricePaise: 10000, taxRateBps: 500, isVeg: true, isAvailable: true, variants: [], addons: [] },
] }];

describe('Branch screens', () => {
  beforeEach(() => setRoutes([
    [/^\/menu$/, menu],
    [/overrides$/, [{ menuItemId: 'i1', pricePaise: 12000, isAvailable: false, variantPrices: {} }]],
    [/overrides\/i1$/, {}],
    [/reports\/sales/, { from: '2026-12-17', to: '2026-12-17', combined: { orders: 3, grossSalesPaise: 54000, discountsPaise: 0, netSalesPaise: 54000, taxPaise: 2700, totalPaise: 56700 },
      branches: [{ branchId: 'b1', code: 'KOC', name: 'Kochi', orders: 1, grossSalesPaise: 20000, discountsPaise: 0, netSalesPaise: 20000, taxPaise: 1000, totalPaise: 21000 }] }],
  ]));

  it('shows central and branch prices, and sets a branch price', async () => {
    render(<BranchMenuScreen />);
    expect(await screen.findByText('Meals')).toBeTruthy();
    expect(screen.getByText('not sold')).toBeTruthy();
    expect(screen.getByPlaceholderText('120')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Branch price for Meals'), { target: { value: '115' } });
    fireEvent.click(screen.getByText('Set'));
    await waitFor(() => expect(calls.find((c) => c.method === 'PUT')).toMatchObject({ path: '/multi-branch/branches/b1/overrides/i1', body: { pricePaise: 11500 } }));
  });

  it('lists each branch and the group total', async () => {
    render(<BranchReportsScreen />);
    expect(await screen.findByText('All branches')).toBeTruthy();
    expect(screen.getByText('Kochi')).toBeTruthy();
    expect(screen.getAllByText('₹567.00').length).toBe(1);
  });
});
