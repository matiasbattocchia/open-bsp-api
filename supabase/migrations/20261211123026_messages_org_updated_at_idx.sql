-- Hand-written: built concurrently, so message inserts go on while it builds
-- (a plain build locks them out for as long as it reads the table). Alone in
-- its file, as a concurrent statement must be.
create index concurrently messages_org_updated_at_idx
on public.messages
using btree (organization_id, updated_at, id);
