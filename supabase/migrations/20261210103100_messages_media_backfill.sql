-- Hand-written: a data backfill, which db diff does not emit. The files every
-- message holds now; hold_media keeps them from the previous migration on. Its
-- own migration, so the lock creating that trigger took on messages is not held
-- while this reads them all: it reads every message (about a minute on prod)
-- and blocks no writer.
insert into public.messages_media (name, message_id)
select f, m.id
from public.messages m
cross join lateral unnest(public.media_files(m.content)) f
on conflict do nothing;
