import { Body, Controller, Delete, Get, Header, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { inBranch } from '../../common/branch-scope';
import { Tenant, TenantContext } from '../../common/context';
import { httpError, parse } from '../../common/http';
import { AuditService } from '../../core/audit/audit.service';
import { ForModule, TenantScoped } from '../../core/tenancy/tenant.guard';
import { isFeatureEnabled } from '../../module-registry/module-registry.service';
import { PrismaService, Tx } from '../../prisma/prisma.service';
import { localDate } from '../digital-token/token.service';
import { dateRange } from '../multi-branch/multi-branch';

const MODULE_ID = 'finance';
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const paise = z.number().int().min(0).max(1_000_000_000);
const METHODS = ['CASH', 'UPI', 'CARD', 'ONLINE'] as const;

const ExpenseSchema = z.object({
  spentOn: day.optional(),
  category: z.string().trim().min(2).max(40),
  description: z.string().trim().max(200).optional(),
  amountPaise: paise.min(1),
  method: z.enum(METHODS),
  reference: z.string().trim().max(60).optional(),
});
const CashUpSchema = z.object({ date: day.optional(), openingFloatPaise: paise, countedPaise: paise, note: z.string().trim().max(200).optional() });
const DayQuery = z.object({ date: day.optional() });
/** Supplies through Swiggy/Zomato: the operator pays the GST under s.9(5) CGST Act, so the restaurant reports them untaxed. */
const ECO_SOURCES = ['SWIGGY', 'ZOMATO'];

const sum = <T>(rows: T[], f: (r: T) => number) => rows.reduce((s, r) => s + f(r), 0);
const rupees = (p: number) => (p / 100).toFixed(2);
const csvCell = (v: string | number) => (typeof v === 'string' && /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : String(v));

/** Expenses, daily cash-up, profit (sales − purchases − expenses) and the GST summary export. */
@Controller('finance')
@ForModule(MODULE_ID)
export class FinanceController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  private branch(ctx: TenantContext) {
    return inBranch(ctx);
  }

  private async feature(tx: Tx, tenantId: string, key: string, label: string) {
    if (!(await isFeatureEnabled(tx, tenantId, MODULE_ID, key))) throw httpError(HttpStatus.FORBIDDEN, 'FEATURE_DISABLED', `${label} is switched off`);
  }

  // ─── Expenses ───

  @Get('expenses')
  @TenantScoped('finance.view')
  expenses(@Tenant() ctx: TenantContext, @Query() q: unknown) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const r = await dateRange(tx, ctx.tenantId, q);
      return tx.expense.findMany({ where: { tenantId: ctx.tenantId, voidedAt: null, spentOn: { gte: r.gte, lte: r.lte }, ...this.branch(ctx) }, orderBy: [{ spentOn: 'desc' }, { createdAt: 'desc' }] });
    });
  }

  @Post('expenses')
  @TenantScoped('finance.manage')
  addExpense(@Tenant() ctx: TenantContext, @Body() body: unknown) {
    const input = parse(ExpenseSchema, body);
    return this.prisma.withTenant(ctx, async (tx) => {
      await this.feature(tx, ctx.tenantId, 'expenses', 'Expenses');
      const spentOn = new Date(input.spentOn ?? localDate((await tx.tenant.findUniqueOrThrow({ where: { id: ctx.tenantId } })).timezone));
      const e = await tx.expense.create({ data: { tenantId: ctx.tenantId, branchId: ctx.branchId, ...input, spentOn, createdById: ctx.userId } });
      await this.audit.record(tx, ctx, { action: 'expense.recorded', entityType: 'Expense', entityId: e.id, after: e });
      return e;
    });
  }

  @Delete('expenses/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @TenantScoped('finance.manage')
  async voidExpense(@Tenant() ctx: TenantContext, @Param('id', ParseUUIDPipe) id: string) {
    await this.prisma.withTenant(ctx, async (tx) => {
      const before = await tx.expense.findFirst({ where: { id, tenantId: ctx.tenantId, voidedAt: null, ...this.branch(ctx) } });
      if (!before) throw httpError(HttpStatus.NOT_FOUND, 'EXPENSE_NOT_FOUND', 'Expense not found');
      // Conditional: voiding twice at once records one void, not two audit entries over one row.
      const { count } = await tx.expense.updateMany({ where: { id, voidedAt: null }, data: { voidedAt: new Date() } });
      if (count !== 1) throw httpError(HttpStatus.NOT_FOUND, 'EXPENSE_NOT_FOUND', 'Expense not found');
      const after = await tx.expense.findUniqueOrThrow({ where: { id } });
      await this.audit.record(tx, ctx, { action: 'expense.voided', entityType: 'Expense', entityId: id, before, after });
    });
  }

  // ─── Daily cash-up ───

  /** What the till should hold for a day (before the opening float), and the saved count if any. */
  @Get('cash-up')
  @TenantScoped('finance.view')
  cashUp(@Tenant() ctx: TenantContext, @Query() q: unknown) {
    const { date } = parse(DayQuery, q);
    return this.prisma.withTenant(ctx, async (tx) => {
      const d = date ?? localDate((await tx.tenant.findUniqueOrThrow({ where: { id: ctx.tenantId } })).timezone);
      const saved = await tx.cashUp.findFirst({ where: { tenantId: ctx.tenantId, date: new Date(d), branchId: ctx.branchId ?? null } });
      return { date: d, ...(await this.cashFlows(tx, ctx, d)), saved };
    });
  }

  @Post('cash-up')
  @TenantScoped('finance.manage')
  closeTill(@Tenant() ctx: TenantContext, @Body() body: unknown) {
    const input = parse(CashUpSchema, body);
    return this.prisma.withTenant(ctx, async (tx) => {
      await this.feature(tx, ctx.tenantId, 'cash_up', 'Daily cash-up');
      const d = input.date ?? localDate((await tx.tenant.findUniqueOrThrow({ where: { id: ctx.tenantId } })).timezone);
      const where = { tenantId: ctx.tenantId, date: new Date(d), branchId: ctx.branchId ?? null };
      // One count per till per day: serialise concurrent closes (cash_ups has no unique key over a nullable branch).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`cash_up:${ctx.tenantId}:${ctx.branchId ?? 'all'}:${d}`}))`;
      if (await tx.cashUp.findFirst({ where })) throw httpError(HttpStatus.CONFLICT, 'ALREADY_CASHED_UP', `The till for ${d} is already counted`);
      const f = await this.cashFlows(tx, ctx, d);
      const expectedPaise = input.openingFloatPaise + f.cashSalesPaise - f.cashPaidOutPaise;
      const c = await tx.cashUp.create({
        data: { ...where, openingFloatPaise: input.openingFloatPaise, cashSalesPaise: f.cashSalesPaise, cashPaidOutPaise: f.cashPaidOutPaise, expectedPaise, countedPaise: input.countedPaise, variancePaise: input.countedPaise - expectedPaise, note: input.note, closedById: ctx.userId },
      });
      await this.audit.record(tx, ctx, { action: 'cash_up.closed', entityType: 'CashUp', entityId: c.id, after: c });
      return c;
    });
  }

  @Get('cash-ups')
  @TenantScoped('finance.view')
  cashUps(@Tenant() ctx: TenantContext, @Query() q: unknown) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const r = await dateRange(tx, ctx.tenantId, q);
      return tx.cashUp.findMany({ where: { tenantId: ctx.tenantId, date: { gte: r.gte, lte: r.lte }, ...this.branch(ctx) }, orderBy: { date: 'desc' } });
    });
  }

  /** Cash taken on the day's bills minus cash paid out (expenses; supplier payments when no branch is selected, as they are not per branch). */
  private async cashFlows(tx: Tx, ctx: TenantContext, d: string) {
    const date = new Date(d);
    const [payments, expenses, supplier] = await Promise.all([
      tx.payment.findMany({ where: { tenantId: ctx.tenantId, method: 'CASH', refundedAt: null, order: { serviceDate: date, ...this.branch(ctx) } } }),
      tx.expense.findMany({ where: { tenantId: ctx.tenantId, method: 'CASH', voidedAt: null, spentOn: date, ...this.branch(ctx) } }),
      ctx.branchId ? Promise.resolve([]) : tx.supplierPayment.findMany({ where: { tenantId: ctx.tenantId, method: 'CASH', paidOn: date } }),
    ]);
    const cashExpensesPaise = sum(expenses, (e) => e.amountPaise);
    const cashSupplierPaymentsPaise = sum(supplier, (p) => p.amountPaise);
    return { cashSalesPaise: sum(payments, (p) => p.amountPaise), cashExpensesPaise, cashSupplierPaymentsPaise, cashPaidOutPaise: cashExpensesPaise + cashSupplierPaymentsPaise };
  }

  // ─── Profit ───

  /** Sales (net of discounts and GST, plus delivery fees) minus goods purchased minus expenses. */
  @Get('profit')
  @TenantScoped('finance.view')
  profit(@Tenant() ctx: TenantContext, @Query() q: unknown) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const r = await dateRange(tx, ctx.tenantId, q);
      const between = { gte: r.gte, lte: r.lte };
      const [orders, receipts, expenses] = await Promise.all([
        tx.order.aggregate({ where: { tenantId: ctx.tenantId, paymentStatus: 'PAID', serviceDate: between, ...this.branch(ctx) }, _count: { _all: true }, _sum: { subtotalPaise: true, discountPaise: true, deliveryFeePaise: true } }),
        tx.goodsReceipt.aggregate({ where: { tenantId: ctx.tenantId, receivedOn: between, ...this.branch(ctx) }, _sum: { subtotalPaise: true } }),
        tx.expense.groupBy({ by: ['category'], where: { tenantId: ctx.tenantId, voidedAt: null, spentOn: between, ...this.branch(ctx) }, _sum: { amountPaise: true } }),
      ]);
      const netSalesPaise = (orders._sum.subtotalPaise ?? 0) - (orders._sum.discountPaise ?? 0);
      const deliveryFeesPaise = orders._sum.deliveryFeePaise ?? 0;
      const purchasesPaise = receipts._sum.subtotalPaise ?? 0;
      const byCategory = expenses.map((e) => ({ category: e.category, amountPaise: e._sum.amountPaise ?? 0 })).sort((a, b) => b.amountPaise - a.amountPaise);
      const expensesPaise = sum(byCategory, (e) => e.amountPaise);
      const grossProfitPaise = netSalesPaise + deliveryFeesPaise - purchasesPaise;
      return { from: r.from, to: r.to, orders: orders._count._all, netSalesPaise, deliveryFeesPaise, purchasesPaise, grossProfitPaise, expensesPaise, expensesByCategory: byCategory, netProfitPaise: grossProfitPaise - expensesPaise };
    });
  }

  // ─── GST summary (CSV) ───

  /**
   * Outward supplies by day and GST rate, for GSTR-1/3B preparation. Restaurant GST is intra-state,
   * so tax is split equally into CGST and SGST. Discounts reduce the taxable value line by line the
   * same way the bill does; Swiggy/Zomato orders are listed separately as s.9(5) supplies.
   */
  @Get('gst-summary.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="gst-summary.csv"')
  @TenantScoped('finance.view')
  gstCsv(@Tenant() ctx: TenantContext, @Query() q: unknown) {
    return this.prisma.withTenant(ctx, async (tx) => {
      await this.feature(tx, ctx.tenantId, 'gst_export', 'GST summary export');
      const r = await dateRange(tx, ctx.tenantId, q);
      const orders = await tx.order.findMany({
        where: { tenantId: ctx.tenantId, paymentStatus: 'PAID', serviceDate: { gte: r.gte, lte: r.lte }, ...this.branch(ctx) },
        include: { items: true },
        orderBy: { serviceDate: 'asc' },
      });
      const rows = new Map<string, { date: string; supply: string; rateBps: number; bills: Set<string>; taxable: number; tax: number }>();
      for (const o of orders) {
        const factor = o.subtotalPaise ? (o.subtotalPaise - o.discountPaise) / o.subtotalPaise : 0;
        const eco = ECO_SOURCES.includes(o.source);
        const groups = new Map<number, { taxable: number; tax: number }>();
        for (const i of o.items) {
          const g = groups.get(i.taxRateBps) ?? { taxable: 0, tax: 0 };
          g.taxable += i.lineTotalPaise;
          g.tax += Math.round((i.lineTotalPaise * i.taxRateBps) / 10_000);
          groups.set(i.taxRateBps, g);
        }
        const scaled = [...groups].map(([rateBps, g]) => ({ rateBps, taxable: Math.round(g.taxable * factor), tax: Math.round(g.tax * factor) }));
        // Rounding: make the lines add up to the bill exactly, adjusting the largest group.
        const big = scaled.reduce((a, b) => (b.taxable > a.taxable ? b : a), scaled[0]);
        if (big) {
          big.taxable += o.subtotalPaise - o.discountPaise - sum(scaled, (s) => s.taxable);
          big.tax += o.taxPaise - sum(scaled, (s) => s.tax);
        }
        const date = o.serviceDate.toISOString().slice(0, 10);
        for (const s of scaled) {
          const supply = eco ? `E-commerce operator s.9(5) (${o.source.toLowerCase()})` : 'B2C restaurant';
          const key = `${date}|${supply}|${s.rateBps}`;
          const row = rows.get(key) ?? { date, supply, rateBps: s.rateBps, bills: new Set<string>(), taxable: 0, tax: 0 };
          row.bills.add(o.id);
          row.taxable += s.taxable;
          row.tax += s.tax;
          rows.set(key, row);
        }
      }
      const head = ['Date', 'Supply type', 'GST rate %', 'Bills', 'Taxable value', 'CGST', 'SGST', 'Total tax', 'Invoice value'];
      const lines = [...rows.values()].map((x) => {
        const cgst = Math.floor(x.tax / 2);
        return [x.date, x.supply, (x.rateBps / 100).toString(), x.bills.size, rupees(x.taxable), rupees(cgst), rupees(x.tax - cgst), rupees(x.tax), rupees(x.taxable + x.tax)];
      });
      const totalTaxable = sum([...rows.values()], (x) => x.taxable);
      const totalTax = sum([...rows.values()], (x) => x.tax);
      const totalCgst = sum([...rows.values()], (x) => Math.floor(x.tax / 2));
      lines.push(['Total', '', '', orders.length, rupees(totalTaxable), rupees(totalCgst), rupees(totalTax - totalCgst), rupees(totalTax), rupees(totalTaxable + totalTax)]);
      return [head, ...lines].map((l) => l.map(csvCell).join(',')).join('\n') + '\n';
    });
  }
}
