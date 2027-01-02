-- Set vault secrets for edge functions

select vault.create_secret(
  'http://api.supabase.internal:8000/functions/v1',
  'edge_functions_url',
  'Edge Functions base URL'
);

-- The service role key is the same for every local project
-- Note: the new secret auth key is not yet available in the Edge Functions environment variables
select vault.create_secret(
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU',
  'edge_functions_token',
  'Service role key'
);

-- ============================================================================
-- BILLING SEED DATA (must be before org inserts for initialize_subscription trigger)
-- ============================================================================

-- Products
insert into billing.products (id, name, unit, kind) values
  ('messages',      'Messages',      'count', 'counter'),
  ('conversations', 'Conversations', 'count', 'counter'),
  ('storage',       'Storage',       'gb',    'gauge'),
  ('organizations_addresses', 'Connections', 'count', 'gauge'),
  ('agents',        'Agents',        'count', 'gauge'),
  ('ai_credits',    'AI Credits',   'usd',   'balance');

-- Tiers (levels of trust: 0 = free, 1 = pro), one per plan: taking a plan
-- raises the organization to the plan's min_tier.
insert into billing.tiers (id, name, level) values
  ('free', 'Free', 0),
  ('pro',  'Pro',  1);

-- Tier limits (no row = no limit, and the UI shows no quota for it)
-- cap: ceiling for counter/gauge, floor for balance; null = unlimited
-- Pro's caps bound the extras a cycle can be charged: $90 of messages, $9 of
-- storage. Free's are its allowances: there is nothing extra to pay.
insert into billing.tiers_products (tier_id, product_id, interval, cap) values
  ('free', 'messages',                'cycle',    5000),
  ('free', 'conversations',           'cycle',    null),
  ('free', 'storage',                 'lifetime', 1),
  ('free', 'ai_credits',              'lifetime', 0),
  ('free', 'organizations_addresses', 'lifetime', 3),
  ('free', 'agents',                  'lifetime', null),

  ('pro',  'messages',                'cycle',    1000000),
  ('pro',  'conversations',           'cycle',    null),
  ('pro',  'storage',                 'lifetime', 100),
  ('pro',  'ai_credits',              'lifetime', 0),
  ('pro',  'organizations_addresses', 'lifetime', null),
  ('pro',  'agents',                  'lifetime', null);

-- Plans (min_tier: minimum tier level required)
insert into billing.plans (id, min_tier, price, billing_cycle, is_default) values
  ('free', 0, 0, null,    true),
  ('pro',  1, 9, 'month', false);

-- Plan product allowances and overage pricing
-- no rows for conversations (metered only, no limits or charges) nor for
-- connections (only Free's tier limits them)
-- Pro's extra messages are $1 per 10,000.
-- AI credits: $1 once, granted when the organization is created, on its first
-- plan (Free). Pro's is that same dollar: moving to it grants nothing.
insert into billing.plans_products (plan_id, product_id, interval, included, unit_price) values
  ('free', 'messages',   'cycle',    5000,   null),
  ('free', 'storage',    'lifetime', 1,      null),
  ('free', 'ai_credits', 'lifetime', 1.00,   null),

  ('pro',  'messages',   'cycle',    100000, 0.0001),
  ('pro',  'storage',    'lifetime', 10,     0.10),
  ('pro',  'ai_credits', 'lifetime', 1.00,   null);

-- Costs (provider-specific pricing structures)
-- Google: https://ai.google.dev/gemini-api/docs/pricing
-- Google: text/image/video share the same input rate. Audio has its own rate.
-- Google: Gemini 3 reports PDF page tokens as IMAGE modality. Native PDF text is free.
-- Groq: https://console.groq.com/docs/models
-- Anthropic: https://platform.claude.com/docs/en/about-claude/pricing
-- OpenIA: https://developers.openai.com/api/docs/pricing
insert into billing.costs (provider, product, quantity, unit, pricing) values
  ('whatsapp',  'marketing/ar',          1, 'templates',       '{"price": 0.0618}'),
  ('whatsapp',  'utility/ar',            1, 'templates',       '{"price": 0.026}'),
  ('whatsapp',  'authentication/ar',     1, 'templates',       '{"price": 0.026}');

-- The models offered on AI credits.
-- Anthropic: Haiku 5.5 bills prompts over 100k tokens at 5x; its row carries
-- the <=100k rate. Sonnet 5.5's cache_read is 0.05x input.
-- Google: Gemini 4 has one rate for every modality and prompt size (no audio_*
-- keys), thinking billed as output.
-- OpenAI: GPT-6 Luna and 6.1 Terra bill prompts over 272k tokens at 2x input
-- and 1.5x output; their rows carry the base rate. They call tools only
-- through the Responses API.
insert into billing.costs (provider, product, effective_at, quantity, unit, pricing) values
  ('anthropic', 'claude-haiku-5-5',    '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 0.10, "output": 0.50, "cache_read": 0.01, "cache_write": 0.125}'),
  ('anthropic', 'claude-sonnet-5-5',   '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 2.00, "output": 10.00, "cache_read": 0.10, "cache_write": 2.50}'),
  ('google',    'gemini-4-hydrogen',   '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 1.50, "output": 7.50, "cache_read": 0.075}'),
  ('groq',      'openai/gpt-oss-20b',  '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 0.075, "output": 0.30, "cache_read": 0.037}'),
  ('groq',      'openai/gpt-oss-120b', '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 0.15, "output": 0.60, "cache_read": 0.075}'),
  ('openai',    'gpt-6-luna',          '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 0.10, "output": 0.50, "cache_read": 0.01}'),
  ('openai',    'gpt-6.1-terra',       '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 1.00, "output": 5.00, "cache_read": 0.05}');

-- Offered for media preprocessing only.
-- Google: Gemini 3.8 Flash has one rate for every modality, so no audio_* keys —
-- audio falls back to input/cache_read. Google doubles it on 2027-01-01.
-- Gemini 3.1 Pro bills >200k-token prompts at 2x; a cost row has no tiers, so
-- it carries the <=200k rate. It doesn't price audio separately.
insert into billing.costs (provider, product, effective_at, quantity, unit, pricing, offered_for) values
  ('google', 'gemini-3.8-flash',       '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 0.75, "output": 3.75, "cache_read": 0.075}', '{media}'),
  ('google', 'gemini-3.8-flash',       '2027-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 1.50, "output": 7.50, "cache_read": 0.15}', '{media}'),
  ('google', 'gemini-3.1-pro-preview', '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 2.00, "output": 12.00, "cache_read": 0.20}', '{media}');

-- Withdrawn: a row with no price takes a model out of the app's lists and off
-- our key from its date on. Google reroutes 2.5 Flash to 3.5 Flash-Lite on
-- 2026-12-01; OpenAI shuts gpt-5-mini down on 2026-12-11, and shut both
-- chat-latest aliases down on 2026-08-10 (5.2's is priced as gpt-5.2). The
-- rest left the offer on 2026-12-08.
insert into billing.costs (provider, product, effective_at, quantity, unit, pricing) values
  ('google',    'gemini-2.5-flash',       '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 0.30, "output": 2.50, "cache_read": 0.03, "audio_input": 1.00, "audio_cache_read": 0.10}'),
  ('google',    'gemini-2.5-flash',       '2026-12-01T00:00:00Z', 1000000, 'tokens', null),
  ('openai',    'gpt-5-mini',             '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 0.25, "output": 2.00, "cache_read": 0.025}'),
  ('openai',    'gpt-5-mini',             '2026-12-11T00:00:00Z', 1000000, 'tokens', null),
  ('openai',    'gpt-5.2-chat-latest',    '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 1.75, "output": 14.00, "cache_read": 0.175}'),
  ('openai',    'gpt-5.2-chat-latest',    '2026-08-10T00:00:00Z', 1000000, 'tokens', null),
  ('openai',    'gpt-5.3-chat-latest',    '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 1.75, "output": 14.00, "cache_read": 0.175}'),
  ('openai',    'gpt-5.3-chat-latest',    '2026-08-10T00:00:00Z', 1000000, 'tokens', null),
  ('anthropic', 'claude-sonnet-4-6',      '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 3.00, "output": 15.00, "cache_read": 0.30, "cache_write": 3.75}'),
  ('anthropic', 'claude-sonnet-4-6',      '2026-12-08T00:00:00Z', 1000000, 'tokens', null),
  ('anthropic', 'claude-haiku-4-5',       '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 1.00, "output": 5.00, "cache_read": 0.10, "cache_write": 1.25}'),
  ('anthropic', 'claude-haiku-4-5',       '2026-12-08T00:00:00Z', 1000000, 'tokens', null),
  ('anthropic', 'claude-sonnet-5',        '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 2.00, "output": 10.00, "cache_read": 0.20, "cache_write": 2.50}'),
  ('anthropic', 'claude-sonnet-5',        '2026-12-08T00:00:00Z', 1000000, 'tokens', null),
  ('anthropic', 'claude-opus-5',          '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 5.00, "output": 25.00, "cache_read": 0.50, "cache_write": 6.25}'),
  ('anthropic', 'claude-opus-5',          '2026-12-08T00:00:00Z', 1000000, 'tokens', null),
  ('google',    'gemini-3-flash-preview', '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 0.50, "output": 3.00, "cache_read": 0.05, "audio_input": 1.00, "audio_cache_read": 0.10}'),
  ('google',    'gemini-3-flash-preview', '2026-12-08T00:00:00Z', 1000000, 'tokens', null),
  ('google',    'gemini-3.5-flash-lite',  '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 0.30, "output": 2.50, "cache_read": 0.03}'),
  ('google',    'gemini-3.5-flash-lite',  '2026-12-08T00:00:00Z', 1000000, 'tokens', null),
  ('google',    'gemini-4-neon',          '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 3.00, "output": 15.00, "cache_read": 0.15}'),
  ('google',    'gemini-4-neon',          '2026-12-08T00:00:00Z', 1000000, 'tokens', null),
  ('google',    'gemini-4-argon',         '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 2.00, "output": 10.00, "cache_read": 0.10}'),
  ('google',    'gemini-4-argon',         '2026-12-01T00:00:00Z', 1000000, 'tokens', '{"input": 4.00, "output": 20.00, "cache_read": 0.20}'),
  ('google',    'gemini-4-argon',         '2026-12-08T00:00:00Z', 1000000, 'tokens', null),
  ('google',    'gemini-4-carbon',        '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 2.00, "output": 10.00, "cache_read": 0.10}'),
  ('google',    'gemini-4-carbon',        '2026-12-01T00:00:00Z', 1000000, 'tokens', '{"input": 4.00, "output": 20.00, "cache_read": 0.20}'),
  ('google',    'gemini-4-carbon',        '2026-12-08T00:00:00Z', 1000000, 'tokens', null),
  ('openai',    'gpt-5.4-nano',           '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 0.20, "output": 1.25, "cache_read": 0.02}'),
  ('openai',    'gpt-5.4-nano',           '2026-12-08T00:00:00Z', 1000000, 'tokens', null),
  ('openai',    'gpt-5.4-mini',           '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 0.75, "output": 4.50, "cache_read": 0.075}'),
  ('openai',    'gpt-5.4-mini',           '2026-12-08T00:00:00Z', 1000000, 'tokens', null),
  ('openai',    'gpt-5.4',                '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 2.50, "output": 15.00, "cache_read": 0.25}'),
  ('openai',    'gpt-5.4',                '2026-12-08T00:00:00Z', 1000000, 'tokens', null),
  ('openai',    'gpt-5.5',                '2026-01-01T00:00:00Z', 1000000, 'tokens', '{"input": 5.00, "output": 30.00, "cache_read": 0.50}'),
  ('openai',    'gpt-5.5',                '2026-12-08T00:00:00Z', 1000000, 'tokens', null);

-- ============================================================================
-- SEED DATA - Minecraft Creature-Themed Organizations & Users
-- ============================================================================
--
-- Organization Structure:
-- 1. Mountain Peaks (Org 1) - Neutral creatures - Most complete, has all test data
--    - goat@craft.com (owner) - also admin of Plains, pending admin invite from Dark Forest
--    - spider@craft.com (admin)
--    - enderman@craft.com (member)
--    - bat@craft.com (pending invitation - not registered)
--
-- 2. Plains (Org 2) - Passive creatures - For cross-org testing
--    - sheep@craft.com (owner)
--    - goat@craft.com (admin - from Org 1)
--
-- 3. Dark Forest (Org 3) - Aggressive creatures - For invitation testing; its
--    invoice is being charged
--    - zombie@craft.com (owner)
--    - goat@craft.com (pending admin invitation - from Org 1)
--
-- ============================================================================

-- Create all 3 organizations
insert into public.organizations (id, name, extra) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'Mountain Peaks', '{"media_preprocessing": {"mode": "active"}}'),
  ('4b293e9e-5f4a-5b7c-9d0e-1f2a3b4c5d6e', 'Plains', '{"media_preprocessing": {"mode": "active"}}'),
  ('5c3a4f0f-6e5b-6c8d-0e1f-2a3b4c5d6e7f', 'Dark Forest', '{"media_preprocessing": {"mode": "active"}}')
;

-- Create all users
insert into auth.users (instance_id, id, aud, role, email, encrypted_password, raw_app_meta_data, raw_user_meta_data, email_confirmed_at, created_at, updated_at, confirmation_token, recovery_token, email_change_token_new, email_change) values
  -- Org 1 users (neutral creatures)
  ('00000000-0000-0000-0000-000000000000', '185f2f83-d63a-4c9b-b4a0-7e4a885799e2', 'authenticated', 'authenticated', 'goat@craft.com', crypt('goat', gen_salt('bf')), '{"provider":"email","providers":["email"]}', '{"name": "Goat", "email": "goat@craft.com"}', timezone('utc'::text, now()), timezone('utc'::text, now()), timezone('utc'::text, now()), '', '', '', ''),
  ('00000000-0000-0000-0000-000000000000', '7c8a9b2d-4e3f-5a6b-8c9d-0e1f2a3b4c5d', 'authenticated', 'authenticated', 'spider@craft.com', crypt('spider', gen_salt('bf')), '{"provider":"email","providers":["email"]}', '{"name": "Spider", "email": "spider@craft.com"}', timezone('utc'::text, now()), timezone('utc'::text, now()), timezone('utc'::text, now()), '', '', '', ''),
  ('00000000-0000-0000-0000-000000000000', '9d0e1f2a-3b4c-5d6e-7f8a-9b0c1d2e3f4a', 'authenticated', 'authenticated', 'enderman@craft.com', crypt('enderman', gen_salt('bf')), '{"provider":"email","providers":["email"]}', '{"name": "Enderman", "email": "enderman@craft.com"}', timezone('utc'::text, now()), timezone('utc'::text, now()), timezone('utc'::text, now()), '', '', '', ''),
  -- Org 2 owner (passive creature)
  ('00000000-0000-0000-0000-000000000000', '296f4de0-7f6c-7d9e-1f2a-3b4c5d6e7f8a', 'authenticated', 'authenticated', 'sheep@craft.com', crypt('sheep', gen_salt('bf')), '{"provider":"email","providers":["email"]}', '{"name": "Sheep", "email": "sheep@craft.com"}', timezone('utc'::text, now()), timezone('utc'::text, now()), timezone('utc'::text, now()), '', '', '', ''),
  -- Org 3 owner (aggressive creature)
  ('00000000-0000-0000-0000-000000000000', '3a7f5ef1-8e7d-8e0f-2a3b-4c5d6e7f8a9b', 'authenticated', 'authenticated', 'zombie@craft.com', crypt('zombie', gen_salt('bf')), '{"provider":"email","providers":["email"]}', '{"name": "Zombie", "email": "zombie@craft.com"}', timezone('utc'::text, now()), timezone('utc'::text, now()), timezone('utc'::text, now()), '', '', '', '')
;

-- Create auth identities for all users
insert into auth.identities (id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at) values
  ('185f2f83-d63a-4c9b-b4a0-7e4a885799e2', '185f2f83-d63a-4c9b-b4a0-7e4a885799e2', '185f2f83-d63a-4c9b-b4a0-7e4a885799e2', '{"sub": "185f2f83-d63a-4c9b-b4a0-7e4a885799e2", "email":"goat@craft.com"}', 'email', timezone('utc'::text, now()), timezone('utc'::text, now()), timezone('utc'::text, now())),
  ('7c8a9b2d-4e3f-5a6b-8c9d-0e1f2a3b4c5d', '7c8a9b2d-4e3f-5a6b-8c9d-0e1f2a3b4c5d', '7c8a9b2d-4e3f-5a6b-8c9d-0e1f2a3b4c5d', '{"sub": "7c8a9b2d-4e3f-5a6b-8c9d-0e1f2a3b4c5d", "email":"spider@craft.com"}', 'email', timezone('utc'::text, now()), timezone('utc'::text, now()), timezone('utc'::text, now())),
  ('9d0e1f2a-3b4c-5d6e-7f8a-9b0c1d2e3f4a', '9d0e1f2a-3b4c-5d6e-7f8a-9b0c1d2e3f4a', '9d0e1f2a-3b4c-5d6e-7f8a-9b0c1d2e3f4a', '{"sub": "9d0e1f2a-3b4c-5d6e-7f8a-9b0c1d2e3f4a", "email":"enderman@craft.com"}', 'email', timezone('utc'::text, now()), timezone('utc'::text, now()), timezone('utc'::text, now())),
  ('296f4de0-7f6c-7d9e-1f2a-3b4c5d6e7f8a', '296f4de0-7f6c-7d9e-1f2a-3b4c5d6e7f8a', '296f4de0-7f6c-7d9e-1f2a-3b4c5d6e7f8a', '{"sub": "296f4de0-7f6c-7d9e-1f2a-3b4c5d6e7f8a", "email":"sheep@craft.com"}', 'email', timezone('utc'::text, now()), timezone('utc'::text, now()), timezone('utc'::text, now())),
  ('3a7f5ef1-8e7d-8e0f-2a3b-4c5d6e7f8a9b', '3a7f5ef1-8e7d-8e0f-2a3b-4c5d6e7f8a9b', '3a7f5ef1-8e7d-8e0f-2a3b-4c5d6e7f8a9b', '{"sub": "3a7f5ef1-8e7d-8e0f-2a3b-4c5d6e7f8a9b", "email":"zombie@craft.com"}', 'email', timezone('utc'::text, now()), timezone('utc'::text, now()), timezone('utc'::text, now()))
;

-- Create agents (org memberships). A member has a user_id; an agent without
-- one is an AI agent (see the AI Agents block below). Invitations are rows in
-- public.invitations now, not agents.
insert into public.agents (name, user_id, organization_id, role) values
  -- Mountain Peaks (Org 1) - Neutral creatures - Complete setup
  ('Goat', '185f2f83-d63a-4c9b-b4a0-7e4a885799e2', '3a182d8d-d6d8-44bd-b021-029915476b8c', 'owner'),
  ('Spider', '7c8a9b2d-4e3f-5a6b-8c9d-0e1f2a3b4c5d', '3a182d8d-d6d8-44bd-b021-029915476b8c', 'admin'),
  ('Enderman', '9d0e1f2a-3b4c-5d6e-7f8a-9b0c1d2e3f4a', '3a182d8d-d6d8-44bd-b021-029915476b8c', 'member'),

  -- Plains (Org 2) - Passive creatures - Owner + Goat as admin
  ('Sheep', '296f4de0-7f6c-7d9e-1f2a-3b4c5d6e7f8a', '4b293e9e-5f4a-5b7c-9d0e-1f2a3b4c5d6e', 'owner'),
  ('Goat', '185f2f83-d63a-4c9b-b4a0-7e4a885799e2', '4b293e9e-5f4a-5b7c-9d0e-1f2a3b4c5d6e', 'admin'),

  -- Dark Forest (Org 3) - Aggressive creatures - Owner only; Goat is invited
  ('Zombie', '3a7f5ef1-8e7d-8e0f-2a3b-4c5d6e7f8a9b', '5c3a4f0f-6e5b-6c8d-0e1f-2a3b4c5d6e7f', 'owner')
;

-- Pending invitations (keyed by email; accept_invitation mints the agent)
insert into public.invitations (organization_id, email, role, invited_by) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'bat@craft.com', 'member',
   (select id from public.agents where name = 'Goat' and organization_id = '3a182d8d-d6d8-44bd-b021-029915476b8c')),
  ('5c3a4f0f-6e5b-6c8d-0e1f-2a3b4c5d6e7f', 'goat@craft.com', 'admin',
   (select id from public.agents where name = 'Zombie' and organization_id = '5c3a4f0f-6e5b-6c8d-0e1f-2a3b4c5d6e7f'))
