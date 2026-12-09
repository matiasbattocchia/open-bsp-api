-- OpenBSP's own bookkeeping: no policy, so only the service role and
-- reap_data read or write it.
alter table public.storage_deletions enable row level security;
