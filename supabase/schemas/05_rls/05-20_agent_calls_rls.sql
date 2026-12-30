-- OpenBSP's own, like dispatch_queue: no policy, so only the service role and
-- the functions that call the agent read or write it.
alter table public.agent_calls enable row level security;
