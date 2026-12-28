import { StrKey } from '@stellar/stellar-sdk';
import { Database } from './db.js';
import { LedgerService } from './ledger.service.js';
import {
  deriveRequestIdHex,
  formatJsonLog,
  parsePositiveI128,
} from './money.js';
import type { StellarRpcAdapter } from './stellar-rpc.js';
import type { WithdrawalStatus } from './types.js';

export interface CreateWithdrawalInput {
  vaultId: string;
  assetCode: string;
  beneficiaryId: string;
  destinationAddress: string;
  amount: string | bigint;
  idempotencyKey: string;
  operatorSecret: string;
  validTtlLedgers?: number;
}

export interface WithdrawalRecord {
  id: string;
  vaultId: string;
  assetId: string;
  beneficiaryId: string;
  idempotencyKey: string;
  requestIdHex: string;
  destinationAddress: string;
  amount: string;
  validUntilLedger: number | null;
  status: WithdrawalStatus;
  txHash: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  createdAt: Date;
  updatedAt: Date;
}

function mapWithdrawalRow(r: {
  id: string;
  vault_id: string;
  asset_id: string;
  beneficiary_id: string;
  idempotency_key: string;
  request_id_hex: string;
  destination_address: string;
  amount: string;
  valid_until_ledger: string | null;
  status: WithdrawalStatus;
  tx_hash: string | null;
  failure_code: string | null;
  failure_message: string | null;
  created_at: Date;
  updated_at: Date;
}): WithdrawalRecord {
  return {
    id: r.id,
    vaultId: r.vault_id,
    assetId: r.asset_id,
    beneficiaryId: r.beneficiary_id,
    idempotencyKey: r.idempotency_key,
    requestIdHex: r.request_id_hex,
    destinationAddress: r.destination_address,
    amount: r.amount,
    validUntilLedger: r.valid_until_ledger ? Number(r.valid_until_ledger) : null,
    status: r.status,
    txHash: r.tx_hash,
    failureCode: r.failure_code,
    failureMessage: r.failure_message,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export class WithdrawalService {
  constructor(
    private readonly db: Database,
    private readonly ledger: LedgerService,
    private readonly rpc: StellarRpcAdapter,
  ) {}

  async getById(withdrawalId: string): Promise<WithdrawalRecord | null> {
    const res = await this.db.query(
      `SELECT id, vault_id, asset_id, beneficiary_id, idempotency_key, request_id_hex,
              destination_address, amount::text, valid_until_ledger::text, status,
              tx_hash, failure_code, failure_message, created_at, updated_at
       FROM withdrawal_requests
       WHERE id = $1`,
      [withdrawalId],
    );
    return res.rows[0] ? mapWithdrawalRow(res.rows[0] as never) : null;
  }

  /**
   * Step 1: Reserve funds atomically (ACID). Separated from submission so callers & tests
   * can verify concurrent reservation safety directly.
   */
  async reserveWithdrawal(input: {
    vaultId: string;
    assetCode: string;
    beneficiaryId: string;
    destinationAddress: string;
    amount: string | bigint;
    idempotencyKey: string;
  }): Promise<{ withdrawal: WithdrawalRecord; created: boolean }> {
    if (!input.idempotencyKey.trim()) {
      throw new Error('Idempotency-Key is required');
    }
    if (
      !StrKey.isValidEd25519PublicKey(input.destinationAddress) &&
      !StrKey.isValidContract(input.destinationAddress)
    ) {
      throw new Error(
        `Invalid destinationAddress (must be G... or C...): ${input.destinationAddress}`,
      );
    }

    const amount = parsePositiveI128(input.amount);
    const requestIdHex = deriveRequestIdHex(input.vaultId, input.idempotencyKey);

    return this.db.withTransaction(async (client) => {
      const existing = await client.query(
        `SELECT id, vault_id, asset_id, beneficiary_id, idempotency_key, request_id_hex,
                destination_address, amount::text, valid_until_ledger::text, status,
                tx_hash, failure_code, failure_message, created_at, updated_at
         FROM withdrawal_requests
         WHERE idempotency_key = $1`,
        [input.idempotencyKey],
      );
      if (existing.rows[0]) {
        return {
          withdrawal: mapWithdrawalRow(existing.rows[0] as never),
          created: false,
        };
      }

      const assetRes = await client.query<{ id: string }>(
        `SELECT id FROM assets WHERE vault_id = $1 AND code = $2 AND enabled = TRUE`,
        [input.vaultId, input.assetCode],
      );
      const asset = assetRes.rows[0];
      if (!asset) {
        throw new Error(`Enabled asset ${input.assetCode} not found in vault ${input.vaultId}`);
      }

      const benRes = await client.query<{ id: string }>(
        `SELECT id FROM beneficiaries WHERE id = $1 AND vault_id = $2`,
        [input.beneficiaryId, input.vaultId],
      );
      if (!benRes.rows[0]) {
        throw new Error(`Beneficiary ${input.beneficiaryId} not found in vault ${input.vaultId}`);
      }

      const inserted = await client.query(
        `INSERT INTO withdrawal_requests (
           vault_id, asset_id, beneficiary_id, idempotency_key, request_id_hex,
           destination_address, amount, status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'RESERVED')
         RETURNING id, vault_id, asset_id, beneficiary_id, idempotency_key, request_id_hex,
                   destination_address, amount::text, valid_until_ledger::text, status,
                   tx_hash, failure_code, failure_message, created_at, updated_at`,
        [
          input.vaultId,
          asset.id,
          input.beneficiaryId,
          input.idempotencyKey,
          requestIdHex,
          input.destinationAddress,
          amount.toString(),
        ],
      );
      const row = mapWithdrawalRow(inserted.rows[0] as never);

      // Move balance from BENEFICIARY_AVAILABLE -> BENEFICIARY_RESERVED with row-level FOR UPDATE lock
      await this.ledger.postEntryInTx(client, {
        vaultId: input.vaultId,
        assetId: asset.id,
        entryType: 'WITHDRAWAL_RESERVE',
        idempotencyKey: `wd_reserve:${row.id}`,
        referenceType: 'WITHDRAWAL',
        referenceId: row.id,
        metadata: { destinationAddress: input.destinationAddress, requestIdHex },
        lines: [
          {
            accountType: 'BENEFICIARY_AVAILABLE',
            beneficiaryId: input.beneficiaryId,
            direction: 'DEBIT',
            amount,
          },
          {
            accountType: 'BENEFICIARY_RESERVED',
            beneficiaryId: input.beneficiaryId,
            direction: 'CREDIT',
            amount,
          },
        ],
      });

      return { withdrawal: row, created: true };
    });
  }

  async createAndExecuteWithdrawal(
    input: CreateWithdrawalInput,
  ): Promise<WithdrawalRecord> {
    const { withdrawal, created } = await this.reserveWithdrawal(input);
    if (!created && withdrawal.status !== 'RESERVED') {
      return withdrawal;
    }

    const metaRes = await this.db.query<{
      contract_id: string;
      sac_contract_id: string;
    }>(
      `SELECT v.contract_id, a.sac_contract_id
       FROM vaults v
       JOIN assets a ON a.vault_id = v.id
       WHERE v.id = $1 AND a.id = $2`,
      [withdrawal.vaultId, withdrawal.assetId],
    );
    const meta = metaRes.rows[0];
    if (!meta) {
      throw new Error('Vault/asset metadata missing for withdrawal');
    }

    const latestLedger = await this.rpc.getLatestLedger();
    const validUntilLedger = latestLedger + (input.validTtlLedgers ?? 60);

    await this.db.query(
      `UPDATE withdrawal_requests
       SET valid_until_ledger = $1, status = 'SUBMITTED', updated_at = now()
       WHERE id = $2`,
      [validUntilLedger, withdrawal.id],
    );

    const submitRes = await this.rpc.submitVaultPayout({
      vaultContractId: meta.contract_id,
      operatorSecret: input.operatorSecret,
      requestIdHex: withdrawal.requestIdHex,
      sacContractId: meta.sac_contract_id,
      destinationAddress: withdrawal.destinationAddress,
      amount: BigInt(withdrawal.amount),
      validUntilLedger,
    });

    if (submitRes.outcome === 'CONFIRMED') {
      return this.finalizeConfirmed(withdrawal.id, submitRes.txHash ?? null);
    }

    if (submitRes.outcome === 'FAILED_DEFINITIVE') {
      return this.finalizeFailedRelease(
        withdrawal.id,
        submitRes.txHash ?? null,
        submitRes.errorCode ?? 'PAYOUT_FAILED',
        submitRes.errorMessage ?? 'Payout failed',
      );
    }

    // UNCERTAIN outcome — DO NOT release funds yet! Mark for on-chain reconciliation.
    const uncertainRes = await this.db.query(
      `UPDATE withdrawal_requests
       SET status = 'UNCERTAIN_RECONCILING',
           tx_hash = COALESCE($1, tx_hash),
           failure_code = $2,
           failure_message = $3,
           updated_at = now()
       WHERE id = $4
       RETURNING id, vault_id, asset_id, beneficiary_id, idempotency_key, request_id_hex,
                 destination_address, amount::text, valid_until_ledger::text, status,
                 tx_hash, failure_code, failure_message, created_at, updated_at`,
      [
        submitRes.txHash ?? null,
        submitRes.errorCode ?? 'UNCERTAIN',
        submitRes.errorMessage ?? 'Uncertain submission result',
        withdrawal.id,
      ],
    );
    console.log(
      formatJsonLog('WARN', 'withdrawal_marked_uncertain', {
        withdrawalId: withdrawal.id,
        requestIdHex: withdrawal.requestIdHex,
        txHash: submitRes.txHash,
      }),
    );
    return mapWithdrawalRow(uncertainRes.rows[0] as never);
  }

  async finalizeConfirmed(
    withdrawalId: string,
    txHash: string | null,
  ): Promise<WithdrawalRecord> {
    return this.db.withTransaction(async (client) => {
      const res = await client.query(
        `SELECT id, vault_id, asset_id, beneficiary_id, idempotency_key, request_id_hex,
                destination_address, amount::text, valid_until_ledger::text, status,
                tx_hash, failure_code, failure_message, created_at, updated_at
         FROM withdrawal_requests
         WHERE id = $1
         FOR UPDATE`,
        [withdrawalId],
      );
      const row = mapWithdrawalRow(res.rows[0] as never);
      if (row.status === 'CONFIRMED' || row.status === 'FAILED_RELEASED') {
        return row;
      }

      const amount = BigInt(row.amount);
      await this.ledger.postEntryInTx(client, {
        vaultId: row.vaultId,
        assetId: row.assetId,
        entryType: 'WITHDRAWAL_CONFIRM',
        idempotencyKey: `wd_settle:${row.id}`,
        referenceType: 'WITHDRAWAL',
        referenceId: row.id,
        metadata: { txHash, requestIdHex: row.requestIdHex },
        lines: [
          {
            accountType: 'BENEFICIARY_RESERVED',
            beneficiaryId: row.beneficiaryId,
            direction: 'DEBIT',
            amount,
          },
          {
            accountType: 'VAULT_ASSET',
            direction: 'CREDIT',
            amount,
          },
        ],
      });

      const updated = await client.query(
        `UPDATE withdrawal_requests
         SET status = 'CONFIRMED',
             tx_hash = COALESCE($1, tx_hash),
             failure_code = NULL,
             failure_message = NULL,
             updated_at = now()
         WHERE id = $2
         RETURNING id, vault_id, asset_id, beneficiary_id, idempotency_key, request_id_hex,
                   destination_address, amount::text, valid_until_ledger::text, status,
                   tx_hash, failure_code, failure_message, created_at, updated_at`,
        [txHash, row.id],
      );
      return mapWithdrawalRow(updated.rows[0] as never);
    });
  }

  async finalizeFailedRelease(
    withdrawalId: string,
    txHash: string | null,
    failureCode: string,
    failureMessage: string,
  ): Promise<WithdrawalRecord> {
    return this.db.withTransaction(async (client) => {
      const res = await client.query(
        `SELECT id, vault_id, asset_id, beneficiary_id, idempotency_key, request_id_hex,
                destination_address, amount::text, valid_until_ledger::text, status,
                tx_hash, failure_code, failure_message, created_at, updated_at
         FROM withdrawal_requests
         WHERE id = $1
         FOR UPDATE`,
        [withdrawalId],
      );
      const row = mapWithdrawalRow(res.rows[0] as never);
      if (row.status === 'CONFIRMED' || row.status === 'FAILED_RELEASED') {
        return row;
      }

      const amount = BigInt(row.amount);
      await this.ledger.postEntryInTx(client, {
        vaultId: row.vaultId,
        assetId: row.assetId,
        entryType: 'WITHDRAWAL_RELEASE',
        idempotencyKey: `wd_settle:${row.id}`,
        referenceType: 'WITHDRAWAL',
        referenceId: row.id,
        metadata: { txHash, failureCode, failureMessage },
        lines: [
          {
            accountType: 'BENEFICIARY_RESERVED',
            beneficiaryId: row.beneficiaryId,
            direction: 'DEBIT',
            amount,
          },
          {
            accountType: 'BENEFICIARY_AVAILABLE',
            beneficiaryId: row.beneficiaryId,
            direction: 'CREDIT',
            amount,
          },
        ],
      });

      const updated = await client.query(
        `UPDATE withdrawal_requests
         SET status = 'FAILED_RELEASED',
             tx_hash = COALESCE($1, tx_hash),
             failure_code = $2,
             failure_message = $3,
             updated_at = now()
         WHERE id = $4
         RETURNING id, vault_id, asset_id, beneficiary_id, idempotency_key, request_id_hex,
                   destination_address, amount::text, valid_until_ledger::text, status,
                   tx_hash, failure_code, failure_message, created_at, updated_at`,
        [txHash, failureCode, failureMessage, row.id],
      );
      return mapWithdrawalRow(updated.rows[0] as never);
    });
  }

  /**
   * Reconciles SUBMITTED and UNCERTAIN_RECONCILING withdrawals against on-chain evidence.
   * Only releases a reservation if `is_request_used == false` AND (tx FAILED or expired).
   */
  async reconcilePendingWithdrawals(): Promise<{
    checked: number;
    confirmed: number;
    released: number;
    stillPending: number;
  }> {
    const res = await this.db.query<{
      id: string;
      contract_id: string;
      request_id_hex: string;
      tx_hash: string | null;
      valid_until_ledger: string | null;
    }>(
      `SELECT wr.id, v.contract_id, wr.request_id_hex, wr.tx_hash, wr.valid_until_ledger::text
       FROM withdrawal_requests wr
       JOIN vaults v ON v.id = wr.vault_id
       WHERE wr.status IN ('SUBMITTED', 'UNCERTAIN_RECONCILING')
       ORDER BY wr.created_at ASC`,
    );

    const summary = {
      checked: res.rows.length,
      confirmed: 0,
      released: 0,
      stillPending: 0,
    };

    if (res.rows.length === 0) {
      return summary;
    }

    const latestLedger = await this.rpc.getLatestLedger();

    for (const row of res.rows) {
      // 1. Check transaction hash if available
      if (row.tx_hash) {
        const txStatus = await this.rpc.getTransactionStatus(row.tx_hash);
        if (txStatus.status === 'SUCCESS') {
          await this.finalizeConfirmed(row.id, row.tx_hash);
          summary.confirmed++;
          continue;
        }
        if (txStatus.status === 'FAILED') {
          const used = await this.rpc.isRequestUsed(row.contract_id, row.request_id_hex);
          if (used) {
            await this.finalizeConfirmed(row.id, row.tx_hash);
            summary.confirmed++;
          } else {
            await this.finalizeFailedRelease(
              row.id,
              row.tx_hash,
              'ONCHAIN_TX_FAILED',
              'Reconciler verified failed transaction and unused request_id',
            );
            summary.released++;
          }
          continue;
        }
      }

      // 2. Check contract replay guard directly
      const used = await this.rpc.isRequestUsed(row.contract_id, row.request_id_hex);
      if (used) {
        await this.finalizeConfirmed(row.id, row.tx_hash);
        summary.confirmed++;
        continue;
      }

      // 3. Only release if request is definitively expired on-chain
      const validUntil = row.valid_until_ledger ? Number(row.valid_until_ledger) : null;
      if (validUntil !== null && latestLedger > validUntil) {
        await this.finalizeFailedRelease(
          row.id,
          row.tx_hash,
          'REQUEST_EXPIRED_UNUSED',
          `Reconciler verified latestLedger (${latestLedger}) > validUntilLedger (${validUntil}) with is_request_used=false`,
        );
        summary.released++;
      } else {
        summary.stillPending++;
      }
    }

    return summary;
  }
}

