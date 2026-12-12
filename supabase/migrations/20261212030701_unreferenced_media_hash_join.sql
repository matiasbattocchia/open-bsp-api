-- Hand-written: db diff does not see a setting on a function (04-11_reaper.sql).
-- Without nested loops unreferenced_media reads messages_media once, by a
-- hash join, rather than looking up every file in it: the random reads passed
-- the API's statement timeout when their pages were not cached.
alter function public.unreferenced_media(integer) set enable_nestloop to off;
