-- Production Batch 10 (R33-F46 through R33-F50): normalized feature state tables reusing documenso_prod_usage_ledger

CREATE TABLE IF NOT EXISTS "documenso_crdt_redline_sessions_f46" (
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
  CONSTRAINT "documenso_crdt_redline_sessions_f46_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_crdt_redline_sessions_f46_tenant_id_idempotency_key_key"
  ON "documenso_crdt_redline_sessions_f46"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_crdt_redline_sessions_f46_tenant_id_status_created_at_idx"
  ON "documenso_crdt_redline_sessions_f46"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_playbook_risk_audits_f47" (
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
  CONSTRAINT "documenso_playbook_risk_audits_f47_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_playbook_risk_audits_f47_tenant_id_idempotency_key_key"
  ON "documenso_playbook_risk_audits_f47"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_playbook_risk_audits_f47_tenant_id_status_created_at_idx"
  ON "documenso_playbook_risk_audits_f47"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_ocr_field_placements_f48" (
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
  CONSTRAINT "documenso_ocr_field_placements_f48_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_ocr_field_placements_f48_tenant_id_idempotency_key_key"
  ON "documenso_ocr_field_placements_f48"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_ocr_field_placements_f48_tenant_id_status_created_at_idx"
  ON "documenso_ocr_field_placements_f48"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_embedded_signing_sdks_f49" (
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
  CONSTRAINT "documenso_embedded_signing_sdks_f49_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_embedded_signing_sdks_f49_tenant_id_idempotency_key_key"
  ON "documenso_embedded_signing_sdks_f49"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_embedded_signing_sdks_f49_tenant_id_status_created_at_idx"
  ON "documenso_embedded_signing_sdks_f49"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_conditional_clm_rules_f50" (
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
  CONSTRAINT "documenso_conditional_clm_rules_f50_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_conditional_clm_rules_f50_tenant_id_idempotency_key_key"
  ON "documenso_conditional_clm_rules_f50"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_conditional_clm_rules_f50_tenant_id_status_created_at_idx"
  ON "documenso_conditional_clm_rules_f50"("tenant_id", "status", "created_at");
