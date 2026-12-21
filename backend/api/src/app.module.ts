import { INestApplication, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { CorrelationIdMiddleware, ErrorFilter } from './common/http';
import { config } from './config';
import { AuditController } from './core/audit/audit.controller';
import { AuditService } from './core/audit/audit.service';
import { EmployeesController } from './core/employees/employees.controller';
import { PlatformController } from './core/platform/platform.controller';
import { AuthController } from './core/identity/auth.controller';
import { JwtAuthGuard } from './core/identity/auth.guards';
import { TenantGuard } from './core/tenancy/tenant.guard';
import { TenantsController } from './core/tenants/tenants.controller';
import { HealthController } from './health.controller';
import { EventDispatcher } from './integration-engine/event-dispatcher.service';
import { IntegrationsController } from './integration-engine/integrations.controller';
import { IntegrationsService } from './integration-engine/integrations.service';
import { OutboxService } from './integration-engine/outbox.service';
import { ModuleRegistryController } from './module-registry/module-registry.controller';
import { ModuleRegistryService } from './module-registry/module-registry.service';
import { PrismaModule } from './prisma/prisma.module';
import { PublicTokenController } from './modules/digital-token/public.controller';
import { TokenController } from './modules/digital-token/token.controller';
import { TokenService } from './modules/digital-token/token.service';
import { MenuController } from './core/menu/menu.controller';
import { OrdersController } from './core/orders/orders.controller';
import { OrdersService } from './core/orders/orders.service';
import { TablesController } from './core/tables/tables.controller';
import { KitchenController, KitchenService } from './modules/kitchen/kitchen';
import { PublicOrderController } from './modules/online-ordering/public-order';
import { PosController } from './modules/pos/pos';
import { WaiterController } from './modules/waiter/waiter';
import { MultiBranchController } from './modules/multi-branch/multi-branch';
import { AggregatorWebhookController, DeliveryController } from './modules/delivery/delivery.controller';
import { DeliveryService } from './modules/delivery/delivery.service';
import { ProcurementController } from './modules/procurement/procurement';
import { StaffController } from './modules/staff/staff';
import { FinanceController } from './modules/finance/finance';
import { OffersController } from './modules/pos/offers';

/**
 * Modular monolith (spec 3): one deployable, with core services, the module registry and the
 * integration engine kept as separate domains. Product modules (Phase 1) register here as
 * their own Nest modules and talk to each other only through events and documented APIs.
 */
@Module({
  imports: [
    PrismaModule,
    JwtModule.register({ global: true, secret: config.jwtSecret, signOptions: { expiresIn: config.jwtTtlSeconds } }),
  ],
  controllers: [
    HealthController,
    AuthController,
    TenantsController,
    ModuleRegistryController,
    IntegrationsController,
    AuditController,
    EmployeesController,
    PlatformController,
    MenuController,
    TablesController,
    OrdersController,
    // Product modules
    TokenController,
    PublicTokenController,
    KitchenController,
    WaiterController,
    PosController,
    PublicOrderController,
    MultiBranchController,
    DeliveryController,
    AggregatorWebhookController,
    ProcurementController,
    StaffController,
    FinanceController,
    OffersController,
  ],
  providers: [
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    TenantGuard,
    AuditService,
    OutboxService,
    EventDispatcher,
    IntegrationsService,
    ModuleRegistryService,
    TokenService,
    OrdersService,
    KitchenService,
    DeliveryService,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(CorrelationIdMiddleware).forRoutes('*');
  }
}

/**
 * TRUST_PROXY: how many proxies (or which, e.g. "loopback") sit in front of the API. The web apps
 * reach the API through Next.js rewrites, so without it every customer appears to come from the
 * Next server's address and the per-caller limits on public ordering become one limit for the
 * whole restaurant. Leave unset when the API is reached directly, or X-Forwarded-For could be spoofed.
 */
export function trustProxySetting(raw = process.env.TRUST_PROXY): boolean | number | string {
  const v = raw?.trim();
  if (!v || v === 'false' || v === '0') return false;
  if (v === 'true') return true;
  return /^\d+$/.test(v) ? Number(v) : v;
}

export function configureApp(app: INestApplication) {
  app.getHttpAdapter().getInstance().set('trust proxy', trustProxySetting());
  app.setGlobalPrefix('api/v1');
  app.useGlobalFilters(new ErrorFilter());
  app.enableShutdownHooks();
  return app;
}
