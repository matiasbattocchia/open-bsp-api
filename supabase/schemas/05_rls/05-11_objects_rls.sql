-- The media bucket holds each organization's files under
-- organizations/<org>/: attachments/, what a message carries; artifacts/,
-- what AI makes; pictures/, the accounts' and contacts' profile pictures, all
-- three named by the SHA-256 of their bytes; and files/, the organization's
-- own, by the names it gives them.

create policy "members can download their orgs media"
on storage.objects
for select
to authenticated, anon
using (
  bucket_id = 'media'
  and (storage.foldername(name))[2] in ( select private.get_authorized_orgs('member')::text )
  -- Attachments of membership-scoped conversations (e.g. a private Slack
  -- DM) are only downloadable by members who can see a referencing message;
  -- unreferenced objects (just-uploaded, legacy) stay org-scoped.
  and private.is_media_visible(name)
);

-- Members store attachments and their own files; artifacts and pictures are
-- the server's.
create policy "members can upload their orgs media"
on storage.objects
for insert
to authenticated, anon
with check (
  bucket_id = 'media'
  and (storage.foldername(name))[1] = 'organizations'
  and (storage.foldername(name))[2] in ( select private.get_authorized_orgs('member')::text )
  and (storage.foldername(name))[3] in ('attachments', 'files')
);

-- Members delete the organization's own files, as they store them. The other
-- folders' files go when nothing holds them (storage-gc).
create policy "members can delete their orgs files"
on storage.objects
for delete
to authenticated, anon
using (
  bucket_id = 'media'
  and (storage.foldername(name))[1] = 'organizations'
  and (storage.foldername(name))[2] in ( select private.get_authorized_orgs('member')::text )
  and (storage.foldername(name))[3] = 'files'
);