;

-- API Keys (for Mountain Peaks)
insert into public.api_keys (organization_id, vault, role, name) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '{"key": "1234567890"}', 'member', 'Default')
;

-- Onboarding Tokens (for Mountain Peaks - created by Goat)
insert into public.onboarding_tokens (name, organization_id, expires_at, status, used_at, service) values
  ('Villager Trading Co', '3a182d8d-d6d8-44bd-b021-029915476b8c', now() + interval '7 days', 'active', null, 'whatsapp'),
  ('Old Nether Portal', '3a182d8d-d6d8-44bd-b021-029915476b8c', now() - interval '1 day', 'expired', null, 'whatsapp'),
  ('Witch Hut Supply', '3a182d8d-d6d8-44bd-b021-029915476b8c', now() + interval '30 days', 'used', now() - interval '2 days', 'whatsapp')
;

-- AI Agents (for Mountain Peaks) — an agent with no user_id
insert into public.agents (id, name, user_id, organization_id, extra) values
  ('a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d', 'Creeper', null, '3a182d8d-d6d8-44bd-b021-029915476b8c',
   '{"api_url": "groq", "protocol": "chat_completions", "instructions": "You are a Creeper. You hiss and threaten to explode if anyone gets too close.", "mode": "inactive"}'),
  ('b2c3d4e5-f6a7-8b9c-0d1e-2f3a4b5c6d7e', 'Cartographer', null, '3a182d8d-d6d8-44bd-b021-029915476b8c',
   '{"api_url": "groq", "protocol": "chat_completions", "instructions": "You are a Cartographer villager. You trade emeralds for maps.", "mode": "active", "response_delay_seconds": 0, "tools": [{"name": "calculator", "type": "function", "provider": "local"}, {"type": "http", "label": "Fetch", "config": {"methods": ["GET"], "url": "https://www.wikiloc.com"}, "provider": "local"}]}')
;

-- One on its organization's own key, whose provider fails it
insert into public.agents (id, name, user_id, organization_id, extra, vault, issue) values
  ('c3d4e5f6-a7b8-9c0d-1e2f-3a4b5c6d7e8f', 'Librarian', null, '3a182d8d-d6d8-44bd-b021-029915476b8c',
   '{"api_url": "openai", "protocol": "responses", "model": "gpt-6-luna", "instructions": "You are a Librarian villager. You trade enchanted books for emeralds.", "mode": "active"}',
   '{"api_key": "sk-mock"}',
   '{"failures": 5, "error": "429 You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing/."}')
;

-- Mountain Peaks connected its accounts while on pro, and is back on free now
-- (see the billing history below): still connected, five of them count against
-- Free's three, as after any downgrade, so the connect buttons show locked.
-- Raised here for the inserts, its tier goes back after them.
update billing.subscriptions
set tier_id = 'pro'
where organization_id = '3a182d8d-d6d8-44bd-b021-029915476b8c';

-- Organization Addresses - WhatsApp Integration (for Mountain Peaks)
insert into public.organizations_addresses (organization_id, service, address, extra, vault, status) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'whatsapp', '318232498042593',
   '{"waba_id": "309222208943804", "business_id": "109222208943801", "phone_number": "5492604237115", "flow_type": "existing_phone_number", "verified_name": "Jaspers Market"}',
   '{"access_token": "EAAEKlp6x6a...GZC"}', 'connected'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'whatsapp', '9876543210',
   '{"waba_id": "309222208943804", "phone_number": "5492604237116", "flow_type": "new_phone_number"}', null, 'disconnected')
;

-- Organization Addresses - WhatsApp Web and Instagram (for Mountain Peaks): a
-- linked WhatsApp Web number; one WhatsApp logged out and one it barred for a
-- while (the service's doing, so each carries an issue, and a warning in logs
-- below); @jaspers.market, an Instagram account that granted everything
-- (messages, comments, publishing, insights), where the chats, posts and
-- metrics below are; @mountain.peaks, whose token died, still connected
-- since messages keep arriving; and @mountain.trails, which works but
-- connected before the login asked for comments, so the token sweep marked
-- them new (as it marks @mountain.peaks: connecting again grants them).
insert into public.organizations_addresses (organization_id, service, address, extra, vault, status, issue) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'whatsapp-web', '5492604237117',
   '{"device_jid": "5492604237117:12@s.whatsapp.net", "phone_number": "5492604237117"}', null, 'connected', null),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'whatsapp-web', '5492604237118',
   '{"device_jid": "5492604237118:7@s.whatsapp.net", "phone_number": "5492604237118"}', null, 'disconnected',
   '{"reason": "logged_out"}'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'whatsapp-web', '5492604237119',
   '{"device_jid": "5492604237119:3@s.whatsapp.net", "phone_number": "5492604237119"}', null, 'disconnected',
   jsonb_build_object('reason', 'banned', 'until', now() + interval '20 hours')),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'instagram', '17841400000000001',
   jsonb_build_object(
     'ig_user_id', '17841400000000001', 'username', 'jaspers.market', 'name', 'Jaspers Market',
     'token_expires_at', now() + interval '50 days', 'token_refreshed_at', now() - interval '10 days',
     'scopes', jsonb_build_array(
       'instagram_business_basic', 'instagram_business_manage_messages',
       'instagram_business_manage_comments', 'instagram_business_content_publish',
       'instagram_business_manage_insights')),
   '{"access_token": "IGAA...x9Z"}', 'connected', null),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'instagram', '17841400000000002',
   '{"ig_user_id": "17841400000000002", "username": "mountain.peaks", "name": "Mountain Peaks", "token_expires_at": "2026-12-15T00:00:00Z", "token_refreshed_at": "2026-10-16T00:00:00Z", "scopes": ["instagram_business_basic", "instagram_business_manage_messages"], "new_scopes": ["instagram_business_manage_comments"]}',
   '{"access_token": "IGAA...k2Q"}', 'connected',
   '{"reason": "expired"}'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'instagram', '17841400000000003',
   jsonb_build_object(
     'ig_user_id', '17841400000000003', 'username', 'mountain.trails', 'name', 'Mountain Trails',
     'token_expires_at', now() + interval '40 days', 'token_refreshed_at', now() - interval '20 days',
     'scopes', jsonb_build_array('instagram_business_basic', 'instagram_business_manage_messages'),
     'new_scopes', jsonb_build_array('instagram_business_manage_comments')),
   '{"access_token": "IGAA...t7R"}', 'connected', null)
;

-- The warnings whatsapp-web-management writes when the bridge reports a
-- number logged out (reason 401) or temporarily banned (code 101: messages
-- to people who don't have it saved).
insert into public.logs (organization_id, organization_address, level, category, service, message, metadata) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '5492604237118', 'warning', 'session', 'whatsapp-web',
   'WhatsApp Web session logged out; re-pairing required', '{"reason": 401}'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '5492604237119', 'warning', 'session', 'whatsapp-web',
   'WhatsApp Web number temporarily banned', '{"code": 101, "expire": 72000}')
;

-- A TikTok account: it publishes, and its insights are read (see METRICS).
-- Its owner declined answering comments when asked: the account's page says
-- so, and nothing asks for it again.
insert into public.organizations_addresses (organization_id, service, address, extra, vault, status) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'tiktok', '-000mountainpeaks00000000000000000000',
   '{"open_id": "-000mountainpeaks00000000000000000000", "username": "mountainpeaks", "name": "Mountain Peaks", "token_expires_at": "2027-06-01T00:00:00Z", "refresh_token_expires_at": "2027-12-01T00:00:00Z", "scopes": ["user.info.basic", "user.info.username", "user.info.stats", "user.info.profile", "user.account.type", "user.insights", "video.list", "video.insights", "comment.list", "video.publish", "video.upload", "biz.spark.auth", "discovery.search.words"], "requested_scopes": ["user.info.basic", "user.info.username", "user.info.stats", "user.info.profile", "user.account.type", "user.insights", "video.list", "video.insights", "comment.list", "comment.list.manage", "video.publish", "video.upload", "biz.spark.auth", "discovery.search.words"]}',
   '{"access_token": "act.fake", "refresh_token": "rft.fake"}', 'connected')
;

-- Telegram accounts, by their user ids, the number apart: one that works, and
-- one Telegram froze, which receives and cannot send.
insert into public.organizations_addresses (organization_id, service, address, extra, status, issue) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'telegram', '700000001',
   '{"device": "1234567890", "phone_number": "542604237120", "name": "Mountain Peaks", "username": "mountainpeaks", "profile": {"about": "Maps, carpets and jungle tours", "birthday": "--11-18"}}', 'connected', null),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'telegram', '700000002',
   '{"device": "1234567891", "phone_number": "542604237121"}', 'connected',
   '{"reason": "restricted"}')
;

update billing.subscriptions
set tier_id = 'free'
where organization_id = '3a182d8d-d6d8-44bd-b021-029915476b8c';

