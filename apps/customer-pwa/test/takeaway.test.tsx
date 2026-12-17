import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
import { MenuView } from '../app/[slug]/menu-view';

type Reply = { status?: number; body: unknown };
let routes: [RegExp, (body: unknown) => Reply][] = [];
const sent: { url: string; body: unknown }[] = [];
const menu = [{ id: 'c1', name: 'Mains', nameMl: null, items: [{ id: 'i1', name: 'Meals', nameMl: null, description: null, pricePaise: 10000, isVeg: true, isAvailable: true, variants: [], addons: [] }] }];

beforeEach(() => {
  sent.length = 0;
  push.mockReset();
  routes = [
    [/\/takeaway$/, () => ({ body: { enabled: true, offers: true, branches: [{ code: 'KOC', name: 'Kochi' }, { code: 'TVM', name: 'Thiruvananthapuram' }] } })],
    [/\/menu(\?branch=TVM)?$/, () => ({ body: menu })],
    [/\/coupons\/check$/, () => ({ body: { code: 'ONAM20', description: null, discountPaise: 4000 } })],
    [/\/takeaway-orders$/, () => ({ status: 201, body: { orderId: 'o1', label: '#7', totalPaise: 16800 } })],
    [/\/p-test$/, () => ({ body: { name: 'Test Kitchen', slug: 'p-test', branding: {} } })],
  ];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ url, body });
    const hit = routes.find(([re]) => re.test(url));
    const r = hit ? hit[1](body) : { status: 404, body: { error: { code: 'NOT_FOUND', message: 'Not found' } } };
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
  }));
});
afterEach(() => cleanup());

describe('Takeaway ordering', () => {
  it('asks for the outlet, then takes name, phone, pickup time and an offer code', async () => {
    render(<MenuView slug="p-test" takeaway />);
    fireEvent.change(await screen.findByLabelText(/^Pick up from/), { target: { value: 'TVM' } });
    fireEvent.click(await screen.findByLabelText('Add Meals'));
    fireEvent.click(await screen.findByLabelText('Add Meals'));
    fireEvent.click(screen.getByText(/View order/));
    const placeBtn = screen.getByText('Place takeaway order') as HTMLButtonElement;
    expect(placeBtn.disabled).toBe(true); // name and phone first
    fireEvent.change(screen.getByLabelText('Your name'), { target: { value: 'Nisha' } });
    fireEvent.change(screen.getByLabelText('Mobile number'), { target: { value: '9847011111' } });
    fireEvent.change(screen.getByLabelText(/^Pickup/), { target: { value: '30' } });
    fireEvent.change(screen.getByLabelText('Offer code'), { target: { value: 'onam20' } });
    fireEvent.click(screen.getByText('Apply'));
    expect(await screen.findByText('Offer ONAM20')).toBeTruthy();
    fireEvent.click(placeBtn);
    await waitFor(() => expect(push).toHaveBeenCalledWith('/p-test/order/o1'));
    const order = sent.find((s) => s.url.endsWith('/takeaway-orders'))!.body as Record<string, unknown>;
    expect(sent.some((s) => s.url.endsWith('/menu?branch=TVM'))).toBe(true);
    expect(order).toMatchObject({ branch: 'TVM', customerName: 'Nisha', customerPhone: '9847011111', couponCode: 'ONAM20', lines: [{ menuItemId: 'i1', quantity: 2 }] });
    expect(Math.round((+new Date(order.pickupAt as string) - Date.now()) / 60_000)).toBe(30);
  });

  it('says when takeaway is closed and offers no Add buttons', async () => {
    routes[0] = [/\/takeaway$/, () => ({ body: { enabled: false, offers: false, branches: [{ code: 'KOC', name: 'Kochi' }] } })];
    routes[1] = [/\/menu\?branch=KOC$/, () => ({ body: menu })];
    render(<MenuView slug="p-test" takeaway />);
    expect(await screen.findByText('Takeaway orders are closed right now')).toBeTruthy();
    expect(await screen.findByText('Meals')).toBeTruthy();
    expect(screen.queryByLabelText('Add Meals')).toBeNull();
  });
});
