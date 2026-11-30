alter table "public"."metrics" add column "dimension" text;

alter table "public"."metrics" add constraint "metrics_breakdown_check" CHECK (((dimension IS NULL) = (breakdown IS NULL))) not valid;

alter table "public"."metrics" validate constraint "metrics_breakdown_check";


