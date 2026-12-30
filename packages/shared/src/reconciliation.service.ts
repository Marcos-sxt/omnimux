import { Database } from './db.js';
import { LedgerService } from './ledger.service.js';
import { formatJsonLog } from './money.js';
import type { StellarRpcAdapter } from './stellar-rpc.js';

export interface ReconciliationResult {
  runId: string;
  vaultId: string;
  assetId: string;
  assetCode: string;
  checkedAtLedger: number;
  onChainBalance: string;
  ledgerAssetBalance: string;
  ledgerLiabilitiesTotal: string;
  totalAvailable: string;
  totalReserved: string;
  totalUnassigned: string;
  divergence: string;
  accountingBalanced: boolean;
  status: 'OK' | 'DIVERGENCE_DETECTED';
  actionTaken: 'NONE' | 'ALERT_OPENED' | 'VAULT_PAUSED';
  pauseTxHash?: string;
}

export interface ReconciliationOptions {
  autoPauseOnDivergence?: boolean;
  /**
   * Defense against 1-stroop griefing DoS & in-flight race conditions:
   * - Positive divergence (onChain > ledger): re-ingests via `reingestBeforePause` before alerting.
   * - Negative divergence (onChain < ledger): reconciles in-flight withdrawals via `reconcileWithdrawalsBeforePause`
   *   before triggering an immediate guardian pause() on confirmed shortfall!
   */
  pauseOnPositiveDivergence?: boolean;
  reingestBeforePause?: () => Promise<unknown>;
  reconcileWithdrawalsBeforePause?: () => Promise<unknown>;
  guardianSecret?: string;
}

export class ReconciliationService {
  constructor(
    private readonly db: Database,
    private readonly ledger: LedgerService,
    private readonly rpc: StellarRpcAdapter,
  ) {}

