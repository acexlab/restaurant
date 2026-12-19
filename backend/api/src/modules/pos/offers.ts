import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { Prisma, type Coupon } from '@prisma/client';
import { z } from 'zod';
import { Tenant, TenantContext } from '../../common/context';
import { inBranch } from '../../common/branch-scope';
import { httpError, parse } from '../../common/http';
import { AuditService } from '../../core/audit/audit.service';
import { totals } from '../../core/orders/pricing';
import { ForModule, TenantScoped, TenantScopedAny } from '../../core/tenancy/tenant.guard';
import { isFeatureEnabled } from '../../module-registry/module-registry.service';
import { PrismaService, Tx } from '../../prisma/prisma.service';
import { localDate } from '../digital-token/token.service';

const MODULE_ID = 'pos_billing';
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const CouponSchema = z
  .object({
    code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{3,20}$/, 'Use 3–20 letters, digits, - or _'),
    description: z.string().trim().max(120).optional(),
    kind: z.enum(['PERCENT', 'FLAT']),
    value: z.number().int().min(1).max(100_000_00),
    minOrderPaise: z.number().int().min(0).default(0),
    maxDiscountPaise: z.number().int().min(1).optional(),
    validFrom: day.optional(),
    validTo: day.optional(),
    usageLimit: z.number().int().min(1).optional(),
    online: z.boolean().default(true),
    counter: z.boolean().default(true),
  })
  .refine((c) => c.kind !== 'PERCENT' || c.value <= 100, { message: 'A percentage is at most 100', path: ['value'] })
  .refine((c) => !c.validFrom || !c.validTo || c.validFrom <= c.validTo, { message: 'Ends before it starts', path: ['validTo'] });
const UpdateSchema = z.object({ isActive: z.boolean().optional(), description: z.string().trim().max(120).optional(), validTo: day.nullable().optional(), usageLimit: z.number().int().min(1).nullable().optional() });
const ApplySchema = z.object({ code: z.string().trim().min(1).max(20) });

export type CouponChannel = 'online' | 'counter';
const invalid = (msg: string) => httpError(HttpStatus.BAD_REQUEST, 'COUPON_INVALID', msg);

/** The discount a coupon gives on a bill's item total (before GST), or a customer-readable reason it does not apply. */
export async function couponDiscount(tx: Tx, tenantId: string, rawCode: string, subtotalPaise: number, channel: CouponChannel, today: string) {
  if (!(await isFeatureEnabled(tx, tenantId, MODULE_ID, 'coupons'))) throw invalid('Offers are not available right now');
  const coupon = await tx.coupon.findUnique({ where: { tenantId_code: { tenantId, code: rawCode.trim().toUpperCase() } } });
  if (!coupon || !coupon.isActive || !coupon[channel]) throw invalid('This offer code is not valid');
  const d = new Date(today);
  if ((coupon.validFrom && d < coupon.validFrom) || (coupon.validTo && d > coupon.validTo)) throw invalid('This offer has expired or not started yet');
  if (coupon.usageLimit !== null && coupon.usedCount >= coupon.usageLimit) throw invalid('This offer has been fully used');
  if (subtotalPaise < coupon.minOrderPaise) throw invalid(`This offer needs an order of at least ₹${(coupon.minOrderPaise / 100).toFixed(0)}`);
  const raw = coupon.kind === 'PERCENT' ? Math.round((subtotalPaise * coupon.value) / 100) : coupon.value;
  return { coupon, discountPaise: Math.min(raw, coupon.maxDiscountPaise ?? Infinity, subtotalPaise) };
}

/** Counts one use; refuses if the last use was just taken by another bill. */
export async function redeemCoupon(tx: Tx, coupon: Coupon) {
  const { count } = await tx.coupon.updateMany({
    where: { id: coupon.id, ...(coupon.usageLimit !== null ? { usedCount: { lt: coupon.usageLimit } } : {}) },
    data: { usedCount: { increment: 1 } },
  });
  if (count !== 1) throw invalid('This offer has been fully used');
}

