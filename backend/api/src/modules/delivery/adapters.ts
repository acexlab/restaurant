/**
 * Aggregator adapters (Swiggy, Zomato). Each one turns the partner's webhook payload into one
 * NormalizedOrderEvent, and pushes our accept / reject / ready status back to the partner.
 *
 * PARTNER ONBOARDING NEEDED: Swiggy and Zomato publish their order APIs only to onboarded
 * restaurant partners / POS integrators. The field names below are a provisional mapping of the
 * shapes those integrations commonly use; confirm them against the partner's documentation and
 * replace `pushStatus` with the real API call once credentials are issued. Until then no request
 * leaves this server: every status push is recorded on the delivery as `sent: false`.
 */

export type Channel = 'SWIGGY' | 'ZOMATO';
export type PartnerStatus = 'ACCEPTED' | 'REJECTED' | 'READY';

export interface NormalizedLine {
  externalId?: string;
  name: string;
  quantity: number;
  unitPricePaise: number;
}

export interface NormalizedOrderEvent {
  externalOrderId: string;
  /** placed = new order; cancelled by the customer/partner; picked_up / delivered by the partner's rider. */
  event: 'placed' | 'cancelled' | 'picked_up' | 'delivered';
  customerName?: string;
  customerPhone?: string;
  address?: string;
  lines: NormalizedLine[];
  deliveryFeePaise: number;
  discountPaise: number;
  notes?: string;
}

export interface PartnerSyncResult {
  status: PartnerStatus;
  at: string;
  sent: boolean;
  reason?: string;
}

export interface AggregatorAdapter {
  channel: Channel;
  normalize(payload: unknown): NormalizedOrderEvent;
  pushStatus(externalOrderId: string, status: PartnerStatus, reason?: string): Promise<PartnerSyncResult>;
}

export class PayloadError extends Error {}

type Obj = Record<string, unknown>;
const obj = (v: unknown, what: string): Obj => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new PayloadError(`${what} must be an object`);
  return v as Obj;
};
const str = (v: unknown, what: string) => {
  if (typeof v !== 'string' && typeof v !== 'number') throw new PayloadError(`${what} is missing`);
  return String(v).trim();
};
const opt = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() || undefined : undefined);
/** Partners send rupees (possibly with paise as decimals). */
const rupeesToPaise = (v: unknown, what: string) => {
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw new PayloadError(`${what} must be a non-negative amount`);
  return Math.round(n * 100);
};
const qty = (v: unknown) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 100) throw new PayloadError('item quantity must be 1–100');
  return n;
};
const list = (v: unknown, what: string) => {
  if (!Array.isArray(v) || v.length === 0 || v.length > 100) throw new PayloadError(`${what} must be a list of 1–100 entries`);
  return v.map((x, i) => obj(x, `${what}[${i}]`));
};

/** Not onboarded: record the intended status change instead of calling the partner. */
const notOnboarded = (channel: Channel) => async (_id: string, status: PartnerStatus): Promise<PartnerSyncResult> => ({
  status,
  at: new Date().toISOString(),
  sent: false,
  reason: `${channel} partner API not configured (needs partner onboarding)`,
});

const SWIGGY_EVENTS: Record<string, NormalizedOrderEvent['event']> = {
  ORDER_PLACED: 'placed', ORDER_CANCELLED: 'cancelled', PICKED_UP: 'picked_up', DELIVERED: 'delivered',
};
/** Provisional Swiggy mapping: { order_id, event, customer{name,phone}, delivery_address, items[{id,name,quantity,price}], bill{delivery_charge,discount}, instructions } */
export const swiggyAdapter: AggregatorAdapter = {
  channel: 'SWIGGY',
  normalize(payload) {
    const p = obj(payload, 'payload');
    const event = SWIGGY_EVENTS[str(p.event ?? 'ORDER_PLACED', 'event').toUpperCase()];
    if (!event) throw new PayloadError('unknown event');
    const id = str(p.order_id, 'order_id');
    if (event !== 'placed') return { externalOrderId: id, event, lines: [], deliveryFeePaise: 0, discountPaise: 0 };
    const customer = p.customer ? obj(p.customer, 'customer') : {};
    const bill = p.bill ? obj(p.bill, 'bill') : {};
    return {
      externalOrderId: id,
      event,
      customerName: opt(customer.name),
      customerPhone: opt(customer.phone),
      address: opt(p.delivery_address),
      lines: list(p.items, 'items').map((i) => ({ externalId: opt(i.id), name: str(i.name, 'item name'), quantity: qty(i.quantity), unitPricePaise: rupeesToPaise(i.price, 'item price') })),
      deliveryFeePaise: bill.delivery_charge === undefined ? 0 : rupeesToPaise(bill.delivery_charge, 'delivery_charge'),
      discountPaise: bill.discount === undefined ? 0 : rupeesToPaise(bill.discount, 'discount'),
      notes: opt(p.instructions),
    };
  },
  pushStatus: notOnboarded('SWIGGY'),
};

const ZOMATO_EVENTS: Record<string, NormalizedOrderEvent['event']> = {
  placed: 'placed', cancelled: 'cancelled', picked_up: 'picked_up', delivered: 'delivered',
};
/** Provisional Zomato mapping: { orderId, status, customerDetails{name,phone,address}, dishes[{dishId,name,quantity,unitCost}], charges{deliveryCharge,discount}, specialInstructions } */
export const zomatoAdapter: AggregatorAdapter = {
  channel: 'ZOMATO',
  normalize(payload) {
    const p = obj(payload, 'payload');
    const event = ZOMATO_EVENTS[str(p.status ?? 'placed', 'status').toLowerCase()];
    if (!event) throw new PayloadError('unknown status');
    const id = str(p.orderId, 'orderId');
    if (event !== 'placed') return { externalOrderId: id, event, lines: [], deliveryFeePaise: 0, discountPaise: 0 };
    const c = p.customerDetails ? obj(p.customerDetails, 'customerDetails') : {};
    const charges = p.charges ? obj(p.charges, 'charges') : {};
    return {
      externalOrderId: id,
      event,
      customerName: opt(c.name),
      customerPhone: opt(c.phone),
      address: opt(c.address),
      lines: list(p.dishes, 'dishes').map((d) => ({ externalId: opt(d.dishId), name: str(d.name, 'dish name'), quantity: qty(d.quantity), unitPricePaise: rupeesToPaise(d.unitCost, 'unitCost') })),
      deliveryFeePaise: charges.deliveryCharge === undefined ? 0 : rupeesToPaise(charges.deliveryCharge, 'deliveryCharge'),
      discountPaise: charges.discount === undefined ? 0 : rupeesToPaise(charges.discount, 'discount'),
      notes: opt(p.specialInstructions),
    };
  },
  pushStatus: notOnboarded('ZOMATO'),
};

export const ADAPTERS: Record<Channel, AggregatorAdapter> = { SWIGGY: swiggyAdapter, ZOMATO: zomatoAdapter };
