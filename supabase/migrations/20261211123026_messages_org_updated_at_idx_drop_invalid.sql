-- Hand-written: a concurrent build cut short leaves an invalid index under its
-- name, which `if not exists` would keep. Alone in its file, as a concurrent
-- statement must be.
drop index concurrently if exists public.messages_org_updated_at_idx;
