drop index if exists "public"."contacts_addresses_updated_at_idx";

CREATE INDEX contacts_addresses_org_updated_at_idx ON public.contacts_addresses USING btree (organization_id, updated_at, address);


