CREATE INDEX messages_comments_by_sender_idx ON public.messages USING btree (organization_id, sender_address, "timestamp" DESC) WHERE ((content ->> 'kind'::text) = 'comment'::text);


