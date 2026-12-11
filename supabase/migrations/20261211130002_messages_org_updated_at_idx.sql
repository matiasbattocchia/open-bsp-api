-- Hand-written: a plain build, which writes to messages wait for (about a
-- minute on prod; reads go on). A concurrent one can't lift the platform's
-- two-minute statement timeout in its own file and outlasts it; a plain one
-- can share a transaction with the settings that lift it.
set statement_timeout = 0;

set maintenance_work_mem = '128MB';

create index messages_org_updated_at_idx
on public.messages
using btree (organization_id, updated_at, id);
