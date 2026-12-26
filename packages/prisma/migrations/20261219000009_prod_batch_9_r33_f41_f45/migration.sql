-- Production Batch 9 (R33-F41 through R33-F45): normalized feature state tables reusing documenso_prod_usage_ledger

CREATE TABLE IF NOT EXISTS "documenso_acroform_renders_f41" (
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
  CONSTRAINT "documenso_acroform_renders_f41_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_acroform_renders_f41_tenant_id_idempotency_key_key"
  ON "documenso_acroform_renders_f41"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_acroform_renders_f41_tenant_id_status_created_at_idx"
  ON "documenso_acroform_renders_f41"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_pades_ltv_seals_f42" (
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
  CONSTRAINT "documenso_pades_ltv_seals_f42_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_pades_ltv_seals_f42_tenant_id_idempotency_key_key"
  ON "documenso_pades_ltv_seals_f42"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_pades_ltv_seals_f42_tenant_id_status_created_at_idx"
  ON "documenso_pades_ltv_seals_f42"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_csc_qes_sessions_f43" (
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
  CONSTRAINT "documenso_csc_qes_sessions_f43_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_csc_qes_sessions_f43_tenant_id_idempotency_key_key"
  ON "documenso_csc_qes_sessions_f43"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_csc_qes_sessions_f43_tenant_id_status_created_at_idx"
  ON "documenso_csc_qes_sessions_f43"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_aadhaar_dsc_hub_f44" (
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
  CONSTRAINT "documenso_aadhaar_dsc_hub_f44_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_aadhaar_dsc_hub_f44_tenant_id_idempotency_key_key"
  ON "documenso_aadhaar_dsc_hub_f44"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_aadhaar_dsc_hub_f44_tenant_id_status_created_at_idx"
  ON "documenso_aadhaar_dsc_hub_f44"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_byo_hsm_zero_exfil_f45" (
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
  CONSTRAINT "documenso_byo_hsm_zero_exfil_f45_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_byo_hsm_zero_exfil_f45_tenant_id_idempotency_key_key"
  ON "documenso_byo_hsm_zero_exfil_f45"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_byo_hsm_zero_exfil_f45_tenant_id_status_created_at_idx"
  ON "documenso_byo_hsm_zero_exfil_f45"("tenant_id", "status", "created_at");
