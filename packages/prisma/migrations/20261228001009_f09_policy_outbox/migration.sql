-- The policy and its notification always commit or roll back together.
CREATE TABLE documenso_f09_outbox (
  seq BIGSERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, record_id TEXT NOT NULL,
  version INTEGER NOT NULL, body JSONB NOT NULL,
  due_at TIMESTAMPTZ NOT NULL DEFAULT now(), attempts INTEGER NOT NULL DEFAULT 0,
  lease UUID, delivered_at TIMESTAMPTZ,
  UNIQUE (tenant_id,record_id,version)
);
CREATE INDEX f09_pending ON documenso_f09_outbox (due_at,seq) WHERE delivered_at IS NULL;
CREATE FUNCTION documenso_f09_enqueue() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO documenso_f09_outbox (tenant_id,record_id,version,body)
  VALUES (NEW.tenant_id,NEW.id,NEW.version,jsonb_build_object(
    'tenantId',NEW.tenant_id,'recordId',NEW.id,'version',NEW.version,'status',NEW.status,
    'deleted',NEW.deleted_at IS NOT NULL,'checksum',NEW.audit_checksum));
  RETURN NEW;
END;
$$;
CREATE TRIGGER f09_policy_notification AFTER INSERT OR UPDATE OF version
  ON documenso_reliability_incidents_f09 FOR EACH ROW EXECUTE FUNCTION documenso_f09_enqueue();
