'use client';

import { Button, ErrorBanner, Loading, useLoad, useSession, type Membership, type RequestOptions } from '@xeva/ui';
import { createContext, useContext, useEffect, useState, type CSSProperties, type ReactNode } from 'react';

export interface TenantInfo {
  id: string;
  slug: string;
  name: string;
  status: string;
  gstin: string | null;
  defaultLocale: string;
  branding: { primaryColor?: string; tagline?: string; logoUrl?: string };
}

interface NavItem {
  key: string;
  label: string;
  path: string;
}

export interface BranchInfo { id: string; code: string; name: string; city: string | null; state: string; isActive: boolean }

interface TenantSession {
  tenant: TenantInfo;
  /** Active branches, and the one the screens are scoped to (null = all branches / central). */
  branches: BranchInfo[];
  branchId: string | null;
  setBranch: (id: string | null) => void;
  nav: NavItem[];
  /** Nav keys double as a cheap "may I see this?" check for page sections. */
  can: (navKey: string) => boolean;
  /** API call scoped to the selected restaurant. */
  call: <T>(path: string, opts?: Omit<RequestOptions, 'tenantId'>) => Promise<T>;
  reloadTenant: () => void;
  switchTenant: () => void;
}

const Ctx = createContext<TenantSession | null>(null);
const KEY = 'xeva.restaurant.tenant';
const BRANCH_KEY = 'xeva.restaurant.branch';

export function useTenant() {
  const t = useContext(Ctx);
  if (!t) throw new Error('useTenant outside TenantProvider');
  return t;
}

function readSelected(key = KEY) {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

export function TenantProvider({ children, render }: { children: ReactNode; render: (t: TenantSession, content: ReactNode) => ReactNode }) {
  const { me, request } = useSession();
  const [tenantId, setTenantId] = useState<string | null>(null);
  const [branchId, setBranchId] = useState<string | null>(() => (typeof window === 'undefined' ? null : readSelected(BRANCH_KEY)));
  const setBranch = (id: string | null) => {
    try {
      if (id) sessionStorage.setItem(BRANCH_KEY, id);
      else sessionStorage.removeItem(BRANCH_KEY);
    } catch {
      /* ignore */
    }
    setBranchId(id);
  };

  useEffect(() => {
    if (!me) return;
    const stored = readSelected();
    const valid = me.memberships.find((m) => m.tenantId === stored);
    if (valid) setTenantId(valid.tenantId);
    else if (me.memberships.length === 1) setTenantId(me.memberships[0].tenantId);
  }, [me]);

  const choose = (m: Membership | null) => {
    try {
      if (m) sessionStorage.setItem(KEY, m.tenantId);
      else sessionStorage.removeItem(KEY);
    } catch {
      /* ignore */
    }
    setTenantId(m?.tenantId ?? null);
    setBranch(null);
  };

  const loaded = useLoad(
    async () => {
      if (!tenantId) return null;
      const [tenant, nav] = await Promise.all([
        request<TenantInfo>(`/tenants/${tenantId}`, { tenantId }),
        request<NavItem[]>('/me/navigation', { tenantId }),
      ]);
      const branches = nav.some((n) => n.key === 'branches')
        ? (await request<BranchInfo[]>(`/tenants/${tenantId}/branches`, { tenantId })).filter((b) => b.isActive)
        : [];
      return { tenant, nav, branches };
    },
    [tenantId, request],
  );

  if (!me) return null;
  if (me.memberships.length === 0) {
    return <Centered>Your account is not part of any restaurant yet. Ask the restaurant owner to add you.</Centered>;
  }
  if (!tenantId) {
    return (
      <Centered>
        <h1 className="mb-4 text-lg font-semibold">Choose a restaurant</h1>
        <ul className="space-y-2">
          {me.memberships.map((m) => (
            <li key={m.tenantId}>
              <Button variant="secondary" className="w-full justify-start" onClick={() => choose(m)}>
                {m.tenantName}
              </Button>
            </li>
          ))}
        </ul>
      </Centered>
    );
  }
  if (loaded.error) {
    return (
      <Centered>
        <ErrorBanner error={loaded.error} />
        <Button variant="secondary" onClick={() => choose(null)}>
          Choose another restaurant
        </Button>
      </Centered>
    );
  }
  if (!loaded.data) return <Loading />;

  const { tenant, nav, branches } = loaded.data;
  const keys = new Set(nav.map((n) => n.key));
  const branch = branches.some((b) => b.id === branchId) ? branchId : null;
  const session: TenantSession = {
    tenant,
    nav,
    branches,
    branchId: branch,
    setBranch,
    can: (k) => keys.has(k),
    // A queued offline bill is sent to the branch it was made in, whatever is selected now.
    call: (path, opts) => request(path, { branchId: branch, ...opts, tenantId }),
    reloadTenant: loaded.reload,
    switchTenant: () => choose(null),
  };
  // Restaurant branding drives the admin's accent colour too.
  const color = tenant.branding?.primaryColor;
  const style = color
    ? ({ '--brand': color, '--brand-strong': `color-mix(in srgb, ${color} 82%, black)` } as CSSProperties)
    : undefined;

  return (
    <Ctx.Provider value={session}>
      <div style={style}>{render(session, children)}</div>
    </Ctx.Provider>
  );
}

function Centered({ children }: { children: ReactNode }) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-stone-50 px-4">
      <div className="w-full max-w-sm rounded-lg border border-stone-200 bg-white p-6 text-sm text-stone-700">{children}</div>
    </main>
  );
}

/** Header control: which branch the screens show (orders, POS, menu prices, finance). */
export function BranchSwitcher() {
  const { branches, branchId, setBranch } = useTenant();
  if (branches.length < 2) return null;
  return (
    <label className="mb-2 block text-xs text-stone-500">
      Branch
      <select
        aria-label="Branch"
        className="mt-1 block w-full rounded-md border border-stone-300 bg-white px-2 py-1 text-sm text-stone-800"
        value={branchId ?? ''}
        onChange={(e) => setBranch(e.target.value || null)}
      >
        <option value="">All branches</option>
        {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
      </select>
    </label>
  );
}
