import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import type { Prisma, StaffMember } from '@prisma/client';
import { hasPermission } from '@xeva/contracts';
import { z } from 'zod';
import { assertSameBranch, inBranch, inBranchOrShared } from '../../common/branch-scope';
import { Tenant, TenantContext } from '../../common/context';
import { httpError, indianMobile, parse } from '../../common/http';
import { AuditService } from '../../core/audit/audit.service';
import { ForModule, TenantScoped } from '../../core/tenancy/tenant.guard';
import { OutboxService } from '../../integration-engine/outbox.service';
import { isFeatureEnabled } from '../../module-registry/module-registry.service';
import { PrismaService, Tx } from '../../prisma/prisma.service';
import { localDate } from '../digital-token/token.service';
import { dateRange } from '../multi-branch/multi-branch';

const MODULE_ID = 'staff';
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use HH:MM');

const MemberSchema = z.object({
  fullName: z.string().trim().min(1).max(80),
  phone: indianMobile.optional(),
  role: z.string().trim().min(2).max(40),
  branchId: z.string().uuid().nullable().optional(),
  employeeId: z.string().uuid().nullable().optional(),
  monthlySalaryPaise: z.number().int().min(0).max(100_000_000).optional(),
  joinedOn: day.optional(),
  isActive: z.boolean().optional(),
});
const ShiftSchema = z.object({ staffId: z.string().uuid(), date: day, startTime: hhmm, endTime: hhmm, note: z.string().trim().max(120).optional() });
const MarkSchema = z.object({ date: day.optional(), status: z.enum(['PRESENT', 'ABSENT', 'LEAVE', 'HALF_DAY']), note: z.string().trim().max(200).optional() });
const MembersQuery = z.object({ role: z.string().trim().max(40).optional() });
const DayQuery = z.object({ date: day.optional() });

const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
/** [start, end) in minutes of the day; overnight shifts end after 1440. */
const span = (s: { startTime: string; endTime: string }) => {
  const a = minutes(s.startTime);
  const b = minutes(s.endTime);
  return [a, b <= a ? b + 1440 : b] as const;
};
const today = async (tx: Tx, tenantId: string) => localDate((await tx.tenant.findUniqueOrThrow({ where: { id: tenantId } })).timezone);

/** Salaries are for whoever manages staff records; attendance viewers (managers) see the rest. */
function visible<T extends Pick<StaffMember, 'monthlySalaryPaise'>>(ctx: TenantContext, m: T): T {
  return hasPermission(ctx.permissions, 'staff.manage') ? m : { ...m, monthlySalaryPaise: null };
}

