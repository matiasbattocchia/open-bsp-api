-- The queue is OpenBSP's: no policy, so only the service role and the
-- queue's own functions read or write it. A queued message reads as pending
-- on the message itself.
alter table public.dispatch_queue enable row level security;
