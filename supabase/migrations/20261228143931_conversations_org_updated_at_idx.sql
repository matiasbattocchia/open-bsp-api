drop index if exists "public"."conversations_updated_at_idx";

CREATE INDEX conversations_org_updated_at_idx ON public.conversations USING btree (organization_id, updated_at, id);


