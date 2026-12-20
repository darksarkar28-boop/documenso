-- Production Batch 16 (R33-F76 through R33-F80): normalized feature state tables reusing documenso_prod_usage_ledger

CREATE TABLE IF NOT EXISTS "documenso_tauri_pkcs11_f76" (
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
  CONSTRAINT "documenso_tauri_pkcs11_f76_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_tauri_pkcs11_f76_tenant_id_idempotency_key_key"
  ON "documenso_tauri_pkcs11_f76"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_tauri_pkcs11_f76_tenant_id_status_created_at_idx"
  ON "documenso_tauri_pkcs11_f76"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_airgap_helm_f77" (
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
  CONSTRAINT "documenso_airgap_helm_f77_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_airgap_helm_f77_tenant_id_idempotency_key_key"
  ON "documenso_airgap_helm_f77"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_airgap_helm_f77_tenant_id_status_created_at_idx"
  ON "documenso_airgap_helm_f77"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_migrator_f78" (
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
  CONSTRAINT "documenso_migrator_f78_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_migrator_f78_tenant_id_idempotency_key_key"
  ON "documenso_migrator_f78"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_migrator_f78_tenant_id_status_created_at_idx"
  ON "documenso_migrator_f78"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_open_weight_ai_f79" (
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
  CONSTRAINT "documenso_open_weight_ai_f79_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_open_weight_ai_f79_tenant_id_idempotency_key_key"
  ON "documenso_open_weight_ai_f79"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_open_weight_ai_f79_tenant_id_status_created_at_idx"
  ON "documenso_open_weight_ai_f79"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_autonomous_nl_ai_f80" (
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
  CONSTRAINT "documenso_autonomous_nl_ai_f80_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_autonomous_nl_ai_f80_tenant_id_idempotency_key_key"
  ON "documenso_autonomous_nl_ai_f80"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_autonomous_nl_ai_f80_tenant_id_status_created_at_idx"
  ON "documenso_autonomous_nl_ai_f80"("tenant_id", "status", "created_at");
