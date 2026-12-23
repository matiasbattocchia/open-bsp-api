-- Hand-written: db diff does not model extended statistics. They count from
-- the next analyze, so this runs it, on the two columns alone; neither
-- statement blocks reads or writes.
create statistics public.messages_account_stats (dependencies)
on organization_id, organization_address
from public.messages;

analyze public.messages (organization_id, organization_address);
