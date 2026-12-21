import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { calls, fakeTenant, setRoutes } from './harness';

vi.mock('../app/(app)/tenant', () => ({ useTenant: () => fakeTenant() }));
import DeliveryScreen from '../app/(app)/_screens/delivery';

const order = (id: string, label: string) => ({ id, label, type: 'DELIVERY', source: 'SWIGGY', status: 'PLACED', paymentStatus: 'UNPAID', tableCode: null, customerName: null, notes: null,
  subtotalPaise: 24000, discountPaise: 0, taxPaise: 0, deliveryFeePaise: 3000, totalPaise: 27000, invoiceNumber: null, createdAt: new Date().toISOString(),
  items: [{ id: `${id}-i`, name: 'Meals', variantName: null, addons: [], quantity: 2, unitPricePaise: 12000, lineTotalPaise: 24000, notes: null }] });
const delivery = (channel: string, status: string, orderId: string) => ({ id: `d-${orderId}`, orderId, channel, externalOrderId: channel === 'OWN' ? null : 'S-100', status,
  customerName: 'Anu', customerPhone: '9876543210', address: 'MG Road', riderName: null, riderPhone: null, partnerSync: [], createdAt: new Date().toISOString(), order: order(orderId, `#${orderId}`) });

describe('Delivery inbox', () => {
  beforeEach(() => setRoutes([
    [/^\/delivery\/inbox/, [delivery('SWIGGY', 'PENDING', 'o1'), delivery('OWN', 'ACCEPTED', 'o2')]],
    [/^\/delivery\/settings$/, { deliveryFeePaise: 4000, channels: [{ channel: 'swiggy', enabled: true, secretSet: false, webhookPath: '/api/v1/public/aggregators/swiggy/demo/orders' }] }],
    [/^\/menu$/, []],
    [/^\/delivery\/o1\/accept$/, {}],
    [/^\/delivery\/aggregator-orders$/, {}],
    [/^\/staff\/members/, []],
    [/^\/delivery\/o2\/assign$/, {}],
  ]));

  it('shows Swiggy and own orders side by side with the right actions', async () => {
    render(<DeliveryScreen />);
    expect(await screen.findByText('#o1')).toBeTruthy();
    expect(screen.getByText('#o2')).toBeTruthy();
    expect(screen.getAllByText('swiggy').length).toBeGreaterThan(0);
    expect(screen.getByText('Assign rider')).toBeTruthy();
    fireEvent.click(screen.getByText('Accept'));
    await waitFor(() => expect(calls.some((c) => c.path === '/delivery/o1/accept' && c.method === 'POST')).toBe(true));
  });

  it('parses a hand-entered partner order', async () => {
    render(<DeliveryScreen />);
    await screen.findByText('#o1');
    fireEvent.change(screen.getByLabelText('Partner order id'), { target: { value: 'Z-9' } });
    fireEvent.change(screen.getByLabelText(/^Items/), { target: { value: 'Meals x2 @120, Tea x1 @15.5' } });
    fireEvent.submit(screen.getByText('Add to inbox').closest('form')!);
    await waitFor(() => expect(calls.find((c) => c.path === '/delivery/aggregator-orders')?.body).toEqual({
      channel: 'SWIGGY', externalOrderId: 'Z-9', lines: [{ name: 'Meals', quantity: 2, unitPricePaise: 24000 / 2 }, { name: 'Tea', quantity: 1, unitPricePaise: 1550 }],
    }));
  });

  it('assigns a rider from the staff records', async () => {
    setRoutes([[/^\/staff\/members/, [{ id: 'm2', fullName: 'Ravi K' }]], [/^\/delivery\/inbox/, [delivery('OWN', 'READY', 'o2')]], [/^\/delivery\/settings$/, { deliveryFeePaise: 4000, channels: [] }], [/^\/menu$/, []], [/^\/delivery\/o2\/assign$/, {}]]);
    render(<DeliveryScreen />);
    fireEvent.change(await screen.findByLabelText('Rider'), { target: { value: 'm2' } });
    await waitFor(() => expect(calls.find((c) => c.path === '/delivery/o2/assign')?.body).toEqual({ riderStaffId: 'm2' }));
  });
});
