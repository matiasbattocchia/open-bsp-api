-- Hand-written: db diff (migra) does not compare a function's SET options.
-- unreferenced_media reads the media bucket, messages_media and the contacts'
-- pictures in full, seconds when the pages come from disk, past the 8 s every
-- REST call gets; PostgREST applies a function's statement_timeout to its call.
alter function public.unreferenced_media(integer) set statement_timeout to '60s';
