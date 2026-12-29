-- Emit only the first committed completion of an active embedded session.
CREATE TABLE documenso_f04_completion (
    event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id text NOT NULL,
    session_id text NOT NULL,
    document_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    attempts integer NOT NULL DEFAULT 0,
    due_at timestamptz NOT NULL DEFAULT now(),
    lease uuid,
    delivered_at timestamptz,
    UNIQUE (tenant_id,session_id)
);
CREATE INDEX f04_pending_callback ON documenso_f04_completion(tenant_id,due_at) WHERE delivered_at IS NULL;
CREATE INDEX f04_active_document ON documenso_core_f04_state_f04
 (tenant_id,(payload_json->>'documentId')) WHERE deleted_at IS NULL AND status='ACTIVE';

CREATE FUNCTION enqueue_f04_completion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO documenso_f04_completion(tenant_id,session_id,document_id)
  SELECT s.tenant_id,s.id,e.id
    FROM "Envelope" e JOIN "Team" t ON t.id=e."teamId"
    JOIN documenso_core_f04_state_f04 s ON s.tenant_id=t."organisationId"
      AND s.payload_json->>'documentId'=e.id
   WHERE e.id=NEW.id AND e.type='DOCUMENT' AND e.status='COMPLETED' AND e."deletedAt" IS NULL
     AND s.deleted_at IS NULL AND s.status='ACTIVE'
     AND jsonb_typeof(s.payload_json->'tokenExpiresAt')='number'
     AND s.payload_json->'tokenExpiresAt'>to_jsonb(extract(epoch FROM statement_timestamp()))
     AND EXISTS (SELECT 1 FROM "Recipient" r WHERE r."envelopeId"=e.id
       AND lower(r.email)=lower(s.payload_json->>'signerEmail') AND r.role='SIGNER'
       AND r."documentDeletedAt" IS NULL AND r."signingStatus"='SIGNED')
  ON CONFLICT (tenant_id,session_id) DO NOTHING;
  RETURN NULL;
END;
$$;

-- Read the final recipient state even when the transaction updates it last.
CREATE CONSTRAINT TRIGGER f04_envelope_completed
AFTER UPDATE OF status ON "Envelope" DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status='COMPLETED')
EXECUTE FUNCTION enqueue_f04_completion();
