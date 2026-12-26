-- Production Batch 2 (R33-F06 through R33-F10): normalized feature state tables reusing documenso_prod_usage_ledger

CREATE TABLE IF NOT EXISTS "documenso_core_f06_state_f06" (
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
  CONSTRAINT "documenso_core_f06_state_f06_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_core_f06_state_f06_tenant_id_idempotency_key_key"
  ON "documenso_core_f06_state_f06"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_core_f06_state_f06_tenant_id_status_created_at_idx"
  ON "documenso_core_f06_state_f06"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_core_f07_state_f07" (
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
  CONSTRAINT "documenso_core_f07_state_f07_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_core_f07_state_f07_tenant_id_idempotency_key_key"
  ON "documenso_core_f07_state_f07"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_core_f07_state_f07_tenant_id_status_created_at_idx"
  ON "documenso_core_f07_state_f07"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_core_f08_state_f08" (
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
  CONSTRAINT "documenso_core_f08_state_f08_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_core_f08_state_f08_tenant_id_idempotency_key_key"
  ON "documenso_core_f08_state_f08"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_core_f08_state_f08_tenant_id_status_created_at_idx"
  ON "documenso_core_f08_state_f08"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_reliability_incidents_f09" (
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
  CONSTRAINT "documenso_reliability_incidents_f09_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_reliability_incidents_f09_tenant_id_idempotency_key_key"
  ON "documenso_reliability_incidents_f09"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_reliability_incidents_f09_tenant_id_status_created_at_idx"
  ON "documenso_reliability_incidents_f09"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_ai_routing_traces_f10" (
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
  CONSTRAINT "documenso_ai_routing_traces_f10_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_ai_routing_traces_f10_tenant_id_idempotency_key_key"
  ON "documenso_ai_routing_traces_f10"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_ai_routing_traces_f10_tenant_id_status_created_at_idx"
  ON "documenso_ai_routing_traces_f10"("tenant_id", "status", "created_at");
