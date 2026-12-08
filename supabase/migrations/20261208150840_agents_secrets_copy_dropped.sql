drop trigger if exists "set_secrets" on "public"."agents";

drop trigger if exists "set_secrets" on "public"."organizations";

drop function if exists "public"."copy_agent_secrets_to_vault"();

drop function if exists "public"."copy_organization_secrets_to_vault"();

drop function if exists "public"."jsonb_overlay"(a jsonb, b jsonb);


