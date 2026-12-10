-- The helpers row-level security and other SQL call: who the caller is, what
-- they may see, how an API key is hashed. PostgREST serves public, storage and
-- billing (config.toml [api] schemas), not private, so none of them is an
-- /rest/v1/rpc endpoint. Policies run as the caller, so the API roles use the
-- schema: API keys come in as anon.
create schema if not exists private;

grant usage on schema private to anon, authenticated, service_role;
