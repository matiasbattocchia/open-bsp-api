
  create table "public"."messages_media" (
    "name" text not null,
    "message_id" uuid not null
      );


alter table "public"."messages_media" enable row level security;

CREATE INDEX messages_media_message_id_idx ON public.messages_media USING btree (message_id);

CREATE UNIQUE INDEX messages_media_pkey ON public.messages_media USING btree (name, message_id);

alter table "public"."messages_media" add constraint "messages_media_pkey" PRIMARY KEY using index "messages_media_pkey";

alter table "public"."messages_media" add constraint "messages_media_message_id_fkey" FOREIGN KEY (message_id) REFERENCES public.messages(id) ON DELETE CASCADE not valid;

alter table "public"."messages_media" validate constraint "messages_media_message_id_fkey";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.hold_media()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _files text[] := public.media_files(new.content);
begin
  if tg_op = 'UPDATE' then
    if old.content is not distinct from new.content then
      return null;
    end if;

    delete from public.messages_media h
    where h.message_id = new.id
      and h.name <> all (_files);
  end if;

  insert into public.messages_media (name, message_id)
  select f, new.id
  from unnest(_files) f
  on conflict do nothing;

  return null;
end;
$function$
;

grant delete on table "public"."messages_media" to "anon";

grant insert on table "public"."messages_media" to "anon";

grant references on table "public"."messages_media" to "anon";

grant select on table "public"."messages_media" to "anon";

grant trigger on table "public"."messages_media" to "anon";

grant truncate on table "public"."messages_media" to "anon";

grant update on table "public"."messages_media" to "anon";

grant delete on table "public"."messages_media" to "authenticated";

grant insert on table "public"."messages_media" to "authenticated";

grant references on table "public"."messages_media" to "authenticated";

grant select on table "public"."messages_media" to "authenticated";

grant trigger on table "public"."messages_media" to "authenticated";

grant truncate on table "public"."messages_media" to "authenticated";

grant update on table "public"."messages_media" to "authenticated";

grant delete on table "public"."messages_media" to "service_role";

grant insert on table "public"."messages_media" to "service_role";

grant references on table "public"."messages_media" to "service_role";

grant select on table "public"."messages_media" to "service_role";

grant trigger on table "public"."messages_media" to "service_role";

grant truncate on table "public"."messages_media" to "service_role";

grant update on table "public"."messages_media" to "service_role";

CREATE TRIGGER hold_media AFTER INSERT OR UPDATE OF content ON public.messages FOR EACH ROW EXECUTE FUNCTION public.hold_media();



revoke execute on function public.hold_media() from public, anon, authenticated;
