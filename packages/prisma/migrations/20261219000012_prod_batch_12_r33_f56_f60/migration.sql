-- Production Batch 12 (R33-F56 through R33-F60): normalized feature state tables reusing documenso_prod_usage_ledger

CREATE TABLE IF NOT EXISTS "documenso_bulk_csv_batches_f56" (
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
  CONSTRAINT "documenso_bulk_csv_batches_f56_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_bulk_csv_batches_f56_tenant_id_idempotency_key_key"
  ON "documenso_bulk_csv_batches_f56"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_bulk_csv_batches_f56_tenant_id_status_created_at_idx"
  ON "documenso_bulk_csv_batches_f56"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_signer_mfa_attest_f57" (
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
  CONSTRAINT "documenso_signer_mfa_attest_f57_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_signer_mfa_attest_f57_tenant_id_idempotency_key_key"
  ON "documenso_signer_mfa_attest_f57"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_signer_mfa_attest_f57_tenant_id_status_created_at_idx"
  ON "documenso_signer_mfa_attest_f57"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_ron_sessions_f58" (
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
  CONSTRAINT "documenso_ron_sessions_f58_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_ron_sessions_f58_tenant_id_idempotency_key_key"
  ON "documenso_ron_sessions_f58"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_ron_sessions_f58_tenant_id_status_created_at_idx"
  ON "documenso_ron_sessions_f58"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_e2ee_vault_items_f59" (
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
  CONSTRAINT "documenso_e2ee_vault_items_f59_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_e2ee_vault_items_f59_tenant_id_idempotency_key_key"
  ON "documenso_e2ee_vault_items_f59"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_e2ee_vault_items_f59_tenant_id_status_created_at_idx"
  ON "documenso_e2ee_vault_items_f59"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_obligation_radars_f60" (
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
  CONSTRAINT "documenso_obligation_radars_f60_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_obligation_radars_f60_tenant_id_idempotency_key_key"
  ON "documenso_obligation_radars_f60"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_obligation_radars_f60_tenant_id_status_created_at_idx"
  ON "documenso_obligation_radars_f60"("tenant_id", "status", "created_at");
