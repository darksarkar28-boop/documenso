-- Production Batch 3 (R33-F11 through R33-F15): normalized feature state tables reusing documenso_prod_usage_ledger

CREATE TABLE IF NOT EXISTS "documenso_telemetry_slo_windows_f11" (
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
  CONSTRAINT "documenso_telemetry_slo_windows_f11_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_telemetry_slo_windows_f11_tenant_id_idempotency_key_key"
  ON "documenso_telemetry_slo_windows_f11"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_telemetry_slo_windows_f11_tenant_id_status_created_at_idx"
  ON "documenso_telemetry_slo_windows_f11"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_mcp_tool_invocations_f12" (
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
  CONSTRAINT "documenso_mcp_tool_invocations_f12_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_mcp_tool_invocations_f12_tenant_id_idempotency_key_key"
  ON "documenso_mcp_tool_invocations_f12"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_mcp_tool_invocations_f12_tenant_id_status_created_at_idx"
  ON "documenso_mcp_tool_invocations_f12"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_cloudevents_outbox_f13" (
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
  CONSTRAINT "documenso_cloudevents_outbox_f13_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_cloudevents_outbox_f13_tenant_id_idempotency_key_key"
  ON "documenso_cloudevents_outbox_f13"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_cloudevents_outbox_f13_tenant_id_status_created_at_idx"
  ON "documenso_cloudevents_outbox_f13"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_search_sync_checkpoints_f14" (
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
  CONSTRAINT "documenso_search_sync_checkpoints_f14_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_search_sync_checkpoints_f14_tenant_id_idempotency_key_key"
  ON "documenso_search_sync_checkpoints_f14"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_search_sync_checkpoints_f14_tenant_id_status_created_at_idx"
  ON "documenso_search_sync_checkpoints_f14"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_ci_quality_snapshots_f15" (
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
  CONSTRAINT "documenso_ci_quality_snapshots_f15_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_ci_quality_snapshots_f15_tenant_id_idempotency_key_key"
  ON "documenso_ci_quality_snapshots_f15"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_ci_quality_snapshots_f15_tenant_id_status_created_at_idx"
  ON "documenso_ci_quality_snapshots_f15"("tenant_id", "status", "created_at");
