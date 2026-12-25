-- มิเตอร์หมุน (meter wrapped past its maximum) is now stored, ticked only by a person.
-- Before, the Meters page guessed it on every load from "current is lower than previous",
-- so a blank box saved as 0 ticked itself. Additive: nothing reads this column until the
-- code that writes it is deployed.
SET lock_timeout = '5s';

ALTER TABLE public.meter_readings
  ADD COLUMN IF NOT EXISTS rollover boolean NOT NULL DEFAULT false;

-- Rows that really did wrap (a lower, non-blank reading whose stored usage is positive).
UPDATE public.meter_readings
   SET rollover = true
 WHERE rollover = false
   AND ((current_electricity > 0 AND current_electricity < previous_electricity AND electricity_usage > 0)
     OR (current_water > 0 AND current_water < previous_water AND water_usage > 0));
