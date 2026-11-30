CREATE INDEX messages_data_url_idx ON public.messages USING btree (organization_id, (((content -> 'data'::text) ->> 'url'::text))) WHERE (((content -> 'data'::text) ->> 'url'::text) IS NOT NULL);


