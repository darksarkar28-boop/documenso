CREATE TABLE "documenso_prod_tenant_limits" (
  "tenant_id" TEXT PRIMARY KEY,
  "tokens" DOUBLE PRECISION NOT NULL CHECK ("tokens" >= 0),
  "refilled_at" TIMESTAMPTZ(3) NOT NULL,
  "failures" TIMESTAMPTZ(3)[] NOT NULL DEFAULT ARRAY[]::TIMESTAMPTZ[]
);
