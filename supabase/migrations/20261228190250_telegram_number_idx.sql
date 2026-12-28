-- Hand-written `concurrently`, so no message waits for it: it reads the whole
-- table twice, 8.5 s each on prod, and finds nothing to put in it. On its own: a
-- concurrent build works only as the first statement of its file.
CREATE INDEX CONCURRENTLY messages_telegram_number_idx ON public.messages USING btree (organization_id, organization_address, split_part(external_id, '.'::text, 4)) WHERE ((service = 'telegram'::public.service) AND (conversation_address !~ '^-100\d{10}'::text));
