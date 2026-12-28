import { config as loadDotenv } from 'dotenv';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Database,
  IngestionService,
  LedgerService,
  ReconciliationService,
  SorobanRpcClient,
  WithdrawalService,
  formatJsonLog,
  loadConfig,
} from '@omnibus/shared';

const __dirname = dirname(fileURLToPath(import.meta.url));
loadDotenv({ path: resolve(__dirname, '../../../.env') });

function parseArgs(argv: string[]): { once: boolean; fromLedger?: number; skipReconcile: boolean } {
  let once = false;
  let fromLedger: number | undefined;
  let skipReconcile = false;

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--once') once = true;
    if (argv[i] === '--skip-reconcile') skipReconcile = true;
    if (argv[i] === '--from-ledger' && argv[i + 1]) {
      fromLedger = Number(argv[i + 1]);
      i++;
    }
  }
  return { once, fromLedger, skipReconcile };
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const db = new Database(config.databaseUrl);
  const rpc = new SorobanRpcClient(config.stellarRpcUrl, config.stellarNetworkPassphrase);
  const ledger = new LedgerService(db);
  const ingestion = new IngestionService(db, ledger, rpc);
  const withdrawals = new WithdrawalService(db, ledger, rpc);
  const reconciliation = new ReconciliationService(db, ledger, rpc);

  let shuttingDown = false;
  const shutdown = () => {
    shuttingDown = true;
    console.log(formatJsonLog('INFO', 'worker_shutdown_requested'));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  console.log(
    formatJsonLog('INFO', 'worker_started', {
      once: args.once,
      fromLedger: args.fromLedger ?? null,
      autoPauseOnDivergence: config.autoPauseOnDivergence,
    }),
  );

  let lastReconcileAt = 0;

  try {
    do {
      try {
        const vaultsRes = await db.query<{ id: string; contract_id: string }>(
          config.vaultContractId
            ? `SELECT id, contract_id FROM vaults WHERE contract_id = $1`
            : `SELECT id, contract_id FROM vaults ORDER BY created_at DESC LIMIT 1`,
          config.vaultContractId ? [config.vaultContractId] : [],
        );

        for (const vault of vaultsRes.rows) {
          await ingestion.ingestVaultOnce(vault.id, args.fromLedger);
          await withdrawals.reconcilePendingWithdrawals();

          const now = Date.now();
          if (
            !args.skipReconcile &&
            (args.once || now - lastReconcileAt >= config.reconcileIntervalMs)
          ) {
            await reconciliation.runForVault(vault.id, {
              autoPauseOnDivergence: config.autoPauseOnDivergence,
              pauseOnPositiveDivergence: false, // DoS-safe: positive surplus re-ingests instead of pausing
              reingestBeforePause: () => ingestion.ingestVaultOnce(vault.id),
              reconcileWithdrawalsBeforePause: () => withdrawals.reconcilePendingWithdrawals(),
              guardianSecret: config.vaultGuardianSecret,
            });
            lastReconcileAt = now;
          }
        }
      } catch (err) {
        console.error(
          formatJsonLog('ERROR', 'worker_cycle_error', {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        if (args.once) throw err;
      }

      if (!args.once && !shuttingDown) {
        await sleep(config.workerPollIntervalMs);
      }
    } while (!args.once && !shuttingDown);
  } finally {
    await db.close();
    console.log(formatJsonLog('INFO', 'worker_stopped'));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