-- Contacts Addresses (for Mountain Peaks)
insert into public.contacts_addresses (organization_id, organization_address, service, address, extra) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '318232498042593', 'whatsapp', '5491133525394', '{"name": "Dolphin"}'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '318232498042593', 'whatsapp', '5491133525395', '{"name": "Wolf"}'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '318232498042593', 'whatsapp', '5491133525396', '{"name": "Fox"}'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '318232498042593', 'whatsapp', '5491133525397', '{"name": "Bee", "synced": {"name": "Bee", "action": "add"}}'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '318232498042593', 'whatsapp', '5491133525398', '{"name": "Polar Bear", "synced": {"name": "Polar Bear", "action": "add"}}'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '318232498042593', 'whatsapp', '5491133525399', '{"name": "Ocelot"}'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '318232498042593', 'whatsapp', '541133525400', '{"name": "Axolotl 1"}'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '318232498042593', 'whatsapp', '541133525401', '{"name": "Axolotl 2"}')
;

-- Conversations & Messages (for Mountain Peaks)
insert into public.conversations (id, organization_id, organization_address, address, service, name) values
  ('e5f6a7b8-c9d0-1e2f-3a4b-5c6d7e8f9a0b', '3a182d8d-d6d8-44bd-b021-029915476b8c', '318232498042593', '5491133525394', 'whatsapp', 'Map trade'),
  ('f6a7b8c9-d0e1-2f3a-4b5c-6d7e8f9a0b1c', '3a182d8d-d6d8-44bd-b021-029915476b8c', '318232498042593', '5491133525395', 'whatsapp', 'Emerald exchange')
;

insert into public.messages (id, conversation_id, organization_id, organization_address, conversation_address, sender_address, service, agent_id, content, status, timestamp) values
  ('a7b8c9d0-e1f2-3a4b-5c6d-7e8f9a0b1c2d', 'e5f6a7b8-c9d0-1e2f-3a4b-5c6d7e8f9a0b', '3a182d8d-d6d8-44bd-b021-029915476b8c', '318232498042593', '5491133525394', '5491133525394', 'whatsapp', null,
   '{"kind": "text", "text": "Do you have any ocean explorer maps?", "type": "text", "version": "1"}', '{"delivered": "2024-01-01T09:00:00Z"}', now() - interval '10 minutes'),
  ('b8c9d0e1-f2a3-4b5c-6d7e-8f9a0b1c2d3e', 'e5f6a7b8-c9d0-1e2f-3a4b-5c6d7e8f9a0b', '3a182d8d-d6d8-44bd-b021-029915476b8c', '318232498042593', '5491133525394', null, 'whatsapp', 'b2c3d4e5-f6a7-8b9c-0d1e-2f3a4b5c6d7e',
   '{"kind": "text", "text": "Yes, for 13 emeralds and a compass.", "type": "text", "version": "1"}', '{"sent": "2024-01-01T09:01:00Z", "delivered": "2024-01-01T09:01:05Z"}', now() - interval '5 minutes'),
  ('c9d0e1f2-a3b4-5c6d-7e8f-9a0b1c2d3e4f', 'f6a7b8c9-d0e1-2f3a-4b5c-6d7e8f9a0b1c', '3a182d8d-d6d8-44bd-b021-029915476b8c', '318232498042593', '5491133525395', '5491133525395', 'whatsapp', null,
   '{"kind": "text", "text": "I have 32 rotten flesh to trade.", "type": "text", "version": "1"}', '{"delivered": "2024-01-01T14:00:00Z"}', now() - interval '1 minute')
;

-- On Telegram: somebody by their user id, with the @username and number Telegram
-- shows, and one the account wrote to first by their @handle, whose id came with
-- the send.
insert into public.contacts_addresses (organization_id, organization_address, service, address, extra) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '700000001', 'telegram', '700000101', '{"name": "Parrot", "username": "parrot", "phone_number": "5491100000003"}'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '700000001', 'telegram', '@llama', '{"name": "Llama", "username": "llama", "user_id": "700000102"}')
;

insert into public.conversations (id, organization_id, organization_address, address, service, name) values
  ('a8c0d1e2-f3a4-4b5c-8d6e-7f8a9b0c1d2e', '3a182d8d-d6d8-44bd-b021-029915476b8c', '700000001', '700000101', 'telegram', 'Parrot'),
  ('b9d1e2f3-a4b5-4c6d-9e7f-8a9b0c1d2e3f', '3a182d8d-d6d8-44bd-b021-029915476b8c', '700000001', '@llama', 'telegram', 'Llama')
;

insert into public.messages (conversation_id, organization_id, organization_address, conversation_address, sender_address, service, external_id, content, status, timestamp) values
  ('a8c0d1e2-f3a4-4b5c-8d6e-7f8a9b0c1d2e', '3a182d8d-d6d8-44bd-b021-029915476b8c', '700000001', '700000101', '700000101', 'telegram', 'tgd.700000001.700000101.1',
   '{"kind": "text", "text": "Is the **jungle** tour still on for tomorrow?", "type": "text", "version": "1"}', '{"edited": "2026-12-01T10:00:00Z"}', now() - interval '9 minutes'),
  ('a8c0d1e2-f3a4-4b5c-8d6e-7f8a9b0c1d2e', '3a182d8d-d6d8-44bd-b021-029915476b8c', '700000001', '700000101', null, 'telegram', 'tgd.700000001.700000101.2',
   '{"kind": "text", "text": "It is, at nine.", "type": "text", "version": "1"}', '{"sent": "2026-12-01T10:00:00Z", "read": "2026-12-01T10:00:02Z"}', now() - interval '8 minutes'),
  ('a8c0d1e2-f3a4-4b5c-8d6e-7f8a9b0c1d2e', '3a182d8d-d6d8-44bd-b021-029915476b8c', '700000001', '700000101', '700000101', 'telegram', 'tgd.700000001.700000101.3',
   '{"kind": "text", "text": "Can I bring the ocelot?", "type": "text", "version": "1"}', '{"read": "2026-12-01T10:00:00Z", "deleted": "2026-12-01T10:05:00Z"}', now() - interval '7 minutes 30 seconds'),
  ('b9d1e2f3-a4b5-4c6d-9e7f-8a9b0c1d2e3f', '3a182d8d-d6d8-44bd-b021-029915476b8c', '700000001', '@llama', null, 'telegram', 'tgd.700000001.700000102.4',
   '{"kind": "text", "text": "Hi! Your carpets are ready.", "type": "text", "version": "1"}', '{"sent": "2026-12-01T10:00:00Z"}', now() - interval '7 minutes'),
  -- A heart from each side: Telegram's comes bare, without the selector that
  -- makes it an emoji, and both show as one.
  ('a8c0d1e2-f3a4-4b5c-8d6e-7f8a9b0c1d2e', '3a182d8d-d6d8-44bd-b021-029915476b8c', '700000001', '700000101', '700000101', 'telegram', null,
   '{"version": "1", "type": "data", "kind": "reaction", "re_message_id": "tgd.700000001.700000101.2", "data": {"action": "added", "name": "❤", "unicode": "❤"}}', '{}', now() - interval '6 minutes'),
  ('a8c0d1e2-f3a4-4b5c-8d6e-7f8a9b0c1d2e', '3a182d8d-d6d8-44bd-b021-029915476b8c', '700000001', '700000101', null, 'telegram', null,
   '{"version": "1", "type": "data", "kind": "reaction", "re_message_id": "tgd.700000001.700000101.2", "data": {"action": "added", "unicode": "❤️"}}', '{"sent": "2026-12-01T10:00:00Z"}', now() - interval '5 minutes 30 seconds')
;

-- ============================================================================
-- MESSAGE KINDS (for Mountain Peaks): one conversation per service, showing
-- what each kind of message looks like as its webhook or dispatcher stores
-- it. Every row states its status: one left to the default (pending) would be
-- armed, and dispatched or answered by an agent. Text is standard markdown,
-- as the webhooks convert it; a template's body is WhatsApp's formatting, as
-- the database fills it in from the account's copy.
-- ============================================================================

-- The peers: Instagram users by their scoped ids (one known by a username
-- alone, as most commenters are), WhatsApp Web chats by their numbers (Fox,
-- Ocelot and Bee, on WhatsApp, are above).
insert into public.contacts_addresses (organization_id, organization_address, service, address, extra) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '17841400000000001', 'instagram', '7210000000000001', '{"name": "Steve", "username": "steve.builds"}'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '17841400000000001', 'instagram', '7210000000000002', '{"name": "Alex", "username": "alex.mines"}'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '17841400000000001', 'instagram', '7210000000000003', '{"username": "creeper.fan"}'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '5492604237117', 'whatsapp-web', '5491100000001', '{"name": "Villager Bank"}'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '5492604237117', 'whatsapp-web', '5491100000002', '{"name": "Iron Golem"}')
;

-- A publication addresses itself (the database sets it to its id); its post
-- is its external_id, which comments and shares name.
insert into public.conversations (id, organization_id, organization_address, address, service, type, external_id) values
  ('d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a', '3a182d8d-d6d8-44bd-b021-029915476b8c', '318232498042593', '5491133525396', 'whatsapp', 'direct', null),
  ('d7f8a9b0-c1d2-4e3f-8a5b-6c7d8e9f0a1b', '3a182d8d-d6d8-44bd-b021-029915476b8c', '318232498042593', '5491133525399', 'whatsapp', 'direct', null),
  ('d8a9b0c1-d2e3-4f4a-9b6c-7d8e9f0a1b2c', '3a182d8d-d6d8-44bd-b021-029915476b8c', '318232498042593', '5491133525397', 'whatsapp', 'direct', null),
  ('d2e3f4a5-b6c7-4e8f-9a0b-1c2d3e4f5a6b', '3a182d8d-d6d8-44bd-b021-029915476b8c', '17841400000000001', '', 'instagram', 'publication', '18040000000000001'),
  ('d3e4f5a6-b7c8-4f9a-8b1c-2d3e4f5a6b7c', '3a182d8d-d6d8-44bd-b021-029915476b8c', '17841400000000001', '7210000000000001', 'instagram', 'direct', null),
  ('d4e5f6a7-b8c9-4a0b-9c2d-3e4f5a6b7c8d', '3a182d8d-d6d8-44bd-b021-029915476b8c', '17841400000000001', '7210000000000002', 'instagram', 'direct', null),
  ('d5e6f7a8-b9c0-4b1c-8d3e-4f5a6b7c8d9e', '3a182d8d-d6d8-44bd-b021-029915476b8c', '5492604237117', '5491100000001', 'whatsapp-web', 'direct', null),
  ('d6e7f8a9-c0d1-4c2d-9e4f-5a6b7c8d9e0f', '3a182d8d-d6d8-44bd-b021-029915476b8c', '5492604237117', '5491100000002', 'whatsapp-web', 'direct', null)
;

do $$
declare
  _goat uuid := (
    select id from public.agents
    where organization_id = '3a182d8d-d6d8-44bd-b021-029915476b8c' and name = 'Goat'
  );
  _cartographer uuid := 'b2c3d4e5-f6a7-8b9c-0d1e-2f3a4b5c6d7e';
  _read jsonb := '{"sent": "2026-12-01T10:00:00Z", "delivered": "2026-12-01T10:00:01Z", "read": "2026-12-01T10:00:02Z"}';
  _sent jsonb := '{"sent": "2026-12-01T10:00:00Z"}';
