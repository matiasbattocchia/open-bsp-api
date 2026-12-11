-- Hand-written: dropped concurrently, so the drop waits for the queries
-- reading the index without queueing message inserts behind it. Alone in its
-- file, as concurrently requires.
drop index concurrently if exists public.messages_updated_at_idx;
