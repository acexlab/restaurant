import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { calls, fakeTenant, setRoutes } from './harness';

vi.mock('../app/(app)/tenant', () => ({ useTenant: () => fakeTenant() }));
import OffersScreen from '../app/(app)/_screens/offers';

describe('Offers', () => {
  beforeEach(() => setRoutes([
    [/^\/offers\/coupons$/, (_: string, o?: { method?: string }) => (o?.method === 'POST' ? {} : [
      { id: 'c1', code: 'ONAM20', description: 'Festival', kind: 'PERCENT', value: 20, minOrderPaise: 20000, maxDiscountPaise: 5000, validFrom: null, validTo: '2026-12-31', usageLimit: 100, usedCount: 7, online: true, counter: true, isActive: true },
    ])],
    [/^\/offers\/coupons\/c1$/, {}],
  ]));

  it('lists offers in plain words and pauses one', async () => {
    render(<OffersScreen />);
    expect(await screen.findByText('20% off up to ₹50.00 on ₹200.00+')).toBeTruthy();
    expect(screen.getByText('7 / 100')).toBeTruthy();
    fireEvent.click(screen.getByText('Pause'));
    await waitFor(() => expect(calls.find((c) => c.path === '/offers/coupons/c1')?.body).toEqual({ isActive: false }));
  });

  it('creates a counter-only flat offer', async () => {
    render(<OffersScreen />);
    await screen.findByText('ONAM20');
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'flat50' } });
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'FLAT' } });
    fireEvent.change(screen.getByLabelText('Amount ₹'), { target: { value: '50' } });
    fireEvent.change(screen.getByLabelText('Where'), { target: { value: 'counter' } });
    fireEvent.click(screen.getByText('Create offer'));
    await waitFor(() => expect(calls.find((c) => c.path === '/offers/coupons' && c.method === 'POST')?.body).toEqual({
      code: 'FLAT50', kind: 'FLAT', value: 5000, minOrderPaise: 0, online: false, counter: true,
    }));
  });
});
