import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Ip, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { z } from 'zod';
import { inBranchOrShared } from '../../common/branch-scope';
import { Tenant, TenantContext } from '../../common/context';
import { httpError, indianMobile, parse } from '../../common/http';
import { notFound, rateLimit, withPublicTenant } from '../../common/public';
import { AuditService } from '../../core/audit/audit.service';
import { Public } from '../../core/identity/auth.guards';
import { CartLineSchema } from '../../core/orders/orders.controller';
import { lockIdempotencyKey, OrdersService } from '../../core/orders/orders.service';
import { ForModule, TenantScoped } from '../../core/tenancy/tenant.guard';
import { isFeatureEnabled } from '../../module-registry/module-registry.service';
import { PrismaService, Tx } from '../../prisma/prisma.service';
import { localDate } from '../digital-token/token.service';
import { ADAPTERS, Channel, PayloadError } from './adapters';
import { ACTIVE_DISPATCH, DeliveryService, MODULE_ID } from './delivery.service';

const paise = z.number().int().min(0).max(10_000_000);
const OwnOrderSchema = z.object({
  lines: z.array(CartLineSchema).min(1).max(100),
  customerName: z.string().trim().min(1).max(80),
  customerPhone: indianMobile,
  address: z.string().trim().min(5).max(400),
  notes: z.string().trim().max(300).optional(),
  deliveryFeePaise: paise.optional(),
  idempotencyKey: z.string().uuid().optional(),
});
/** Manual entry when the partner tablet shows an order but the webhook is not live (or is down). */
const ManualSchema = z.object({
  channel: z.enum(['SWIGGY', 'ZOMATO']),
  externalOrderId: z.string().trim().min(1).max(64),
  customerName: z.string().trim().max(80).optional(),
  customerPhone: z.string().trim().max(20).optional(),
  address: z.string().trim().max(400).optional(),
  lines: z.array(z.object({ name: z.string().trim().min(1).max(80), quantity: z.number().int().min(1).max(100), unitPricePaise: paise })).min(1).max(100),
  deliveryFeePaise: paise.default(0),
  discountPaise: paise.default(0),
  notes: z.string().trim().max(300).optional(),
});
const RejectSchema = z.object({ reason: z.string().trim().min(2).max(200) });
const AssignSchema = z.union([
  z.object({ riderStaffId: z.string().uuid() }),
  z.object({ riderName: z.string().trim().min(1).max(80), riderPhone: indianMobile.optional() }),
]);
const SettingsSchema = z.object({ deliveryFeePaise: paise });
const InboxQuery = z.object({ view: z.enum(['active', 'today']).default('active'), channel: z.enum(['OWN', 'SWIGGY', 'ZOMATO']).optional() });
const ChannelParam = z.enum(['swiggy', 'zomato']);

const hash = (s: string) => createHash('sha256').update(s).digest();

async function config(tx: Tx, tenantId: string) {
  const row = await tx.moduleConfiguration.findUnique({ where: { tenantId_moduleId: { tenantId, moduleId: MODULE_ID } } });
  return (row?.config ?? {}) as { deliveryFeePaise?: number; secrets?: Record<string, string> };
}
async function saveConfig(tx: Tx, tenantId: string, patch: object) {
  const current = await config(tx, tenantId);
  await tx.moduleConfiguration.upsert({
    where: { tenantId_moduleId: { tenantId, moduleId: MODULE_ID } },
    create: { tenantId, moduleId: MODULE_ID, config: { ...current, ...patch } as Prisma.InputJsonValue },
    update: { config: { ...current, ...patch } as Prisma.InputJsonValue, version: { increment: 1 } },
  });
}
const today = async (tx: Tx, tenantId: string) => localDate((await tx.tenant.findUniqueOrThrow({ where: { id: tenantId } })).timezone);