/** Offers: coupon codes for the counter and for online takeaway orders. */
@Controller('offers')
@ForModule(MODULE_ID)
export class OffersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Cashiers see the codes they can apply; whoever manages offers sees them without needing the POS. */
  @Get('coupons')
  @TenantScopedAny('pos.view', 'offers.manage')
  list(@Tenant() ctx: TenantContext) {
    return this.prisma.withTenant(ctx, (tx) => tx.coupon.findMany({ where: { tenantId: ctx.tenantId }, orderBy: [{ isActive: 'desc' }, { createdAt: 'desc' }] }));
  }

  @Post('coupons')
  @TenantScoped('offers.manage')
  create(@Tenant() ctx: TenantContext, @Body() body: unknown) {
    const input = parse(CouponSchema, body);
    return this.prisma.withTenant(ctx, async (tx) => {
      const taken = () => httpError(HttpStatus.CONFLICT, 'CODE_TAKEN', `${input.code} already exists`);
      if (await tx.coupon.findUnique({ where: { tenantId_code: { tenantId: ctx.tenantId, code: input.code } } })) throw taken();
      const c = await tx.coupon
        .create({ data: { tenantId: ctx.tenantId, ...input, validFrom: input.validFrom ? new Date(input.validFrom) : null, validTo: input.validTo ? new Date(input.validTo) : null } })
        .catch((e: unknown) => {
          // Two managers creating the same code at once: the unique index decides.
          if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw taken();
          throw e;
        });
      await this.audit.record(tx, ctx, { action: 'coupon.created', entityType: 'Coupon', entityId: c.id, after: c });
      return c;
    });
  }

  @Patch('coupons/:id')
  @TenantScoped('offers.manage')
  update(@Tenant() ctx: TenantContext, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const input = parse(UpdateSchema, body);
    return this.prisma.withTenant(ctx, async (tx) => {
      const before = await tx.coupon.findFirst({ where: { id, tenantId: ctx.tenantId } });
      if (!before) throw httpError(HttpStatus.NOT_FOUND, 'COUPON_NOT_FOUND', 'Coupon not found');
      const after = await tx.coupon.update({ where: { id }, data: { ...input, ...(input.validTo !== undefined ? { validTo: input.validTo ? new Date(input.validTo) : null } : {}) } });
      await this.audit.record(tx, ctx, { action: 'coupon.updated', entityType: 'Coupon', entityId: id, before, after });
      return after;
    });
  }

  /** Cashier applies a code to an unpaid bill: the discount replaces any manual one. */
  @Post('orders/:orderId/apply')
  @HttpCode(HttpStatus.OK)
  @TenantScoped('pos.operate')
  apply(@Tenant() ctx: TenantContext, @Param('orderId', ParseUUIDPipe) orderId: string, @Body() body: unknown) {
    const { code } = parse(ApplySchema, body);
    return this.prisma.withTenant(ctx, async (tx) => {
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId}::uuid FOR UPDATE`;
      const order = await tx.order.findFirst({ where: { id: orderId, tenantId: ctx.tenantId, ...inBranch(ctx) }, include: { items: true, payments: true } });
      if (!order) throw httpError(HttpStatus.NOT_FOUND, 'ORDER_NOT_FOUND', 'Order not found');
      if (order.paymentStatus !== 'UNPAID' || order.status === 'CANCELLED' || order.payments.length) throw httpError(HttpStatus.CONFLICT, 'NOT_DISCOUNTABLE', `Order ${order.label} can no longer be discounted`);
      if (order.couponCode) throw httpError(HttpStatus.CONFLICT, 'COUPON_ALREADY_APPLIED', `${order.couponCode} is already applied`);
      const today = localDate((await tx.tenant.findUniqueOrThrow({ where: { id: ctx.tenantId } })).timezone);
      const { coupon, discountPaise } = await couponDiscount(tx, ctx.tenantId, code, order.subtotalPaise, 'counter', today);
      await redeemCoupon(tx, coupon);
      const after = await tx.order.update({ where: { id: orderId }, data: { couponCode: coupon.code, ...totals(order.items, discountPaise, order.deliveryFeePaise) } });
      await this.audit.record(tx, ctx, { action: 'order.discounted', entityType: 'Order', entityId: orderId, before: { discountPaise: order.discountPaise }, after: { discountPaise, couponCode: coupon.code } });
      return after;
    });
  }
}
