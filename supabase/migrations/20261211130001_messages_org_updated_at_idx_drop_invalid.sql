-- Hand-written: drops the invalid index the cut-short builds left. Concurrently,
-- so nothing queues behind it, and alone in its file, as a concurrent
-- statement must be.
drop index concurrently if exists public.messages_org_updated_at_idx;
