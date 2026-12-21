-- CreateEnum
CREATE TYPE "DeliveryChannel" AS ENUM ('OWN', 'SWIGGY', 'ZOMATO');

-- CreateEnum
CREATE TYPE "DispatchStatus" AS ENUM ('PENDING', 'ACCEPTED', 'REJECTED', 'READY', 'ASSIGNED', 'PICKED_UP', 'DELIVERED', 'CANCELLED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "OrderSource" ADD VALUE 'DELIVERY';
ALTER TYPE "OrderSource" ADD VALUE 'SWIGGY';
ALTER TYPE "OrderSource" ADD VALUE 'ZOMATO';

-- AlterEnum
ALTER TYPE "OrderType" ADD VALUE 'DELIVERY';

-- AlterEnum
ALTER TYPE "PaymentMethod" ADD VALUE 'ONLINE';

-- AlterTable
ALTER TABLE "order_items" ALTER COLUMN "menuItemId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "deliveryFeePaise" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "deliveries" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "branchId" UUID,
    "orderId" UUID NOT NULL,
    "channel" "DeliveryChannel" NOT NULL,
    "externalOrderId" TEXT,
    "status" "DispatchStatus" NOT NULL DEFAULT 'PENDING',
    "customerName" TEXT,
    "customerPhone" TEXT,
    "address" TEXT,
    "riderName" TEXT,
    "riderPhone" TEXT,
    "riderStaffId" UUID,
    "rejectReason" TEXT,
    "partnerSync" JSONB NOT NULL DEFAULT '[]',
    "rawPayload" JSONB,
    "assignedAt" TIMESTAMP(3),
    "pickedUpAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "deliveries_orderId_key" ON "deliveries"("orderId");

-- CreateIndex
CREATE INDEX "deliveries_tenantId_status_idx" ON "deliveries"("tenantId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "deliveries_tenantId_channel_externalOrderId_key" ON "deliveries"("tenantId", "channel", "externalOrderId");

-- Tenant isolation (same policy as rls_policies).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['deliveries'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING ("tenantId" = app_current_tenant() OR app_is_system())
         WITH CHECK ("tenantId" = app_current_tenant() OR app_is_system())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO xeva_app', t);
  END LOOP;
END $$;
