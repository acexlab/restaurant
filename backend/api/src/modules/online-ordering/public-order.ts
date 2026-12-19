import { Body, Controller, Get, HttpCode, HttpStatus, Ip, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { httpError, indianMobile, parse } from '../../common/http';
import { notFound, rateLimit, withPublicTenant } from '../../common/public';
import { Public } from '../../core/identity/auth.guards';
import { applyOverride, branchOverrides } from '../../core/menu/branch-pricing';
import { CartLineSchema } from '../../core/orders/orders.controller';
import { lockIdempotencyKey, OrdersService } from '../../core/orders/orders.service';
import { totals } from '../../core/orders/pricing';
import { isFeatureEnabled } from '../../module-registry/module-registry.service';
import { PrismaService, Tx } from '../../prisma/prisma.service';
import { couponDiscount, redeemCoupon } from '../pos/offers';

const OrderSchema = z.object({
  qrToken: z.string().min(8).max(64),
  lines: z.array(CartLineSchema).min(1).max(50),
  customerName: z.string().trim().max(80).optional(),
  customerPhone: indianMobile.optional(),
  notes: z.string().trim().max(300).optional(),
  /** One per cart: a double tap or network retry returns the same order. */
  idempotencyKey: z.string().uuid(),
});
const TakeawaySchema = z.object({
  /** Branch code when the restaurant has more than one outlet. */
  branch: z.string().trim().max(10).optional(),
  lines: z.array(CartLineSchema).min(1).max(50),
  customerName: z.string().trim().min(1).max(80),
  customerPhone: indianMobile,
  /** Asked-for pickup time; empty means "as soon as it is ready". */
  pickupAt: z.string().datetime().optional(),
  notes: z.string().trim().max(300).optional(),
  couponCode: z.string().trim().max(20).optional(),
  idempotencyKey: z.string().uuid(),
});
const CouponCheckSchema = z.object({ code: z.string().trim().min(1).max(20), branch: z.string().trim().max(10).optional(), lines: z.array(CartLineSchema).min(1).max(50) });
const RequestSchema = z.object({ type: z.enum(['WAITER', 'BILL', 'WATER']) });

const MENU_MODULES = ['qr_menu', 'online_ordering'];

/**
 * Customer QR menu and ordering (spec 4.1, 8, 9.3, 9.4). No login: the table's QR token
 * identifies restaurant + table; orders are fetched back by their unguessable id.
 */
@Public()
@Controller('public/restaurants/:slug')
export class PublicOrderController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
  ) {}

  /** Browsable without login, even with ordering switched off (QR Menu standalone). ?branch=CODE shows that branch's prices. */
  @Get('menu')
  menu(@Param('slug') slug: string, @Query('branch') branchCode?: string) {
    return withPublicTenant(this.prisma, slug, MENU_MODULES, async (tx, tenant) => {
      const branch = branchCode ? await this.branchByCode(tx, tenant.id, branchCode) : null;
      const overrides = await branchOverrides(tx, tenant.id, branch?.id);
      const cats = await tx.menuCategory.findMany({
        where: { tenantId: tenant.id, isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        select: {
          id: true,
          name: true,
          nameMl: true,
          items: {
            where: { deletedAt: null },
            orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
            select: {
              id: true, name: true, nameMl: true, description: true, pricePaise: true, taxRateBps: true, isVeg: true, isAvailable: true, imageUrl: true,
              variants: { select: { id: true, name: true, pricePaise: true } },
              addons: { select: { id: true, name: true, pricePaise: true } },
            },
          },
        },
      });
      return cats.map((c) => ({ ...c, items: c.items.map((i) => applyOverride(i, overrides.get(i.id))) }));
    });
  }

  /** What the guest at this table can do. */
  @Get('tables/:qrToken')
  table(@Param('slug') slug: string, @Param('qrToken') qrToken: string) {
    return withPublicTenant(this.prisma, slug, MENU_MODULES, async (tx, tenant, { active }) => {
      const table = await this.tableByToken(tx, tenant.id, qrToken);
      const branch = table.branchId ? await tx.branch.findFirst({ where: { id: table.branchId, tenantId: tenant.id } }) : null;
      return {
        tableCode: table.code,
        ...(branch ? { branchCode: branch.code } : {}),
        canOrder: active.has('online_ordering') && (await isFeatureEnabled(tx, tenant.id, 'online_ordering', 'dine_in')),
        canCallWaiter: active.has('waiter_management') && (await isFeatureEnabled(tx, tenant.id, 'waiter_management', 'service_requests')),
      };
    });
  }

  @Post('orders')
  place(@Param('slug') slug: string, @Ip() ip: string, @Body() body: unknown) {
    const input = parse(OrderSchema, body);
    rateLimit(`order:${slug}:${ip}`, 10);
    return this.onceByKey(slug, input.idempotencyKey, (o) => ({ orderId: o.id, label: o.label }), () => withPublicTenant(this.prisma, slug, ['online_ordering'], async (tx, tenant, { today }) => {
      if (!(await isFeatureEnabled(tx, tenant.id, 'online_ordering', 'dine_in'))) {
        throw httpError(HttpStatus.FORBIDDEN, 'FEATURE_DISABLED', 'Ordering from the table is switched off. Please order with our staff.');
      }
      const table = await this.tableByToken(tx, tenant.id, input.qrToken);
      const order = await this.orders.create(
        tx,
        { tenantId: tenant.id, correlationId: randomUUID() },
        { type: 'DINE_IN', source: 'QR', tableId: table.id, lines: input.lines, customerName: input.customerName, customerPhone: input.customerPhone, notes: input.notes, idempotencyKey: input.idempotencyKey },
        today,
      );
      return { orderId: order.id, label: order.label };
    }));
  }

  /** Whether takeaway ordering is open, and which outlets take it. */
  @Get('takeaway')
  takeaway(@Param('slug') slug: string) {
    return withPublicTenant(this.prisma, slug, MENU_MODULES, async (tx, tenant, { active }) => {
      const enabled = active.has('online_ordering') && (await isFeatureEnabled(tx, tenant.id, 'online_ordering', 'takeaway'));
      const branches = await tx.branch.findMany({ where: { tenantId: tenant.id, isActive: true, deletedAt: null }, select: { code: true, name: true }, orderBy: { createdAt: 'asc' } });
      return { enabled, branches, offers: active.has('pos_billing') && (await isFeatureEnabled(tx, tenant.id, 'pos_billing', 'coupons')) };
    });
  }

  /** Tries an offer code on the cart before ordering. Nothing is used up. */
  @Post('coupons/check')
  @HttpCode(HttpStatus.OK)
  checkCoupon(@Param('slug') slug: string, @Ip() ip: string, @Body() body: unknown) {
    const input = parse(CouponCheckSchema, body);
    rateLimit(`coupon:${slug}:${ip}`, 20);
    return withPublicTenant(this.prisma, slug, ['online_ordering'], async (tx, tenant, { today, active }) => {
      if (!active.has('pos_billing')) throw httpError(HttpStatus.BAD_REQUEST, 'COUPON_INVALID', 'This offer code is not valid');
      const branch = input.branch ? await this.branchByCode(tx, tenant.id, input.branch) : null;
      const priced = await this.orders.price(tx, tenant.id, input.lines, branch?.id);
      const { subtotalPaise } = totals(priced);
      const { coupon, discountPaise } = await couponDiscount(tx, tenant.id, input.code, subtotalPaise, 'online', today);
      return { code: coupon.code, description: coupon.description, subtotalPaise, discountPaise };
    });
  }

  /** Customer's own takeaway order, paid at pickup. */
  @Post('takeaway-orders')
  placeTakeaway(@Param('slug') slug: string, @Ip() ip: string, @Body() body: unknown) {
    const input = parse(TakeawaySchema, body);
    rateLimit(`order:${slug}:${ip}`, 10);
    return this.onceByKey(slug, input.idempotencyKey, (o) => ({ orderId: o.id, label: o.label, totalPaise: o.totalPaise }), () => withPublicTenant(this.prisma, slug, ['online_ordering'], async (tx, tenant, { today, active }) => {
      if (!(await isFeatureEnabled(tx, tenant.id, 'online_ordering', 'takeaway'))) {
        throw httpError(HttpStatus.FORBIDDEN, 'FEATURE_DISABLED', 'Takeaway ordering is switched off. Please call the restaurant.');
      }
      await lockIdempotencyKey(tx, tenant.id, input.idempotencyKey);
      const existing = await tx.order.findUnique({ where: { tenantId_idempotencyKey: { tenantId: tenant.id, idempotencyKey: input.idempotencyKey } } });
      if (existing) return { orderId: existing.id, label: existing.label, totalPaise: existing.totalPaise };
      const pickupAt = input.pickupAt ? new Date(input.pickupAt) : undefined;
      if (pickupAt && (+pickupAt < Date.now() - 5 * 60_000 || +pickupAt > Date.now() + 24 * 3600_000)) {
        throw httpError(HttpStatus.BAD_REQUEST, 'INVALID_PICKUP', 'Choose a pickup time within the next 24 hours');
      }
      const branch = input.branch ? await this.branchByCode(tx, tenant.id, input.branch) : null;
      const priced = await this.orders.price(tx, tenant.id, input.lines, branch?.id);
      let discountPaise = 0;
      let couponCode: string | undefined;
      if (input.couponCode) {
        if (!active.has('pos_billing')) throw httpError(HttpStatus.BAD_REQUEST, 'COUPON_INVALID', 'This offer code is not valid');
        const r = await couponDiscount(tx, tenant.id, input.couponCode, totals(priced).subtotalPaise, 'online', today);
        await redeemCoupon(tx, r.coupon);
        discountPaise = r.discountPaise;
        couponCode = r.coupon.code;
      }
      const order = await this.orders.create(
        tx,
        { tenantId: tenant.id, correlationId: randomUUID() },
        {
          type: 'TAKEAWAY', source: 'ONLINE', branchId: branch?.id, lines: input.lines, priced, discountPaise, couponCode, pickupAt,
          customerName: input.customerName, customerPhone: input.customerPhone, notes: input.notes, idempotencyKey: input.idempotencyKey,
        },
        today,
      );
      return { orderId: order.id, label: order.label, totalPaise: order.totalPaise };
    }));
  }

  /**
   * Two requests with the same idempotency key at the same moment (a double tap, a retry racing
   * the first attempt): the loser hits the unique index and its transaction rolls back, coupon use
   * included. Answer it with the order the winner created instead of a 500.
   */
  private async onceByKey<T>(slug: string, key: string, shape: (o: { id: string; label: string; totalPaise: number }) => T, place: () => Promise<T>): Promise<T> {
    try {
      return await place();
    } catch (e) {
      if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
      const existing = await withPublicTenant(this.prisma, slug, ['online_ordering'], (tx, tenant) =>
        tx.order.findUnique({ where: { tenantId_idempotencyKey: { tenantId: tenant.id, idempotencyKey: key } } }),
      );
      if (!existing) throw e;
      return shape(existing);
    }
  }

  /** The guest's own order. Never includes phone numbers or staff details. */
  @Get('orders/:orderId')
  track(@Param('slug') slug: string, @Param('orderId', ParseUUIDPipe) orderId: string) {
    return withPublicTenant(this.prisma, slug, MENU_MODULES, async (tx, tenant) => {
      const o = await tx.order.findFirst({ where: { id: orderId, tenantId: tenant.id }, include: { items: true } });
      if (!o) throw notFound();
      return {
        label: o.label,
        status: o.status,
        paymentStatus: o.paymentStatus,
        tableCode: o.tableCode,
        type: o.type,
        pickupAt: o.pickupAt,
        couponCode: o.couponCode,
        createdAt: o.createdAt,
        items: o.items.map((i) => ({ name: i.name, variantName: i.variantName, addons: i.addons, quantity: i.quantity, lineTotalPaise: i.lineTotalPaise })),
        subtotalPaise: o.subtotalPaise,
        discountPaise: o.discountPaise,
        taxPaise: o.taxPaise,
        totalPaise: o.totalPaise,
      };
    });
  }

  /** "Call waiter" / "Bring the bill" from the table. */
  @Post('tables/:qrToken/requests')
  request(@Param('slug') slug: string, @Param('qrToken') qrToken: string, @Ip() ip: string, @Body() body: unknown) {
    const { type } = parse(RequestSchema, body);
    rateLimit(`req:${slug}:${ip}`, 10);
    return withPublicTenant(this.prisma, slug, ['waiter_management'], async (tx, tenant) => {
      if (!(await isFeatureEnabled(tx, tenant.id, 'waiter_management', 'service_requests'))) throw notFound();
      const table = await this.tableByToken(tx, tenant.id, qrToken);
      const open = await tx.serviceRequest.findFirst({ where: { tenantId: tenant.id, tableId: table.id, type, resolvedAt: null } });
      const r = open ?? (await tx.serviceRequest.create({ data: { tenantId: tenant.id, tableId: table.id, tableCode: table.code, type } }));
      return { requestId: r.id, type: r.type };
    });
  }

  private async tableByToken(tx: Tx, tenantId: string, qrToken: string) {
    const t = await tx.diningTable.findFirst({ where: { qrToken, tenantId, isActive: true } });
    if (!t) throw notFound();
    return t;
  }

  private async branchByCode(tx: Tx, tenantId: string, code: string) {
    const b = await tx.branch.findFirst({ where: { tenantId, code, isActive: true, deletedAt: null } });
    if (!b) throw notFound();
    return b;
  }
}
