BEGIN;

CREATE TABLE IF NOT EXISTS public.ride_share_codes (
  code_hash VARCHAR(64) PRIMARY KEY,
  ride_id UUID NOT NULL REFERENCES public.rides(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT ride_share_codes_hash_format
    CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT ride_share_codes_expiration
    CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS idx_ride_share_codes_ride_id
  ON public.ride_share_codes (ride_id);

CREATE INDEX IF NOT EXISTS idx_ride_share_codes_expires_at
  ON public.ride_share_codes (expires_at);

COMMENT ON TABLE public.ride_share_codes IS
  'Códigos opacos de seguimiento. Solo persiste SHA-256; el código original se entrega una vez y no contiene IDs del viaje.';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rundi_app') THEN
    GRANT SELECT, INSERT, DELETE ON public.ride_share_codes TO rundi_app;
  END IF;
END $$;

COMMIT;
