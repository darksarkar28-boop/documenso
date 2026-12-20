-- Production Batch 7 (R33-F31 through R33-F35): normalized feature state tables reusing documenso_prod_usage_ledger

CREATE TABLE IF NOT EXISTS "documenso_deployment_release_meta_f31" (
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
  CONSTRAINT "documenso_deployment_release_meta_f31_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_deployment_release_meta_f31_tenant_id_idempotency_key_key"
  ON "documenso_deployment_release_meta_f31"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_deployment_release_meta_f31_tenant_id_status_created_at_idx"
  ON "documenso_deployment_release_meta_f31"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_installed_extensions_f32" (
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
  CONSTRAINT "documenso_installed_extensions_f32_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_installed_extensions_f32_tenant_id_idempotency_key_key"
  ON "documenso_installed_extensions_f32"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_installed_extensions_f32_tenant_id_status_created_at_idx"
  ON "documenso_installed_extensions_f32"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_i18n_override_bundles_f33" (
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
  CONSTRAINT "documenso_i18n_override_bundles_f33_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_i18n_override_bundles_f33_tenant_id_idempotency_key_key"
  ON "documenso_i18n_override_bundles_f33"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_i18n_override_bundles_f33_tenant_id_status_created_at_idx"
  ON "documenso_i18n_override_bundles_f33"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_mobile_sync_cursors_f34" (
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
  CONSTRAINT "documenso_mobile_sync_cursors_f34_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_mobile_sync_cursors_f34_tenant_id_idempotency_key_key"
  ON "documenso_mobile_sync_cursors_f34"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_mobile_sync_cursors_f34_tenant_id_status_created_at_idx"
  ON "documenso_mobile_sync_cursors_f34"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_autonomous_agent_runs_f35" (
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
  CONSTRAINT "documenso_autonomous_agent_runs_f35_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_autonomous_agent_runs_f35_tenant_id_idempotency_key_key"
  ON "documenso_autonomous_agent_runs_f35"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_autonomous_agent_runs_f35_tenant_id_status_created_at_idx"
  ON "documenso_autonomous_agent_runs_f35"("tenant_id", "status", "created_at");
