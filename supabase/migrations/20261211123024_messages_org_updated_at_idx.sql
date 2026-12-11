-- Hand-written: built concurrently, so message inserts go on while it builds
-- (a plain build locks them out for as long as it reads the table). With no
-- statement timeout: a build over every message outlasts the deploy's two
-- minutes. A build cut short leaves an invalid index under its name, which
-- `if not exists` would keep, so whatever holds the name is dropped first.
set statement_timeout = 0;

drop index concurrently if exists public.messages_org_updated_at_idx;

create index concurrently messages_org_updated_at_idx
on public.messages
using btree (organization_id, updated_at, id);
