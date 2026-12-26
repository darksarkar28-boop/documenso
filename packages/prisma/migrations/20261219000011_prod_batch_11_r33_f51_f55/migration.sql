-- Production Batch 11 (R33-F51 through R33-F55): normalized feature state tables reusing documenso_prod_usage_ledger

CREATE TABLE IF NOT EXISTS "documenso_crm_deal_sync_f51" (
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
  CONSTRAINT "documenso_crm_deal_sync_f51_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_crm_deal_sync_f51_tenant_id_idempotency_key_key"
  ON "documenso_crm_deal_sync_f51"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_crm_deal_sync_f51_tenant_id_status_created_at_idx"
  ON "documenso_crm_deal_sync_f51"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_vdr_nda_gates_f52" (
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
  CONSTRAINT "documenso_vdr_nda_gates_f52_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_vdr_nda_gates_f52_tenant_id_idempotency_key_key"
  ON "documenso_vdr_nda_gates_f52"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_vdr_nda_gates_f52_tenant_id_status_created_at_idx"
  ON "documenso_vdr_nda_gates_f52"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_part11_gxp_packs_f53" (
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
  CONSTRAINT "documenso_part11_gxp_packs_f53_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_part11_gxp_packs_f53_tenant_id_idempotency_key_key"
  ON "documenso_part11_gxp_packs_f53"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_part11_gxp_packs_f53_tenant_id_status_created_at_idx"
  ON "documenso_part11_gxp_packs_f53"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_payment_gated_seals_f54" (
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
  CONSTRAINT "documenso_payment_gated_seals_f54_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_payment_gated_seals_f54_tenant_id_idempotency_key_key"
  ON "documenso_payment_gated_seals_f54"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_payment_gated_seals_f54_tenant_id_status_created_at_idx"
  ON "documenso_payment_gated_seals_f54"("tenant_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "documenso_hybrid_routing_dags_f55" (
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
  CONSTRAINT "documenso_hybrid_routing_dags_f55_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "documenso_hybrid_routing_dags_f55_tenant_id_idempotency_key_key"
  ON "documenso_hybrid_routing_dags_f55"("tenant_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "documenso_hybrid_routing_dags_f55_tenant_id_status_created_at_idx"
  ON "documenso_hybrid_routing_dags_f55"("tenant_id", "status", "created_at");
