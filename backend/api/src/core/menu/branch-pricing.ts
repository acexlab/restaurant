import type { MenuItemBranchOverride } from '@prisma/client';
import type { Tx } from '../../prisma/prisma.service';

interface PricedItem {
  id: string;
  pricePaise: number;
  isAvailable: boolean;
  variants: { id: string; pricePaise: number }[];
}

/** Overrides for one branch, keyed by menu item. No branch → no overrides (central menu). */
export async function branchOverrides(tx: Tx, tenantId: string, branchId: string | null | undefined) {
  if (!branchId) return new Map<string, MenuItemBranchOverride>();
  const rows = await tx.menuItemBranchOverride.findMany({ where: { tenantId, branchId } });
  return new Map(rows.map((r) => [r.menuItemId, r]));
}

/** The item as that branch sells it: its own price, availability and variant prices where set. */
export function applyOverride<T extends PricedItem>(item: T, o: MenuItemBranchOverride | undefined): T {
  if (!o) return item;
  const vp = (o.variantPrices ?? {}) as Record<string, number>;
  return {
    ...item,
    pricePaise: o.pricePaise ?? item.pricePaise,
    isAvailable: item.isAvailable && (o.isAvailable ?? true),
    variants: item.variants.map((v) => (typeof vp[v.id] === 'number' ? { ...v, pricePaise: vp[v.id] } : v)),
  };
}
