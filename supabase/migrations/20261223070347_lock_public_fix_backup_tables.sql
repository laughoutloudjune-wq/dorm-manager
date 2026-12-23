-- Five backup tables of bills and payments were readable and deletable with the
-- app's public key. Enable row security and remove the public grants; the data
-- stays, readable only with the service role.
SET lock_timeout = '5s';
ALTER TABLE IF EXISTS public.fix_backup_20261014_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.fix_backup_20261014_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.fix_backup_20261014_payment_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.fix_backup_20261020_216_1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.fix_backup_20261021_late_fee_restore ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['fix_backup_20261014_allocations', 'fix_backup_20261014_invoices',
      'fix_backup_20261014_payment_batches', 'fix_backup_20261020_216_1', 'fix_backup_20261021_late_fee_restore'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated', t);
    END IF;
  END LOOP;
END $$;