begin
  -- WhatsApp (Ocelot): a template and a tap on its quick reply, and an
  -- answer in markdown, as the webhook converts WhatsApp's formatting.
  insert into public.messages (conversation_id, sender_address, agent_id, external_id, content, status, timestamp) values
    ('d7f8a9b0-c1d2-4e3f-8a5b-6c7d8e9f0a1b', null, _goat, 'wamid.seed.ocelot.01',
     '{"version": "1", "type": "data", "kind": "template",
       "data": {"name": "trade_ready", "language": {"code": "en"}, "components": [
         {"type": "header", "parameters": [{"type": "image", "image": {"link": "https://minecraft.wiki/images/Diamond_Sword_JE3_BE3.png"}}]},
         {"type": "body", "parameters": [{"type": "text", "text": "Ocelot"}, {"type": "text", "text": "16 emeralds"}]}]},
       "header": {"type": "image"},
       "text": "Hi Ocelot! Your trade of *16 emeralds* for a _diamond sword_ is ready. Can you come by tomorrow?",
       "footer": "Jaspers Market",
       "buttons": [{"type": "quick_reply", "title": "I''ll come"}, {"type": "quick_reply", "title": "Another day"}]}',
     _read, now() - interval '180 minutes'),
    ('d7f8a9b0-c1d2-4e3f-8a5b-6c7d8e9f0a1b', '5491133525399', null, 'wamid.seed.ocelot.02',
     '{"version": "1", "type": "data", "kind": "button", "re_message_id": "wamid.seed.ocelot.01",
       "data": {"text": "Another day", "payload": "another_day"}}',
     '{}', now() - interval '170 minutes'),
    ('d7f8a9b0-c1d2-4e3f-8a5b-6c7d8e9f0a1b', '5491133525399', null, 'wamid.seed.ocelot.03',
     '{"version": "1", "type": "text", "kind": "text", "text": "Friday works better, **after sunset**."}',
     '{}', now() - interval '165 minutes')
  ;

  -- WhatsApp (Fox): the interactive messages, a tap on each, reactions both
  -- ways and markdown in a text. A message without an agent was sent through
  -- the API. Ten rows: the UI loads a chat's last ten.
  insert into public.messages (conversation_id, sender_address, agent_id, external_id, content, status, timestamp) values
    ('d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a', null, null, 'wamid.seed.fox.03',
     '{"version": "1", "type": "data", "kind": "interactive",
       "data": {"type": "list",
         "header": {"type": "text", "text": "Pick a day"},
         "body": {"text": "When suits you? The **Armorer** is in on these days."},
         "footer": {"text": "Overworld time"},
         "action": {"button": "See days", "sections": [
           {"title": "This week", "rows": [
             {"id": "thu-10", "title": "Thursday 10:00", "description": "With the Armorer"},
             {"id": "fri-16", "title": "Friday 16:00", "description": "With the Toolsmith"}]},
           {"title": "Next week", "rows": [{"id": "mon-09", "title": "Monday 9:00"}]}]}}}',
     _read, now() - interval '169 minutes'),
    ('d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a', '5491133525396', null, 'wamid.seed.fox.04',
     '{"version": "1", "type": "data", "kind": "interactive", "re_message_id": "wamid.seed.fox.03",
       "data": {"type": "list_reply", "list_reply": {"id": "thu-10", "title": "Thursday 10:00", "description": "With the Armorer"}}}',
     '{}', now() - interval '160 minutes'),
    ('d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a', null, null, 'wamid.seed.fox.05',
     '{"version": "1", "type": "data", "kind": "interactive",
       "data": {"type": "button",
         "header": {"type": "text", "text": "Thursday 10:00"},
         "body": {"text": "With the Armorer, at the village smithy. Shall I book it?"},
         "action": {"buttons": [
           {"type": "reply", "reply": {"id": "confirm", "title": "Confirm"}},
           {"type": "reply", "reply": {"id": "change", "title": "Change day"}}]}}}',
     _read, now() - interval '159 minutes'),
    ('d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a', '5491133525396', null, 'wamid.seed.fox.06',
     '{"version": "1", "type": "data", "kind": "interactive", "re_message_id": "wamid.seed.fox.05",
       "data": {"type": "button_reply", "button_reply": {"id": "confirm", "title": "Confirm"}}}',
     '{}', now() - interval '150 minutes'),
    ('d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a', null, _goat, 'wamid.seed.fox.07',
     '{"version": "1", "type": "data", "kind": "reaction", "re_message_id": "wamid.seed.fox.06",
       "data": {"action": "added", "unicode": "👍"}}',
     _sent, now() - interval '149 minutes'),
    ('d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a', null, _cartographer, 'wamid.seed.fox.08',
     '{"version": "1", "type": "data", "kind": "interactive",
       "data": {"type": "location_request_message",
         "body": {"text": "Where should I send the map of your village?"},
         "action": {"name": "send_location"}}}',
     _read, now() - interval '148 minutes'),
    ('d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a', '5491133525396', null, 'wamid.seed.fox.09',
     '{"version": "1", "type": "data", "kind": "location", "re_message_id": "wamid.seed.fox.08",
       "data": {"latitude": -34.6037, "longitude": -58.3816, "name": "Fox Den", "address": "Spruce taiga, by the river"}}',
     '{}', now() - interval '130 minutes'),
    ('d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a', null, _cartographer, 'wamid.seed.fox.10',
     '{"version": "1", "type": "data", "kind": "interactive",
       "data": {"type": "cta_url",
         "header": {"type": "document", "document": {"link": "https://minecraft.wiki/w/Trading"}},
         "body": {"text": "Here is how trading works, before Thursday."},
         "footer": {"text": "Jaspers Market"},
         "action": {"name": "cta_url", "parameters": {"display_text": "Open the guide", "url": "https://minecraft.wiki/w/Trading"}}}}',
     _read, now() - interval '129 minutes'),
    ('d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a', '5491133525396', null, 'wamid.seed.fox.11',
     '{"version": "1", "type": "data", "kind": "reaction", "re_message_id": "wamid.seed.fox.10",
       "data": {"action": "added", "name": "❤️", "unicode": "❤️"}}',
     '{}', now() - interval '110 minutes'),
    ('d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a', null, _cartographer, 'wamid.seed.fox.12',
     '{"version": "1", "type": "text", "kind": "text",
       "text": "**Booked!** Thursday 10:00 with the Armorer.\n\nBring:\n- 16 emeralds\n- ~~a compass~~ nothing else, the map is on us\n\nYour code is `FOX-1610`. See you _soon_!"}',
     _read, now() - interval '100 minutes')
  ;

  -- WhatsApp (Bee): an appointment, reply buttons under an image header, a
  -- list with descriptions, a guide behind a document, a pickup to locate.
  insert into public.messages (conversation_id, sender_address, agent_id, external_id, content, status, timestamp) values
    ('d8a9b0c1-d2e3-4f4a-9b6c-7d8e9f0a1b2c', null, null, 'wamid.seed.bee.01',
     '{"version": "1", "type": "data", "kind": "interactive",
       "data": {"type": "button",
         "header": {"type": "image", "image": {"link": "https://minecraft.wiki/images/Bee_JE1_BE1.png"}},
         "body": {"text": "Hi Bee! Your appointment is **tomorrow at 9:00**. Can you make it?"},
         "footer": {"text": "Jaspers Market"},
         "action": {"buttons": [
           {"type": "reply", "reply": {"id": "yes", "title": "Confirm"}},
           {"type": "reply", "reply": {"id": "move", "title": "Reschedule"}},
           {"type": "reply", "reply": {"id": "no", "title": "Cancel"}}]}}}',
     _read, now() - interval '480 minutes'),
    ('d8a9b0c1-d2e3-4f4a-9b6c-7d8e9f0a1b2c', '5491133525397', null, 'wamid.seed.bee.02',
     '{"version": "1", "type": "data", "kind": "interactive", "re_message_id": "wamid.seed.bee.01",
       "data": {"type": "button_reply", "button_reply": {"id": "move", "title": "Reschedule"}}}',
     '{}', now() - interval '470 minutes'),
    ('d8a9b0c1-d2e3-4f4a-9b6c-7d8e9f0a1b2c', null, null, 'wamid.seed.bee.03',
     '{"version": "1", "type": "data", "kind": "interactive",
       "data": {"type": "list",
         "header": {"type": "text", "text": "Available times"},
         "body": {"text": "Pick the one that suits you."},
         "footer": {"text": "Times in Buenos Aires"},
         "action": {"button": "See times", "sections": [
           {"title": "Monday", "rows": [
             {"id": "m9", "title": "9:00", "description": "Dr. Pérez"},
             {"id": "m11", "title": "11:30", "description": "Dr. Gómez"}]},
           {"title": "Tuesday", "rows": [{"id": "t10", "title": "10:00"}]}]}}}',
     _read, now() - interval '469 minutes'),
    ('d8a9b0c1-d2e3-4f4a-9b6c-7d8e9f0a1b2c', '5491133525397', null, 'wamid.seed.bee.04',
     '{"version": "1", "type": "data", "kind": "interactive", "re_message_id": "wamid.seed.bee.03",
       "data": {"type": "list_reply", "list_reply": {"id": "m11", "title": "11:30", "description": "Dr. Gómez"}}}',
     '{}', now() - interval '460 minutes'),
    ('d8a9b0c1-d2e3-4f4a-9b6c-7d8e9f0a1b2c', null, null, 'wamid.seed.bee.05',
     '{"version": "1", "type": "data", "kind": "interactive",
       "data": {"type": "cta_url",
         "header": {"type": "document", "document": {"link": "https://example.com/prep.pdf"}},
         "body": {"text": "Here''s how to prepare for your visit."},
         "action": {"name": "cta_url", "parameters": {"display_text": "Open the guide", "url": "https://example.com/prep"}}}}',
     _read, now() - interval '459 minutes'),
    ('d8a9b0c1-d2e3-4f4a-9b6c-7d8e9f0a1b2c', null, null, 'wamid.seed.bee.06',
     '{"version": "1", "type": "data", "kind": "interactive",
       "data": {"type": "location_request_message",
         "body": {"text": "Where should the driver pick you up?"},
         "action": {"name": "send_location"}}}',
     _read, now() - interval '458 minutes')
  ;

  -- Instagram: a post and the comments under it, one answered in public, one
  -- from a commenter known by their username alone.
  insert into public.messages (conversation_id, sender_address, agent_id, external_id, content, status, timestamp) values
    ('d2e3f4a5-b6c7-4e8f-9a0b-1c2d3e4f5a6b', null, null, '18040000000000001',
     '{"version": "1", "type": "data", "kind": "post",
       "data": {"url": "https://www.instagram.com/reel/DPickaxe01/"},
       "text": "⛏️ New in store: enchanted diamond pickaxes. Efficiency V, Unbreaking III.\n\nComment PICK and we will DM you the price!"}',
     _sent, now() - interval '2 days'),
    ('d2e3f4a5-b6c7-4e8f-9a0b-1c2d3e4f5a6b', '7210000000000001', null, '17850000000000001',
     '{"version": "1", "type": "data", "kind": "comment", "data": {}, "text": "PICK! How many emeralds?"}',
     '{}', now() - interval '44 hours'),
    ('d2e3f4a5-b6c7-4e8f-9a0b-1c2d3e4f5a6b', null, _goat, '17850000000000002',
     '{"version": "1", "type": "data", "kind": "comment", "data": {}, "re_message_id": "17850000000000001",
       "text": "Sent you a DM, Steve!"}',
     _sent, now() - interval '43 hours'),
    ('d2e3f4a5-b6c7-4e8f-9a0b-1c2d3e4f5a6b', '7210000000000002', null, '17850000000000003',
     '{"version": "1", "type": "data", "kind": "comment", "data": {}, "text": "Do you ship to the Nether? 🔥"}',
     '{}', now() - interval '26 hours'),
    ('d2e3f4a5-b6c7-4e8f-9a0b-1c2d3e4f5a6b', '7210000000000003', null, '17850000000000004',
     '{"version": "1", "type": "data", "kind": "comment", "data": {}, "text": "PICK 💎"}',
     '{}', now() - interval '25 hours')
  ;

  -- Instagram (Steve): the account's own reel shared back (linked to its post,
  -- as linkShares does), someone else's post, and reactions both ways.
  insert into public.messages (conversation_id, sender_address, agent_id, external_id, content, status, timestamp) values
    ('d3e4f5a6-b7c8-4f9a-8b1c-2d3e4f5a6b7c', null, _goat, 'mid.seed.steve.01',
     '{"version": "1", "type": "text", "kind": "text", "text": "Hi Steve! The pickaxe is **32 emeralds**. Want one?"}',
     _read, now() - interval '43 hours'),
    ('d3e4f5a6-b7c8-4f9a-8b1c-2d3e4f5a6b7c', '7210000000000001', null, 'mid.seed.steve.02',
     '{"version": "1", "type": "data", "kind": "share", "forwarded": true, "re_message_id": "18040000000000001",
       "data": {"type": "ig_reel", "url": "https://www.instagram.com/reel/DPickaxe01/",
         "title": "⛏️ New in store: enchanted diamond pickaxes. Efficiency V, Unbreaking III."}}',
     '{}', now() - interval '42 hours'),
    ('d3e4f5a6-b7c8-4f9a-8b1c-2d3e4f5a6b7c', '7210000000000001', null, 'mid.seed.steve.03',
     '{"version": "1", "type": "text", "kind": "text", "text": "This one! Is it still available?"}',
     '{}', now() - interval '2510 minutes'),
    ('d3e4f5a6-b7c8-4f9a-8b1c-2d3e4f5a6b7c', null, _goat, 'mid.seed.steve.04',
     '{"version": "1", "type": "text", "kind": "text", "text": "It is. It ships tomorrow from the village."}',
     _read, now() - interval '41 hours'),
    ('d3e4f5a6-b7c8-4f9a-8b1c-2d3e4f5a6b7c', '7210000000000001', null, null,
     '{"version": "1", "type": "data", "kind": "reaction", "re_message_id": "mid.seed.steve.04",
       "data": {"action": "added", "name": "❤️", "unicode": "❤️"}}',
     '{}', now() - interval '40 hours'),
    ('d3e4f5a6-b7c8-4f9a-8b1c-2d3e4f5a6b7c', '7210000000000001', null, 'mid.seed.steve.05',
     '{"version": "1", "type": "data", "kind": "share",
       "data": {"type": "ig_post", "url": "https://www.instagram.com/p/CCastle01/",
         "title": "Look at this castle 🏰"}}',
     '{}', now() - interval '3 hours'),
    ('d3e4f5a6-b7c8-4f9a-8b1c-2d3e4f5a6b7c', null, _goat, null,
     '{"version": "1", "type": "data", "kind": "reaction", "re_message_id": "mid.seed.steve.05",
       "data": {"action": "added", "unicode": "😮"}}',
     _sent, now() - interval '170 minutes'),
    ('d3e4f5a6-b7c8-4f9a-8b1c-2d3e4f5a6b7c', '7210000000000001', null, 'mid.seed.steve.06',
     '{"version": "1", "type": "text", "kind": "text", "text": "Can you make a map of it?"}',
     '{}', now() - interval '165 minutes')
  ;

  -- Instagram (Alex): a reel that isn't the account's.
  insert into public.messages (conversation_id, sender_address, agent_id, external_id, content, status, timestamp) values
    ('d4e5f6a7-b8c9-4a0b-9c2d-3e4f5a6b7c8d', '7210000000000002', null, 'mid.seed.alex.01',
     '{"version": "1", "type": "data", "kind": "share",
       "data": {"type": "ig_reel", "url": "https://www.instagram.com/reel/DNether02/", "title": "Nether highway tour 🔥"}}',
     '{}', now() - interval '25 hours'),
    ('d4e5f6a7-b8c9-4a0b-9c2d-3e4f5a6b7c8d', '7210000000000002', null, 'mid.seed.alex.02',
     '{"version": "1", "type": "text", "kind": "text", "text": "Like this, but to my base. Do you deliver?"}',
     '{}', now() - interval '25 hours')
  ;

  -- WhatsApp Web (Villager Bank): a business bot's menu and its template, as
  -- the bridge reads them (the body in text, the choices in data), and an
  -- option pressed, which goes out as a reply to the menu.
  insert into public.messages (conversation_id, sender_address, agent_id, external_id, content, status, timestamp) values
    ('d5e6f7a8-b9c0-4b1c-8d3e-4f5a6b7c8d9e', null, _goat, 'wmw.5492604237117.5491100000001.5492604237117.3EB0SEED01',
     '{"version": "1", "type": "text", "kind": "text", "text": "Hi, what is my balance?"}',
     _read, now() - interval '300 minutes'),
    ('d5e6f7a8-b9c0-4b1c-8d3e-4f5a6b7c8d9e', '5491100000001', null, 'wmw.5492604237117.5491100000001.5491100000001.BANK02',
     '{"version": "1", "type": "data", "kind": "interactive",
       "text": "Welcome to **Villager Bank**. What would you like to do?",
       "data": {"form": "buttons", "footer": "Villager Bank", "options": [
         {"id": "balance", "title": "Balance"},
         {"id": "transfer", "title": "Transfer"},
         {"id": "villager", "title": "Talk to a villager"}]}}',
     '{}', now() - interval '299 minutes'),
    ('d5e6f7a8-b9c0-4b1c-8d3e-4f5a6b7c8d9e', null, _goat, 'wmw.5492604237117.5491100000001.5492604237117.3EB0SEED03',
     '{"version": "1", "type": "text", "kind": "text", "text": "Balance",
       "re_message_id": "wmw.5492604237117.5491100000001.5491100000001.BANK02"}',
     _read, now() - interval '298 minutes'),
    ('d5e6f7a8-b9c0-4b1c-8d3e-4f5a6b7c8d9e', '5491100000001', null, 'wmw.5492604237117.5491100000001.5491100000001.BANK04',
     '{"version": "1", "type": "text", "kind": "text", "text": "You have **64 emeralds**. Anything else?"}',
     '{}', now() - interval '297 minutes'),
    ('d5e6f7a8-b9c0-4b1c-8d3e-4f5a6b7c8d9e', null, _goat, 'wmw.5492604237117.5491100000001.5492604237117.3EB0SEED05',
     '{"version": "1", "type": "data", "kind": "reaction",
       "re_message_id": "wmw.5492604237117.5491100000001.5491100000001.BANK04",
       "data": {"action": "added", "unicode": "🙏"}}',
     _sent, now() - interval '296 minutes'),
    ('d5e6f7a8-b9c0-4b1c-8d3e-4f5a6b7c8d9e', '5491100000001', null, 'wmw.5492604237117.5491100000001.5491100000001.BANK06',
     '{"version": "1", "type": "data", "kind": "interactive",
       "text": "Get **10% off** your next trade with the code `EMERALD10`.",
       "data": {"form": "template", "footer": "Villager Bank",
         "options": [{"id": "stop", "title": "Stop promotions", "index": 0}],
         "links": [{"title": "Open the app", "url": "https://example.com/villager-bank"},
                   {"title": "Call us", "phone": "+5491100000001"}]}}',
     '{}', now() - interval '240 minutes')
  ;

  -- WhatsApp Web (Iron Golem): reactions on the account's own message, its
  -- and the contact's. WhatsApp Web reacts to any message; the Cloud API only
  -- to received ones.
  insert into public.messages (conversation_id, sender_address, agent_id, external_id, content, status, timestamp) values
    ('d6e7f8a9-c0d1-4c2d-9e4f-5a6b7c8d9e0f', '5491100000002', null, 'wmw.5492604237117.5491100000002.5491100000002.GOLEM01',
     '{"version": "1", "type": "text", "kind": "text", "text": "Did you get the iron I sent?"}',
     '{}', now() - interval '60 minutes'),
    ('d6e7f8a9-c0d1-4c2d-9e4f-5a6b7c8d9e0f', null, _goat, 'wmw.5492604237117.5491100000002.5492604237117.3EB0SEED02',
     '{"version": "1", "type": "text", "kind": "text", "text": "Got it, thanks! 🙌"}',
     _read, now() - interval '55 minutes'),
    ('d6e7f8a9-c0d1-4c2d-9e4f-5a6b7c8d9e0f', null, _goat, 'wmw.5492604237117.5491100000002.5492604237117.3EB0SEED03',
     '{"version": "1", "type": "data", "kind": "reaction",
       "re_message_id": "wmw.5492604237117.5491100000002.5492604237117.3EB0SEED02",
       "data": {"action": "added", "unicode": "❤️"}}',
     _sent, now() - interval '54 minutes'),
    ('d6e7f8a9-c0d1-4c2d-9e4f-5a6b7c8d9e0f', '5491100000002', null, 'wmw.5492604237117.5491100000002.5491100000002.GOLEM04',
     '{"version": "1", "type": "data", "kind": "reaction",
       "re_message_id": "wmw.5492604237117.5491100000002.5492604237117.3EB0SEED02",
       "data": {"action": "added", "unicode": "👍"}}',
     '{}', now() - interval '50 minutes'),
    ('d6e7f8a9-c0d1-4c2d-9e4f-5a6b7c8d9e0f', '5491100000002', null, 'wmw.5492604237117.5491100000002.5491100000002.GOLEM05',
     '{"version": "1", "type": "text", "kind": "text", "text": "Next batch on Friday."}',
     '{}', now() - interval '45 minutes')
  ;