/** Delivery inbox and dispatch (staff). Tenant from X-Xeva-Tenant; X-Xeva-Branch scopes the inbox. */
@Controller('delivery')
@ForModule(MODULE_ID)
export class DeliveryController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly delivery: DeliveryService,
    private readonly orders: OrdersService,
    private readonly audit: AuditService,
  ) {}

  /** Own, Swiggy and Zomato orders side by side, oldest first. */
  @Get('inbox')
  @TenantScoped('delivery.view')
  inbox(@Tenant() ctx: TenantContext, @Query() q: unknown) {
    const { view, channel } = parse(InboxQuery, q);
    return this.prisma.withTenant(ctx, async (tx) => {
      const deliveries = await tx.delivery.findMany({
        where: {
          tenantId: ctx.tenantId,
          ...(ctx.branchId ? { branchId: ctx.branchId } : {}),
          ...(channel ? { channel } : {}),
          ...(view === 'active'
            ? { status: { in: ACTIVE_DISPATCH } }
            : { orderId: { in: (await tx.order.findMany({ where: { tenantId: ctx.tenantId, type: 'DELIVERY', serviceDate: new Date(await today(tx, ctx.tenantId)) }, select: { id: true } })).map((o) => o.id) } }),
        },
        orderBy: { createdAt: 'asc' },
        take: 200,
      });
      const orders = await tx.order.findMany({ where: { id: { in: deliveries.map((d) => d.orderId) } }, include: { items: true } });
      return deliveries.map(({ rawPayload: _raw, ...d }) => ({ ...d, order: orders.find((o) => o.id === d.orderId) }));
    });
  }

  /** Own delivery order taken by phone/WhatsApp. Accepted straight away; collect payment at the POS. */
  @Post('orders')
  @TenantScoped('delivery.manage', 'orders.create')
  createOwn(@Tenant() ctx: TenantContext, @Body() body: unknown) {
    const input = parse(OwnOrderSchema, body);
    return this.prisma.withTenant(ctx, async (tx) => {
      if (!(await isFeatureEnabled(tx, ctx.tenantId, MODULE_ID, 'own_delivery'))) throw httpError(HttpStatus.FORBIDDEN, 'FEATURE_DISABLED', 'Own delivery is switched off');
      if (input.idempotencyKey) {
        await lockIdempotencyKey(tx, ctx.tenantId, input.idempotencyKey);
        const again = await tx.order.findUnique({ where: { tenantId_idempotencyKey: { tenantId: ctx.tenantId, idempotencyKey: input.idempotencyKey } } });
        if (again) return this.delivery.forOrder(tx, ctx, again.id);
      }
      const fee = input.deliveryFeePaise ?? (await config(tx, ctx.tenantId)).deliveryFeePaise ?? 0;
      const order = await this.orders.create(
        tx,
        ctx,
        { type: 'DELIVERY', source: 'DELIVERY', branchId: ctx.branchId, lines: input.lines, customerName: input.customerName, customerPhone: input.customerPhone, notes: input.notes, deliveryFeePaise: fee, idempotencyKey: input.idempotencyKey },
        await today(tx, ctx.tenantId),
      );
      const d = await tx.delivery.create({
        data: { tenantId: ctx.tenantId, branchId: order.branchId, orderId: order.id, channel: 'OWN', customerName: input.customerName, customerPhone: input.customerPhone, address: input.address },
      });
      return this.delivery.accept(tx, ctx, d);
    });
  }

  @Post('aggregator-orders')
  @TenantScoped('delivery.manage')
  manual(@Tenant() ctx: TenantContext, @Body() body: unknown) {
    const { channel, ...input } = parse(ManualSchema, body);
    return this.prisma.withTenant(ctx, async (tx) => {
      const d = await this.delivery.ingest(tx, ctx, channel, { ...input, event: 'placed' }, await today(tx, ctx.tenantId));
      await this.audit.record(tx, ctx, { action: 'delivery.manual_entry', entityType: 'Delivery', entityId: d.id, metadata: { channel, externalOrderId: input.externalOrderId } });
      return d;
    });
  }

  @Post(':orderId/accept')
  @HttpCode(HttpStatus.OK)
  @TenantScoped('delivery.manage')
  accept(@Tenant() ctx: TenantContext, @Param('orderId', ParseUUIDPipe) id: string) {
    return this.prisma.withTenant(ctx, async (tx) => this.delivery.accept(tx, ctx, await this.delivery.forOrder(tx, ctx, id)));
  }

  @Post(':orderId/reject')
  @HttpCode(HttpStatus.OK)
  @TenantScoped('delivery.manage')
  reject(@Tenant() ctx: TenantContext, @Param('orderId', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const { reason } = parse(RejectSchema, body);
    return this.prisma.withTenant(ctx, async (tx) => this.delivery.reject(tx, ctx, await this.delivery.forOrder(tx, ctx, id), reason));
  }

  @Post(':orderId/ready')
  @HttpCode(HttpStatus.OK)
  @TenantScoped('delivery.manage')
  ready(@Tenant() ctx: TenantContext, @Param('orderId', ParseUUIDPipe) id: string) {
    return this.prisma.withTenant(ctx, async (tx) => this.delivery.ready(tx, ctx, await this.delivery.forOrder(tx, ctx, id)));
  }

  @Post(':orderId/assign')
  @HttpCode(HttpStatus.OK)
  @TenantScoped('delivery.manage')
  assign(@Tenant() ctx: TenantContext, @Param('orderId', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const input = parse(AssignSchema, body);
    return this.prisma.withTenant(ctx, async (tx) => {
      let rider: { riderName: string; riderPhone?: string; riderStaffId?: string };
      if ('riderStaffId' in input) {
        // A rider from the Staff module: name and phone come from the staff record.
        const m = await tx.staffMember.findFirst({ where: { id: input.riderStaffId, tenantId: ctx.tenantId, isActive: true, ...inBranchOrShared(ctx) } });
        if (!m) throw httpError(HttpStatus.BAD_REQUEST, 'STAFF_NOT_FOUND', 'Rider not found in staff records');
        rider = { riderName: m.fullName, riderPhone: m.phone ?? undefined, riderStaffId: m.id };
      } else rider = input;
      return this.delivery.assign(tx, await this.delivery.forOrder(tx, ctx, id), rider);
    });
  }

  @Post(':orderId/picked-up')
  @HttpCode(HttpStatus.OK)
  @TenantScoped('delivery.manage')
  pickedUp(@Tenant() ctx: TenantContext, @Param('orderId', ParseUUIDPipe) id: string) {
    return this.prisma.withTenant(ctx, async (tx) => this.delivery.pickedUp(tx, ctx, await this.delivery.forOrder(tx, ctx, id)));
  }

  @Post(':orderId/delivered')
  @HttpCode(HttpStatus.OK)
  @TenantScoped('delivery.manage')
  delivered(@Tenant() ctx: TenantContext, @Param('orderId', ParseUUIDPipe) id: string) {
    return this.prisma.withTenant(ctx, async (tx) => this.delivery.delivered(tx, await this.delivery.forOrder(tx, ctx, id)));
  }

  @Get('settings')
  @TenantScoped('delivery.view')
  settings(@Tenant() ctx: TenantContext) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const c = await config(tx, ctx.tenantId);
      const channels = await Promise.all(
        (['swiggy', 'zomato'] as const).map(async (ch) => ({
          channel: ch,
          enabled: await isFeatureEnabled(tx, ctx.tenantId, MODULE_ID, ch),
          secretSet: !!c.secrets?.[ch],
          webhookPath: `/api/v1/public/aggregators/${ch}/${(await tx.tenant.findUniqueOrThrow({ where: { id: ctx.tenantId } })).slug}/orders`,
        })),
      );
      return { deliveryFeePaise: c.deliveryFeePaise ?? 0, channels };
    });
  }

  @Put('settings')
  @TenantScoped('delivery.manage')
  saveSettings(@Tenant() ctx: TenantContext, @Body() body: unknown) {
    const input = parse(SettingsSchema, body);
    return this.prisma.withTenant(ctx, async (tx) => {
      await saveConfig(tx, ctx.tenantId, input);
      return input;
    });
  }

  /** New webhook secret for a partner. Shown once; only its hash is stored. Rotating invalidates the old one. */
  @Post('channels/:channel/secret')
  @TenantScoped('delivery.manage')
  rotateSecret(@Tenant() ctx: TenantContext, @Param('channel') raw: string) {
    const channel = parse(ChannelParam, raw);
    return this.prisma.withTenant(ctx, async (tx) => {
      const secret = randomBytes(24).toString('base64url');
      const c = await config(tx, ctx.tenantId);
      await saveConfig(tx, ctx.tenantId, { secrets: { ...(c.secrets ?? {}), [channel]: hash(secret).toString('hex') } });
      await this.audit.record(tx, ctx, { action: 'delivery.webhook_secret_rotated', entityType: 'ModuleConfiguration', metadata: { channel } });
      return { channel, secret };
    });
  }
}

