import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Put, Query } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { assertSameBranch, inBranch } from '../../common/branch-scope';
import { Tenant, TenantContext } from '../../common/context';
import { httpError, parse } from '../../common/http';
import { AuditService } from '../../core/audit/audit.service';
import { ForModule, TenantScoped } from '../../core/tenancy/tenant.guard';
import { isFeatureEnabled } from '../../module-registry/module-registry.service';
import { PrismaService, Tx } from '../../prisma/prisma.service';
import { localDate } from '../digital-token/token.service';

const MODULE_ID = 'multi_branch';
const paise = z.number().int().min(0).max(10_000_000);
const OverrideSchema = z.object({
  pricePaise: paise.nullable().optional(),
  isAvailable: z.boolean().nullable().optional(),
  variantPrices: z.record(z.string().uuid(), paise).optional(),
});
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const RangeQuery = z.object({ from: day.optional(), to: day.optional() });

/** Inclusive date range in the restaurant's calendar; defaults to today. */
export async function dateRange(tx: Tx, tenantId: string, q: unknown) {
  const r = parse(RangeQuery, q);
  const today = localDate((await tx.tenant.findUniqueOrThrow({ where: { id: tenantId } })).timezone);
  const from = r.from ?? r.to ?? today;
  const to = r.to ?? (r.from ? today : from);
  if (from > to) throw httpError(HttpStatus.BAD_REQUEST, 'INVALID_RANGE', '"from" must not be after "to"');
  return { from, to, gte: new Date(from), lte: new Date(to) };
}

/**
 * Multi-Branch Management: per-branch menu prices/availability over one central menu, and sales
 * reports per branch plus the whole group. The branch switcher in the admin sends X-Xeva-Branch,
 * which scopes orders, POS and menu prices everywhere else.
 */
