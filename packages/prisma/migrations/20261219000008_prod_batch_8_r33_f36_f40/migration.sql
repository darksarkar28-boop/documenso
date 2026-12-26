-- Production Batch 8 (R33-F36 through R33-F40): normalized feature state tables reusing documenso_prod_usage_ledger

CREATE TABLE IF NOT EXISTS "documenso_regional_shard_directory_f36" (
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
  CONSTRAINT "documenso_regional_shard_directory_f36_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_regional_shard_directory_f36_tenant_id_idempotency_key_key"
  ON "documenso_regional_shard_directory_f36"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_regional_shard_directory_f36_tenant_id_status_created_at_idx"
  ON "documenso_regional_shard_directory_f36"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_ecosystem_federation_links_f37" (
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
  CONSTRAINT "documenso_ecosystem_federation_links_f37_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_ecosystem_federation_links_f37_tenant_id_idempotency_key_key"
  ON "documenso_ecosystem_federation_links_f37"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_ecosystem_federation_links_f37_tenant_id_status_created_at_idx"
  ON "documenso_ecosystem_federation_links_f37"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_web_workspace_sessions_f38" (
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
  CONSTRAINT "documenso_web_workspace_sessions_f38_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_web_workspace_sessions_f38_tenant_id_idempotency_key_key"
  ON "documenso_web_workspace_sessions_f38"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_web_workspace_sessions_f38_tenant_id_status_created_at_idx"
  ON "documenso_web_workspace_sessions_f38"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_desktop_sync_state_f39" (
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
  CONSTRAINT "documenso_desktop_sync_state_f39_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_desktop_sync_state_f39_tenant_id_idempotency_key_key"
  ON "documenso_desktop_sync_state_f39"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_desktop_sync_state_f39_tenant_id_status_created_at_idx"
  ON "documenso_desktop_sync_state_f39"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_platform_integration_bindings_f40" (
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
  CONSTRAINT "documenso_platform_integration_bindings_f40_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_platform_integration_bindings_f40_tenant_id_idempotency_key_key"
  ON "documenso_platform_integration_bindings_f40"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_platform_integration_bindings_f40_tenant_id_status_created_at_idx"
  ON "documenso_platform_integration_bindings_f40"("tenant_id", "status", "created_at");
