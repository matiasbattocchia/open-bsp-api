create extension pg_cron with schema pg_catalog;

create extension moddatetime with schema public;

-- Equality in gist indexes, for exclusion constraints that pair it with a
-- range (billing.discounts).
create extension btree_gist with schema extensions;

/* These extensions are present in new Supabase projects.
create extension pg_net with schema extensions;
create extension pg_graphql with schema graphql;
create extension pg_stat_statements with schema extensions;
create extension pgcrypto with schema extensions;
create extension supabase_vault with schema vault;
create extension uuid-ossp with schema extensions; 
*/
