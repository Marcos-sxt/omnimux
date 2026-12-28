-- Programmable Omnibus Infrastructure — Initial Schema (PostgreSQL 18)

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Vaults & Assets
CREATE TABLE vaults (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  network TEXT NOT NULL,
  name TEXT NOT NULL,
  contract_id TEXT NOT NULL UNIQUE,
  admin_address TEXT NOT NULL,
  operator_address TEXT NOT NULL,
  guardian_address TEXT NOT NULL,
  next_muxed_id NUMERIC(20,0) NOT NULL DEFAULT 1001 CHECK (next_muxed_id >= 0),
  is_paused BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vault_id UUID NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  sac_contract_id TEXT NOT NULL,
  decimals INT NOT NULL DEFAULT 7,
  max_payout_per_tx NUMERIC(38,0) NOT NULL CHECK (max_payout_per_tx > 0),
  max_payout_per_window NUMERIC(38,0) NOT NULL CHECK (max_payout_per_window >= max_payout_per_tx),
  window_seconds BIGINT NOT NULL CHECK (window_seconds > 0),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (vault_id, sac_contract_id),
  UNIQUE (vault_id, code)
);

-- 2. Beneficiaries & Virtual Accounts (CAP-84 W-addresses)
CREATE TABLE beneficiaries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vault_id UUID NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  external_ref TEXT NOT NULL,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (vault_id, external_ref)
);

CREATE TABLE virtual_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vault_id UUID NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  beneficiary_id UUID NOT NULL REFERENCES beneficiaries(id) ON DELETE CASCADE,
  muxed_id NUMERIC(20,0) NOT NULL CHECK (muxed_id >= 0),
  w_address TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  disabled_at TIMESTAMPTZ,
  UNIQUE (vault_id, muxed_id)
);

CREATE INDEX idx_virtual_accounts_beneficiary ON virtual_accounts (beneficiary_id);

-- 3. Double-Entry Append-Only Ledger
CREATE TABLE ledger_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vault_id UUID NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  asset_id UUID NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  account_type TEXT NOT NULL CHECK (
    account_type IN (
      'VAULT_ASSET',
      'BENEFICIARY_AVAILABLE',
      'BENEFICIARY_RESERVED',
      'UNASSIGNED_LIABILITY'
    )
  ),
  beneficiary_id UUID REFERENCES beneficiaries(id) ON DELETE CASCADE,
  balance NUMERIC(38,0) NOT NULL DEFAULT 0 CHECK (balance >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_ledger_account_scoped
  ON ledger_accounts (
    vault_id,
    asset_id,
    account_type,
    COALESCE(beneficiary_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );

CREATE TABLE journal_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vault_id UUID NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  asset_id UUID NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  entry_type TEXT NOT NULL CHECK (
    entry_type IN (
      'DEPOSIT',
      'UNASSIGNED_DEPOSIT',
      'UNASSIGNED_ASSIGNED',
      'WITHDRAWAL_RESERVE',
      'WITHDRAWAL_CONFIRM',
      'WITHDRAWAL_RELEASE',
      'ADJUSTMENT'
    )
  ),
  idempotency_key TEXT NOT NULL UNIQUE,
  reference_type TEXT NOT NULL,
  reference_id TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE journal_lines (
  id BIGSERIAL PRIMARY KEY,
  entry_id UUID NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES ledger_accounts(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
  amount NUMERIC(38,0) NOT NULL CHECK (amount > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_journal_lines_account_id ON journal_lines (account_id, id DESC);
CREATE INDEX idx_journal_lines_entry_id ON journal_lines (entry_id);

-- 4. On-Chain Event Ingestion & Unassigned Deposits
CREATE TABLE chain_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  network TEXT NOT NULL,
  vault_id UUID NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  asset_id UUID NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  rpc_event_id TEXT NOT NULL UNIQUE,
  ledger_sequence BIGINT NOT NULL,
  tx_hash TEXT NOT NULL,
  event_type TEXT NOT NULL,
  from_address TEXT,
  to_address TEXT NOT NULL,
  to_muxed_id NUMERIC(20,0),
  amount NUMERIC(38,0) NOT NULL CHECK (amount > 0),
  classification TEXT NOT NULL CHECK (
    classification IN ('CREDITED', 'UNASSIGNED', 'OUTFLOW', 'IGNORED')
  ),
  raw_event JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_chain_events_vault_ledger ON chain_events (vault_id, ledger_sequence);

CREATE TABLE unassigned_deposits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vault_id UUID NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  asset_id UUID NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  chain_event_id UUID NOT NULL UNIQUE REFERENCES chain_events(id) ON DELETE CASCADE,
  received_muxed_id NUMERIC(20,0),
  reason TEXT NOT NULL CHECK (
    reason IN (
      'MISSING_MUXED_ID',
      'UNKNOWN_MUXED_ID',
      'DISABLED_VIRTUAL_ACCOUNT',
      'NON_UINT64_MUXED_ID'
    )
  ),
  amount NUMERIC(38,0) NOT NULL CHECK (amount > 0),
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ASSIGNED', 'REFUNDED')),
  resolved_beneficiary_id UUID REFERENCES beneficiaries(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);

CREATE TABLE ingestion_checkpoints (
  vault_id UUID PRIMARY KEY REFERENCES vaults(id) ON DELETE CASCADE,
  last_processed_ledger BIGINT NOT NULL,
  last_cursor TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 5. Withdrawals State Machine
CREATE TABLE withdrawal_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vault_id UUID NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  asset_id UUID NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  beneficiary_id UUID NOT NULL REFERENCES beneficiaries(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL UNIQUE,
  request_id_hex TEXT NOT NULL UNIQUE,
  destination_address TEXT NOT NULL,
  amount NUMERIC(38,0) NOT NULL CHECK (amount > 0),
  valid_until_ledger BIGINT,
  status TEXT NOT NULL CHECK (
    status IN (
      'RESERVED',
      'SUBMITTED',
      'CONFIRMED',
      'FAILED_RELEASED',
      'UNCERTAIN_RECONCILING'
    )
  ),
  tx_hash TEXT,
  failure_code TEXT,
  failure_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_withdrawals_status ON withdrawal_requests (status, updated_at);

-- 6. Reconciliation & Circuit Breaker Alerts
CREATE TABLE reconciliation_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vault_id UUID NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  asset_id UUID NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  checked_at_ledger BIGINT NOT NULL,
  on_chain_balance NUMERIC(38,0) NOT NULL,
  ledger_asset_balance NUMERIC(38,0) NOT NULL,
  ledger_liabilities_total NUMERIC(38,0) NOT NULL,
  divergence NUMERIC(38,0) NOT NULL,
  accounting_balanced BOOLEAN NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('OK', 'DIVERGENCE_DETECTED')),
  action_taken TEXT NOT NULL DEFAULT 'NONE' CHECK (
    action_taken IN ('NONE', 'ALERT_OPENED', 'VAULT_PAUSED')
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE reconciliation_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reconciliation_run_id UUID NOT NULL REFERENCES reconciliation_runs(id) ON DELETE CASCADE,
  vault_id UUID NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  asset_id UUID NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  severity TEXT NOT NULL CHECK (severity IN ('CRITICAL', 'WARNING')),
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ACKNOWLEDGED', 'RESOLVED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);

