-- Only the sanitized OTLP projection is retained. Keep an idempotent trace
-- identity while a receiver is unavailable, independent of app restarts.
CREATE TABLE documenso_f11_priority_spans (
  trace_id text PRIMARY KEY,
  tenant_ref text NOT NULL,
  span jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  due_at timestamptz NOT NULL DEFAULT now(),
  lease uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX f11_retry_order ON documenso_f11_priority_spans(due_at,trace_id);
