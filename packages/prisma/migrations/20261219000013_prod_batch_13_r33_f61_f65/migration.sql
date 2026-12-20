-- Production Batch 13 (R33-F61 through R33-F65): normalized feature state tables reusing documenso_prod_usage_ledger

CREATE TABLE IF NOT EXISTS "documenso_clause_assemblies_f61" (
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
  CONSTRAINT "documenso_clause_assemblies_f61_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_clause_assemblies_f61_tenant_id_idempotency_key_key"
  ON "documenso_clause_assemblies_f61"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_clause_assemblies_f61_tenant_id_status_created_at_idx"
  ON "documenso_clause_assemblies_f61"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_mobile_reflow_sessions_f62" (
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
  CONSTRAINT "documenso_mobile_reflow_sessions_f62_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_mobile_reflow_sessions_f62_tenant_id_idempotency_key_key"
  ON "documenso_mobile_reflow_sessions_f62"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_mobile_reflow_sessions_f62_tenant_id_status_created_at_idx"
  ON "documenso_mobile_reflow_sessions_f62"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_consent_packs_f63" (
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
  CONSTRAINT "documenso_consent_packs_f63_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_consent_packs_f63_tenant_id_idempotency_key_key"
  ON "documenso_consent_packs_f63"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_consent_packs_f63_tenant_id_status_created_at_idx"
  ON "documenso_consent_packs_f63"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_powerform_kiosks_f64" (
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
  CONSTRAINT "documenso_powerform_kiosks_f64_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_powerform_kiosks_f64_tenant_id_idempotency_key_key"
  ON "documenso_powerform_kiosks_f64"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_powerform_kiosks_f64_tenant_id_status_created_at_idx"
  ON "documenso_powerform_kiosks_f64"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_proof_attachments_f65" (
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
  CONSTRAINT "documenso_proof_attachments_f65_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_proof_attachments_f65_tenant_id_idempotency_key_key"
  ON "documenso_proof_attachments_f65"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_proof_attachments_f65_tenant_id_status_created_at_idx"
  ON "documenso_proof_attachments_f65"("tenant_id", "status", "created_at");
