import type pg from 'pg';
import { Database } from './db.js';
import { parsePositiveI128 } from './money.js';
import type {
  JournalDirection,
  JournalEntryType,
  LedgerAccountType,
} from './types.js';

export interface LedgerPostingLine {
  accountType: LedgerAccountType;
  beneficiaryId?: string | null;
  direction: JournalDirection;
  amount: bigint;
}

export interface PostEntryInput {
  vaultId: string;
  assetId: string;
  entryType: JournalEntryType;
  idempotencyKey: string;
  referenceType: string;
  referenceId: string;
  metadata?: Record<string, unknown>;
  lines: LedgerPostingLine[];
}

export interface PostEntryResult {
  entryId: string;
  created: boolean;
}

export class InsufficientBalanceError extends Error {
  constructor(
    public readonly accountId: string,
    public readonly available: bigint,
    public readonly requested: bigint,
  ) {
    super(
      `Insufficient balance on account ${accountId}: available=${available.toString()}, requested=${requested.toString()}`,
    );
    this.name = 'InsufficientBalanceError';
  }
}

function balanceDeltaFor(
  accountType: LedgerAccountType,
  direction: JournalDirection,
  amount: bigint,
): bigint {
  // Normal balance:
  // VAULT_ASSET (Asset): DEBIT increases (+), CREDIT decreases (-)
  // Liabilities (BENEFICIARY_AVAILABLE, BENEFICIARY_RESERVED, UNASSIGNED_LIABILITY): CREDIT increases (+), DEBIT decreases (-)
  if (accountType === 'VAULT_ASSET') {
    return direction === 'DEBIT' ? amount : -amount;
  }
  return direction === 'CREDIT' ? amount : -amount;
}

export class LedgerService {
  constructor(private readonly db: Database) {}

  async ensureAccountInTx(
    client: pg.PoolClient,
    vaultId: string,
    assetId: string,
    accountType: LedgerAccountType,
    beneficiaryId: string | null = null,
  ): Promise<string> {
    await client.query(
      `INSERT INTO ledger_accounts (vault_id, asset_id, account_type, beneficiary_id, balance)
       VALUES ($1, $2, $3, $4, 0)
       ON CONFLICT (vault_id, asset_id, account_type, COALESCE(beneficiary_id, '00000000-0000-0000-0000-000000000000'::uuid))
       DO NOTHING`,
      [vaultId, assetId, accountType, beneficiaryId],
    );

    const res = await client.query<{ id: string }>(
      `SELECT id FROM ledger_accounts
       WHERE vault_id = $1
         AND asset_id = $2
         AND account_type = $3
         AND COALESCE(beneficiary_id, '00000000-0000-0000-0000-000000000000'::uuid) =
             COALESCE($4::uuid, '00000000-0000-0000-0000-000000000000'::uuid)`,
      [vaultId, assetId, accountType, beneficiaryId],
    );
    if (!res.rows[0]) {
      throw new Error(`Failed to ensure ledger account ${accountType}`);
    }
    return res.rows[0].id;
  }

  async postEntry(input: PostEntryInput): Promise<PostEntryResult> {
    return this.db.withTransaction((client) => this.postEntryInTx(client, input));
  }

