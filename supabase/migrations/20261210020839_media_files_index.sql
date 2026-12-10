-- Hand-written note: building it reads every message and blocks writes to
-- messages until it is done; deploy in a quiet hour.
CREATE INDEX messages_media_files_idx ON public.messages USING gin (public.media_files(content));
