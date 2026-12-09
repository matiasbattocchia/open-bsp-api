-- Builds in one scan of messages, blocking its writes meanwhile (about 6 s on
-- prod, 2026-12-09): deploy it at a quiet hour.
CREATE INDEX messages_templates_idx ON public.messages USING btree (organization_id, organization_address, created_at) WHERE (((content ->> 'kind'::text) = 'template'::text) AND (sender_address IS NULL));
