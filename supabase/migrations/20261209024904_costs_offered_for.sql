alter table "billing"."costs" add column "offered_for" text[] not null default '{agents,media}'::text[];

alter table "billing"."costs" add constraint "costs_offered_for_check" CHECK ((offered_for <@ '{agents,media}'::text[])) not valid;

alter table "billing"."costs" validate constraint "costs_offered_for_check";

