alter table "public"."agents" add constraint "agents_no_secrets_in_extra" CHECK (((NOT COALESCE((extra ? 'api_key'::text), false)) AND (NOT COALESCE(jsonb_path_exists(extra, '$."tools"[*]."config"?((exists (@."headers") || exists (@."password")) || exists (@."token"))'::jsonpath), false)))) not valid;

alter table "public"."agents" validate constraint "agents_no_secrets_in_extra";

alter table "public"."organizations" add constraint "organizations_no_secrets_in_extra" CHECK ((NOT COALESCE(((extra -> 'media_preprocessing'::text) ? 'api_key'::text), false))) not valid;

alter table "public"."organizations" validate constraint "organizations_no_secrets_in_extra";


