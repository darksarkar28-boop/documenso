-- Production Batch 6 (R33-F26 through R33-F30): normalized feature state tables reusing documenso_prod_usage_ledger

CREATE TABLE IF NOT EXISTS "documenso_comms_delivery_log_f26" (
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
  CONSTRAINT "documenso_comms_delivery_log_f26_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_comms_delivery_log_f26_tenant_id_idempotency_key_key"
  ON "documenso_comms_delivery_log_f26"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_comms_delivery_log_f26_tenant_id_status_created_at_idx"
  ON "documenso_comms_delivery_log_f26"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_enterprise_scim_sync_f27" (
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
  CONSTRAINT "documenso_enterprise_scim_sync_f27_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_enterprise_scim_sync_f27_tenant_id_idempotency_key_key"
  ON "documenso_enterprise_scim_sync_f27"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_enterprise_scim_sync_f27_tenant_id_status_created_at_idx"
  ON "documenso_enterprise_scim_sync_f27"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_graph_sync_entities_f28" (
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
  CONSTRAINT "documenso_graph_sync_entities_f28_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_graph_sync_entities_f28_tenant_id_idempotency_key_key"
  ON "documenso_graph_sync_entities_f28"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_graph_sync_entities_f28_tenant_id_status_created_at_idx"
  ON "documenso_graph_sync_entities_f28"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_audio_media_sessions_f29" (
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
  CONSTRAINT "documenso_audio_media_sessions_f29_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_audio_media_sessions_f29_tenant_id_idempotency_key_key"
  ON "documenso_audio_media_sessions_f29"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_audio_media_sessions_f29_tenant_id_status_created_at_idx"
  ON "documenso_audio_media_sessions_f29"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_ocr_extraction_jobs_f30" (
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
  CONSTRAINT "documenso_ocr_extraction_jobs_f30_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_ocr_extraction_jobs_f30_tenant_id_idempotency_key_key"
  ON "documenso_ocr_extraction_jobs_f30"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_ocr_extraction_jobs_f30_tenant_id_status_created_at_idx"
  ON "documenso_ocr_extraction_jobs_f30"("tenant_id", "status", "created_at");
