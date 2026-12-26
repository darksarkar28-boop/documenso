-- Production Batch 5 (R33-F21 through R33-F25): normalized feature state tables reusing documenso_prod_usage_ledger

CREATE TABLE IF NOT EXISTS "documenso_perf_benchmark_runs_f21" (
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
  CONSTRAINT "documenso_perf_benchmark_runs_f21_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_perf_benchmark_runs_f21_tenant_id_idempotency_key_key"
  ON "documenso_perf_benchmark_runs_f21"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_perf_benchmark_runs_f21_tenant_id_status_created_at_idx"
  ON "documenso_perf_benchmark_runs_f21"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_collab_crdt_snapshots_f22" (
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
  CONSTRAINT "documenso_collab_crdt_snapshots_f22_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_collab_crdt_snapshots_f22_tenant_id_idempotency_key_key"
  ON "documenso_collab_crdt_snapshots_f22"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_collab_crdt_snapshots_f22_tenant_id_status_created_at_idx"
  ON "documenso_collab_crdt_snapshots_f22"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_report_schedules_f23" (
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
  CONSTRAINT "documenso_report_schedules_f23_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_report_schedules_f23_tenant_id_idempotency_key_key"
  ON "documenso_report_schedules_f23"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_report_schedules_f23_tenant_id_status_created_at_idx"
  ON "documenso_report_schedules_f23"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_document_export_jobs_f24" (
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
  CONSTRAINT "documenso_document_export_jobs_f24_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_document_export_jobs_f24_tenant_id_idempotency_key_key"
  ON "documenso_document_export_jobs_f24"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_document_export_jobs_f24_tenant_id_status_created_at_idx"
  ON "documenso_document_export_jobs_f24"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_experiment_assignments_f25" (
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
  CONSTRAINT "documenso_experiment_assignments_f25_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_experiment_assignments_f25_tenant_id_idempotency_key_key"
  ON "documenso_experiment_assignments_f25"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_experiment_assignments_f25_tenant_id_status_created_at_idx"
  ON "documenso_experiment_assignments_f25"("tenant_id", "status", "created_at");
