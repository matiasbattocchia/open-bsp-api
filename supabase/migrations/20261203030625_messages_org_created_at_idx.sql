CREATE INDEX messages_org_created_at_idx ON public.messages USING btree (organization_id, created_at);


