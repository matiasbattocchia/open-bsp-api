alter table "public"."messages" drop constraint "messages_external_id_key";

drop index if exists "public"."messages_external_id_key";


