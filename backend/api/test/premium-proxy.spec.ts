/**
 * Behind the Next.js rewrites every request reaches the API from the Next server. With
 * TRUST_PROXY set, the public per-caller limits count each customer (X-Forwarded-For) separately;
 * without it, forwarded addresses are ignored so a direct caller cannot dodge the limit.
 */
import { randomUUID } from 'node:crypto';
import { trustProxySetting } from '../src/app.module';
import { premiumSetup, seedMenu, type Premium } from './premium-helpers';

let p: Premium;
let menu: Record<string, string>;
const order = () => ({ idempotencyKey: randomUUID(), customerName: 'Guest', customerPhone: '9847011111', lines: [{ menuItemId: menu.Meals, quantity: 1 }] });
const place = (ip: string) => p.http().post(`/api/v1/public/restaurants/${p.slug}/takeaway-orders`).set('X-Forwarded-For', ip).send(order());

describe('TRUST_PROXY setting', () => {
  it('parses the usual values', () => {
    expect([undefined, '', 'false', '0'].map((v) => trustProxySetting(v))).toEqual([false, false, false, false]);
    expect(trustProxySetting('true')).toBe(true);
    expect(trustProxySetting('1')).toBe(1);
    expect(trustProxySetting('loopback')).toBe('loopback');
  });
});

describe('public order limits behind the web app proxy', () => {
  beforeAll(async () => {
    process.env.TRUST_PROXY = 'loopback';
    p = await premiumSetup('proxy', ['online_ordering']);
    menu = await seedMenu(p, [{ name: 'Meals', pricePaise: 10000 }]);
  });
  afterAll(async () => {
    delete process.env.TRUST_PROXY;
    await p?.close();
  });

  it('limits each customer, not the whole restaurant', async () => {
    for (let i = 0; i < 10; i++) await place('203.0.113.7').expect(201);
    await place('203.0.113.7').expect(429);
    // Another customer at the same moment is not affected.
    await place('198.51.100.23').expect(201);
  });
});