@Controller('multi-branch')
@ForModule(MODULE_ID)
export class MultiBranchController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Get('branches/:branchId/overrides')
  @TenantScoped('menu.view')
  overrides(@Tenant() ctx: TenantContext, @Param('branchId', ParseUUIDPipe) branchId: string) {
    assertSameBranch(ctx, branchId);
    return this.prisma.withTenant(ctx, async (tx) => {
      await this.branch(tx, ctx.tenantId, branchId);
      return tx.menuItemBranchOverride.findMany({ where: { tenantId: ctx.tenantId, branchId } });
    });
  }

  @Put('branches/:branchId/overrides/:menuItemId')
  @TenantScoped('menu.modify')
  setOverride(
    @Tenant() ctx: TenantContext,
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Param('menuItemId', ParseUUIDPipe) menuItemId: string,
    @Body() body: unknown,
  ) {
    const input = parse(OverrideSchema, body);
    assertSameBranch(ctx, branchId);
    return this.prisma.withTenant(ctx, async (tx) => {
      await this.branch(tx, ctx.tenantId, branchId);
      const item = await tx.menuItem.findFirst({ where: { id: menuItemId, tenantId: ctx.tenantId, deletedAt: null }, include: { variants: true } });
      if (!item) throw httpError(HttpStatus.NOT_FOUND, 'ITEM_NOT_FOUND', 'Menu item not found');
      const priced = input.pricePaise !== undefined || input.variantPrices !== undefined;
      if (priced && !(await isFeatureEnabled(tx, ctx.tenantId, MODULE_ID, 'branch_pricing'))) {
        throw httpError(HttpStatus.FORBIDDEN, 'FEATURE_DISABLED', 'Branch pricing is switched off');
      }
      if (input.variantPrices && Object.keys(input.variantPrices).some((id) => !item.variants.some((v) => v.id === id))) {
        throw httpError(HttpStatus.BAD_REQUEST, 'INVALID_VARIANT', `Unknown option for ${item.name}`);
      }
      const data = {
        ...(input.pricePaise !== undefined ? { pricePaise: input.pricePaise } : {}),
        ...(input.isAvailable !== undefined ? { isAvailable: input.isAvailable } : {}),
        ...(input.variantPrices ? { variantPrices: input.variantPrices as Prisma.InputJsonValue } : {}),
      };
      const row = await tx.menuItemBranchOverride.upsert({
        where: { branchId_menuItemId: { branchId, menuItemId } },
        create: { tenantId: ctx.tenantId, branchId, menuItemId, ...data },
        update: data,
      });
      await this.audit.record(tx, ctx, { action: 'menu.branch_override_set', entityType: 'MenuItem', entityId: menuItemId, after: row, metadata: { branchId } });
      return row;
    });
  }

  @Delete('branches/:branchId/overrides/:menuItemId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @TenantScoped('menu.modify')
  async clearOverride(@Tenant() ctx: TenantContext, @Param('branchId', ParseUUIDPipe) branchId: string, @Param('menuItemId', ParseUUIDPipe) menuItemId: string) {
    assertSameBranch(ctx, branchId);
    await this.prisma.withTenant(ctx, async (tx) => {
      await tx.menuItemBranchOverride.deleteMany({ where: { tenantId: ctx.tenantId, branchId, menuItemId } });
      await this.audit.record(tx, ctx, { action: 'menu.branch_override_cleared', entityType: 'MenuItem', entityId: menuItemId, metadata: { branchId } });
    });
  }

  /**
   * Paid sales per branch and for the whole group over a date range (?from=&to=, YYYY-MM-DD).
   * With a branch selected (always so for branch-scoped staff) only that branch is reported.
   */
  @Get('reports/sales')
  @TenantScoped('reports.branches')
  sales(@Tenant() ctx: TenantContext, @Query() q: unknown) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const range = await dateRange(tx, ctx.tenantId, q);
      const [branches, groups] = await Promise.all([
        tx.branch.findMany({ where: { tenantId: ctx.tenantId, deletedAt: null, ...(ctx.branchId ? { id: ctx.branchId } : {}) }, orderBy: { createdAt: 'asc' } }),
        tx.order.groupBy({
          by: ['branchId'],
          where: { tenantId: ctx.tenantId, paymentStatus: 'PAID', serviceDate: { gte: range.gte, lte: range.lte }, ...inBranch(ctx) },
          _count: { _all: true },
          _sum: { subtotalPaise: true, discountPaise: true, taxPaise: true, totalPaise: true, deliveryFeePaise: true },
        }),
      ]);
      const row = (g: (typeof groups)[number] | undefined) => ({
        orders: g?._count._all ?? 0,
        grossSalesPaise: g?._sum.subtotalPaise ?? 0,
        discountsPaise: g?._sum.discountPaise ?? 0,
        netSalesPaise: (g?._sum.subtotalPaise ?? 0) - (g?._sum.discountPaise ?? 0),
        taxPaise: g?._sum.taxPaise ?? 0,
        deliveryFeesPaise: g?._sum.deliveryFeePaise ?? 0,
        totalPaise: g?._sum.totalPaise ?? 0,
      });
      const rows = branches.map((b) => ({ branchId: b.id, code: b.code, name: b.name, ...row(groups.find((g) => g.branchId === b.id)) }));
      const unassigned = groups.find((g) => g.branchId === null);
      if (unassigned) rows.push({ branchId: null as unknown as string, code: '—', name: 'No branch', ...row(unassigned) });
      const combined = rows.reduce(
        (s, r) => {
          for (const k of Object.keys(s) as (keyof typeof s)[]) s[k] += r[k];
          return s;
        },
        { orders: 0, grossSalesPaise: 0, discountsPaise: 0, netSalesPaise: 0, taxPaise: 0, deliveryFeesPaise: 0, totalPaise: 0 },
      );
      return { from: range.from, to: range.to, branches: rows, combined };
    });
  }

  private async branch(tx: Tx, tenantId: string, id: string) {
    const b = await tx.branch.findFirst({ where: { id, tenantId, deletedAt: null } });
    if (!b) throw httpError(HttpStatus.NOT_FOUND, 'BRANCH_NOT_FOUND', 'Branch not found');
    return b;
  }
}