end $$;

-- ============================================================================
-- CONTACTS (for Mountain Peaks): people the members keep, which the new
-- conversation view searches beside the accounts' addresses. Creeper Clan
-- was never written to, so its chat starts by its number; Iron Golem holds the
-- WhatsApp Web peer, so that account opens its chat and the WhatsApp one starts
-- a new one; the Wandering Trader has two numbers, one Mexican. Steve's
-- Instagram id is filed as his, but Instagram can't write first, so only his
-- number is offered; Alex has nothing but a handle, and is left out.
-- ============================================================================

insert into public.contacts (organization_id, name, addresses, notes) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'Creeper Clan',
   '[{"phone": "5491100000010"}]', 'Asked about TNT prices at the fair.'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'Iron Golem',
   '[{"phone": "5491100000002"}]', null),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'Wandering Trader',
   '[{"phone": "5491100000012"}, {"phone": "5215512345678"}]', 'Travels with two llamas.'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'Steve',
   '[{"service": "instagram", "address": "7210000000000001"}, {"phone": "5491100000011"}]', null),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'Alex',
   '[{"service": "instagram", "username": "alex.mines"}]', null)
;

-- ============================================================================
-- CHAT TYPES (for Mountain Peaks): besides the direct chats and posts above,
-- one of each other type the list tells apart and filters by: a WhatsApp Web
-- group (Villager Bank and Iron Golem in it), and an Instagram reel and story
-- made in the Instagram app, each known by its cover (their rows written
-- when something first named them), the reel with comments. And a group where
-- only its admins may write, the account not one of them.
-- ============================================================================

insert into public.conversations (id, organization_id, organization_address, address, service, type, name, external_id) values
  ('dbc2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e', '3a182d8d-d6d8-44bd-b021-029915476b8c', '5492604237117', '120363000000000001@g.us', 'whatsapp-web', 'group', 'Mining Guild', null),
  ('dcd3e4f5-a6b7-4c8d-9e0f-1a2b3c4d5e6f', '3a182d8d-d6d8-44bd-b021-029915476b8c', '17841400000000001', '', 'instagram', 'publication', null, '18040000000000002'),
  ('dde4f5a6-b7c8-4d9e-8f0a-2b3c4d5e6f7a', '3a182d8d-d6d8-44bd-b021-029915476b8c', '17841400000000001', '', 'instagram', 'publication', null, '18040000000000003')
;

insert into public.conversations (id, organization_id, organization_address, address, service, type, name, extra) values
  ('dee5a6b7-c8d9-4e0f-9a1b-3c4d5e6f7a8b', '3a182d8d-d6d8-44bd-b021-029915476b8c', '5492604237117', '120363000000000002@g.us', 'whatsapp-web', 'group', 'Village Announcements', '{"announce": true, "admin": false}')
;

insert into public.messages (conversation_id, sender_address, agent_id, external_id, content, status, timestamp) values
  ('dee5a6b7-c8d9-4e0f-9a1b-3c4d5e6f7a8b', '5491100000001', null, 'wa.seed.announcements.01',
   '{"version": "1", "type": "text", "kind": "text", "text": "🔔 The bell rings at sunset: everyone inside before the raid"}',
   '{}', now() - interval '4 hours'),
  ('dbc2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e', '5491100000001', null, 'wa.seed.guild.01',
   '{"version": "1", "type": "text", "kind": "text", "text": "Who is bringing the TNT tonight? 💣"}',
   '{}', now() - interval '3 hours'),
  ('dbc2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e', '5491100000002', null, 'wa.seed.guild.02',
   '{"version": "1", "type": "text", "kind": "text", "text": "I have **two stacks**, see you at the quarry"}',
   '{}', now() - interval '170 minutes'),
  ('dcd3e4f5-a6b7-4c8d-9e0f-1a2b3c4d5e6f', null, null, '18040000000000002',
   '{"version": "1", "type": "file", "kind": "reel",
     "file": {"mime_type": "image/png", "uri": "https://minecraft.wiki/images/Emerald_JE3_BE3.png"},
     "data": {"url": "https://www.instagram.com/reel/DEmerald01/", "cover": true},
     "text": "💎 How we mine emeralds in the Mountain Peaks.\n\nFollow for more!"}',
   jsonb_build_object('sent', now() - interval '5 hours'), now() - interval '5 hours'),
  ('dcd3e4f5-a6b7-4c8d-9e0f-1a2b3c4d5e6f', '7210000000000003', null, '17850000000000005',
   '{"version": "1", "type": "data", "kind": "comment", "data": {}, "text": "first 💎"}',
   '{}', now() - interval '4 hours'),
  ('dcd3e4f5-a6b7-4c8d-9e0f-1a2b3c4d5e6f', '7210000000000002', null, '17850000000000006',
   '{"version": "1", "type": "data", "kind": "comment", "data": {}, "text": "Tutorial please! 🙏"}',
   '{}', now() - interval '150 minutes'),
  ('dde4f5a6-b7c8-4d9e-8f0a-2b3c4d5e6f7a', null, null, '18040000000000003',
   '{"version": "1", "type": "file", "kind": "story",
     "file": {"mime_type": "image/png", "uri": "https://minecraft.wiki/images/Diamond_Sword_JE3_BE3.png"},
     "data": {"cover": true}}',
   jsonb_build_object('sent', now() - interval '7 hours'), now() - interval '7 hours')
;

-- ============================================================================
-- METRICS (for Mountain Peaks): what instagram-metrics and tiktok-metrics read
-- of @jaspers.market and @mountainpeaks over the last 90 days, as they write
-- it. Older posts made in each app, each read 2 and 7 days after it went out
-- (a story at 23 hours); each account's days, each read on the three days
-- after while the service settles them (the newest read counts); its totals,
-- read daily, and who follows it. Of the posts above, the pickaxe post has
-- its 2-day read, the reel and the story none yet.
-- ============================================================================

do $$
declare
  _org constant uuid := '3a182d8d-d6d8-44bd-b021-029915476b8c';
  _ig constant text := '17841400000000001';
  _tt constant text := '-000mountainpeaks00000000000000000000';
  -- Days as the services count them: UTC ones.
  _today constant timestamptz := date_trunc('day', now(), 'UTC');
  -- The days a post went out lift the account's.
  _ig_posts constant int[] := array[2, 6, 9, 13, 24, 41, 67];
  _tt_posts constant int[] := array[10, 20];
  _post record;
  _id uuid;
  _at timestamptz;
  _after interval;
  _read timestamptz;
  _key text;
  _f numeric;
  _views numeric;
  _reach numeric;
  _likes numeric;
  _comments numeric;
  _shares numeric;
  _saved numeric;
  _replies numeric;
  _day timestamptz;
  _swing numeric;
  _d int;
  _k int;