/** Staff records (roles, branch, salary), weekly shifts and daily attendance with check-in/out. */
@Controller('staff')
@ForModule(MODULE_ID)
export class StaffController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  /** Staff of the selected branch plus group-wide staff (no branch). */
  private branchScope(ctx: TenantContext): Prisma.StaffMemberWhereInput {
    return inBranchOrShared(ctx);
  }

  @Get('members')
  @TenantScoped('staff.attendance.view')
  members(@Tenant() ctx: TenantContext, @Query() q: unknown) {
    const { role } = parse(MembersQuery, q);
    return this.prisma.withTenant(ctx, async (tx) =>
      (
        await tx.staffMember.findMany({
          where: { tenantId: ctx.tenantId, ...this.branchScope(ctx), ...(role ? { role: { equals: role, mode: 'insensitive' }, isActive: true } : {}) },
          orderBy: [{ isActive: 'desc' }, { fullName: 'asc' }],
        })
      ).map((m) => visible(ctx, m)),
    );
  }

  @Post('members')
  @TenantScoped('staff.manage')
  create(@Tenant() ctx: TenantContext, @Body() body: unknown) {
    const input = parse(MemberSchema, body);
    assertSameBranch(ctx, input.branchId);
    return this.prisma.withTenant(ctx, async (tx) => {
      await this.checkLinks(tx, ctx.tenantId, input);
      const m = await tx.staffMember.create({ data: { tenantId: ctx.tenantId, ...input, branchId: input.branchId ?? ctx.branchId, joinedOn: input.joinedOn ? new Date(input.joinedOn) : null } });
      await this.audit.record(tx, ctx, { action: 'staff.created', entityType: 'StaffMember', entityId: m.id, after: m });
      return m;
    });
  }

  @Patch('members/:id')
  @TenantScoped('staff.manage')
  update(@Tenant() ctx: TenantContext, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const input = parse(MemberSchema.partial(), body);
    assertSameBranch(ctx, input.branchId);
    return this.prisma.withTenant(ctx, async (tx) => {
      const before = await this.member(tx, ctx, id);
      await this.checkLinks(tx, ctx.tenantId, input);
      const after = await tx.staffMember.update({ where: { id }, data: { ...input, ...(input.joinedOn ? { joinedOn: new Date(input.joinedOn) } : {}) } });
      await this.audit.record(tx, ctx, { action: 'staff.updated', entityType: 'StaffMember', entityId: id, before, after });
      return after;
    });
  }

  // ─── Shifts ───

  @Get('shifts')
  @TenantScoped('staff.attendance.view')
  shifts(@Tenant() ctx: TenantContext, @Query() q: unknown) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const r = await dateRange(tx, ctx.tenantId, q);
      return tx.staffShift.findMany({
        where: { tenantId: ctx.tenantId, date: { gte: r.gte, lte: r.lte }, ...inBranch(ctx) },
        include: { staff: { select: { fullName: true, role: true } } },
        orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
      });
    });
  }

  @Post('shifts')
  @TenantScoped('staff.manage')
  addShift(@Tenant() ctx: TenantContext, @Body() body: unknown) {
    const input = parse(ShiftSchema, body);
    return this.prisma.withTenant(ctx, async (tx) => {
      if (!(await isFeatureEnabled(tx, ctx.tenantId, MODULE_ID, 'shift_scheduling'))) throw httpError(HttpStatus.FORBIDDEN, 'FEATURE_DISABLED', 'Shift scheduling is switched off');
      const m = await this.member(tx, ctx, input.staffId);
      if (!m.isActive) throw httpError(HttpStatus.CONFLICT, 'STAFF_INACTIVE', `${m.fullName} is no longer active`);
      const [a, b] = span(input);
      const same = await tx.staffShift.findMany({ where: { tenantId: ctx.tenantId, staffId: input.staffId, date: new Date(input.date) } });
      if (same.some((s) => { const [c, d] = span(s); return a < d && c < b; })) {
        throw httpError(HttpStatus.CONFLICT, 'SHIFT_OVERLAP', `${m.fullName} already has a shift then`);
      }
      return tx.staffShift.create({ data: { tenantId: ctx.tenantId, staffId: m.id, branchId: ctx.branchId ?? m.branchId, date: new Date(input.date), startTime: input.startTime, endTime: input.endTime, note: input.note } });
    });
  }

  @Delete('shifts/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @TenantScoped('staff.manage')
  async removeShift(@Tenant() ctx: TenantContext, @Param('id', ParseUUIDPipe) id: string) {
    await this.prisma.withTenant(ctx, async (tx) => {
      const { count } = await tx.staffShift.deleteMany({ where: { id, tenantId: ctx.tenantId, ...inBranch(ctx) } });
      if (!count) throw httpError(HttpStatus.NOT_FOUND, 'SHIFT_NOT_FOUND', 'Shift not found');
    });
  }

  // ─── Attendance ───

  /** The day's register: every active staff member with their shifts and attendance. */
  @Get('attendance')
  @TenantScoped('staff.attendance.view')
  register(@Tenant() ctx: TenantContext, @Query() q: unknown) {
    const { date } = parse(DayQuery, q);
    return this.prisma.withTenant(ctx, async (tx) => {
      const d = new Date(date ?? (await today(tx, ctx.tenantId)));
      const members = await tx.staffMember.findMany({
        where: { tenantId: ctx.tenantId, isActive: true, ...this.branchScope(ctx) },
        include: { shifts: { where: { date: d } }, attendance: { where: { date: d } } },
        orderBy: { fullName: 'asc' },
      });
      return members.map(({ shifts, attendance, ...m }) => ({ ...visible(ctx, m), shifts, attendance: attendance[0] ?? null }));
    });
  }

  @Post('attendance/:staffId/check-in')
  @HttpCode(HttpStatus.OK)
  @TenantScoped('staff.attendance.modify')
  checkIn(@Tenant() ctx: TenantContext, @Param('staffId', ParseUUIDPipe) staffId: string) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const m = await this.member(tx, ctx, staffId);
      const date = new Date(await today(tx, ctx.tenantId));
      const existing = await tx.attendance.findUnique({ where: { staffId_date: { staffId, date } } });
      if (existing?.checkInAt) throw httpError(HttpStatus.CONFLICT, 'ALREADY_CHECKED_IN', `${m.fullName} has already checked in today`);
      const row = await tx.attendance.upsert({
        where: { staffId_date: { staffId, date } },
        create: { tenantId: ctx.tenantId, staffId, date, status: 'PRESENT', checkInAt: new Date(), markedById: ctx.userId },
        update: { status: 'PRESENT', checkInAt: new Date(), markedById: ctx.userId },
      });
      await this.outbox.publish(tx, ctx, { eventName: 'employee.checked_in', sourceModule: MODULE_ID, entityId: staffId, payload: { staffId, name: m.fullName, role: m.role, at: row.checkInAt } });
      return row;
    });
  }

  @Post('attendance/:staffId/check-out')
  @HttpCode(HttpStatus.OK)
  @TenantScoped('staff.attendance.modify')
  checkOut(@Tenant() ctx: TenantContext, @Param('staffId', ParseUUIDPipe) staffId: string) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const m = await this.member(tx, ctx, staffId);
      const date = new Date(await today(tx, ctx.tenantId));
      const existing = await tx.attendance.findUnique({ where: { staffId_date: { staffId, date } } });
      if (!existing?.checkInAt) throw httpError(HttpStatus.CONFLICT, 'NOT_CHECKED_IN', `${m.fullName} has not checked in today`);
      if (existing.checkOutAt) throw httpError(HttpStatus.CONFLICT, 'ALREADY_CHECKED_OUT', `${m.fullName} has already checked out`);
      const row = await tx.attendance.update({ where: { id: existing.id }, data: { checkOutAt: new Date() } });
      await this.outbox.publish(tx, ctx, { eventName: 'employee.checked_out', sourceModule: MODULE_ID, entityId: staffId, payload: { staffId, name: m.fullName, at: row.checkOutAt } });
      return row;
    });
  }

  /** Manager marks a day (absent, leave, half day, or present without a check-in). Audited. */
  @Post('attendance/:staffId')
  @HttpCode(HttpStatus.OK)
  @TenantScoped('staff.attendance.modify')
  mark(@Tenant() ctx: TenantContext, @Param('staffId', ParseUUIDPipe) staffId: string, @Body() body: unknown) {
    const input = parse(MarkSchema, body);
    return this.prisma.withTenant(ctx, async (tx) => {
      await this.member(tx, ctx, staffId);
      const date = new Date(input.date ?? (await today(tx, ctx.tenantId)));
      const before = await tx.attendance.findUnique({ where: { staffId_date: { staffId, date } } });
      const row = await tx.attendance.upsert({
        where: { staffId_date: { staffId, date } },
        create: { tenantId: ctx.tenantId, staffId, date, status: input.status, note: input.note, markedById: ctx.userId },
        update: { status: input.status, note: input.note, markedById: ctx.userId },
      });
      await this.audit.record(tx, ctx, { action: 'attendance.marked', entityType: 'Attendance', entityId: row.id, before, after: row });
      return row;
    });
  }

  /** Days present / absent / on leave and hours worked per person over a range. */
  @Get('attendance/summary')
  @TenantScoped('staff.attendance.view')
  summary(@Tenant() ctx: TenantContext, @Query() q: unknown) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const r = await dateRange(tx, ctx.tenantId, q);
      const members = await tx.staffMember.findMany({
        where: { tenantId: ctx.tenantId, ...this.branchScope(ctx) },
        include: { attendance: { where: { date: { gte: r.gte, lte: r.lte } } } },
        orderBy: { fullName: 'asc' },
      });
      return {
        from: r.from,
        to: r.to,
        staff: members.map((m) => ({
          staffId: m.id,
          fullName: m.fullName,
          role: m.role,
          present: m.attendance.filter((a) => a.status === 'PRESENT').length,
          halfDays: m.attendance.filter((a) => a.status === 'HALF_DAY').length,
          absent: m.attendance.filter((a) => a.status === 'ABSENT').length,
          leave: m.attendance.filter((a) => a.status === 'LEAVE').length,
          hoursWorked: Math.round(m.attendance.reduce((s, a) => s + (a.checkInAt && a.checkOutAt ? +a.checkOutAt - +a.checkInAt : 0), 0) / 36e3) / 100,
        })),
      };
    });
  }

  /** A staff member the caller may see: with a branch selected, that branch's or group-wide staff only. */
  private async member(tx: Tx, ctx: TenantContext, id: string) {
    const m = await tx.staffMember.findFirst({ where: { id, tenantId: ctx.tenantId, ...this.branchScope(ctx) } });
    if (!m) throw httpError(HttpStatus.NOT_FOUND, 'STAFF_NOT_FOUND', 'Staff member not found');
    return m;
  }

  private async checkLinks(tx: Tx, tenantId: string, input: { branchId?: string | null; employeeId?: string | null }) {
    if (input.branchId && !(await tx.branch.findFirst({ where: { id: input.branchId, tenantId, deletedAt: null } }))) {
      throw httpError(HttpStatus.BAD_REQUEST, 'BRANCH_NOT_FOUND', 'Branch not found');
    }
    if (input.employeeId && !(await tx.employee.findFirst({ where: { id: input.employeeId, tenantId, deletedAt: null } }))) {
      throw httpError(HttpStatus.BAD_REQUEST, 'EMPLOYEE_NOT_FOUND', 'Login not found');
    }
  }
}