  async postEntryInTx(
    client: pg.PoolClient,
    input: PostEntryInput,
  ): Promise<PostEntryResult> {
    if (input.lines.length < 2) {
      throw new Error('Double-entry journal requires at least 2 lines');
    }

    let totalDebits = 0n;
    let totalCredits = 0n;
    for (const line of input.lines) {
      const amt = parsePositiveI128(line.amount);
      if (line.direction === 'DEBIT') totalDebits += amt;
      else totalCredits += amt;
    }
    if (totalDebits !== totalCredits) {
      throw new Error(
        `Unbalanced journal entry: debits=${totalDebits.toString()} != credits=${totalCredits.toString()}`,
      );
    }

    // Check idempotency first
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM journal_entries WHERE idempotency_key = $1`,
      [input.idempotencyKey],
    );
    if (existing.rows[0]) {
      return { entryId: existing.rows[0].id, created: false };
    }

    // Resolve all involved ledger_account IDs
    const resolvedLines: Array<{
      accountId: string;
      accountType: LedgerAccountType;
      direction: JournalDirection;
      amount: bigint;
    }> = [];
    for (const line of input.lines) {
      const accountId = await this.ensureAccountInTx(
        client,
        input.vaultId,
        input.assetId,
        line.accountType,
        line.beneficiaryId ?? null,
      );
      resolvedLines.push({
        accountId,
        accountType: line.accountType,
        direction: line.direction,
        amount: line.amount,
      });
    }

    // Lock all involved ledger accounts in deterministic ID order to prevent deadlocks
    const uniqueAccountIds = [...new Set(resolvedLines.map((l) => l.accountId))].sort();
    const lockedRes = await client.query<{
      id: string;
      account_type: LedgerAccountType;
      balance: string;
    }>(
      `SELECT id, account_type, balance
       FROM ledger_accounts
       WHERE id = ANY($1::uuid[])
       ORDER BY id ASC
       FOR UPDATE`,
      [uniqueAccountIds],
    );

    const balanceMap = new Map<string, bigint>();
    for (const row of lockedRes.rows) {
      balanceMap.set(row.id, BigInt(row.balance));
    }

    // Insert journal entry with ON CONFLICT guard for concurrent duplicate idempotency_key
    const entryInsert = await client.query<{ id: string }>(
      `INSERT INTO journal_entries (
         vault_id, asset_id, entry_type, idempotency_key, reference_type, reference_id, metadata
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [
        input.vaultId,
        input.assetId,
        input.entryType,
        input.idempotencyKey,
        input.referenceType,
        input.referenceId,
        JSON.stringify(input.metadata ?? {}, (_k, v) =>
          typeof v === 'bigint' ? v.toString() : v,
        ),
      ],
    );

    if (!entryInsert.rows[0]) {
      const replay = await client.query<{ id: string }>(
        `SELECT id FROM journal_entries WHERE idempotency_key = $1`,
        [input.idempotencyKey],
      );
      return { entryId: replay.rows[0].id, created: false };
    }

    const entryId = entryInsert.rows[0].id;

    // Compute deltas per account and verify non-negative invariant
    const deltaMap = new Map<string, bigint>();
    for (const line of resolvedLines) {
      const delta = balanceDeltaFor(line.accountType, line.direction, line.amount);
      deltaMap.set(line.accountId, (deltaMap.get(line.accountId) ?? 0n) + delta);
    }

    for (const [accountId, delta] of deltaMap.entries()) {
      const current = balanceMap.get(accountId) ?? 0n;
      const next = current + delta;
      if (next < 0n) {
        throw new InsufficientBalanceError(accountId, current, -delta);
      }
    }

    // Persist lines and update materialized balances atomically
    for (const line of resolvedLines) {
      await client.query(
        `INSERT INTO journal_lines (entry_id, account_id, direction, amount)
         VALUES ($1, $2, $3, $4)`,
        [entryId, line.accountId, line.direction, line.amount.toString()],
      );
    }

    for (const [accountId, delta] of deltaMap.entries()) {
      const next = (balanceMap.get(accountId) ?? 0n) + delta;
      await client.query(
        `UPDATE ledger_accounts SET balance = $1 WHERE id = $2`,
        [next.toString(), accountId],
      );
    }

    return { entryId, created: true };
  }

