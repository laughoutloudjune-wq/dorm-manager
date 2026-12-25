-- Meter photos are kept 60 days instead of 30, so a tenant can still see the proof
-- when they question a bill that was issued around the 25th and fell due the next month.
-- Idempotent: safe to run again after the code deploy to cover photos uploaded in between.
SET lock_timeout = '5s';

ALTER TABLE public.meter_photos
  ALTER COLUMN expires_at SET DEFAULT (now() + INTERVAL '60 days');

UPDATE public.meter_photos
   SET expires_at = created_at + INTERVAL '60 days'
 WHERE expires_at < created_at + INTERVAL '60 days';
