-- มิเตอร์หมุน is per meter: electricity and water never wrap at the same time.
-- Replaces the single `rollover` flag from 20261225000100 (left in place, now unused).
SET lock_timeout = '5s';

ALTER TABLE public.meter_readings
  ADD COLUMN IF NOT EXISTS rollover_electricity boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS rollover_water boolean NOT NULL DEFAULT false;

-- Mark each meter that really wrapped (a lower, non-blank reading whose stored usage is positive).
UPDATE public.meter_readings
   SET rollover_electricity = (current_electricity > 0 AND current_electricity < previous_electricity AND electricity_usage > 0),
       rollover_water       = (current_water > 0 AND current_water < previous_water AND water_usage > 0)
 WHERE rollover = true;