begin
  -- Posts made in each app, as Graph and TikTok describe them; the pickaxe
  -- post is above. How well each did: its views at 7 days, in thousands.
  for _post in
    select * from (values
      ('instagram', _ig, 'd2e3f4a5-b6c7-4e8f-9a0b-1c2d3e4f5a6b'::uuid, '18040000000000001', 'post', 2, 1.1, null, null, null),
      ('instagram', _ig, null, '18040000000000011', 'post', 6, 1.0, 'Diamond_JE3_BE3.png', 'https://www.instagram.com/p/CDiamond01/',
       E'💎 Diamonds restocked at the market. First come, first served!'),
      ('instagram', _ig, null, '18040000000000012', 'story', 9, 1.2, 'Torch_JE5.png', null, null),
      ('instagram', _ig, null, '18040000000000013', 'reel', 13, 2.4, 'Golden_Apple_JE2_BE2.png', 'https://www.instagram.com/reel/DApple01/',
       E'🍎 A tour of our golden apple farm.\n\nSave it for your next build!'),
      ('instagram', _ig, null, '18040000000000014', 'post', 24, 0.8, 'Gold_Ingot_JE4_BE2.png', 'https://www.instagram.com/p/CGold01/',
       E'Gold rush weekend: two ingots for the price of one ✨'),
      ('instagram', _ig, null, '18040000000000015', 'reel', 41, 3.1, 'Redstone_Dust_JE2_BE2.png', 'https://www.instagram.com/reel/DRedstone01/',
       E'🔴 The hidden redstone door, step by step.'),
      ('instagram', _ig, null, '18040000000000016', 'post', 67, 1.3, 'Cake_JE4.png', 'https://www.instagram.com/p/CCake01/',
       E'We turned one! 🎂 Thank you for every trade.'),
      ('tiktok', _tt, null, '7450000000000000011', 'post', 10, 1.5, 'Ender_Pearl_JE3_BE2.png', 'https://www.tiktok.com/@mountainpeaks/video/7450000000000000011',
       E'Ender pearl tricks you didn''t know 🟣 #minecraft'),
      ('tiktok', _tt, null, '7450000000000000012', 'post', 20, 0.9, 'Book_and_Quill_JE2_BE2.png', 'https://www.tiktok.com/@mountainpeaks/video/7450000000000000012',
       E'How to write a book that lasts forever 📖')
    ) as p (service, account, conversation, external_id, kind, days_ago, performance, cover, url, caption)
  loop
    _at := now() - _post.days_ago * interval '1 day' - interval '3 hours';
    _id := _post.conversation;

    if _id is null then
      _id := md5('seed-post-' || _post.external_id)::uuid;
      insert into public.conversations (id, organization_id, organization_address, address, service, type, external_id)
      values (_id, _org, _post.account, '', _post.service::public.service, 'publication', _post.external_id);

      -- The diamonds' went out from here, by Spider: its bubble names them.
      insert into public.messages (conversation_id, sender_address, agent_id, external_id, content, status, timestamp)
      values (_id, null,
        case _post.external_id when '18040000000000011' then
          (select id from public.agents where organization_id = _org and name = 'Spider') end,
        _post.external_id,
        jsonb_strip_nulls(jsonb_build_object(
          'version', '1', 'type', 'file', 'kind', _post.kind,
          'file', jsonb_build_object('mime_type', 'image/png', 'uri', 'https://minecraft.wiki/images/' || _post.cover),
          'data', jsonb_strip_nulls(jsonb_build_object('url', _post.url, 'cover', true)),
          'text', _post.caption)),
        jsonb_build_object('sent', _at), _at);
    else
      select timestamp into _at from public.messages where conversation_id = _id and external_id = _post.external_id;
    end if;

    _key := case _post.service when 'tiktok' then 'tiktok' else _post.kind end;

    foreach _after in array case _post.kind
      when 'story' then array[interval '23 hours']
      else array[interval '2 days', interval '7 days']
    end loop
      _read := _at + _after;
      continue when _read > now();
      _f := case _after when interval '2 days' then 0.72 else 1 end;

      _views := 1000 * _post.performance * _f * case _key
        when 'story' then 0.35 when 'reel' then 1.8 when 'tiktok' then 2.6 else 1 end;
      _reach := _views * case _key when 'story' then 0.85 when 'tiktok' then 0.8 else 0.62 end;
      _likes := _reach * 0.11;
      _comments := _likes * 0.09;
      _shares := case _key when 'story' then _reach * 0.004 else _likes * 0.07 end;
      _saved := _likes * 0.1;
      _replies := _reach * 0.01;

      insert into public.metrics (organization_id, service, organization_address, conversation_id, metric, period, value, unit, timestamp, created_at)
      select _org, _post.service::public.service, _post.account, _id, m.metric, 'lifetime',
        round(m.value, case m.unit when 'ratio' then 3 else 0 end), m.unit, _read, _read
      from (values
        ('views', _views, 'count', array['post', 'reel', 'story']),
        ('reach', _reach, 'count', array['post', 'reel', 'story', 'tiktok']),
        ('likes', _likes, 'count', array['post', 'reel', 'tiktok']),
        ('comments', _comments, 'count', array['post', 'reel', 'tiktok']),
        ('shares', _shares, 'count', array['post', 'reel', 'story', 'tiktok']),
        ('saved', _saved, 'count', array['post', 'reel']),
        ('total_interactions', case _key when 'story' then _replies + _shares
          else _likes + _comments + _shares + _saved end, 'count', array['post', 'reel', 'story']),
        ('follows', _reach * 0.004, 'count', array['post', 'story']),
        ('profile_visits', _reach * 0.03, 'count', array['post', 'story']),
        ('replies', _replies, 'count', array['story']),
        ('link_clicks', _reach * 0.008, 'count', array['story']),
        ('ig_reels_avg_watch_time', 7400 + 900 * _post.performance, 'milliseconds', array['reel']),
        ('ig_reels_video_view_total_time', _views * (7400 + 900 * _post.performance), 'milliseconds', array['reel']),
        ('video_views', _views, 'count', array['tiktok']),
        ('favorites', _saved, 'count', array['tiktok']),
        ('average_time_watched', 6.5 + _post.performance, 'seconds', array['tiktok']),
        ('total_time_watched', _views * (6.5 + _post.performance), 'seconds', array['tiktok']),
        ('full_video_watched_rate', 0.18 + 0.04 * _post.performance, 'ratio', array['tiktok']),
        ('new_followers', _reach * 0.006, 'count', array['tiktok']),
        ('profile_views', _reach * 0.035, 'count', array['tiktok'])
      ) as m (metric, value, unit, kinds)
      where _key = any(m.kinds);
    end loop;
  end loop;

  -- Each account's days: a slow climb, a weekly swing, the days posts went
  -- out higher. Each read again on the next two days, a little higher.
  for _d in 1..90 loop
    _day := _today - _d * interval '1 day';
    _swing := (1 - _d / 220.0)
      * (1 + 0.22 * sin(2 * pi() * extract(isodow from _day) / 7))
      * (1 + 0.12 * sin(_d / 4.3));

    for _k in 1..least(3, _d) loop
      _read := least(now(), _day + _k * interval '1 day' + interval '5 hours 30 minutes');
      _f := case _k when 1 then 0.86 when 2 then 0.97 else 1 end;

      _views := 950 * _swing * _f * case when _d = any(_ig_posts) then 1.9 else 1 end;
      _reach := _views * 0.58;
      _likes := _reach * 0.1;
      insert into public.metrics (organization_id, service, organization_address, metric, dimension, breakdown, period, value, unit, timestamp, created_at)
      select _org, 'instagram', _ig, m.metric, m.dimension, m.breakdown, 'day', round(m.value), 'count', _day, _read
      from (values
        ('views', null, null, _views),
        ('reach', null, null, _reach),
        ('accounts_engaged', null, null, _reach * 0.085),
        ('likes', null, null, _likes),
        ('comments', null, null, _likes * 0.09),
        ('shares', null, null, _likes * 0.06),
        ('saves', null, null, _likes * 0.08),
        ('replies', null, null, _likes * 0.036),
        ('reposts', null, null, _likes * 0.015),
        ('total_interactions', null, null, _likes * 1.281),
        ('profile_links_taps', null, null, _reach * 0.012),
        ('follows_and_unfollows', 'follow_type', 'FOLLOWER', 3 + _reach * 0.006),
        ('follows_and_unfollows', 'follow_type', 'NON_FOLLOWER', 1 + _d % 3)
      ) as m (metric, dimension, breakdown, value);

      _views := 2400 * _swing * _f * case when _d = any(_tt_posts) then 2.3 else 1 end;
      insert into public.metrics (organization_id, service, organization_address, metric, period, value, unit, timestamp, created_at)
      select _org, 'tiktok', _tt, m.metric, 'day', round(m.value), 'count', _day, _read
      from (values
        ('video_views', _views),
        ('unique_video_views', _views * 0.62),
        ('profile_views', _views * 0.03),
        ('likes', _views * 0.085),
        ('comments', _views * 0.0043),
        ('shares', _views * 0.006),
        ('engaged_audience', _views * 0.043),
        ('daily_new_followers', 4 + _views * 0.003),
        ('daily_lost_followers', 1 + _d % 4),
        ('daily_total_followers', 2150 - _d * 4.2),
        ('bio_link_clicks', _views * 0.004)
      ) as m (metric, value);
    end loop;

    -- When TikTok's audience was on, hour by hour (UTC), the last 30 days.
    if _d <= 30 then
      insert into public.metrics (organization_id, service, organization_address, metric, dimension, breakdown, period, value, unit, timestamp, created_at)
      select _org, 'tiktok', _tt, 'audience_activity', 'hour', h::text, 'day',
        round((30 + 140 * exp(-((h - 23) ^ 2) / 10.0) + 70 * exp(-((h - 16) ^ 2) / 6.0)) * _swing),
        'count', _day, least(now(), _day + interval '1 day 5 hours 30 minutes')
      from generate_series(0, 23) h;
    end if;
  end loop;

  -- Each account's totals, read daily.
  for _d in 0..89 loop
    _read := now() - _d * interval '1 day' - interval '2 hours';
    insert into public.metrics (organization_id, service, organization_address, metric, period, value, unit, timestamp, created_at)
    select _org, m.service::public.service, m.account, m.metric, 'lifetime', round(m.value), 'count', _read, _read
    from (values
      ('instagram', _ig, 'followers_count', 1420 - _d * 2.7 + 12 * sin(_d / 7.0)),
      ('instagram', _ig, 'follows_count', 318 - _d / 15),
      ('instagram', _ig, 'media_count', 142 - _d / 9),
      ('tiktok', _tt, 'followers_count', 2150 - _d * 4.2),
      ('tiktok', _tt, 'following_count', 88),
      ('tiktok', _tt, 'total_likes', 48200 - _d * 190),
      ('tiktok', _tt, 'videos_count', 64 - _d / 12)
    ) as m (service, account, metric, value);
  end loop;

  -- Who follows each account, as last read and the day before: Instagram
  -- counts them, TikTok gives shares of 1.
  foreach _read in array array[now() - interval '26 hours', now() - interval '2 hours'] loop
    _f := case when _read > now() - interval '1 day' then 1 else 0.98 end;

    insert into public.metrics (organization_id, service, organization_address, metric, dimension, breakdown, period, value, unit, timestamp, created_at)
    select _org, 'instagram', _ig, 'follower_demographics', m.dimension, m.breakdown, 'lifetime', round(m.value * _f), 'count', _read, _read
    from (values
      ('age', '13-17', 40), ('age', '18-24', 380), ('age', '25-34', 520), ('age', '35-44', 260),
      ('age', '45-54', 90), ('age', '55-64', 30), ('age', '65+', 10),
      ('gender', 'F', 610), ('gender', 'M', 690), ('gender', 'U', 30),
      ('country', 'AR', 720), ('country', 'UY', 140), ('country', 'CL', 120), ('country', 'ES', 90),
      ('country', 'MX', 85), ('country', 'US', 60), ('country', 'BR', 55), ('country', 'PE', 30),
      ('country', 'CO', 25), ('country', 'PY', 20), ('country', 'BO', 12), ('country', 'IT', 8),
      ('city', 'Buenos Aires, Autonomous City of Buenos Aires', 260), ('city', 'Córdoba, Córdoba Province', 110),
      ('city', 'Montevideo, Montevideo Department', 90), ('city', 'Rosario, Santa Fe Province', 85),
      ('city', 'Mendoza, Mendoza Province', 70), ('city', 'Santiago, Santiago Metropolitan Region', 60),
      ('city', 'La Plata, Buenos Aires Province', 45), ('city', 'Madrid, Community of Madrid', 40),
      ('city', 'Mar del Plata, Buenos Aires Province', 35), ('city', 'Mexico City, Mexico City', 30),
      ('city', 'Lima, Lima Region', 20), ('city', 'São Paulo, São Paulo (state)', 15)
    ) as m (dimension, breakdown, value);

    insert into public.metrics (organization_id, service, organization_address, metric, dimension, breakdown, period, value, unit, timestamp, created_at)
    select _org, 'tiktok', _tt, m.metric, m.dimension, m.breakdown, 'lifetime', m.value, 'ratio', _read, _read
    from (values
      ('audience_ages', 'age', '18-24', 0.41), ('audience_ages', 'age', '25-34', 0.33),
      ('audience_ages', 'age', '35-44', 0.14), ('audience_ages', 'age', '45-54', 0.07),
      ('audience_ages', 'age', '55+', 0.05),
      ('audience_genders', 'gender', 'Female', 0.46), ('audience_genders', 'gender', 'Male', 0.51),
      ('audience_genders', 'gender', 'Other', 0.03),
      ('audience_countries', 'country', 'AR', 0.62), ('audience_countries', 'country', 'MX', 0.11),
      ('audience_countries', 'country', 'UY', 0.07), ('audience_countries', 'country', 'CL', 0.06),
      ('audience_countries', 'country', 'ES', 0.05), ('audience_countries', 'country', 'US', 0.04),
      ('audience_countries', 'country', 'CO', 0.03), ('audience_countries', 'country', 'PE', 0.02)
    ) as m (metric, dimension, breakdown, value);
  end loop;
end $$;

-- A sticker under the ender pearl video, whose comment comes from TikTok with
-- no text, nor anything else that says what it was, and then a picture.
insert into public.contacts_addresses (organization_id, organization_address, service, address, extra) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '-000mountainpeaks00000000000000000000', 'tiktok', 'tt-seed-phantom', '{"username": "phantom.nights", "name": "Phantom"}')
;

insert into public.conversations (organization_id, organization_address, address, service, type) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '-000mountainpeaks00000000000000000000', 'tt-seed-phantom', 'tiktok', 'direct')
;

insert into public.messages (conversation_id, sender_address, external_id, content, status, timestamp) values
  (md5('seed-post-7450000000000000011')::uuid, 'tt-seed-phantom', '7450000000000000021',
   '{"version": "1", "type": "data", "kind": "comment", "data": {}, "text": ""}',
   '{}', now() - interval '35 minutes'),
  (md5('seed-post-7450000000000000011')::uuid, 'tt-seed-phantom', '7450000000000000022',
   '{"version": "1", "type": "file", "kind": "comment", "text": "Traded mine for this",
     "file": {"mime_type": "image/png", "uri": "https://minecraft.wiki/images/Emerald_JE3_BE3.png"}}',
   '{}', now() - interval '34 minutes')
;

-- Phantom's comment under the book and quill video, liked by Goat.
insert into public.messages (conversation_id, sender_address, agent_id, external_id, content, status, timestamp) values
  (md5('seed-post-7450000000000000012')::uuid, 'tt-seed-phantom', null, '7450000000000000031',
   '{"version": "1", "type": "data", "kind": "comment", "data": {}, "text": "Mine burned in the Nether. Starting over with this one 📖"}',
   '{}', now() - interval '50 minutes'),
  (md5('seed-post-7450000000000000012')::uuid, null,
   (select id from public.agents where organization_id = '3a182d8d-d6d8-44bd-b021-029915476b8c' and name = 'Goat'), null,
   '{"version": "1", "type": "data", "kind": "reaction", "re_message_id": "7450000000000000031", "data": {"action": "added", "unicode": "❤️"}}',
   jsonb_build_object('sent', now()), now() - interval '48 minutes')
;

-- ============================================================================
-- SCHEDULED (for Mountain Peaks): messages written through the API to go out
-- later, a timestamp ahead of now. They wait pending, queued for their time:
-- an answer to Dolphin in the WhatsApp window, a reminder to Iron Golem on
-- WhatsApp Web (no window), and an Instagram post, a publication holding only
-- its post until it is published, and a TikTok photo post (a carousel, as
-- the composer makes one: a bundle of images, one caption, its options) to
-- edit and cancel the same way. A picture for Iron Golem and a template
-- for Creeper Clan, a number never written to (the insert starts its chat,
-- listed only among the scheduled), wait days ahead to edit and cancel from
-- the chat: Edit fills the template's value in again from its stored copy.
-- Dolphin's answer can't be edited from the UI: like the seed's other early
-- contacts, Dolphin is filed without the Argentine 9, which the database
-- refuses on any new message. Locally the dispatchers fail them all at their
-- time (the accounts' tokens are fake).
-- ============================================================================

insert into public.conversations (id, organization_id, organization_address, address, service, type, external_id) values
  ('d9b0c1d2-e3f4-4a5b-8c6d-9e0f1a2b3c4d', '3a182d8d-d6d8-44bd-b021-029915476b8c', '17841400000000001', '', 'instagram', 'publication', null),
  ('dab1c2d3-e4f5-4a6b-9c7d-0e1f2a3b4c5d', '3a182d8d-d6d8-44bd-b021-029915476b8c', '-000mountainpeaks00000000000000000000', '', 'tiktok', 'publication', null)
;

insert into public.messages (conversation_id, sender_address, agent_id, content, status, timestamp) values
  ('e5f6a7b8-c9d0-1e2f-3a4b-5c6d7e8f9a0b', null, null,
   '{"version": "1", "type": "text", "kind": "text", "text": "Your ocean explorer map is ready. Come by the village before sunset!"}',
   jsonb_build_object('pending', now()), now() + interval '3 hours'),
  ('d6e7f8a9-c0d1-4c2d-9e4f-5a6b7c8d9e0f', null,
   (select id from public.agents where organization_id = '3a182d8d-d6d8-44bd-b021-029915476b8c' and name = 'Goat'),
   '{"version": "1", "type": "text", "kind": "text", "text": "Reminder: the iron batch is due today. See you at the forge!"}',
   jsonb_build_object('pending', now()), now() + interval '2 days'),
  ('d9b0c1d2-e3f4-4a5b-8c6d-9e0f1a2b3c4d', null, null,
   '{"version": "1", "type": "file", "kind": "post",
     "file": {"mime_type": "image/png", "uri": "https://minecraft.wiki/images/Diamond_Sword_JE3_BE3.png"},
     "text": "⚔️ Diamond swords are back in stock, Sharpness V.\n\nThe first ten buyers get an anvil with theirs.", "data": {}}',
   jsonb_build_object('pending', now()), now() + interval '1 day 2 hours'),
  ('d6e7f8a9-c0d1-4c2d-9e4f-5a6b7c8d9e0f', null,
   (select id from public.agents where organization_id = '3a182d8d-d6d8-44bd-b021-029915476b8c' and name = 'Goat'),
   '{"version": "1", "type": "file", "kind": "image",
     "file": {"mime_type": "image/png", "uri": "https://minecraft.wiki/images/Diamond_Sword_JE3_BE3.png"},
     "text": "Your sword, as promised."}',
   jsonb_build_object('pending', now()), now() + interval '4 days 6 hours'),
  ('dab1c2d3-e4f5-4a6b-9c7d-0e1f2a3b4c5d', null,
   (select id from public.agents where organization_id = '3a182d8d-d6d8-44bd-b021-029915476b8c' and name = 'Goat'),
   '{"version": "1", "type": "parts", "kind": "post",
     "text": "Swords and emeralds, fresh at the market this week 💎", "data": {"options": {"is_brand_organic": true}},
     "parts": [
       {"type": "file", "kind": "image", "file": {"mime_type": "image/png", "uri": "https://minecraft.wiki/images/Diamond_Sword_JE3_BE3.png"}},
       {"type": "file", "kind": "image", "file": {"mime_type": "image/png", "uri": "https://minecraft.wiki/images/Emerald_JE3_BE3.png"}}
     ]}',
   jsonb_build_object('pending', now()), now() + interval '2 days 3 hours')
