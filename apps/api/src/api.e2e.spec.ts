import 'reflect-metadata';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Keypair } from '@stellar/stellar-sdk';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  IngestionService,
  ReconciliationService,
  type StellarRpcAdapter,
  WithdrawalService,
} from '@omnibus/shared';
import { runMigrations } from '../../../db/migrate.js';
import { AppModule } from './app.module.js';
import { OmnibusContext } from './omnibus.context.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://omnibus:omnibus@127.0.0.1:5432/omnibus_test';
const BASE_CONTRACT_ID = 'CDKGKJDY66HNUDZ67YG3UENI4R6MZQSMEEJVTTZ4U5KI5DGO75IW7FCL';
const XLM_SAC_ID = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

describe('OmniMux HTTP API E2E (NestJS + PostgreSQL 18 omnibus_test)', () => {
  let app: NestExpressApplication;
  let ctx: OmnibusContext;
  let baseUrl: string;
  let vaultId: string;
  let xlmAssetId: string;
  let mockOnChainBalance = 0n;
  let pauseCalled = false;

  const admin = Keypair.random();
  const operator = Keypair.random();
  const guardian = Keypair.random();
  const recipient = Keypair.random();

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.VAULT_CONTRACT_ID = BASE_CONTRACT_ID;
    process.env.VAULT_ADMIN_SECRET = admin.secret();
    process.env.VAULT_OPERATOR_SECRET = operator.secret();
    process.env.VAULT_GUARDIAN_SECRET = guardian.secret();
    process.env.AUTO_PAUSE_ON_DIVERGENCE = 'true';

    await runMigrations(TEST_DATABASE_URL, 'up', true);

    app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: false });
    app.useStaticAssets(resolve(__dirname, '../public'));
    await app.listen(0, '127.0.0.1');

    const address = app.getHttpServer().address();
    baseUrl = `http://127.0.0.1:${address.port}`;
    ctx = app.get(OmnibusContext);

    // Replace RPC adapter with deterministic mock for fast, offline HTTP E2E tests
    const mockRpc: StellarRpcAdapter = {
      getLatestLedger: async () => 9000,
      getVaultSacEvents: async () => ({ events: [], latestLedger: 9000 }),
      getSacBalance: async () => ({ balance: mockOnChainBalance, ledger: 9000 }),
      isRequestUsed: async () => false,
      getVaultConfig: async () => ({
        admin: admin.publicKey(),
        operator: operator.publicKey(),
        guardian: guardian.publicKey(),
        paused: pauseCalled,
        maxRequestTtlLedgers: 200,
      }),
      getTransactionStatus: async () => ({ status: 'SUCCESS', ledger: 9001 }),
      submitVaultPayout: async () => ({
        outcome: 'CONFIRMED',
        txHash: 'e2e-payout-tx-hash',
        ledger: 9001,
      }),
      submitVaultPause: async () => {
        pauseCalled = true;
        return { txHash: 'e2e-pause-tx', ledger: 9002 };
      },
      submitVaultUnpause: async () => {
        pauseCalled = false;
        return { txHash: 'e2e-unpause-tx', ledger: 9003 };
      },
    };

    // Wire mocked RPC into services cleanly
    (ctx as unknown as { rpc: StellarRpcAdapter }).rpc = mockRpc;
    (ctx as unknown as { ingestion: IngestionService }).ingestion = new IngestionService(
      ctx.db,
      ctx.ledger,
      mockRpc,
    );
    (ctx as unknown as { withdrawals: WithdrawalService }).withdrawals = new WithdrawalService(
      ctx.db,
      ctx.ledger,
      mockRpc,
    );
    (ctx as unknown as { reconciliation: ReconciliationService }).reconciliation =
      new ReconciliationService(ctx.db, ctx.ledger, mockRpc);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    mockOnChainBalance = 0n;
    pauseCalled = false;
    await ctx.db.query(`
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

    const vRes = await ctx.db.query<{ id: string }>(
      `INSERT INTO vaults (network, name, contract_id, admin_address, operator_address, guardian_address, next_muxed_id)
       VALUES ('testnet', 'omnimux-e2e', $1, $2, $3, $4, 1001)
       RETURNING id`,
      [BASE_CONTRACT_ID, admin.publicKey(), operator.publicKey(), guardian.publicKey()],
    );
    vaultId = vRes.rows[0].id;

    const aRes = await ctx.db.query<{ id: string }>(
      `INSERT INTO assets (vault_id, code, sac_contract_id, decimals, max_payout_per_tx, max_payout_per_window, window_seconds)
       VALUES ($1, 'XLM', $2, 7, 500000000, 800000000, 3600)
       RETURNING id`,
      [vaultId, XLM_SAC_ID],
    );
    xlmAssetId = aRes.rows[0].id;
  });

  it('serves the Operations Console HTML on GET / and health on GET /v1/health', async () => {
    const htmlRes = await fetch(`${baseUrl}/`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain('OmniMux');
    expect(html).toContain('dialog-beneficiary');

    const healthRes = await fetch(`${baseUrl}/v1/health`);
    expect(healthRes.status).toBe(200);
    const health = await healthRes.json();
    expect(health).toMatchObject({
      status: 'ok',
      vaultContractId: BASE_CONTRACT_ID,
      latestLedger: 9000,
    });
  });

  it('provisions beneficiaries, enforces duplicate conflict, processes deposits, withdrawals, and reconciliation alerts via HTTP', async () => {
    // 1. Create beneficiary Alice
    const createRes = await fetch(`${baseUrl}/v1/beneficiaries`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ externalRef: 'alice-e2e', displayName: 'Alice E2E' }),
    });
    expect(createRes.status).toBe(201);
    const alice = await createRes.json();
    expect(alice.virtualAccount.muxedId).toBe('1001');
    expect(alice.virtualAccount.wAddress.startsWith('W')).toBe(true);

    // Duplicate externalRef -> 409 Conflict
    const dupRes = await fetch(`${baseUrl}/v1/beneficiaries`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ externalRef: 'alice-e2e', displayName: 'Alice Dup' }),
    });
    expect(dupRes.status).toBe(409);

    // 2. Credit Alice via ingestion + add unassigned direct deposit
    await ctx.ingestion.processRawEvent({
      network: 'testnet',
      vaultId,
      vaultContractId: BASE_CONTRACT_ID,
      assetId: xlmAssetId,
      rawEvent: {
        id: 'http-ev-1',
        ledger: 8990,
        txHash: 'http-tx-1',
        contractId: XLM_SAC_ID,
        topicsDecoded: ['transfer', 'GSENDER', BASE_CONTRACT_ID, 'native'],
        valueSwitch: 'scvMap',
        valueDecoded: { amount: 1000n, to_muxed_id: 1001n },
      },
    });
    await ctx.ingestion.processRawEvent({
      network: 'testnet',
      vaultId,
      vaultContractId: BASE_CONTRACT_ID,
      assetId: xlmAssetId,
      rawEvent: {
        id: 'http-ev-2',
        ledger: 8991,
        txHash: 'http-tx-2',
        contractId: XLM_SAC_ID,
        topicsDecoded: ['transfer', 'GSENDER', BASE_CONTRACT_ID, 'native'],
        valueSwitch: 'scvI128',
        valueDecoded: 250n,
      },
    });
    mockOnChainBalance = 1250n;

    // 3. Verify GET /v1/deposits/unassigned & assign to Alice
    const unassignedRes = await fetch(`${baseUrl}/v1/deposits/unassigned`);
    expect(unassignedRes.status).toBe(200);
    const unassignedBody = await unassignedRes.json();
    expect(unassignedBody.unassignedDeposits).toHaveLength(1);
    const depId = unassignedBody.unassignedDeposits[0].id;

    const assignRes = await fetch(`${baseUrl}/v1/deposits/unassigned/${depId}/assign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ beneficiaryId: alice.beneficiaryId }),
    });
    expect(assignRes.status).toBe(200);

    // 4. Withdrawal validations: missing Idempotency-Key -> 400; insufficient balance -> 422
    const noKeyRes = await fetch(`${baseUrl}/v1/withdrawals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        beneficiaryId: alice.beneficiaryId,
        assetCode: 'XLM',
        destinationAddress: recipient.publicKey(),
        amount: '100',
      }),
    });
    expect(noKeyRes.status).toBe(400);

    const tooMuchRes = await fetch(`${baseUrl}/v1/withdrawals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'k-too-much' },
      body: JSON.stringify({
        beneficiaryId: alice.beneficiaryId,
        assetCode: 'XLM',
        destinationAddress: recipient.publicKey(),
        amount: '999999',
      }),
    });
    expect(tooMuchRes.status).toBe(422);

    // Valid withdrawal + idempotent replay
    const wd1 = await fetch(`${baseUrl}/v1/withdrawals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'k-valid-1' },
      body: JSON.stringify({
        beneficiaryId: alice.beneficiaryId,
        assetCode: 'XLM',
        destinationAddress: recipient.publicKey(),
        amount: '400',
      }),
    });
    expect(wd1.status).toBe(201);
    const wd1Json = await wd1.json();
    expect(wd1Json.status).toBe('CONFIRMED');

    const wd1Replay = await fetch(`${baseUrl}/v1/withdrawals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'k-valid-1' },
      body: JSON.stringify({
        beneficiaryId: alice.beneficiaryId,
        assetCode: 'XLM',
        destinationAddress: recipient.publicKey(),
        amount: '400',
      }),
    });
    const wd1ReplayJson = await wd1Replay.json();
    expect(wd1ReplayJson.id).toBe(wd1Json.id);

    // 5. Controlled divergence -> reconciliation triggers guardian pause & creates alert
    mockOnChainBalance = 900n; // ledger asset is 850 (1250 - 400) -> +50 divergence
    const reconRes = await fetch(`${baseUrl}/v1/reconciliation/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoPause: true }),
    });
    expect(reconRes.status).toBe(200);
    const reconJson = await reconRes.json();
    expect(reconJson.results[0].status).toBe('DIVERGENCE_DETECTED');
    expect(reconJson.results[0].actionTaken).toBe('VAULT_PAUSED');
    expect(pauseCalled).toBe(true);

    const alertsRes = await fetch(`${baseUrl}/v1/reconciliation/alerts`);
    const alertsJson = await alertsRes.json();
    expect(alertsJson.alerts).toHaveLength(1);
    expect(alertsJson.alerts[0].severity).toBe('CRITICAL');
  });
});

