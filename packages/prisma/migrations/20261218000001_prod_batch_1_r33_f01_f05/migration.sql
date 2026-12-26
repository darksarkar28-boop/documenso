-- Production Batch 1 (R33-F01 through R33-F05): normalized feature state tables + immutable usage ledger

CREATE TABLE IF NOT EXISTS "documenso_core_f01_state_f01" (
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
  CONSTRAINT "documenso_core_f01_state_f01_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_core_f01_state_f01_tenant_id_idempotency_key_key"
  ON "documenso_core_f01_state_f01"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_core_f01_state_f01_tenant_id_status_created_at_idx"
  ON "documenso_core_f01_state_f01"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_core_f02_state_f02" (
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
  CONSTRAINT "documenso_core_f02_state_f02_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_core_f02_state_f02_tenant_id_idempotency_key_key"
  ON "documenso_core_f02_state_f02"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_core_f02_state_f02_tenant_id_status_created_at_idx"
  ON "documenso_core_f02_state_f02"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_core_f03_state_f03" (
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
  CONSTRAINT "documenso_core_f03_state_f03_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_core_f03_state_f03_tenant_id_idempotency_key_key"
  ON "documenso_core_f03_state_f03"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_core_f03_state_f03_tenant_id_status_created_at_idx"
  ON "documenso_core_f03_state_f03"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_core_f04_state_f04" (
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
  CONSTRAINT "documenso_core_f04_state_f04_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_core_f04_state_f04_tenant_id_idempotency_key_key"
  ON "documenso_core_f04_state_f04"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_core_f04_state_f04_tenant_id_status_created_at_idx"
  ON "documenso_core_f04_state_f04"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_core_f05_state_f05" (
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
  CONSTRAINT "documenso_core_f05_state_f05_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_core_f05_state_f05_tenant_id_idempotency_key_key"
  ON "documenso_core_f05_state_f05"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_core_f05_state_f05_tenant_id_status_created_at_idx"
  ON "documenso_core_f05_state_f05"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_prod_usage_ledger" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "feature_code" TEXT NOT NULL,
  "resource_id" TEXT NOT NULL,
  "actor_id" TEXT NOT NULL,
  "units_consumed" INTEGER NOT NULL DEFAULT 1,
  "idempotency_key" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "documenso_prod_usage_ledger_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "documenso_prod_usage_ledger_tenant_id_feature_code_created_at_idx"
  ON "documenso_prod_usage_ledger"("tenant_id", "feature_code", "created_at");
CREATE INDEX IF NOT EXISTS "documenso_prod_usage_ledger_resource_id_idx"
  ON "documenso_prod_usage_ledger"("resource_id");
