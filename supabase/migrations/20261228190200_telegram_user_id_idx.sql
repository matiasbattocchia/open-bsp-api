-- On its own: contacts wait for it, and messages must not.
CREATE INDEX contacts_addresses_user_id_idx ON public.contacts_addresses USING btree (organization_id, organization_address, ((extra ->> 'user_id'::text))) WHERE ((service = 'telegram'::public.service) AND ((extra ->> 'user_id'::text) IS NOT NULL));
