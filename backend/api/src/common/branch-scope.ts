import { HttpStatus } from '@nestjs/common';
import { httpError } from './http';

/**
 * Branch scoping. When a request carries X-Xeva-Branch (always the case for a user whose roles are
 * all branch-scoped: TenantGuard grants them nothing without it), every read and write is confined
 * to that branch. Tenant-wide users without the header see the whole group.
 */
export interface BranchScoped {
  branchId: string | null;
}

/** Prisma `where` fragment: only rows of the selected branch (nothing extra when none is selected). */
export function inBranch(ctx: BranchScoped): { branchId?: string } {
  return ctx.branchId ? { branchId: ctx.branchId } : {};
}

/** Like inBranch, but also lets through group-wide rows (branchId NULL), e.g. staff shared by all outlets. */
export function inBranchOrShared(ctx: BranchScoped): { OR?: ({ branchId: string } | { branchId: null })[] } {
  return ctx.branchId ? { OR: [{ branchId: ctx.branchId }, { branchId: null }] } : {};
}

/** A branch named in the URL or body must be the selected branch, when one is selected. */
export function assertSameBranch(ctx: BranchScoped, branchId: string | null | undefined) {
  if (ctx.branchId && branchId !== undefined && branchId !== ctx.branchId) {
    throw httpError(HttpStatus.FORBIDDEN, 'BRANCH_SCOPE', 'You can only work with the selected branch');
  }
}