/**
 * Aggregator webhooks: POST /public/aggregators/{swiggy|zomato}/{restaurant-slug}/orders[?branch=CODE]
 * with header X-Xeva-Webhook-Secret. One URL per outlet. The real partner signature scheme
 * replaces the shared secret once the partner onboarding gives us their spec.
 */
@Public()
@Controller('public/aggregators/:channel/:slug')
export class AggregatorWebhookController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly delivery: DeliveryService,
  ) {}

  @Post('orders')
  @HttpCode(HttpStatus.OK)
  receive(
    @Param('channel') raw: string,
    @Param('slug') slug: string,
    @Query('branch') branchCode: string | undefined,
    @Headers('x-xeva-webhook-secret') secret: string | undefined,
    @Ip() ip: string,
    @Body() body: unknown,
  ) {
    const ch = ChannelParam.safeParse(raw);
    if (!ch.success) throw notFound();
    rateLimit(`hook:${slug}:${ip}`, 300);
    return withPublicTenant(this.prisma, slug, [MODULE_ID], async (tx, tenant, { today }) => {
      const stored = (await config(tx, tenant.id)).secrets?.[ch.data];
      if (!(await isFeatureEnabled(tx, tenant.id, MODULE_ID, ch.data)) || !stored) throw notFound();
      if (!secret || !timingSafeEqual(hash(secret), Buffer.from(stored, 'hex'))) {
        throw httpError(HttpStatus.UNAUTHORIZED, 'BAD_WEBHOOK_SECRET', 'Webhook secret does not match');
      }
      const branch = branchCode ? await tx.branch.findFirst({ where: { tenantId: tenant.id, code: branchCode, isActive: true, deletedAt: null } }) : null;
      if (branchCode && !branch) throw notFound();
      const channel = ch.data.toUpperCase() as Channel;
      let event;
      try {
        event = ADAPTERS[channel].normalize(body);
      } catch (e) {
        if (e instanceof PayloadError) throw httpError(HttpStatus.BAD_REQUEST, 'BAD_PAYLOAD', e.message);
        throw e;
      }
      const d = await this.delivery.ingest(tx, { tenantId: tenant.id, correlationId: randomUUID(), branchId: branch?.id }, channel, event, today, body);
      return { deliveryId: d.id, status: d.status };
    });
  }
}