;

-- ============================================================================
-- CAMPAIGN (for Mountain Peaks): Jaspers Market's emerald sale, paused by
-- Meta. Four recipients became messages; Meta refused Camel's for the
-- WhatsApp Business account's billing (131042, no payment method), so the
-- account says so (its `payment` issue, as whatsapp-webhook/payment.ts
-- writes it: Meta's words, its link apart) and the campaign paused, holding Camel to send again once
-- resumed. Turtle was added while it was paused. Parrot answered, so that
-- chat shows in the list; the others hold only the campaign's message, and
-- stay out of it. Recipients are WhatsApp ids, which in Argentina carry the
-- 9 (the seed's older contacts don't).
-- ============================================================================

insert into public.whatsapp_templates (organization_id, waba_id, name, language, id, status, category, components) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '309222208943804', 'emerald_sale', 'en', '1290000000000001', 'APPROVED', 'MARKETING',
   '[{"type": "BODY", "text": "Hi {{name}}! Emeralds are *two for one* this week at Jaspers Market.",
      "example": {"body_text_named_params": [{"param_name": "name", "example": "Ocelot"}]}},
     {"type": "FOOTER", "text": "Jaspers Market"}]'),
  -- Its picture and its link's end are given each time it is sent; the ones
  -- here are its samples.
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '309222208943804', 'new_arrivals', 'en', '1290000000000002', 'APPROVED', 'MARKETING',
   '[{"type": "HEADER", "format": "IMAGE",
      "example": {"header_handle": ["https://minecraft.wiki/images/Emerald_JE3_BE3.png"]}},
     {"type": "BODY", "text": "Hi {{name}}! Look what just arrived at *Jaspers Market*.",
      "example": {"body_text_named_params": [{"param_name": "name", "example": "Ocelot"}]}},
     {"type": "FOOTER", "text": "Jaspers Market"},
     {"type": "BUTTONS", "buttons": [
       {"type": "QUICK_REPLY", "text": "Save me one"},
       {"type": "URL", "text": "See it", "url": "https://minecraft.wiki/w/{{1}}", "example": ["https://minecraft.wiki/w/Emerald"]},
       {"type": "PHONE_NUMBER", "text": "Call us", "phone_number": "+541133525000"}]}]'),
  -- A carousel: each card's picture is given too, each time it is sent.
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '309222208943804', 'market_week', 'en', '1290000000000003', 'APPROVED', 'MARKETING',
   '[{"type": "BODY", "text": "Hi {{name}}! This week at *Jaspers Market*:",
      "example": {"body_text_named_params": [{"param_name": "name", "example": "Ocelot"}]}},
     {"type": "CAROUSEL", "cards": [
       {"components": [
         {"type": "HEADER", "format": "IMAGE",
          "example": {"header_handle": ["https://minecraft.wiki/images/Emerald_JE3_BE3.png"]}},
         {"type": "BODY", "text": "Emeralds, two for one"},
         {"type": "BUTTONS", "buttons": [
           {"type": "QUICK_REPLY", "text": "Save me one"},
           {"type": "URL", "text": "See it", "url": "https://minecraft.wiki/w/{{1}}", "example": ["https://minecraft.wiki/w/Emerald"]}]}]},
       {"components": [
         {"type": "HEADER", "format": "IMAGE",
          "example": {"header_handle": ["https://minecraft.wiki/images/Diamond_Sword_JE3_BE3.png"]}},
         {"type": "BODY", "text": "Diamond swords, Sharpness V"},
         {"type": "BUTTONS", "buttons": [
           {"type": "QUICK_REPLY", "text": "Save me one"},
           {"type": "URL", "text": "See it", "url": "https://minecraft.wiki/w/{{1}}", "example": ["https://minecraft.wiki/w/Diamond_Sword"]}]}]}]}]')
;

-- Parrot, by the name WhatsApp gave with the answer.
insert into public.contacts_addresses (organization_id, organization_address, service, address, extra) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', '318232498042593', 'whatsapp', '5491133525410', '{"name": "Parrot"}')
;

do $$
declare
  _org uuid := '3a182d8d-d6d8-44bd-b021-029915476b8c';
  _account text := '318232498042593';
  _campaign uuid := 'c1a2b3c4-d5e6-4f7a-8b9c-0d1e2f3a4b5c';
  _goat uuid := (
    select id from public.agents
    where organization_id = '3a182d8d-d6d8-44bd-b021-029915476b8c' and name = 'Goat'
  );
  _started timestamptz := now() - interval '40 minutes';
  _billing text := 'https://business.facebook.com/billing_hub/accounts/details/?business_id=109222208943801&asset_id=309222208943804&wizard_name=ADD_PM&account_type=whatsapp-business-account';
  _refusal jsonb;
  _recipient record;
  _message uuid;
begin
  _refusal := jsonb_build_object(
    'code', 131042,
    'title', 'Business eligibility payment issue',
    'message', 'Business eligibility payment issue',
    'error_data', jsonb_build_object('details', format(
      'Message failed to send because no payment method is set up for your WhatsApp Business account. Visit %s to resolve this issue.',
      _billing
    )),
    'href', _billing
  );

  insert into public.campaigns (id, organization_id, organization_address, agent_id, name, content, status, start_at, logs, created_at) values
    (_campaign, _org, _account, _goat, 'Emerald sale',
     '{"type": "data", "kind": "template", "data": {"name": "emerald_sale", "language": {"code": "en"}}}',
     'paused', _started,
     jsonb_build_array(
       jsonb_build_object('at', _started, 'event', 'started'),
       jsonb_build_object('at', _started + interval '2 minutes', 'event', 'paused',
         'reason', public.campaign_stopping_error(_refusal))
     ),
     _started - interval '10 minutes');

  insert into public.recipients (campaign_id, organization_id, address, components)
  select _campaign, _org, r.address,
    jsonb_build_array(jsonb_build_object('type', 'body', 'parameters', jsonb_build_array(
      jsonb_build_object('type', 'text', 'parameter_name', 'name', 'text', r.name))))
  from (values ('5491133525410', 'Parrot'), ('5491133525411', 'Llama'),
               ('5491133525412', 'Frog'), ('5491133525413', 'Camel'),
               ('5491133525414', 'Turtle')) as r(address, name);

  -- Each message as run_campaign makes it and the database fills it in from
  -- the template, then as the dispatcher and the status webhooks leave it.
  for _recipient in
    select r.address, public.fill_whatsapp_template(
      public.whatsapp_template_of(_org, _account, 'emerald_sale', 'en'),
      public.campaign_message_content(c, r.components)
    ) as content
    from public.campaigns c
    join public.recipients r on r.campaign_id = c.id
    where c.id = _campaign and r.address <> '5491133525414'
  loop
    insert into public.messages (organization_id, service, organization_address, conversation_address, agent_id, external_id, content, status, timestamp)
    values (_org, 'whatsapp', _account, _recipient.address, _goat,
      'wamid.seed.emerald.' || _recipient.address,
      _recipient.content,
      case _recipient.address
        when '5491133525413' then jsonb_build_object(
          'accepted', _started + interval '1 second',
          'failed', _started + interval '2 minutes',
          'errors', jsonb_build_array(_refusal))
        when '5491133525412' then jsonb_build_object(
          'accepted', _started + interval '1 second',
          'sent', _started + interval '3 seconds',
          'delivered', _started + interval '5 seconds')
        else jsonb_build_object(
          'accepted', _started + interval '1 second',
          'sent', _started + interval '3 seconds',
          'delivered', _started + interval '5 seconds',
          'read', _started + interval '4 minutes')
      end,
      _started)
    returning id into _message;

    update public.recipients
    set status = case when _recipient.address = '5491133525413' then 'held' else 'queued' end,
      message_id = _message
    where campaign_id = _campaign and address = _recipient.address;
  end loop;

  insert into public.messages (organization_id, service, organization_address, conversation_address, sender_address, external_id, content, status, timestamp) values
    (_org, 'whatsapp', _account, '5491133525410', '5491133525410', 'wamid.seed.emerald.reply',
     '{"version": "1", "type": "text", "kind": "text", "text": "Two for one? I''ll take **eight**."}',
     '{}', _started + interval '6 minutes');

  update public.organizations_addresses
  set issue = jsonb_build_object(
    'reason', 'payment',
    'detail', 'Message failed to send because no payment method is set up for your WhatsApp Business account.',
    'url', _billing
  )
  where organization_id = _org and service = 'whatsapp' and address = _account;
end $$;

-- Creeper Clan's first message, written ahead (see SCHEDULED): a template, so
-- it comes after the account's templates, checked against them at insert.
insert into public.messages (organization_id, service, organization_address, conversation_address, sender_address, agent_id, content, status, timestamp) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'whatsapp', '318232498042593', '5491100000010', null,
   (select id from public.agents where organization_id = '3a182d8d-d6d8-44bd-b021-029915476b8c' and name = 'Goat'),
   '{"version": "1", "type": "data", "kind": "template", "data": {"name": "emerald_sale", "language": {"code": "en", "policy": "deterministic"},
     "components": [{"type": "body", "parameters": [{"type": "text", "parameter_name": "name", "text": "Creeper Clan"}]}]}}',
   jsonb_build_object('pending', now()), now() + interval '3 days')
;

-- Ocelot's carousel, already sent, and a tap on a card of it.
insert into public.messages (conversation_id, sender_address, agent_id, external_id, content, status, timestamp) values
  ('d7f8a9b0-c1d2-4e3f-8a5b-6c7d8e9f0a1b', null,
   (select id from public.agents where organization_id = '3a182d8d-d6d8-44bd-b021-029915476b8c' and name = 'Goat'),
   'wamid.seed.ocelot.04',
   public.fill_whatsapp_template(
     public.whatsapp_template_of('3a182d8d-d6d8-44bd-b021-029915476b8c', '318232498042593', 'market_week', 'en'),
   '{"version": "1", "type": "data", "kind": "template", "data": {"name": "market_week", "language": {"code": "en", "policy": "deterministic"},
     "components": [
       {"type": "body", "parameters": [{"type": "text", "parameter_name": "name", "text": "Ocelot"}]},
       {"type": "carousel", "cards": [
         {"card_index": 0, "components": [
           {"type": "header", "parameters": [{"type": "image", "image": {"link": "https://minecraft.wiki/images/Emerald_JE3_BE3.png"}}]},
           {"type": "button", "sub_type": "quick_reply", "index": "0", "parameters": [{"type": "payload", "payload": "save_me_one_1"}]},
           {"type": "button", "sub_type": "url", "index": "1", "parameters": [{"type": "text", "text": "Emerald"}]}]},
         {"card_index": 1, "components": [
           {"type": "header", "parameters": [{"type": "image", "image": {"link": "https://minecraft.wiki/images/Diamond_Sword_JE3_BE3.png"}}]},
           {"type": "button", "sub_type": "quick_reply", "index": "0", "parameters": [{"type": "payload", "payload": "save_me_one_2"}]},
           {"type": "button", "sub_type": "url", "index": "1", "parameters": [{"type": "text", "text": "Diamond_Sword"}]}]}]}]}}'),
   '{"sent": "2026-12-01T10:00:00Z", "delivered": "2026-12-01T10:00:01Z", "read": "2026-12-01T10:00:02Z"}',
   now() - interval '160 minutes'),
  ('d7f8a9b0-c1d2-4e3f-8a5b-6c7d8e9f0a1b', '5491133525399', null, 'wamid.seed.ocelot.05',
   '{"version": "1", "type": "data", "kind": "button", "re_message_id": "wamid.seed.ocelot.04",
     "data": {"text": "Save me one", "payload": "save_me_one_2"}}',
   '{}', now() - interval '155 minutes')
;

-- ============================================================================
-- BILLING USAGE DATA (for Mountain Peaks stats view)
-- The initialize_subscription trigger already created the subscription and
-- granted $1 AI credit. Message/conversation triggers already track some usage.
-- Here we add historical usage rows to simulate months of activity.
-- ============================================================================

-- Historical usage (messages - counter)
insert into billing.usage (organization_id, product_id, interval, period, quantity) values
  -- February 2026
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'messages', 'day', '2026-02-01', 45),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'messages', 'day', '2026-02-05', 120),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'messages', 'day', '2026-02-10', 87),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'messages', 'day', '2026-02-14', 210),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'messages', 'day', '2026-02-20', 65),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'messages', 'day', '2026-02-28', 93),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'messages', 'month', '2026-02-01', 1840),
  -- January 2026
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'messages', 'day', '2026-01-03', 33),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'messages', 'day', '2026-01-10', 150),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'messages', 'day', '2026-01-15', 72),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'messages', 'day', '2026-01-22', 195),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'messages', 'day', '2026-01-28', 88),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'messages', 'month', '2026-01-01', 1205),
  -- December 2025
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'messages', 'month', '2025-12-01', 870)
on conflict (organization_id, product_id, interval, period)
do update set quantity = billing.usage.quantity + excluded.quantity;

-- Historical usage (conversations - counter)
insert into billing.usage (organization_id, product_id, interval, period, quantity) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'conversations', 'month', '2026-02-01', 42),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'conversations', 'month', '2026-01-01', 31),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'conversations', 'month', '2025-12-01', 18)
on conflict (organization_id, product_id, interval, period)
do update set quantity = billing.usage.quantity + excluded.quantity;

-- Historical usage (storage - gauge, cumulative lifetime)
-- Current storage: 0.35 GB
insert into billing.usage (organization_id, product_id, interval, period, quantity) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'storage', 'lifetime', '1970-01-01', 0.35),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'storage', 'day', '2026-02-10', 0.05),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'storage', 'day', '2026-02-20', 0.12),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'storage', 'month', '2026-02-01', 0.17),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'storage', 'month', '2026-01-01', 0.10),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'storage', 'month', '2025-12-01', 0.08)
on conflict (organization_id, product_id, interval, period)
do update set quantity = billing.usage.quantity + excluded.quantity;

