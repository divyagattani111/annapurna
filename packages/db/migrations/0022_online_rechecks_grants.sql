-- Migration 0022: Grant runtime permissions on online_rechecks to ledger_app if role exists
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ledger_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE online_rechecks TO ledger_app;
  END IF;
END $$;
