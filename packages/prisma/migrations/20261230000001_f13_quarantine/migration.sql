-- Dispatch metadata remains separate from the evidence it protects.
ALTER TABLE "documenso_cloudevents_outbox_f13"
  ADD COLUMN IF NOT EXISTS "quarantined_at" TIMESTAMP(3);
