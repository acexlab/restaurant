import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { Prisma, type PurchaseOrderStatus } from '@prisma/client';
import { z } from 'zod';
import { inBranch } from '../../common/branch-scope';
import { Tenant, TenantContext } from '../../common/context';
import { nextNumber } from '../../common/counters';
import { httpError, indianMobile, parse } from '../../common/http';
import { AuditService } from '../../core/audit/audit.service';
import { ForModule, TenantScoped } from '../../core/tenancy/tenant.guard';
import { isFeatureEnabled } from '../../module-registry/module-registry.service';
import { PrismaService, Tx } from '../../prisma/prisma.service';
import { localDate } from '../digital-token/token.service';

const MODULE_ID = 'procurement';
const D = (n: number | string | Prisma.Decimal) => new Prisma.Decimal(n);
const qty = z.number().positive().max(1_000_000).refine((n) => Math.round(n * 1000) === n * 1000, 'at most 3 decimals');
const paise = z.number().int().min(0).max(100_000_000);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const IngredientSchema = z.object({
  name: z.string().trim().min(1).max(80),
  unit: z.string().trim().min(1).max(12),
  reorderLevel: z.number().min(0).max(1_000_000).optional(),
  isActive: z.boolean().optional(),
});
const AdjustSchema = z.object({ quantity: z.number().min(-1_000_000).max(1_000_000).refine((n) => n !== 0, 'must not be zero'), reason: z.string().trim().min(2).max(200) });
const SupplierSchema = z.object({
  name: z.string().trim().min(1).max(120),
  phone: indianMobile.optional(),
  gstin: z.string().regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, 'invalid GSTIN').optional(),
  address: z.string().trim().max(300).optional(),
  isActive: z.boolean().optional(),
});
const Line = z.object({ ingredientId: z.string().uuid(), quantity: qty, unitCostPaise: paise });
const PoSchema = z.object({ supplierId: z.string().uuid(), expectedOn: day.optional(), notes: z.string().trim().max(300).optional(), lines: z.array(Line).min(1).max(100) });
const GrnSchema = z.object({
  supplierId: z.string().uuid(),
  purchaseOrderId: z.string().uuid().optional(),
  invoiceRef: z.string().trim().max(60).optional(),
  receivedOn: day.optional(),
  taxPaise: paise.default(0),
  lines: z.array(Line).min(1).max(100),
});
const PaySchema = z.object({ amountPaise: paise.refine((n) => n > 0, 'must be positive'), method: z.enum(['CASH', 'UPI', 'CARD', 'ONLINE']), paidOn: day.optional(), reference: z.string().trim().max(64).optional() });
const PoQuery = z.object({ status: z.enum(['DRAFT', 'ORDERED', 'PARTIAL', 'RECEIVED', 'CANCELLED']).optional() });

const lineTotal = (lines: { quantity: number; unitCostPaise: number }[]) => lines.reduce((s, l) => s + Math.round(l.quantity * l.unitCostPaise), 0);
const today = async (tx: Tx, tenantId: string) => localDate((await tx.tenant.findUniqueOrThrow({ where: { id: tenantId } })).timezone);

/** What a supplier has billed (goods received incl. input GST) minus what was paid. */
export async function supplierDues(tx: Tx, tenantId: string) {
  const [suppliers, billed, paid] = await Promise.all([
    tx.supplier.findMany({ where: { tenantId }, orderBy: { name: 'asc' } }),
    tx.goodsReceipt.groupBy({ by: ['supplierId'], where: { tenantId }, _sum: { totalPaise: true } }),
    tx.supplierPayment.groupBy({ by: ['supplierId'], where: { tenantId }, _sum: { amountPaise: true } }),
  ]);
  return suppliers.map((s) => {
    const b = billed.find((x) => x.supplierId === s.id)?._sum.totalPaise ?? 0;
    const p = paid.find((x) => x.supplierId === s.id)?._sum.amountPaise ?? 0;
    return { supplierId: s.id, name: s.name, billedPaise: b, paidPaise: p, duePaise: b - p };
  });
}

/**
 * Purchasing (spec 9.10): suppliers, purchase orders, goods received (which adds ingredient stock)
 * and supplier dues. X-Xeva-Branch scopes stock, purchase orders and receipts to one branch.
 */