  async getVaultAccountingSummary(
    vaultId: string,
    assetId: string,
    client?: pg.PoolClient,
  ): Promise<{
    vaultAssetBalance: bigint;
    totalAvailable: bigint;
    totalReserved: bigint;
    totalUnassigned: bigint;
    totalLiabilities: bigint;
    balanced: boolean;
  }> {
    const runner = client ?? this.db.pool;
    const res = await runner.query<{ account_type: LedgerAccountType; total: string }>(
      `SELECT account_type, COALESCE(SUM(balance), 0)::text AS total
       FROM ledger_accounts
       WHERE vault_id = $1 AND asset_id = $2
       GROUP BY account_type`,
      [vaultId, assetId],
    );

    let vaultAssetBalance = 0n;
    let totalAvailable = 0n;
    let totalReserved = 0n;
    let totalUnassigned = 0n;

    for (const row of res.rows) {
      const val = BigInt(row.total);
      if (row.account_type === 'VAULT_ASSET') vaultAssetBalance = val;
      if (row.account_type === 'BENEFICIARY_AVAILABLE') totalAvailable = val;
      if (row.account_type === 'BENEFICIARY_RESERVED') totalReserved = val;
      if (row.account_type === 'UNASSIGNED_LIABILITY') totalUnassigned = val;
    }

    const totalLiabilities = totalAvailable + totalReserved + totalUnassigned;
    return {
      vaultAssetBalance,
      totalAvailable,
      totalReserved,
      totalUnassigned,
      totalLiabilities,
      balanced: vaultAssetBalance === totalLiabilities,
    };
  }

  async getBeneficiaryLedger(beneficiaryId: string) {
    const res = await this.db.query<{
      line_id: string;
      entry_id: string;
      entry_type: string;
      account_type: string;
      direction: string;
      amount: string;
      asset_code: string;
      reference_type: string;
      reference_id: string;
      created_at: Date;
    }>(
      `SELECT
         jl.id::text AS line_id,
         je.id AS entry_id,
         je.entry_type,
         la.account_type,
         jl.direction,
         jl.amount::text AS amount,
         a.code AS asset_code,
         je.reference_type,
         je.reference_id,
         je.created_at
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN ledger_accounts la ON la.id = jl.account_id
       JOIN assets a ON a.id = je.asset_id
       WHERE la.beneficiary_id = $1
       ORDER BY jl.id DESC`,
      [beneficiaryId],
    );
    return res.rows;
  }

  async assignUnassignedDeposit(
    unassignedDepositId: string,
    beneficiaryId: string,
  ): Promise<{ entryId: string; amount: string; beneficiaryId: string }> {
    return this.db.withTransaction(async (client) => {
      const depRes = await client.query<{
        id: string;
        vault_id: string;
        asset_id: string;
        amount: string;
        status: string;
      }>(
        `SELECT id, vault_id, asset_id, amount::text, status
         FROM unassigned_deposits
         WHERE id = $1
         FOR UPDATE`,
        [unassignedDepositId],
      );
      const dep = depRes.rows[0];
      if (!dep) {
        throw new Error(`Unassigned deposit not found: ${unassignedDepositId}`);
      }
      if (dep.status !== 'OPEN') {
        throw new Error(`Unassigned deposit ${unassignedDepositId} is already ${dep.status}`);
      }

      const benRes = await client.query<{ id: string }>(
        `SELECT id FROM beneficiaries WHERE id = $1 AND vault_id = $2`,
        [beneficiaryId, dep.vault_id],
      );
      if (!benRes.rows[0]) {
        throw new Error(`Beneficiary ${beneficiaryId} not found in vault ${dep.vault_id}`);
      }

      const amount = BigInt(dep.amount);
      const posted = await this.postEntryInTx(client, {
        vaultId: dep.vault_id,
        assetId: dep.asset_id,
        entryType: 'UNASSIGNED_ASSIGNED',
        idempotencyKey: `unassigned_assign:${dep.id}`,
        referenceType: 'UNASSIGNED_DEPOSIT',
        referenceId: dep.id,
        metadata: { beneficiaryId },
        lines: [
          {
            accountType: 'UNASSIGNED_LIABILITY',
            direction: 'DEBIT',
            amount,
          },
          {
            accountType: 'BENEFICIARY_AVAILABLE',
            beneficiaryId,
            direction: 'CREDIT',
            amount,
          },
        ],
      });

      await client.query(
        `UPDATE unassigned_deposits
         SET status = 'ASSIGNED', resolved_beneficiary_id = $1, resolved_at = now()
         WHERE id = $2`,
        [beneficiaryId, dep.id],
      );

      return {
        entryId: posted.entryId,
        amount: dep.amount,
        beneficiaryId,
      };
    });
  }
}
