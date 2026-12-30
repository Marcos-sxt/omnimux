-- 004_sweep_window_cap.sql
-- Track per-asset on-chain cold wallet sweep velocity cap alongside payout policies.

ALTER TABLE assets
  ADD COLUMN IF NOT EXISTS max_sweep_per_window NUMERIC(38,0) NOT NULL DEFAULT 0;
