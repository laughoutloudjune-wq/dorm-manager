-- Meter photos: every new or changed meter reading (LIFF, admin Meters page)
-- and every move-out meter reading must be backed by a photo of the meter.
--
-- Photos live in the private `meter_photos` storage bucket and are deleted
-- 60 days after upload by /api/cron/purge-meter-photos. The table is kept apart
-- from `meter_readings` on purpose: that table has exactly two writers (see
-- CLAUDE.md), and a photo is evidence about a reading, not part of it.
--
-- Not applied to production. Run after review, with SET lock_timeout.

CREATE TABLE IF NOT EXISTS public.meter_photos (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id       UUID NOT NULL REFERENCES public.rooms(id) ON DELETE CASCADE,
  -- Only set for source = 'move_out': move-out never writes meter_readings, so
  -- the settlement is matched to its photos by tenant instead of by month.
  tenant_id     UUID REFERENCES public.tenants(id) ON DELETE CASCADE,
  -- First day of the reading month (move-out: first day of the move-out month).
  reading_month DATE NOT NULL,
  utility       TEXT NOT NULL CHECK (utility IN ('electricity', 'water')),
  source        TEXT NOT NULL CHECK (source IN ('admin', 'liff', 'move_out')),
  storage_path  TEXT NOT NULL,
  uploaded_by   TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL DEFAULT (now() + INTERVAL '30 days'),
  CONSTRAINT meter_photos_move_out_has_tenant
    CHECK (source <> 'move_out' OR tenant_id IS NOT NULL)
);

-- One photo per room/month/utility for monthly readings (admin and LIFF share it).
CREATE UNIQUE INDEX IF NOT EXISTS meter_photos_monthly_uidx
  ON public.meter_photos (room_id, reading_month, utility)
  WHERE source <> 'move_out';

-- One photo per tenant/utility for the move-out reading.
CREATE UNIQUE INDEX IF NOT EXISTS meter_photos_move_out_uidx
  ON public.meter_photos (tenant_id, utility)
  WHERE source = 'move_out';

CREATE INDEX IF NOT EXISTS meter_photos_expires_idx ON public.meter_photos (expires_at);

-- Service role only (every server route uses it); no policies = no anon/auth access.
ALTER TABLE public.meter_photos ENABLE ROW LEVEL SECURITY;

-- Private bucket. Photos are shown through short-lived signed URLs.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('meter_photos', 'meter_photos', false, 4194304, ARRAY['image/jpeg', 'image/png', 'image/webp'])
ON CONFLICT (id) DO NOTHING;
