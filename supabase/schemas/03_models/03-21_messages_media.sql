-- The stored files each message holds, by their names in the media bucket
-- (organizations/<org>/<folder>/<file>), wherever its content names them
-- (media_files). A trigger on messages keeps them; they go with their message.
-- The download policy (is_media_visible) and storage-gc (unreferenced_media)
-- ask here which messages hold a file. System rows: no API role reads or writes
-- them.
create table public.messages_media (
  name text not null,
  message_id uuid not null
);

alter table public.messages_media
add constraint messages_media_pkey primary key (name, message_id);

alter table public.messages_media
add constraint messages_media_message_id_fkey
foreign key (message_id) references public.messages (id) on delete cascade;

-- The delete of a message finds its rows by it.
create index messages_media_message_id_idx
on public.messages_media
using btree (message_id);

alter table public.messages_media enable row level security;

-- A message's files as its content names them now: an insert adds them, a
-- change of content adds the new and drops those it no longer names. Security
-- definer: a member's insert writes rows no API role may.
create function public.hold_media() returns trigger
language plpgsql
security definer
set search_path to ''
as $$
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
$$;

revoke execute on function public.hold_media() from public, anon, authenticated;

create trigger hold_media
after insert or update of content
on public.messages
for each row
execute function public.hold_media();
