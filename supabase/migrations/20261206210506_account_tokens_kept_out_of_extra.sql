alter table "public"."organizations_addresses" add constraint "organizations_addresses_no_tokens_in_extra" CHECK ((NOT COALESCE((extra ?| ARRAY['access_token'::text, 'refresh_token'::text]), false))) not valid;

alter table "public"."organizations_addresses" validate constraint "organizations_addresses_no_tokens_in_extra";


