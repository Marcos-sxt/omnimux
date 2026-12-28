-- Migration 002:
-- 1. Lock-free PostgreSQL sequence for scalable muxed_id allocation (replaces global vault row lock)
-- 2. Support regulated Stellar asset events (clawback, burn) in chain_events
-- 3. Store optional Tier-2 ML-DSA-44 policy & cold wallet metadata

CREATE SEQUENCE IF NOT EXISTS virtual_accounts_muxed_id_seq START WITH 1001 INCREMENT BY 1;

ALTER TABLE vaults
  ADD COLUMN IF NOT EXISTS cold_wallet_address TEXT,
  ADD COLUMN IF NOT EXISTS pq_treasury_pubkey_hex TEXT;

ALTER TABLE assets
  ADD COLUMN IF NOT EXISTS max_tier2_payout_per_tx NUMERIC(38,0);

UPDATE assets
  SET max_tier2_payout_per_tx = max_payout_per_tx * 5
  WHERE max_tier2_payout_per_tx IS NULL;

ALTER TABLE assets
  ALTER COLUMN max_tier2_payout_per_tx SET NOT NULL;

ALTER TABLE chain_events
  DROP CONSTRAINT IF EXISTS chain_events_classification_check;

ALTER TABLE chain_events
  ADD CONSTRAINT chain_events_classification_check CHECK (
    classification IN ('CREDITED', 'UNASSIGNED', 'OUTFLOW', 'CLAWBACK', 'BURN', 'IGNORED')
  );
