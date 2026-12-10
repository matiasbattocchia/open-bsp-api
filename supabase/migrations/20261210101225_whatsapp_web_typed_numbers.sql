drop index if exists "public"."contacts_addresses_phone_number_idx";

CREATE INDEX contacts_addresses_phone_number_idx ON public.contacts_addresses USING btree (((extra ->> 'phone_number'::text))) WHERE (service = ANY (ARRAY['whatsapp'::public.service, 'whatsapp-web'::public.service]));


