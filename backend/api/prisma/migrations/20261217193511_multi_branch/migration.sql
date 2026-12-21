-- CreateTable
CREATE TABLE "menu_item_branch_overrides" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "branchId" UUID NOT NULL,
    "menuItemId" UUID NOT NULL,
    "pricePaise" INTEGER,
    "isAvailable" BOOLEAN,
    "variantPrices" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "menu_item_branch_overrides_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "menu_item_branch_overrides_tenantId_idx" ON "menu_item_branch_overrides"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "menu_item_branch_overrides_branchId_menuItemId_key" ON "menu_item_branch_overrides"("branchId", "menuItemId");

-- AddForeignKey
ALTER TABLE "menu_item_branch_overrides" ADD CONSTRAINT "menu_item_branch_overrides_menuItemId_fkey" FOREIGN KEY ("menuItemId") REFERENCES "menu_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Tenant isolation (same policy as rls_policies).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['menu_item_branch_overrides'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING ("tenantId" = app_current_tenant() OR app_is_system())
         WITH CHECK ("tenantId" = app_current_tenant() OR app_is_system())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO xeva_app', t);
  END LOOP;
END $$;
