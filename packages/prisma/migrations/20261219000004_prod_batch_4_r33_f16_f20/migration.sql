-- Production Batch 4 (R33-F16 through R33-F20): normalized feature state tables reusing documenso_prod_usage_ledger

CREATE TABLE IF NOT EXISTS "documenso_api_key_grants_f16" (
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
  CONSTRAINT "documenso_api_key_grants_f16_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_api_key_grants_f16_tenant_id_idempotency_key_key"
  ON "documenso_api_key_grants_f16"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_api_key_grants_f16_tenant_id_status_created_at_idx"
  ON "documenso_api_key_grants_f16"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_storage_partition_catalog_f17" (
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
  CONSTRAINT "documenso_storage_partition_catalog_f17_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_storage_partition_catalog_f17_tenant_id_idempotency_key_key"
  ON "documenso_storage_partition_catalog_f17"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_storage_partition_catalog_f17_tenant_id_status_created_at_idx"
  ON "documenso_storage_partition_catalog_f17"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_security_audit_ledger_f18" (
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
  CONSTRAINT "documenso_security_audit_ledger_f18_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_security_audit_ledger_f18_tenant_id_idempotency_key_key"
  ON "documenso_security_audit_ledger_f18"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_security_audit_ledger_f18_tenant_id_status_created_at_idx"
  ON "documenso_security_audit_ledger_f18"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_onboarding_progress_f19" (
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
  CONSTRAINT "documenso_onboarding_progress_f19_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_onboarding_progress_f19_tenant_id_idempotency_key_key"
  ON "documenso_onboarding_progress_f19"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_onboarding_progress_f19_tenant_id_status_created_at_idx"
  ON "documenso_onboarding_progress_f19"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_billing_entitlements_f20" (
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
  CONSTRAINT "documenso_billing_entitlements_f20_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_billing_entitlements_f20_tenant_id_idempotency_key_key"
  ON "documenso_billing_entitlements_f20"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_billing_entitlements_f20_tenant_id_status_created_at_idx"
  ON "documenso_billing_entitlements_f20"("tenant_id", "status", "created_at");
