import { Keypair } from '@stellar/stellar-sdk';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../../db/migrate.js';
import {
  Database,
  IngestionService,
  InsufficientBalanceError,
  LedgerService,
  ReconciliationService,
  type StellarRpcAdapter,
  VirtualAccountsService,
  WithdrawalService,
} from './index.js';

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://omnibus:omnibus@127.0.0.1:5432/omnibus_test';
const BASE_CONTRACT_ID = 'CDKGKJDY66HNUDZ67YG3UENI4R6MZQSMEEJVTTZ4U5KI5DGO75IW7FCL';
const SAC_CONTRACT_ID = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

function createMockRpc(overrides: Partial<StellarRpcAdapter> = {}): StellarRpcAdapter {
  return {
    getLatestLedger: async () => 5000,
    getVaultSacEvents: async () => ({ events: [], latestLedger: 5000 }),
    getSacBalance: async () => ({ balance: 0n, ledger: 5000 }),
    isRequestUsed: async () => false,
    getVaultConfig: async () => ({
      admin: Keypair.random().publicKey(),
      operator: Keypair.random().publicKey(),
      guardian: Keypair.random().publicKey(),
      paused: false,
      maxRequestTtlLedgers: 200,
      coldWallet: null,
      hasPqTreasuryKey: true,
    }),
    getTransactionStatus: async () => ({ status: 'NOT_FOUND' }),
    submitVaultPayout: async () => ({ outcome: 'CONFIRMED', txHash: 'mock-tx-hash', ledger: 5001 }),
    submitVaultPayoutPq: async () => ({
      outcome: 'CONFIRMED',
      txHash: 'mock-pq-tx-hash',
      ledger: 5001,
    }),
    submitVaultSweepToCold: async () => ({
      outcome: 'CONFIRMED',
      txHash: 'mock-sweep-tx-hash',
      ledger: 5001,
    }),
    submitVaultPause: async () => ({ txHash: 'mock-pause-tx', ledger: 5002 }),
    submitVaultUnpause: async () => ({ txHash: 'mock-unpause-tx', ledger: 5003 }),
    submitVaultUnpausePq: async () => ({ txHash: 'mock-pq-unpause-tx', ledger: 5004 }),
    ...overrides,
  };
}