  async runForVault(
    vaultId: string,
    options: ReconciliationOptions = {},
  ): Promise<ReconciliationResult[]> {
    // Serialize concurrent reconciliation runs for the same vault via a PostgreSQL advisory lock
    // so parallel worker/API calls never race to send duplicate on-chain guardian pause() txs.
    return this.db.withAdvisoryLock(`omnimux:reconcile:${vaultId}`, async () => {
      const vaultRes = await this.db.query<{
        id: string;
        contract_id: string;
        is_paused: boolean;
      }>(`SELECT id, contract_id, is_paused FROM vaults WHERE id = $1`, [vaultId]);
      const vault = vaultRes.rows[0];
      if (!vault) {
        throw new Error(`Vault not found: ${vaultId}`);
      }

      const assetsRes = await this.db.query<{
        id: string;
        code: string;
        sac_contract_id: string;
      }>(`SELECT id, code, sac_contract_id FROM assets WHERE vault_id = $1 AND enabled = TRUE`, [
        vaultId,
      ]);

      const results: ReconciliationResult[] = [];

      for (const asset of assetsRes.rows) {
        let onChain = await this.rpc.getSacBalance(asset.sac_contract_id, vault.contract_id);
        let snapshot = await this.db.withTransaction(async (client) => {
          return this.ledger.getVaultAccountingSummary(vault.id, asset.id, client);
        }, 'REPEATABLE READ');

        let divergence = onChain.balance - snapshot.vaultAssetBalance;

        // Symmetric double-check confirmation before alerting/pausing — handles both single-sided
        // AND simultaneous deposit + in-flight withdrawal races in a single reconciliation cycle:
        if (divergence !== 0n) {
          let retried = false;
          if (divergence > 0n && options.reingestBeforePause) {
            await options.reingestBeforePause();
            retried = true;
          } else if (divergence < 0n && options.reconcileWithdrawalsBeforePause) {
            await options.reconcileWithdrawalsBeforePause();
            retried = true;
          }
          if (retried) {
            onChain = await this.rpc.getSacBalance(asset.sac_contract_id, vault.contract_id);
            snapshot = await this.db.withTransaction(async (client) => {
              return this.ledger.getVaultAccountingSummary(vault.id, asset.id, client);
            }, 'REPEATABLE READ');
            divergence = onChain.balance - snapshot.vaultAssetBalance;

            // Second-pass cross-check for simultaneous deposit + withdrawal races:
            // e.g. net divergence started negative (-50 withdrawal + 30 deposit = -20),
            // settling the withdrawal flipped it to +30 surplus -> re-ingest the deposit now!
            if (divergence > 0n && options.reingestBeforePause) {
              await options.reingestBeforePause();
              onChain = await this.rpc.getSacBalance(asset.sac_contract_id, vault.contract_id);
              snapshot = await this.db.withTransaction(async (client) => {
                return this.ledger.getVaultAccountingSummary(vault.id, asset.id, client);
              }, 'REPEATABLE READ');
              divergence = onChain.balance - snapshot.vaultAssetBalance;
            } else if (divergence < 0n && options.reconcileWithdrawalsBeforePause) {
              await options.reconcileWithdrawalsBeforePause();
              onChain = await this.rpc.getSacBalance(asset.sac_contract_id, vault.contract_id);
              snapshot = await this.db.withTransaction(async (client) => {
                return this.ledger.getVaultAccountingSummary(vault.id, asset.id, client);
              }, 'REPEATABLE READ');
              divergence = onChain.balance - snapshot.vaultAssetBalance;
            }
          }
        }

        const isNegativeShortfall = divergence < 0n || !snapshot.balanced;
        const isPositiveSurplus = divergence > 0n;
        const isDivergent = isNegativeShortfall || isPositiveSurplus;
        const status: 'OK' | 'DIVERGENCE_DETECTED' = isDivergent ? 'DIVERGENCE_DETECTED' : 'OK';

        const shouldAutoPause =
          Boolean(options.autoPauseOnDivergence) &&
          Boolean(options.guardianSecret) &&
          !vault.is_paused &&
          (isNegativeShortfall || (isPositiveSurplus && Boolean(options.pauseOnPositiveDivergence)));

        let actionTaken: 'NONE' | 'ALERT_OPENED' | 'VAULT_PAUSED' = isDivergent
          ? 'ALERT_OPENED'
          : 'NONE';
        let pauseTxHash: string | undefined;

        if (shouldAutoPause && options.guardianSecret) {
          const pauseTx = await this.rpc.submitVaultPause({
            vaultContractId: vault.contract_id,
            callerSecret: options.guardianSecret,
            reasonCode: isNegativeShortfall ? 'SHORTFALL' : 'RECON_DIV',
          });
          pauseTxHash = pauseTx.txHash;
          actionTaken = 'VAULT_PAUSED';
          vault.is_paused = true;
          await this.db.query(`UPDATE vaults SET is_paused = TRUE WHERE id = $1`, [vault.id]);
        }

        const runRes = await this.db.query<{ id: string }>(
          `INSERT INTO reconciliation_runs (
             vault_id, asset_id, checked_at_ledger, on_chain_balance,
             ledger_asset_balance, ledger_liabilities_total, divergence,
             accounting_balanced, status, action_taken
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           RETURNING id`,
          [
            vault.id,
            asset.id,
            onChain.ledger,
            onChain.balance.toString(),
            snapshot.vaultAssetBalance.toString(),
            snapshot.totalLiabilities.toString(),
            divergence.toString(),
            snapshot.balanced,
            status,
            actionTaken,
          ],
        );
        const runId = runRes.rows[0].id;

        if (isDivergent) {
          const severity = isNegativeShortfall ? 'CRITICAL' : 'WARNING';
          const kind = isNegativeShortfall ? 'SHORTFALL' : 'UNINDEXED_SURPLUS';
          const msg = `${kind} detected for ${asset.code} at ledger ${onChain.ledger}: onChain=${onChain.balance.toString()}, ledgerAsset=${snapshot.vaultAssetBalance.toString()}, divergence=${divergence.toString()}, balanced=${snapshot.balanced}, action=${actionTaken}${pauseTxHash ? ` (pauseTx=${pauseTxHash})` : ''}`;
          await this.db.query(
            `INSERT INTO reconciliation_alerts (
               reconciliation_run_id, vault_id, asset_id, severity, message, status
             ) VALUES ($1, $2, $3, $4, $5, 'OPEN')`,
            [runId, vault.id, asset.id, severity, msg],
          );
          console.log(formatJsonLog('WARN', 'reconciliation_divergence_detected', { runId, severity, msg }));
        } else {
          console.log(
            formatJsonLog('INFO', 'reconciliation_ok', {
              runId,
              assetCode: asset.code,
              ledger: onChain.ledger,
              balance: onChain.balance.toString(),
            }),
          );
        }

        results.push({
          runId,
          vaultId: vault.id,
          assetId: asset.id,
          assetCode: asset.code,
          checkedAtLedger: onChain.ledger,
          onChainBalance: onChain.balance.toString(),
          ledgerAssetBalance: snapshot.vaultAssetBalance.toString(),
          ledgerLiabilitiesTotal: snapshot.totalLiabilities.toString(),
          totalAvailable: snapshot.totalAvailable.toString(),
          totalReserved: snapshot.totalReserved.toString(),
          totalUnassigned: snapshot.totalUnassigned.toString(),
          divergence: divergence.toString(),
          accountingBalanced: snapshot.balanced,
          status,
          actionTaken,
          pauseTxHash,
        });
      }

      return results;
    });
  }

  async listAlerts(vaultId: string) {
    const res = await this.db.query(
      `SELECT ra.id, ra.reconciliation_run_id, ra.severity, ra.message, ra.status,
              ra.created_at, ra.resolved_at, a.code AS asset_code,
              rr.divergence::text, rr.on_chain_balance::text, rr.ledger_asset_balance::text,
              rr.action_taken
       FROM reconciliation_alerts ra
       JOIN reconciliation_runs rr ON rr.id = ra.reconciliation_run_id
       JOIN assets a ON a.id = ra.asset_id
       WHERE ra.vault_id = $1
       ORDER BY ra.created_at DESC`,
      [vaultId],
    );
    return res.rows;
  }
}