-- Historical usage (ai_credits - balance, lifetime tracks total granted+consumed)
-- The $1 grant already exists from initialize_subscription trigger.
-- Add consumption history.
insert into billing.usage (organization_id, product_id, interval, period, quantity) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'ai_credits', 'day', '2026-02-05', -0.03),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'ai_credits', 'day', '2026-02-14', -0.08),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'ai_credits', 'day', '2026-02-20', -0.05),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'ai_credits', 'month', '2026-02-01', -0.16),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'ai_credits', 'month', '2026-01-01', -0.22),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'ai_credits', 'month', '2025-12-01', -0.09)
on conflict (organization_id, product_id, interval, period)
do update set quantity = billing.usage.quantity + excluded.quantity;

-- Mountain Peaks is free, so its cycles start on the 1st: each month row has
-- a cycle row with the same count.
insert into billing.usage (organization_id, product_id, interval, period, quantity)
select organization_id, product_id, 'cycle', period, quantity
from billing.usage
where organization_id = '3a182d8d-d6d8-44bd-b021-029915476b8c'
  and interval = 'month'
on conflict (organization_id, product_id, interval, period)
do update set quantity = excluded.quantity;

-- Plains has paid for pro since Nov 11, so its cycles run from the 11th of
-- each month to the 10th of the next, and its quotas and usage view follow
-- them rather than calendar months. Sixty days of messages up to today, in
-- day, month, cycle and lifetime rows, as billing.update_usage writes them.
update billing.subscriptions
set plan_id = 'pro', tier_id = 'pro', cycle_anchor = '2026-11-11'
where organization_id = '4b293e9e-5f4a-5b7c-9d0e-1f2a3b4c5d6e';

-- Its billing account, as moving to a paid plan gives it: Settings → Billing
-- shows its upcoming invoice, over the last cycle's (issued below).
insert into billing.accounts (organization_id, name, email, country) values
  ('4b293e9e-5f4a-5b7c-9d0e-1f2a3b4c5d6e', 'Plains', 'billing@plains.test', 'UY');

with days as (
  select d::date as day, 40 + (extract(doy from d)::int * 37) % 360 as quantity
  from generate_series(current_date - 59, current_date, interval '1 day') d
)
insert into billing.usage (organization_id, product_id, interval, period, quantity)
select '4b293e9e-5f4a-5b7c-9d0e-1f2a3b4c5d6e', 'messages', interval, period, sum(quantity)
from days,
  lateral (values
    ('day', day),
    ('month', date_trunc('month', day)::date),
    ('cycle', billing.cycle_start_at('2026-11-11', day)),
    ('lifetime', '1970-01-01'::date)
  ) as rows (interval, period)
group by interval, period
on conflict (organization_id, product_id, interval, period)
do update set quantity = billing.usage.quantity + excluded.quantity;

-- Dark Forest is on pro since Nov 5.
update billing.subscriptions
set plan_id = 'pro', tier_id = 'pro', cycle_anchor = '2026-11-05'
where organization_id = '5c3a4f0f-6e5b-6c8d-0e1f-2a3b4c5d6e7f';

insert into billing.accounts (organization_id, name, email, country) values
  ('5c3a4f0f-6e5b-6c8d-0e1f-2a3b4c5d6e7f', 'Dark Forest', 'billing@darkforest.test', 'BR');

-- The invoices for the cycle that just ended: the saved payment method refused
-- Plains', so its chats are headed by a card asking its owner, Sheep, to pay
-- it; Dark Forest's is on its way to be charged, as billing/collect leaves it.
select
  billing.issue_cycle_invoice('4b293e9e-5f4a-5b7c-9d0e-1f2a3b4c5d6e', billing.cycle_start_at('2026-11-11', current_date)),
  billing.issue_cycle_invoice('5c3a4f0f-6e5b-6c8d-0e1f-2a3b4c5d6e7f', billing.cycle_start_at('2026-11-05', current_date));

insert into billing.payments (invoice_id, organization_id, amount, method, status)
select i.id, i.organization_id, i.subtotal, 'card', v.status
from billing.invoices i
join (values
  ('4b293e9e-5f4a-5b7c-9d0e-1f2a3b4c5d6e'::uuid, 'failed'),
  ('5c3a4f0f-6e5b-6c8d-0e1f-2a3b4c5d6e7f'::uuid, 'pending')
) as v (organization_id, status) using (organization_id);

-- Mountain Peaks pays for pro since the 1st two months ago: its billing
-- account, the plan change and its invoices, as billing.issue_change_invoice
-- and billing.issue_cycle_invoice write them, two of them paid. The last one
-- was refused and its last day to pay went by, which moves the organization
-- to free (below). Each invoice keeps who it was issued to: the first went out
-- before the account had its company name and tax ID. The second cycle had a
-- 20% launch discount on the plan.
insert into billing.accounts (organization_id, name, email, tax_id, country, created_at) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'Mountain Peaks S.A.', 'billing@mountainpeaks.test', '30-71234567-8', 'AR',
   date_trunc('month', current_date) - interval '2 months' + interval '10 hours');

update billing.subscriptions
set plan_id = 'pro', tier_id = 'pro',
    cycle_anchor = (date_trunc('month', current_date) - interval '2 months')::date
where organization_id = '3a182d8d-d6d8-44bd-b021-029915476b8c';

with m as (select date_trunc('month', current_date)::date as m)
insert into billing.subscription_changes (id, organization_id, from_plan_id, to_plan_id, status, effective_at, amount, applied_at)
select 'd5e6f7a8-b9c0-4d1e-8f2a-3b4c5d6e7f80', '3a182d8d-d6d8-44bd-b021-029915476b8c', 'free', 'pro', 'applied',
  m - interval '2 months' + interval '10 hours', 9, m - interval '2 months' + interval '10 hours'
from m;

-- Before the invoices: giving a discount reissues the unpaid ones it covers.
insert into billing.discounts (id, organization_id, plan_id, percent, starts_on, ends_on, description)
select 'e1f2a3b4-c5d6-4e7f-8a9b-0c1d2e3f4a5b', '3a182d8d-d6d8-44bd-b021-029915476b8c', 'pro', 20,
  (date_trunc('month', current_date) - interval '1 month')::date, date_trunc('month', current_date)::date,
  'Bonificación de lanzamiento';

with m as (select date_trunc('month', current_date)::date as m)
insert into billing.invoices (id, organization_id, number, subscription_change_id, period_start, period_end, status, currency, subtotal, issued_at, due_on, bill_to_name, bill_to_tax_id, bill_to_country)
select v.id, '3a182d8d-d6d8-44bd-b021-029915476b8c', v.number, v.change_id,
  (m - v.start_months * interval '1 month')::date, (m - v.end_months * interval '1 month')::date,
  v.status, 'USD', v.subtotal, m - v.start_months * interval '1 month' + v.issued_after,
  -- Two weeks to pay it, by yesterday at the latest: the third's are over
  -- whatever the day of the month.
  least((m - v.start_months * interval '1 month' + v.issued_after)::date + 14, current_date - 1),
  v.bill_to_name, v.bill_to_tax_id, 'AR'
from m, (values
  ('f7a8b9c0-d1e2-4f3a-8b4c-5d6e7f8091a2'::uuid, 1, 'd5e6f7a8-b9c0-4d1e-8f2a-3b4c5d6e7f80'::uuid, 2, 1, 'paid', 9.00, interval '10 hours 30 minutes', 'Mountain Peaks', null),
  ('a8b9c0d1-e2f3-4a4b-9c5d-6e7f8091a2b3'::uuid, 2, null, 2, 1, 'paid', 10.32, interval '1 month 15 minutes', 'Mountain Peaks S.A.', '30-71234567-8'),
  ('b9c0d1e2-f3a4-4b5c-8d6e-7f8091a2b3c4'::uuid, 3, null, 1, 0, 'issued', 10.45, interval '1 month 15 minutes', 'Mountain Peaks S.A.', '30-71234567-8')
) as v (id, number, change_id, start_months, end_months, status, subtotal, issued_after, bill_to_name, bill_to_tax_id);

with m as (select date_trunc('month', current_date)::date as m)
insert into billing.invoices_items (invoice_id, type, plan_id, product_id, quantity, unit_price, amount, period_start, period_end)
select v.invoice_id, v.type, v.plan_id, v.product_id, v.quantity, v.unit_price, v.amount,
  (m - v.start_months * interval '1 month')::date, (m - v.end_months * interval '1 month')::date
from m, (values
  ('f7a8b9c0-d1e2-4f3a-8b4c-5d6e7f8091a2'::uuid, 'plan', 'pro', null, 1, 9, 9.00, 2, 1),
  ('a8b9c0d1-e2f3-4a4b-9c5d-6e7f8091a2b3'::uuid, 'plan', 'pro', null, 1, 9, 9.00, 1, 0),
  ('a8b9c0d1-e2f3-4a4b-9c5d-6e7f8091a2b3'::uuid, 'overage', 'pro', 'messages', 31200, 0.0001, 3.12, 2, 1),
  ('b9c0d1e2-f3a4-4b5c-8d6e-7f8091a2b3c4'::uuid, 'plan', 'pro', null, 1, 9, 9.00, 0, -1),
  ('b9c0d1e2-f3a4-4b5c-8d6e-7f8091a2b3c4'::uuid, 'overage', 'pro', 'messages', 14000, 0.0001, 1.40, 1, 0),
  ('b9c0d1e2-f3a4-4b5c-8d6e-7f8091a2b3c4'::uuid, 'overage', 'pro', 'storage', 0.5, 0.10, 0.05, 1, 0)
) as v (invoice_id, type, plan_id, product_id, quantity, unit_price, amount, start_months, end_months);

with m as (select date_trunc('month', current_date)::date as m)
insert into billing.invoices_items (invoice_id, type, plan_id, discount_id, description, quantity, unit_price, amount, period_start, period_end)
select 'a8b9c0d1-e2f3-4a4b-9c5d-6e7f8091a2b3', 'discount', 'pro', 'e1f2a3b4-c5d6-4e7f-8a9b-0c1d2e3f4a5b',
  'Bonificación de lanzamiento', 0.2, -9, -1.80,
  (m - interval '1 month')::date, m
from m;

-- The second invoice was paid in two transfers.
with m as (select date_trunc('month', current_date)::date as m)
insert into billing.payments (invoice_id, organization_id, amount, method, status, external_id, created_at)
select v.invoice_id, '3a182d8d-d6d8-44bd-b021-029915476b8c', v.amount, 'bank_transfer', 'succeeded', v.external_id, m + v.paid_at
from m, (values
  ('f7a8b9c0-d1e2-4f3a-8b4c-5d6e7f8091a2'::uuid, 9.00, 'TRX-1042', interval '-2 months 2 days'),
  ('a8b9c0d1-e2f3-4a4b-9c5d-6e7f8091a2b3'::uuid, 6.00, 'TRX-1107', interval '-1 month 3 days'),
  ('a8b9c0d1-e2f3-4a4b-9c5d-6e7f8091a2b3'::uuid, 4.32, 'TRX-1131', interval '-1 month 10 days')
) as v (invoice_id, amount, external_id, paid_at);

-- The third one's charge was refused, and nobody paid it: Mountain Peaks moves
-- to free, and the invoice is replaced by one for the days it had pro. A
-- card over its chats says so, and Goat, its owner, can pay it or go back.
insert into billing.payments (invoice_id, organization_id, amount, method, status, created_at) values
  ('b9c0d1e2-f3a4-4b5c-8d6e-7f8091a2b3c4', '3a182d8d-d6d8-44bd-b021-029915476b8c', 10.45, 'card', 'failed',
   date_trunc('month', current_date) + interval '12 hours');

select billing.apply_due_dates();

-- Ledger entries (AI consumption detail for Mountain Peaks)
insert into billing.ledger (organization_id, product_id, type, quantity, agent_id, provider, model, metadata, billable, created_at) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'ai_credits', 'consumption', -0.012, 'b2c3d4e5-f6a7-8b9c-0d1e-2f3a4b5c6d7e', 'groq', 'openai/gpt-oss-20b', '{"input_tokens": 850, "output_tokens": 120}', true, '2026-02-05 10:30:00+00'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'ai_credits', 'consumption', -0.018, 'b2c3d4e5-f6a7-8b9c-0d1e-2f3a4b5c6d7e', 'groq', 'openai/gpt-oss-20b', '{"input_tokens": 1200, "output_tokens": 280}', true, '2026-02-05 14:15:00+00'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'ai_credits', 'consumption', -0.045, 'b2c3d4e5-f6a7-8b9c-0d1e-2f3a4b5c6d7e', 'google', 'gemini-2.5-flash', '{"input_tokens": 3200, "output_tokens": 950}', true, '2026-02-14 09:00:00+00'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'ai_credits', 'consumption', -0.035, 'a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d', 'groq', 'openai/gpt-oss-120b', '{"input_tokens": 2100, "output_tokens": 400}', true, '2026-02-14 16:45:00+00'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'ai_credits', 'consumption', -0.025, 'b2c3d4e5-f6a7-8b9c-0d1e-2f3a4b5c6d7e', 'google', 'gemini-2.5-flash', '{"input_tokens": 1800, "output_tokens": 620}', true, '2026-02-20 11:20:00+00'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'ai_credits', 'consumption', -0.025, 'b2c3d4e5-f6a7-8b9c-0d1e-2f3a4b5c6d7e', 'groq', 'openai/gpt-oss-20b', '{"input_tokens": 1500, "output_tokens": 350}', true, '2026-02-20 15:00:00+00'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'ai_credits', 'consumption', -0.08, 'b2c3d4e5-f6a7-8b9c-0d1e-2f3a4b5c6d7e', 'google', 'gemini-2.5-flash', '{"input_tokens": 5000, "output_tokens": 1800}', true, '2026-01-10 08:30:00+00'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'ai_credits', 'consumption', -0.14, 'a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d', 'groq', 'openai/gpt-oss-120b', '{"input_tokens": 8500, "output_tokens": 2200}', true, '2026-01-22 13:00:00+00'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'ai_credits', 'consumption', -0.09, 'b2c3d4e5-f6a7-8b9c-0d1e-2f3a4b5c6d7e', 'groq', 'openai/gpt-oss-20b', '{"input_tokens": 6000, "output_tokens": 1500}', true, '2025-12-15 10:00:00+00');

-- Webhooks (for Mountain Peaks)
insert into public.webhooks (organization_id, table_name, operations, url, token) values
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'messages',
   ARRAY['insert', 'update']::webhook_operation[],
   'http://127.0.0.1:54321/rest/v1/messages', 'sb_secret_N7UND0UgjKTVK-Uodkm0Hg_xSvEMPvz'),
  ('3a182d8d-d6d8-44bd-b021-029915476b8c', 'conversations',
   ARRAY['insert']::webhook_operation[],
   'http://127.0.0.1:54321/rest/v1/conversations', 'sb_secret_N7UND0UgjKTVK-Uodkm0Hg_xSvEMPvz')
;

