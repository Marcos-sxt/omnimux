-- Migration 003: Track internal cold-wallet replenishments separately from customer unassigned deposits

ALTER TABLE chain_events
  DROP CONSTRAINT IF EXISTS chain_events_classification_check;

ALTER TABLE chain_events
  ADD CONSTRAINT chain_events_classification_check CHECK (
    classification IN (
      'CREDITED',
      'UNASSIGNED',
      'OUTFLOW',
      'CLAWBACK',
      'BURN',
      'COLD_REPLENISHMENT',
      'IGNORED'
    )
  );
