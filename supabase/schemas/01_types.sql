
create type public.service as enum (
  'whatsapp',
  'instagram',
  'local',
  'slack',
  'discord',
  'teams',
  'whatsapp-web',
  'tiktok',
  'telegram'
);

create type public.webhook_operation as enum ('insert', 'update');

-- A queued send's place in its account's line (dispatch_queue), in this
-- order: engaged (the contact wrote in the last 10 minutes), normal, bulk (a
-- template, what a campaign sends).
create type public.dispatch_priority as enum ('engaged', 'normal', 'bulk');

create type public.webhook_table as enum (
  'messages',
  'conversations',
  'organizations_addresses',
  'contacts_addresses',
  'logs'
);

create type public.role as enum ('owner', 'admin', 'member');