describe('PostgreSQL 18 Integration — Ledger, Concurrency, Idempotency, Recovery & DoS-Safe Reconciliation', () => {
  let db: Database;
  let ledger: LedgerService;
  let vaService: VirtualAccountsService;
  let vaultId: string;
  let assetId: string;
  const admin = Keypair.random();
  const operator = Keypair.random();
  const guardian = Keypair.random();
  const recipient = Keypair.random();

  beforeAll(async () => {
    await runMigrations(TEST_DATABASE_URL, 'up', true);
    db = new Database(TEST_DATABASE_URL);
    ledger = new LedgerService(db);
    vaService = new VirtualAccountsService(db, ledger);
  });

  afterAll(async () => {
    await db.close();
  });

  beforeEach(async () => {
    await db.query(`
      TRUNCATE TABLE
        reconciliation_alerts,
        reconciliation_runs,
        withdrawal_requests,
        ingestion_checkpoints,
        unassigned_deposits,
        chain_events,
        journal_lines,
        journal_entries,
        ledger_accounts,
        virtual_accounts,
        beneficiaries,
        assets,
        vaults
      CASCADE
    `);
    await db.query(`ALTER SEQUENCE virtual_accounts_muxed_id_seq RESTART WITH 1001`);

    const vRes = await db.query<{ id: string }>(
      `INSERT INTO vaults (network, name, contract_id, admin_address, operator_address, guardian_address, next_muxed_id)
       VALUES ('testnet', 'test-vault', $1, $2, $3, $4, 1001)
       RETURNING id`,
      [BASE_CONTRACT_ID, admin.publicKey(), operator.publicKey(), guardian.publicKey()],
    );
    vaultId = vRes.rows[0].id;

    const aRes = await db.query<{ id: string }>(
      `INSERT INTO assets (vault_id, code, sac_contract_id, decimals, max_payout_per_tx, max_tier2_payout_per_tx, max_payout_per_window, window_seconds)
       VALUES ($1, 'XLM', $2, 7, 500, 2000, 800, 3600)
       RETURNING id`,
      [vaultId, SAC_CONTRACT_ID],
    );
    assetId = aRes.rows[0].id;
  });

  it('provisions unique W-addresses concurrently via lock-free PG sequence without reuse after disable', async () => {
    const [a, b, c] = await Promise.all([
      vaService.createBeneficiaryWithVirtualAccount(vaultId, 'alice', 'Alice'),
      vaService.createBeneficiaryWithVirtualAccount(vaultId, 'bruno', 'Bruno'),
      vaService.createBeneficiaryWithVirtualAccount(vaultId, 'carla', 'Carla'),
    ]);

    const ids = new Set([a.virtualAccount.muxedId, b.virtualAccount.muxedId, c.virtualAccount.muxedId]);
    expect(ids.size).toBe(3);
    expect(ids).toEqual(new Set(['1001', '1002', '1003']));

    await vaService.disableVirtualAccount(b.virtualAccount.id);
    const d = await vaService.createBeneficiaryWithVirtualAccount(vaultId, 'diego', 'Diego');
    expect(d.virtualAccount.muxedId).toBe('1004');

    const paged = await vaService.listBeneficiariesWithBalances(vaultId, { limit: 2, offset: 1 });
    expect(paged.total).toBe(4);
    expect(paged.rows).toHaveLength(2);
  });

  it('ingests events idempotently (3x replay -> 1 credit), quarantines unassigned, and records clawbacks', async () => {
    const alice = await vaService.createBeneficiaryWithVirtualAccount(vaultId, 'alice', 'Alice');
    const ingestion = new IngestionService(db, ledger, createMockRpc());

    const aliceEvent = {
      id: 'ev-alice-1',
      ledger: 6000,
      txHash: 'tx-alice-1',
      contractId: SAC_CONTRACT_ID,
      topicsDecoded: ['transfer', 'GSENDER', BASE_CONTRACT_ID, 'native'],
      valueSwitch: 'scvMap',
      valueDecoded: { amount: 100n, to_muxed_id: BigInt(alice.virtualAccount.muxedId) },
    };

    const r1 = await ingestion.processRawEvent({
      network: 'testnet',
      vaultId,
      vaultContractId: BASE_CONTRACT_ID,
      assetId,
      rawEvent: aliceEvent,
    });
    const r2 = await ingestion.processRawEvent({
      network: 'testnet',
      vaultId,
      vaultContractId: BASE_CONTRACT_ID,
      assetId,
      rawEvent: aliceEvent,
    });
    const r3 = await ingestion.processRawEvent({
      network: 'testnet',
      vaultId,
      vaultContractId: BASE_CONTRACT_ID,
      assetId,
      rawEvent: aliceEvent,
    });
    expect([r1, r2, r3]).toEqual(['CREDITED', 'DUPLICATE', 'DUPLICATE']);

    const directRes = await ingestion.processRawEvent({
      network: 'testnet',
      vaultId,
      vaultContractId: BASE_CONTRACT_ID,
      assetId,
      rawEvent: {
        id: 'ev-direct-1',
        ledger: 6001,
        txHash: 'tx-direct-1',
        contractId: SAC_CONTRACT_ID,
        topicsDecoded: ['transfer', 'GSENDER', BASE_CONTRACT_ID, 'native'],
        valueSwitch: 'scvI128',
        valueDecoded: 50n,
      },
    });
    expect(directRes).toBe('UNASSIGNED');

    const clawbackRes = await ingestion.processRawEvent({
      network: 'testnet',
      vaultId,
      vaultContractId: BASE_CONTRACT_ID,
      assetId,
      rawEvent: {
        id: 'ev-clawback-1',
        ledger: 6002,
        txHash: 'tx-cb-1',
        contractId: SAC_CONTRACT_ID,
        topicsDecoded: ['clawback', 'GISSUER', BASE_CONTRACT_ID, 'RWA:GISSUER'],
        valueSwitch: 'scvI128',
        valueDecoded: 10n,
      },
    });
    expect(clawbackRes).toBe('CLAWBACK');

    // Internal treasury return from cold_wallet_address must NOT create an unassigned customer deposit
    const coldReturnRes = await ingestion.processRawEvent({
      network: 'testnet',
      vaultId,
      vaultContractId: BASE_CONTRACT_ID,
      assetId,
      coldWalletAddress: 'GCOLDWALLET',
      rawEvent: {
        id: 'ev-cold-return-1',
        ledger: 6003,
        txHash: 'tx-cold-ret-1',
        contractId: SAC_CONTRACT_ID,
        topicsDecoded: ['transfer', 'GCOLDWALLET', BASE_CONTRACT_ID, 'native'],
        valueSwitch: 'scvI128',
        valueDecoded: 25n,
      },
    });
    expect(coldReturnRes).toBe('COLD_REPLENISHMENT');

    const summary = await ledger.getVaultAccountingSummary(vaultId, assetId);
    expect(summary).toEqual({
      vaultAssetBalance: 150n,
      totalAvailable: 100n,
      totalReserved: 0n,
      totalUnassigned: 50n,
      totalLiabilities: 150n,
      balanced: true,
    });

    const uRow = await db.query<{ id: string }>(`SELECT id FROM unassigned_deposits LIMIT 1`);
    await ledger.assignUnassignedDeposit(uRow.rows[0].id, alice.beneficiaryId);

    const summaryAfter = await ledger.getVaultAccountingSummary(vaultId, assetId);
    expect(summaryAfter.totalAvailable).toBe(150n);
    expect(summaryAfter.totalUnassigned).toBe(0n);
    expect(summaryAfter.balanced).toBe(true);
  });

  it('prevents double-spend under 5 concurrent withdrawals exceeding available balance', async () => {
    const alice = await vaService.createBeneficiaryWithVirtualAccount(vaultId, 'alice', 'Alice');
    await ledger.postEntry({
      vaultId,
      assetId,
      entryType: 'DEPOSIT',
      idempotencyKey: 'dep-seed-100',
      referenceType: 'TEST',
      referenceId: 'seed',
      lines: [
        { accountType: 'VAULT_ASSET', direction: 'DEBIT', amount: 100n },
        {
          accountType: 'BENEFICIARY_AVAILABLE',
          beneficiaryId: alice.beneficiaryId,
          direction: 'CREDIT',
          amount: 100n,
        },
      ],
    });

    const wdService = new WithdrawalService(db, ledger, createMockRpc());

    const attempts = await Promise.allSettled(
      [1, 2, 3, 4, 5].map((i) =>
        wdService.reserveWithdrawal({
          vaultId,
          assetCode: 'XLM',
          beneficiaryId: alice.beneficiaryId,
          destinationAddress: recipient.publicKey(),
          amount: 40n,
          idempotencyKey: `concurrent-wd-${i}`,
        }),
      ),
    );

    const succeeded = attempts.filter((a) => a.status === 'fulfilled');
    const failed = attempts.filter((a) => a.status === 'rejected');

    expect(succeeded).toHaveLength(2);
    expect(failed).toHaveLength(3);
    for (const f of failed) {
      expect((f as PromiseRejectedResult).reason).toBeInstanceOf(InsufficientBalanceError);
    }

    const summary = await ledger.getVaultAccountingSummary(vaultId, assetId);
    expect(summary.totalAvailable).toBe(20n);
    expect(summary.totalReserved).toBe(80n);
    expect(summary.vaultAssetBalance).toBe(100n);
    expect(summary.balanced).toBe(true);
  });

  it('recovers UNCERTAIN_RECONCILING withdrawals safely (both confirmed and expired-unused paths)', async () => {
    const alice = await vaService.createBeneficiaryWithVirtualAccount(vaultId, 'alice', 'Alice');
    await ledger.postEntry({
      vaultId,
      assetId,
      entryType: 'DEPOSIT',
      idempotencyKey: 'dep-seed-200',
      referenceType: 'TEST',
      referenceId: 'seed',
      lines: [
        { accountType: 'VAULT_ASSET', direction: 'DEBIT', amount: 200n },
        {
          accountType: 'BENEFICIARY_AVAILABLE',
          beneficiaryId: alice.beneficiaryId,
          direction: 'CREDIT',
          amount: 200n,
        },
      ],
    });

    let isUsed = false;
    let currentLedger = 5000;
    const rpcA = createMockRpc({
      getLatestLedger: async () => currentLedger,
      submitVaultPayout: async () => ({
        outcome: 'UNCERTAIN',
        txHash: 'uncertain-tx-a',
        errorCode: 'CONFIRMATION_TIMEOUT',
        errorMessage: 'timeout',
      }),
      isRequestUsed: async () => isUsed,
    });
    const wdA = new WithdrawalService(db, ledger, rpcA);
    const recA = await wdA.createAndExecuteWithdrawal({
      vaultId,
      assetCode: 'XLM',
      beneficiaryId: alice.beneficiaryId,
      destinationAddress: recipient.publicKey(),
      amount: 60n,
      idempotencyKey: 'wd-uncertain-a',
      operatorSecret: operator.secret(),
      validTtlLedgers: 20,
    });
    expect(recA.status).toBe('UNCERTAIN_RECONCILING');

    const check1 = await wdA.reconcilePendingWithdrawals();
    expect(check1).toEqual({ checked: 1, confirmed: 0, released: 0, stillPending: 1 });

    isUsed = true;
    const check2 = await wdA.reconcilePendingWithdrawals();
    expect(check2).toEqual({ checked: 1, confirmed: 1, released: 0, stillPending: 0 });
    expect((await wdA.getById(recA.id))?.status).toBe('CONFIRMED');

    isUsed = false;
    const recB = await wdA.createAndExecuteWithdrawal({
      vaultId,
      assetCode: 'XLM',
      beneficiaryId: alice.beneficiaryId,
      destinationAddress: recipient.publicKey(),
      amount: 50n,
      idempotencyKey: 'wd-uncertain-b',
      operatorSecret: operator.secret(),
      validTtlLedgers: 10,
    });
    expect(recB.status).toBe('UNCERTAIN_RECONCILING');

    currentLedger = 5020;
    const check3 = await wdA.reconcilePendingWithdrawals();
    expect(check3).toEqual({ checked: 1, confirmed: 0, released: 1, stillPending: 0 });
    expect((await wdA.getById(recB.id))?.status).toBe('FAILED_RELEASED');

    const summary = await ledger.getVaultAccountingSummary(vaultId, assetId);
    expect(summary.vaultAssetBalance).toBe(140n);
    expect(summary.totalAvailable).toBe(140n);
    expect(summary.totalReserved).toBe(0n);
    expect(summary.balanced).toBe(true);
  });

  it('prevents 1-stroop positive-surplus DoS via re-ingest double-check, and immediately pauses on negative shortfall', async () => {
    let pauseCalled = false;
    let onChainBal = 100n;
    let reingestCount = 0;

    const alice = await vaService.createBeneficiaryWithVirtualAccount(vaultId, 'alice', 'Alice');
    await ledger.postEntry({
      vaultId,
      assetId,
      entryType: 'DEPOSIT',
      idempotencyKey: 'dep-recon-100',
      referenceType: 'TEST',
      referenceId: 'seed',
      lines: [
        { accountType: 'VAULT_ASSET', direction: 'DEBIT', amount: 100n },
        {
          accountType: 'BENEFICIARY_AVAILABLE',
          beneficiaryId: alice.beneficiaryId,
          direction: 'CREDIT',
          amount: 100n,
        },
      ],
    });

    const recon = new ReconciliationService(
      db,
      ledger,
      createMockRpc({
        getSacBalance: async () => ({ balance: onChainBal, ledger: 7000 }),
        submitVaultPause: async () => {
          pauseCalled = true;
          return { txHash: 'pause-tx-123', ledger: 7001 };
        },
      }),
    );

    // 1. 1-stroop griefing deposit arrives on-chain before ingestion -> double-check re-ingests -> NO PAUSE!
    onChainBal = 101n;
    const [griefRun] = await recon.runForVault(vaultId, {
      autoPauseOnDivergence: true,
      pauseOnPositiveDivergence: false,
      guardianSecret: guardian.secret(),
      reingestBeforePause: async () => {
        reingestCount++;
        await ledger.postEntry({
          vaultId,
          assetId,
          entryType: 'UNASSIGNED_DEPOSIT',
          idempotencyKey: 'reingest-1-stroop',
          referenceType: 'TEST',
          referenceId: 'reingest',
          lines: [
            { accountType: 'VAULT_ASSET', direction: 'DEBIT', amount: 1n },
            { accountType: 'UNASSIGNED_LIABILITY', direction: 'CREDIT', amount: 1n },
          ],
        });
      },
    });
    expect(reingestCount).toBe(1);
    expect(griefRun.status).toBe('OK');
    expect(griefRun.divergence).toBe('0');
    expect(pauseCalled).toBe(false);

    // 2. Negative shortfall caused by in-flight withdrawal just confirmed -> double-check settles -> NO false pause!
    let wdReconcileCalls = 0;
    onChainBal = 91n; // 10 units left on-chain for an in-flight withdrawal
    const [inFlightRun] = await recon.runForVault(vaultId, {
      autoPauseOnDivergence: true,
      guardianSecret: guardian.secret(),
      reconcileWithdrawalsBeforePause: async () => {
        wdReconcileCalls++;
        await ledger.postEntry({
          vaultId,
          assetId,
          entryType: 'WITHDRAWAL_CONFIRM',
          idempotencyKey: 'settle-inflight-10',
          referenceType: 'TEST',
          referenceId: 'inflight',
          lines: [
            {
              accountType: 'BENEFICIARY_AVAILABLE',
              beneficiaryId: alice.beneficiaryId,
              direction: 'DEBIT',
              amount: 10n,
            },
            { accountType: 'VAULT_ASSET', direction: 'CREDIT', amount: 10n },
          ],
        });
      },
    });
    expect(wdReconcileCalls).toBe(1);
    expect(inFlightRun.status).toBe('OK');
    expect(pauseCalled).toBe(false);

    // 3. True negative shortfall (missing 25 units on-chain, e.g. drain/clawback) -> IMMEDIATE CRITICAL PAUSE!
    onChainBal = 66n;
    const [shortfallRun] = await recon.runForVault(vaultId, {
      autoPauseOnDivergence: true,
      guardianSecret: guardian.secret(),
    });
    expect(shortfallRun.status).toBe('DIVERGENCE_DETECTED');
    expect(shortfallRun.divergence).toBe('-25');
    expect(shortfallRun.actionTaken).toBe('VAULT_PAUSED');
    expect(pauseCalled).toBe(true);

    const alerts = await recon.listAlerts(vaultId);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].severity).toBe('CRITICAL');
  });

  it('handles simultaneous deposit + withdrawal races and serializes parallel reconciliations via advisory lock', async () => {
    const alice = await vaService.createBeneficiaryWithVirtualAccount(vaultId, 'alice-race', 'Alice Race');
    await ledger.postEntry({
      vaultId,
      assetId,
      entryType: 'DEPOSIT',
      idempotencyKey: 'dep-race-seed-200',
      referenceType: 'TEST',
      referenceId: 'seed',
      lines: [
        { accountType: 'VAULT_ASSET', direction: 'DEBIT', amount: 200n },
        {
          accountType: 'BENEFICIARY_AVAILABLE',
          beneficiaryId: alice.beneficiaryId,
          direction: 'CREDIT',
          amount: 200n,
        },
      ],
    });

    let onChainBal = 200n;
    let pauseCalls = 0;

    // 1. Simultaneous race: a 50-unit withdrawal confirms on-chain AND a 30-unit deposit lands on-chain
    // before either is reflected in Postgres -> net on-chain balance is 180 (initial divergence = -20).
    let withdrawalSettled = false;
    let depositIngested = false;
    onChainBal = 180n;

    const recon = new ReconciliationService(
      db,
      ledger,
      createMockRpc({
        getSacBalance: async () => ({ balance: onChainBal, ledger: 8000 }),
        submitVaultPause: async () => {
          pauseCalls++;
          // Simulate brief RPC submission latency to verify advisory lock prevents double-pause
          await new Promise((r) => setTimeout(r, 40));
          return { txHash: `race-pause-tx-${pauseCalls}`, ledger: 8001 };
        },
      }),
    );

    const [simultaneousRun] = await recon.runForVault(vaultId, {
      autoPauseOnDivergence: true,
      guardianSecret: guardian.secret(),
      reconcileWithdrawalsBeforePause: async () => {
        if (withdrawalSettled) return;
        withdrawalSettled = true;
        await ledger.postEntry({
          vaultId,
          assetId,
          entryType: 'WITHDRAWAL_CONFIRM',
          idempotencyKey: 'race-wd-50',
          referenceType: 'TEST',
          referenceId: 'wd-50',
          lines: [
            {
              accountType: 'BENEFICIARY_AVAILABLE',
              beneficiaryId: alice.beneficiaryId,
              direction: 'DEBIT',
              amount: 50n,
            },
            { accountType: 'VAULT_ASSET', direction: 'CREDIT', amount: 50n },
          ],
        });
      },
      reingestBeforePause: async () => {
        if (depositIngested) return;
        depositIngested = true;
        await ledger.postEntry({
          vaultId,
          assetId,
          entryType: 'DEPOSIT',
          idempotencyKey: 'race-dep-30',
          referenceType: 'TEST',
          referenceId: 'dep-30',
          lines: [
            { accountType: 'VAULT_ASSET', direction: 'DEBIT', amount: 30n },
            {
              accountType: 'BENEFICIARY_AVAILABLE',
              beneficiaryId: alice.beneficiaryId,
              direction: 'CREDIT',
              amount: 30n,
            },
          ],
        });
      },
    });

    // Both sides of the simultaneous race settled cleanly -> 0 divergence, 0 false pauses!
    expect(withdrawalSettled).toBe(true);
    expect(depositIngested).toBe(true);
    expect(simultaneousRun.status).toBe('OK');
    expect(simultaneousRun.divergence).toBe('0');
    expect(pauseCalls).toBe(0);

    // 2. Real shortfall (-25) hit by TWO parallel reconciliation loops at once:
    // PostgreSQL advisory lock MUST serialize them so guardian pause() is submitted EXACTLY ONCE!
    onChainBal = 155n;
    const [[runA], [runB]] = await Promise.all([
      recon.runForVault(vaultId, {
        autoPauseOnDivergence: true,
        guardianSecret: guardian.secret(),
      }),
      recon.runForVault(vaultId, {
        autoPauseOnDivergence: true,
        guardianSecret: guardian.secret(),
      }),
    ]);

    expect(pauseCalls).toBe(1);
    const actions = [runA.actionTaken, runB.actionTaken].sort();
    expect(actions).toEqual(['ALERT_OPENED', 'VAULT_PAUSED']);
  });
});