@Controller('procurement')
@ForModule(MODULE_ID)
export class ProcurementController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  // ─── Ingredients & stock ───

  @Get('ingredients')
  @TenantScoped('procurement.view')
  listIngredients(@Tenant() ctx: TenantContext) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const rows = await tx.ingredient.findMany({ where: { tenantId: ctx.tenantId, ...inBranch(ctx) }, orderBy: { name: 'asc' } });
      return rows.map((i) => ({ ...i, lowStock: i.isActive && i.stockQty.lte(i.reorderLevel) }));
    });
  }

  @Post('ingredients')
  @TenantScoped('procurement.manage')
  createIngredient(@Tenant() ctx: TenantContext, @Body() body: unknown) {
    const input = parse(IngredientSchema, body);
    return this.prisma.withTenant(ctx, (tx) => tx.ingredient.create({ data: { tenantId: ctx.tenantId, branchId: ctx.branchId, ...input } }));
  }

  @Patch('ingredients/:id')
  @TenantScoped('procurement.manage')
  updateIngredient(@Tenant() ctx: TenantContext, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const input = parse(IngredientSchema.partial(), body);
    return this.prisma.withTenant(ctx, async (tx) => {
      await this.ingredient(tx, ctx, id);
      return tx.ingredient.update({ where: { id }, data: input });
    });
  }

  /** Stock count correction or wastage (negative). Audited. */
  @Post('ingredients/:id/adjust')
  @HttpCode(HttpStatus.OK)
  @TenantScoped('procurement.manage')
  adjust(@Tenant() ctx: TenantContext, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const input = parse(AdjustSchema, body);
    return this.prisma.withTenant(ctx, async (tx) => {
      const before = await this.ingredient(tx, ctx, id);
      // Atomic and never below zero: wastage cannot remove more than is in the store.
      const { count } = await tx.ingredient.updateMany({
        where: { id, ...(input.quantity < 0 ? { stockQty: { gte: D(-input.quantity) } } : {}) },
        data: { stockQty: { increment: D(input.quantity) } },
      });
      if (count !== 1) throw httpError(HttpStatus.CONFLICT, 'INSUFFICIENT_STOCK', `Only ${before.stockQty.toString()} ${before.unit} of ${before.name} in stock`);
      const after = await tx.ingredient.findUniqueOrThrow({ where: { id } });
      await this.audit.record(tx, ctx, { action: 'inventory.adjusted', entityType: 'Ingredient', entityId: id, before: { stockQty: before.stockQty }, after: { stockQty: after.stockQty }, metadata: { reason: input.reason } });
      return after;
    });
  }

  // ─── Suppliers & dues ───

  @Get('suppliers')
  @TenantScoped('procurement.view')
  suppliers(@Tenant() ctx: TenantContext) {
    return this.prisma.withTenant(ctx, (tx) => tx.supplier.findMany({ where: { tenantId: ctx.tenantId }, orderBy: { name: 'asc' } }));
  }

  @Post('suppliers')
  @TenantScoped('procurement.manage')
  createSupplier(@Tenant() ctx: TenantContext, @Body() body: unknown) {
    const input = parse(SupplierSchema, body);
    return this.prisma.withTenant(ctx, (tx) => tx.supplier.create({ data: { tenantId: ctx.tenantId, ...input } }));
  }

  @Patch('suppliers/:id')
  @TenantScoped('procurement.manage')
  updateSupplier(@Tenant() ctx: TenantContext, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const input = parse(SupplierSchema.partial(), body);
    return this.prisma.withTenant(ctx, async (tx) => {
      await this.supplier(tx, ctx.tenantId, id);
      return tx.supplier.update({ where: { id }, data: input });
    });
  }

  @Get('dues')
  @TenantScoped('procurement.view')
  dues(@Tenant() ctx: TenantContext) {
    return this.prisma.withTenant(ctx, (tx) => supplierDues(tx, ctx.tenantId));
  }

  /** Paying a supplier is a finance action: separate from receiving goods (procurement.manage). */
  @Post('suppliers/:id/payments')
  @TenantScoped('finance.manage')
  pay(@Tenant() ctx: TenantContext, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const input = parse(PaySchema, body);
    return this.prisma.withTenant(ctx, async (tx) => {
      if (!(await isFeatureEnabled(tx, ctx.tenantId, MODULE_ID, 'supplier_payments'))) throw httpError(HttpStatus.FORBIDDEN, 'FEATURE_DISABLED', 'Supplier payments are switched off');
      await this.supplier(tx, ctx.tenantId, id);
      // Serialise payments to one supplier so two at once cannot both pass the "not more than due" check.
      await tx.$queryRaw`SELECT id FROM suppliers WHERE id = ${id}::uuid FOR UPDATE`;
      const due = (await supplierDues(tx, ctx.tenantId)).find((d) => d.supplierId === id)!.duePaise;
      if (input.amountPaise > due) throw httpError(HttpStatus.BAD_REQUEST, 'OVERPAYMENT', 'Amount is more than what is due to this supplier');
      const payment = await tx.supplierPayment.create({
        data: { tenantId: ctx.tenantId, supplierId: id, amountPaise: input.amountPaise, method: input.method, reference: input.reference, paidOn: new Date(input.paidOn ?? (await today(tx, ctx.tenantId))), createdById: ctx.userId },
      });
      await this.audit.record(tx, ctx, { action: 'supplier.paid', entityType: 'Supplier', entityId: id, after: payment });
      return payment;
    });
  }

  // ─── Purchase orders ───

  @Get('purchase-orders')
  @TenantScoped('procurement.view')
  orders(@Tenant() ctx: TenantContext, @Query() q: unknown) {
    const { status } = parse(PoQuery, q);
    return this.prisma.withTenant(ctx, (tx) =>
      tx.purchaseOrder.findMany({
        where: { tenantId: ctx.tenantId, ...(status ? { status } : {}), ...inBranch(ctx) },
        include: { lines: true, supplier: { select: { name: true } } },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
    );
  }

  @Post('purchase-orders')
  @TenantScoped('procurement.manage')
  createOrder(@Tenant() ctx: TenantContext, @Body() body: unknown) {
    const input = parse(PoSchema, body);
    return this.prisma.withTenant(ctx, async (tx) => {
      if (!(await isFeatureEnabled(tx, ctx.tenantId, MODULE_ID, 'purchase_orders'))) throw httpError(HttpStatus.FORBIDDEN, 'FEATURE_DISABLED', 'Purchase orders are switched off');
      await this.supplier(tx, ctx.tenantId, input.supplierId, true);
      await this.ingredients(tx, ctx, input.lines.map((l) => l.ingredientId));
      const number = await nextNumber(tx, ctx.tenantId, 'purchase_order', '2000-01-01');
      return tx.purchaseOrder.create({
        data: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          supplierId: input.supplierId,
          number,
          label: `PO-${String(number).padStart(5, '0')}`,
          expectedOn: input.expectedOn ? new Date(input.expectedOn) : null,
          notes: input.notes,
          totalPaise: lineTotal(input.lines),
          createdById: ctx.userId,
          lines: { create: input.lines.map((l) => ({ tenantId: ctx.tenantId, ingredientId: l.ingredientId, quantity: D(l.quantity), unitCostPaise: l.unitCostPaise })) },
        },
        include: { lines: true },
      });
    });
  }

  @Post('purchase-orders/:id/send')
  @HttpCode(HttpStatus.OK)
  @TenantScoped('procurement.manage')
  send(@Tenant() ctx: TenantContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.prisma.withTenant(ctx, (tx) => this.setStatus(tx, ctx, id, ['DRAFT'], 'ORDERED'));
  }

  @Post('purchase-orders/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @TenantScoped('procurement.manage')
  cancel(@Tenant() ctx: TenantContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.prisma.withTenant(ctx, (tx) => this.setStatus(tx, ctx, id, ['DRAFT', 'ORDERED'], 'CANCELLED'));
  }

  // ─── Goods received ───

  @Get('goods-receipts')
  @TenantScoped('procurement.view')
  receipts(@Tenant() ctx: TenantContext) {
    return this.prisma.withTenant(ctx, (tx) =>
      tx.goodsReceipt.findMany({ where: { tenantId: ctx.tenantId, ...inBranch(ctx) }, include: { lines: true }, orderBy: { createdAt: 'desc' }, take: 200 }),
    );
  }

  /** Receive goods (against a purchase order or not): stock goes up, last cost is updated, the supplier is owed. */
  @Post('goods-receipts')
  @TenantScoped('procurement.manage')
  receive(@Tenant() ctx: TenantContext, @Body() body: unknown) {
    const input = parse(GrnSchema, body);
    return this.prisma.withTenant(ctx, async (tx) => {
      await this.supplier(tx, ctx.tenantId, input.supplierId);
      await this.ingredients(tx, ctx, input.lines.map((l) => l.ingredientId));
      let po = null;
      if (input.purchaseOrderId) {
        await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${input.purchaseOrderId}::uuid FOR UPDATE`;
        po = await tx.purchaseOrder.findFirst({ where: { id: input.purchaseOrderId, tenantId: ctx.tenantId, ...inBranch(ctx) }, include: { lines: true } });
        if (!po) throw httpError(HttpStatus.NOT_FOUND, 'PO_NOT_FOUND', 'Purchase order not found');
        if (po.supplierId !== input.supplierId) throw httpError(HttpStatus.BAD_REQUEST, 'SUPPLIER_MISMATCH', 'This purchase order is for another supplier');
        if (!['ORDERED', 'PARTIAL'].includes(po.status)) throw httpError(HttpStatus.CONFLICT, 'PO_NOT_OPEN', `${po.label} is ${po.status.toLowerCase()}`);
        const onPo = new Set(po.lines.map((pl) => pl.ingredientId));
        if (input.lines.some((l) => !onPo.has(l.ingredientId))) {
          throw httpError(HttpStatus.BAD_REQUEST, 'NOT_ON_PO', 'An item is not on this purchase order');
        }
      }
      const subtotalPaise = lineTotal(input.lines);
      const receipt = await tx.goodsReceipt.create({
        data: {
          tenantId: ctx.tenantId,
          branchId: po?.branchId ?? ctx.branchId,
          supplierId: input.supplierId,
          purchaseOrderId: po?.id,
          receivedOn: new Date(input.receivedOn ?? (await today(tx, ctx.tenantId))),
          invoiceRef: input.invoiceRef,
          subtotalPaise,
          taxPaise: input.taxPaise,
          totalPaise: subtotalPaise + input.taxPaise,
          receivedById: ctx.userId,
          lines: { create: input.lines.map((l) => ({ tenantId: ctx.tenantId, ingredientId: l.ingredientId, quantity: D(l.quantity), unitCostPaise: l.unitCostPaise })) },
        },
        include: { lines: true },
      });
      for (const l of input.lines) {
        await tx.ingredient.update({ where: { id: l.ingredientId }, data: { stockQty: { increment: D(l.quantity) }, costPaise: l.unitCostPaise } });
      }
      if (po) {
        let remaining = false;
        for (const pl of po.lines) {
          const got = input.lines.filter((l) => l.ingredientId === pl.ingredientId).reduce((s, l) => s.add(D(l.quantity)), D(0));
          const received = pl.receivedQty.add(got);
          if (got.gt(0)) await tx.purchaseOrderLine.update({ where: { id: pl.id }, data: { receivedQty: received } });
          if (received.lt(pl.quantity)) remaining = true;
        }
        await tx.purchaseOrder.update({ where: { id: po.id }, data: { status: remaining ? 'PARTIAL' : 'RECEIVED' } });
      }
      await this.audit.record(tx, ctx, { action: 'goods.received', entityType: 'GoodsReceipt', entityId: receipt.id, after: { supplierId: input.supplierId, totalPaise: receipt.totalPaise, purchaseOrderId: po?.id ?? null } });
      return receipt;
    });
  }

  private async setStatus(tx: Tx, ctx: TenantContext, id: string, from: PurchaseOrderStatus[], to: 'ORDERED' | 'CANCELLED') {
    const po = await tx.purchaseOrder.findFirst({ where: { id, tenantId: ctx.tenantId, ...inBranch(ctx) } });
    if (!po) throw httpError(HttpStatus.NOT_FOUND, 'PO_NOT_FOUND', 'Purchase order not found');
    const stale = () => httpError(HttpStatus.CONFLICT, 'PO_STATE', `${po.label} is ${po.status.toLowerCase()}`);
    if (!from.includes(po.status)) throw stale();
    // Conditional update: a receipt or another status change that got there first wins.
    const { count } = await tx.purchaseOrder.updateMany({ where: { id, status: { in: from } }, data: { status: to } });
    if (count !== 1) throw httpError(HttpStatus.CONFLICT, 'PO_STATE', `${po.label} was just changed by someone else. Refresh and try again.`);
    return tx.purchaseOrder.findUniqueOrThrow({ where: { id }, include: { lines: true } });
  }

  private async supplier(tx: Tx, tenantId: string, id: string, active = false) {
    const s = await tx.supplier.findFirst({ where: { id, tenantId, ...(active ? { isActive: true } : {}) } });
    if (!s) throw httpError(HttpStatus.NOT_FOUND, 'SUPPLIER_NOT_FOUND', 'Supplier not found');
    return s;
  }

  private async ingredient(tx: Tx, ctx: TenantContext, id: string) {
    const i = await tx.ingredient.findFirst({ where: { id, tenantId: ctx.tenantId, ...inBranch(ctx) } });
    if (!i) throw httpError(HttpStatus.NOT_FOUND, 'INGREDIENT_NOT_FOUND', 'Ingredient not found');
    return i;
  }

  /** Every line's ingredient exists and, with a branch selected, is that branch's stock. */
  private async ingredients(tx: Tx, ctx: TenantContext, ids: string[]) {
    const found = await tx.ingredient.count({ where: { tenantId: ctx.tenantId, ...inBranch(ctx), id: { in: [...new Set(ids)] } } });
    if (found !== new Set(ids).size) throw httpError(HttpStatus.BAD_REQUEST, 'INGREDIENT_NOT_FOUND', 'Unknown ingredient');
  }
}
