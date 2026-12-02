alter table "public"."organizations_addresses" drop constraint "organizations_addresses_issue_reason";

alter table "public"."organizations_addresses" add constraint "organizations_addresses_issue_reason" CHECK (((issue IS NULL) OR ((issue ->> 'reason'::text) = ANY (ARRAY['logged_out'::text, 'banned'::text, 'expired'::text, 'removed'::text, 'offboarded'::text, 'deleted'::text, 'violation'::text, 'restricted'::text, 'locked'::text, 'moved'::text, 'replaced'::text, 'outdated'::text])))) not valid;

alter table "public"."organizations_addresses" validate constraint "organizations_addresses_issue_reason";


