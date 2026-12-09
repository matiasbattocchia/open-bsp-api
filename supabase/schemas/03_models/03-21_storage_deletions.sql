-- Files whose messages reap_data deleted, each a candidate for deletion:
-- storage-gc removes one from the media bucket once nothing references it (a
-- message, an account's or a contact's picture; take_storage_deletions), then
-- its row. Files are named by their content, so another message may hold the
-- same one.
create table public.storage_deletions (
  -- The object's name in the media bucket: organizations/<org>/attachments/…
  name text not null,
  created_at timestamp with time zone default now() not null
);

alter table only public.storage_deletions
add constraint storage_deletions_pkey
primary key (name);
