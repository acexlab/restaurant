/** Shared set-up for the Premium feature specs: one restaurant with the given modules active. */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import request from 'supertest';
import { AppModule, configureApp } from '../src/app.module';
import { EventDispatcher } from '../src/integration-engine/event-dispatcher.service';

export interface Premium {
  app: INestApplication;
  db: PrismaClient;
  dispatcher: EventDispatcher;
  tenantId: string;
  slug: string;
  token: string;
  http: () => ReturnType<typeof request>;
  /** Owner headers, optionally scoped to a branch. */
  staff: (branchId?: string) => Record<string, string>;
  close: () => Promise<void>;
}

export async function premiumSetup(tag: string, modules: string[], opts: { integrations?: [string, string][] } = {}): Promise<Premium> {
  const run = `${tag}${Date.now().toString(36)}`;
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = configureApp(moduleRef.createNestApplication());
  await app.init();
  const db = new PrismaClient();
  const http = () => request(app.getHttpServer());

  await db.subscriptionPlan.upsert({ where: { code: `plan-${run}` }, update: {}, create: { code: `plan-${run}`, name: run, interval: 'MONTHLY', priceInPaise: 100, moduleIds: modules } });
  const adminEmail = `admin.${run}@xeva.test`;
  await db.platformUser.create({ data: { email: adminEmail, fullName: 'Admin', isPlatformAdmin: true, passwordHash: await bcrypt.hash('Admin#2026', 4) } });
  const admin = (await http().post('/api/v1/auth/login').send({ email: adminEmail, password: 'Admin#2026' }).expect(200)).body.accessToken;
  const slug = `p-${run}`;
  const t = (
    await http()
      .post('/api/v1/tenants')
      .set({ Authorization: `Bearer ${admin}` })
      .send({ slug, name: `Premium ${tag}`, gstin: '32ABCDE1234F1Z5', ownerEmail: `owner.${run}@xeva.test`, ownerName: 'Owner', planCode: `plan-${run}`, firstBranch: { code: 'KOC', name: 'Kochi', city: 'Kochi' } })
      .expect(201)
  ).body;
  const tenantId = t.tenant.id as string;
  const token = (await http().post('/api/v1/auth/login').send({ email: `owner.${run}@xeva.test`, password: t.ownerTemporaryPassword }).expect(200)).body.accessToken as string;
  const staff = (branchId?: string) => ({ Authorization: `Bearer ${token}`, 'X-Xeva-Tenant': tenantId, ...(branchId ? { 'X-Xeva-Branch': branchId } : {}) });
  for (const moduleId of modules) await http().post(`/api/v1/tenants/${tenantId}/modules`).set(staff()).send({ moduleId }).expect(201);
  for (const [s, d] of opts.integrations ?? []) await http().post('/api/v1/integrations').set(staff()).send({ sourceModule: s, destinationModule: d }).expect(201);

  return {
    app, db, dispatcher: app.get(EventDispatcher), tenantId, slug, token, http, staff,
    close: async () => {
      // Leave no pending events behind: other suites' test consumers would receive them.
      await app.get(EventDispatcher).drain();
      await db.$disconnect();
      await app.close();
    },
  };
}

/** A category with simple items; returns their ids by name. */
export async function seedMenu(p: Premium, items: { name: string; pricePaise: number; taxRateBps?: number; variants?: { name: string; pricePaise: number }[] }[]) {
  const cat = (await p.http().post('/api/v1/menu/categories').set(p.staff()).send({ name: 'Mains' }).expect(201)).body;
  const ids: Record<string, string> = {};
  for (const i of items) ids[i.name] = (await p.http().post('/api/v1/menu/items').set(p.staff()).send({ categoryId: cat.id, ...i }).expect(201)).body.id;
  return ids;
}
