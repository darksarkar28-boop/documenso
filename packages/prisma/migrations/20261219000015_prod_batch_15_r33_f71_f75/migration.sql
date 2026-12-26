-- Production Batch 15 (R33-F71 through R33-F75): normalized feature state tables reusing documenso_prod_usage_ledger

CREATE TABLE IF NOT EXISTS "documenso_sovereign_shards_f71" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "idempotency_key" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "request_hash" TEXT NOT NULL,
  "payload_json" JSONB NOT NULL,
  "audit_checksum" TEXT NOT NULL,
  "deleted_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "documenso_sovereign_shards_f71_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_sovereign_shards_f71_tenant_id_idempotency_key_key"
  ON "documenso_sovereign_shards_f71"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_sovereign_shards_f71_tenant_id_status_created_at_idx"
  ON "documenso_sovereign_shards_f71"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_seal_hanko_witness_f72" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "idempotency_key" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "request_hash" TEXT NOT NULL,
  "payload_json" JSONB NOT NULL,
  "audit_checksum" TEXT NOT NULL,
  "deleted_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "documenso_seal_hanko_witness_f72_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_seal_hanko_witness_f72_tenant_id_idempotency_key_key"
  ON "documenso_seal_hanko_witness_f72"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_seal_hanko_witness_f72_tenant_id_status_created_at_idx"
  ON "documenso_seal_hanko_witness_f72"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_clm_workflow_bus_f73" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "idempotency_key" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "request_hash" TEXT NOT NULL,
  "payload_json" JSONB NOT NULL,
  "audit_checksum" TEXT NOT NULL,
  "deleted_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "documenso_clm_workflow_bus_f73_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_clm_workflow_bus_f73_tenant_id_idempotency_key_key"
  ON "documenso_clm_workflow_bus_f73"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_clm_workflow_bus_f73_tenant_id_status_created_at_idx"
  ON "documenso_clm_workflow_bus_f73"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_wcag_signing_flows_f74" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "idempotency_key" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "request_hash" TEXT NOT NULL,
  "payload_json" JSONB NOT NULL,
  "audit_checksum" TEXT NOT NULL,
  "deleted_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "documenso_wcag_signing_flows_f74_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_wcag_signing_flows_f74_tenant_id_idempotency_key_key"
  ON "documenso_wcag_signing_flows_f74"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_wcag_signing_flows_f74_tenant_id_status_created_at_idx"
  ON "documenso_wcag_signing_flows_f74"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_multilang_locales_f75" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "idempotency_key" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "request_hash" TEXT NOT NULL,
  "payload_json" JSONB NOT NULL,
  "audit_checksum" TEXT NOT NULL,
  "deleted_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "documenso_multilang_locales_f75_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_multilang_locales_f75_tenant_id_idempotency_key_key"
  ON "documenso_multilang_locales_f75"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_multilang_locales_f75_tenant_id_status_created_at_idx"
  ON "documenso_multilang_locales_f75"("tenant_id", "status", "created_at");
