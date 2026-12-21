import { vi } from 'vitest';

/** Fake API: first route whose pattern matches the path answers. Records every call. */
export type Route = [RegExp, unknown | ((path: string, opts?: { method?: string; body?: unknown }) => unknown)];
export const calls: { path: string; method: string; body?: unknown }[] = [];
let routes: Route[] = [];
export const setRoutes = (r: Route[]) => {
  routes = r;
  calls.length = 0;
};

export const tenantState = {
  branchId: null as string | null,
  branches: [
    { id: 'b1', code: 'KOC', name: 'Kochi', city: 'Kochi', state: 'Kerala', isActive: true },
    { id: 'b2', code: 'TVM', name: 'Trivandrum', city: null, state: 'Kerala', isActive: true },
  ],
};

export const fakeTenant = () => ({
  tenant: { id: 't1', slug: 'demo', name: 'Demo Restaurant', status: 'ACTIVE', gstin: null, defaultLocale: 'en', branding: {} },
  nav: [],
  branches: tenantState.branches,
  branchId: tenantState.branchId,
  setBranch: vi.fn(),
  can: () => true,
  reloadTenant: vi.fn(),
  switchTenant: vi.fn(),
  call: async (path: string, opts?: { method?: string; body?: unknown }) => {
    calls.push({ path, method: opts?.method ?? 'GET', body: opts?.body });
    const hit = routes.find(([re]) => re.test(path));
    if (!hit) throw new Error(`No fake route for ${path}`);
    return typeof hit[1] === 'function' ? (hit[1] as (p: string, o?: unknown) => unknown)(path, opts) : structuredClone(hit[1]);
  },
});
