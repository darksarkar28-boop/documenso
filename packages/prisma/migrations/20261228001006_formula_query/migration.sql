CREATE INDEX f06_live_pair_cursor ON documenso_core_f06_state_f06
  (tenant_id, (payload_json->>'documentId'), (payload_json->>'templateId'), id)
  WHERE deleted_at IS NULL;
CREATE INDEX f06_live_pair_status_cursor ON documenso_core_f06_state_f06
  (tenant_id, (payload_json->>'documentId'), (payload_json->>'templateId'), status, id)
  WHERE deleted_at IS NULL;
