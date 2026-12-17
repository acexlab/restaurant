import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma, type Delivery, type DeliveryChannel, type DispatchStatus, type Order } from '@prisma/client';
import { httpError } from '../../common/http';
import { OrdersService, PricedOrderLine, Scope } from '../../core/orders/orders.service';
import { Tx } from '../../prisma/prisma.service';
import { ADAPTERS, NormalizedOrderEvent, PartnerStatus } from './adapters';

export const MODULE_ID = 'delivery';

/** Allowed moves of the delivery itself (the order keeps its own state machine). */
const NEXT: Record<DispatchStatus, DispatchStatus[]> = {
  PENDING: ['ACCEPTED', 'REJECTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'ASSIGNED', 'PICKED_UP', 'CANCELLED'],
  READY: ['ASSIGNED', 'PICKED_UP', 'CANCELLED'],
  ASSIGNED: ['ASSIGNED', 'PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  REJECTED: [],
  CANCELLED: [],
};

export const ACTIVE_DISPATCH: DispatchStatus[] = ['PENDING', 'ACCEPTED', 'READY', 'ASSIGNED', 'PICKED_UP'];

interface Where { tenantId: string; branchId?: string | null }

/**
 * One inbox for own delivery and Swiggy / Zomato orders. Every order is a normal Order (so the
 * kitchen, POS and reports see it) plus a Delivery row for address, rider and channel status.
 */
@Injectable()
export class DeliveryService {
  constructor(private readonly orders: OrdersService) {}

  /** A new aggregator order (webhook or manual entry). Idempotent on the partner's order id. */
  async ingest(tx: Tx, scope: Scope & { branchId?: string | null }, channel: 'SWIGGY' | 'ZOMATO', e: NormalizedOrderEvent, today: string, raw?: unknown) {
    const existing = await tx.delivery.findUnique({ where: { tenantId_channel_externalOrderId: { tenantId: scope.tenantId, channel, externalOrderId: e.externalOrderId } } });
    if (e.event !== 'placed') {
      if (!existing) throw httpError(HttpStatus.NOT_FOUND, 'DELIVERY_NOT_FOUND', `No ${channel} order ${e.externalOrderId}`);
      if (e.event === 'cancelled') return this.cancel(tx, scope, existing, `Cancelled on ${channel}`);
      const picked = await this.pickedUp(tx, scope, existing);
      return e.event === 'delivered' ? this.move(tx, picked, 'DELIVERED') : picked;
    }
    if (existing) return existing;

    // Match partner lines to our menu by name, for kitchen routing and item reports.
    const menu = await tx.menuItem.findMany({ where: { tenantId: scope.tenantId, deletedAt: null }, select: { id: true, name: true } });
    const byName = new Map(menu.map((m) => [m.name.toLowerCase(), m.id]));
    // GST on aggregator orders is paid by the e-commerce operator (CGST Act s. 9(5)), so no tax is charged here.
    const priced: PricedOrderLine[] = e.lines.map((l) => ({
      menuItemId: byName.get(l.name.toLowerCase()) ?? null,
      name: l.name,
      variantName: null,
      addons: [],
      unitPricePaise: l.unitPricePaise,
      quantity: l.quantity,
      taxRateBps: 0,
      lineTotalPaise: l.unitPricePaise * l.quantity,
      notes: null,
    }));
    const order = await this.orders.create(
      tx,
      scope,
      {
        type: 'DELIVERY',
        source: channel,
        branchId: scope.branchId,
        lines: [],
        priced,
        customerName: e.customerName,
        customerPhone: e.customerPhone,
        notes: [`${channel} ${e.externalOrderId}`, e.notes].filter(Boolean).join(' · '),
        deliveryFeePaise: e.deliveryFeePaise,
        discountPaise: e.discountPaise,
      },
      today,
    );
    return tx.delivery.create({
      data: {
        tenantId: scope.tenantId,
        branchId: order.branchId,
        orderId: order.id,
        channel,
        externalOrderId: e.externalOrderId,
        customerName: e.customerName,
        customerPhone: e.customerPhone,
        address: e.address,
        rawPayload: (raw ?? e) as Prisma.InputJsonValue,
      },
    });
  }

  async forOrder(tx: Tx, w: Where, orderId: string) {
    const d = await tx.delivery.findFirst({ where: { orderId, tenantId: w.tenantId, ...(w.branchId ? { branchId: w.branchId } : {}) } });
    if (!d) throw httpError(HttpStatus.NOT_FOUND, 'DELIVERY_NOT_FOUND', 'Delivery order not found');
    return d;
  }

  async accept(tx: Tx, scope: Scope, d: Delivery) {
    const next = await this.move(tx, d, 'ACCEPTED');
    const order = await this.order(tx, d);
    if (order.status === 'PLACED') await this.orders.transition(tx, scope, d.orderId, 'ACCEPTED');
    // The aggregator collected the money from the customer.
    if (d.channel !== 'OWN' && order.paymentStatus === 'UNPAID') {
      await tx.payment.create({ data: { tenantId: d.tenantId, orderId: d.orderId, method: 'ONLINE', amountPaise: order.totalPaise, reference: `${d.channel}:${d.externalOrderId}`, receivedById: scope.userId } });
      await tx.order.update({ where: { id: d.orderId }, data: { paymentStatus: 'PAID' } });
    }
    return this.push(tx, next, 'ACCEPTED');
  }

  async reject(tx: Tx, scope: Scope, d: Delivery, reason: string) {
    const next = await this.move(tx, d, 'REJECTED', { rejectReason: reason });
    await this.orders.transition(tx, scope, d.orderId, 'CANCELLED', reason);
    return this.push(tx, next, 'REJECTED', reason);
  }

  async ready(tx: Tx, scope: Scope, d: Delivery) {
    const next = await this.move(tx, d, 'READY');
    const order = await this.order(tx, d);
    if (['PLACED', 'ACCEPTED', 'PREPARING'].includes(order.status)) await this.orders.transition(tx, scope, d.orderId, 'READY');
    return this.push(tx, next, 'READY');
  }

  assign(tx: Tx, d: Delivery, rider: { riderName: string; riderPhone?: string; riderStaffId?: string }) {
    if (d.channel !== 'OWN') throw httpError(HttpStatus.CONFLICT, 'PARTNER_RIDER', `${d.channel} sends its own rider`);
    return this.move(tx, d, 'ASSIGNED', { ...rider, assignedAt: new Date() });
  }

  /** Food has left the restaurant: the order counts as handed over (and closes if already paid). */
  async pickedUp(tx: Tx, scope: Scope, d: Delivery) {
    if (d.status === 'PICKED_UP') return d;
    const next = await this.move(tx, d, 'PICKED_UP', { pickedUpAt: new Date() });
    let order: Pick<Order, 'id' | 'status' | 'type' | 'paymentStatus'> = await this.order(tx, d);
    if (['PLACED', 'ACCEPTED', 'PREPARING'].includes(order.status)) order = await this.orders.transition(tx, scope, d.orderId, 'READY');
    if (order.status === 'READY') order = await this.orders.transition(tx, scope, d.orderId, 'SERVED');
    await this.orders.completeIfDone(tx, scope, order);
    return next;
  }

  delivered(tx: Tx, d: Delivery) {
    return this.move(tx, d, 'DELIVERED', { deliveredAt: new Date() });
  }

  async cancel(tx: Tx, scope: Scope, d: Delivery, reason: string) {
    if (d.status === 'CANCELLED' || d.status === 'REJECTED') return d;
    const next = await this.move(tx, d, 'CANCELLED', { rejectReason: reason });
    const order = await this.order(tx, d);
    if (order.paymentStatus === 'PAID' && d.channel !== 'OWN') {
      // The partner refunds its customer; mirror it so the order can be cancelled.
      await tx.payment.updateMany({ where: { orderId: d.orderId, refundedAt: null }, data: { refundedAt: new Date() } });
      await tx.order.update({ where: { id: d.orderId }, data: { paymentStatus: 'REFUNDED' } });
    }
    if (!['COMPLETED', 'CANCELLED'].includes(order.status)) await this.orders.transition(tx, scope, d.orderId, 'CANCELLED', reason);
    return next;
  }

  private order(tx: Tx, d: Delivery) {
    return tx.order.findFirstOrThrow({ where: { id: d.orderId, tenantId: d.tenantId } });
  }

  private async move(tx: Tx, d: Delivery, to: DispatchStatus, data: Prisma.DeliveryUpdateInput = {}) {
    if (!NEXT[d.status].includes(to)) {
      throw httpError(HttpStatus.CONFLICT, 'INVALID_DELIVERY_STATE', `Delivery is ${d.status.toLowerCase().replace('_', ' ')} and cannot become ${to.toLowerCase().replace('_', ' ')}`);
    }
    const { count } = await tx.delivery.updateMany({ where: { id: d.id, status: d.status }, data: { status: to, ...(data as object) } });
    if (count !== 1) throw httpError(HttpStatus.CONFLICT, 'DELIVERY_CHANGED', 'The delivery was just changed by someone else. Refresh and try again.');
    return tx.delivery.findUniqueOrThrow({ where: { id: d.id } });
  }

  /** Tell the partner (recorded only, until partner onboarding gives us their API). */
  private async push(tx: Tx, d: Delivery, status: PartnerStatus, reason?: string) {
    if (d.channel === 'OWN') return d;
    const result = await ADAPTERS[d.channel as Exclude<DeliveryChannel, 'OWN'>].pushStatus(d.externalOrderId!, status, reason);
    return tx.delivery.update({ where: { id: d.id }, data: { partnerSync: [...(d.partnerSync as object[]), result] as Prisma.InputJsonValue } });
  }
}
