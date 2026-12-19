# Xeva Restaurant OS

A multi-tenant, modular restaurant SaaS, launching first in Kerala. One shared platform hosts
independently licensable modules (Token, QR Menu, Ordering, Kitchen, POS, …) that connect
through an integration engine.

**Current stage: Phase 0, core platform foundation.** See
[documentation/architecture/core-platform-blueprint.md](documentation/architecture/core-platform-blueprint.md).

## Requirements

- Node.js 22+, pnpm 10+
- Docker Desktop (for PostgreSQL)

## Getting started

```bash
pnpm install
cp backend/api/.env.example backend/api/.env
pnpm db:up          # start PostgreSQL on localhost:5433
pnpm --filter @xeva/contracts build
pnpm db:migrate     # apply schema + Row Level Security policies
pnpm db:seed        # Xeva admin + two test restaurants in Kerala
pnpm dev            # API on http://localhost:4000/api/v1
```

In two more terminals, start the admin portals (they proxy `/api/v1` to the API):

```bash
pnpm --filter @xeva/restaurant-admin dev   # http://localhost:3001
pnpm --filter @xeva/super-admin dev        # http://localhost:3002
pnpm --filter @xeva/customer-pwa dev       # http://localhost:3010 (queue TV display, join, token tracking)
```

### Environment variables

API (`backend/api/.env`, see `.env.example`):

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | yes | Runtime connection as the non-superuser `xeva_app` role (Row Level Security applies) |
| `MIGRATION_DATABASE_URL` | yes (migrate/seed) | Schema owner connection for `prisma migrate deploy` and the seed |
| `JWT_SECRET` | yes | Long random secret for staff sessions; never reuse the example value |
| `JWT_TTL_SECONDS` | no (3600) | Session length |
| `PORT` | no (4000) | API port |
| `OUTBOX_POLL_MS` | no (1000) | Event dispatcher poll interval; 0 disables the worker |
| `TRUST_PROXY` | no (off) | Set to `loopback` (or the hop count) when the API sits behind the Next.js apps, so public order limits are per customer |

Web apps: `XEVA_API_URL` (where `/api/v1` is proxied, default `http://localhost:4000`) and, for the admin,
`NEXT_PUBLIC_CUSTOMER_URL` (public address of the customer app, used in QR codes).

The development test accounts are listed at the top of [backend/api/prisma/seed.ts](backend/api/prisma/seed.ts).

```bash
pnpm test           # API tests (need the database running) and screen render tests
```

## Premium features

Switch each one on in Restaurant Admin → Modules (they show as *beta*). Every screen respects the
branch picked in the header switcher.

| Feature | Module | Admin screen | API |
|---|---|---|---|
| Several branches: per-branch prices/availability over one menu, reports per branch and combined | `multi_branch` | Branch menu, Branch reports | `/multi-branch/*` |
| Delivery: own delivery (address, fee, rider, status) and one inbox with Swiggy and Zomato | `delivery` | Delivery | `/delivery/*`, `POST /public/aggregators/:channel/:slug/orders` |
| Purchasing: suppliers, purchase orders, goods received (adds stock), supplier dues | `procurement` | Purchasing | `/procurement/*` |
| Staff: records, roles, shifts, attendance (riders can be picked for deliveries) | `staff` | Staff | `/staff/*` |
| Finance: expenses, daily cash-up, profit, GST summary CSV | `finance` | Finance | `/finance/*` |
| Offline billing: POS queue in the browser, synced later; local-server guide | `pos_billing` | POS | `POST /pos/offline-sales` |
| Takeaway ordering from the web, coupon offers | `online_ordering`, `pos_billing` | Offers, POS; customer page `/<slug>/takeaway` | `/offers/*`, `/public/restaurants/:slug/takeaway*` |

Running without the internet, on a mini PC with a UPS:
[documentation/operations/local-server.md](documentation/operations/local-server.md).

### Swiggy and Zomato: partner onboarding needed

The delivery inbox, webhook endpoints, payload normalisation and the accept → ready → picked up
flow are built and tested, but **nothing talks to Swiggy or Zomato yet**. Their order APIs are only
given to onboarded restaurant partners or POS integrators. To go live:

1. Apply to each platform as a POS/integration partner and get API credentials and the payload documentation.
2. Check the field mapping in `backend/api/src/modules/delivery/adapters.ts` against their documentation.
3. Replace each adapter's `pushStatus` with the real accept / reject / ready API call (today it only
   records `sent: false`, and the inbox reminds staff to update the partner tablet).
4. Switch on the `swiggy` / `zomato` feature of the Delivery module (Modules), create the channel's
   webhook secret in Delivery → Delivery settings and give the partner the webhook URL shown there; they must send the secret in the `X-Xeva-Webhook-Secret` header
   (or adapt the check if they sign requests differently).

Until then, staff enter partner orders with **Delivery → manual entry** so they reach the kitchen
and the reports. GST on these orders is left to the platform (CGST Act s. 9(5)), so they carry no tax.

## Layout

```
packages/contracts     Module catalogue, event contracts, permissions, default roles
backend/api            NestJS modular monolith
  src/core             Tenants, identity, tenancy guard, audit
  src/module-registry  Activation lifecycle, feature flags, navigation
  src/integration-engine  Outbox, dispatcher, integrations, replay
  prisma               Schema, migrations (incl. RLS), seed
database/policies      Database role setup
documentation          Architecture docs
packages/ui           Shared React components, session + API client (used by the apps)
apps/restaurant-admin  Restaurant Admin portal — http://localhost:3001
apps/xeva-super-admin  Xeva Super Admin portal — http://localhost:3002
apps/customer-pwa      Public customer pages — http://localhost:3010
backend/api/src/modules/digital-token   M01 Digital Token (first standalone product)
backend/api/src/modules/{multi-branch,delivery,procurement,staff,finance}   Premium modules
```
