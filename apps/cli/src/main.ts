import { config as loadDotenv } from 'dotenv';
import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  Address,
  Asset,
  Contract,
  Keypair,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  type xdr,
} from '@stellar/stellar-sdk';
import {
  Database,
  IngestionService,
  InsufficientBalanceError,
  LedgerService,
  ReconciliationService,
  SorobanRpcClient,
  UINT64_MAX,
  VirtualAccountsService,
  WithdrawalService,
  decodeMuxedContractAddress,
  encodeMuxedContractAddress,
  fundTestnetAccount,
  loadConfig,
  signPqUnpause,
  signTier2PayoutPq,
} from '@omnibus/shared';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '../../..');
loadDotenv({ path: resolve(ROOT_DIR, '.env'), override: true });

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : undefined;
}

async function apiRequest(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // keep raw text
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${method} ${path}: ${JSON.stringify(parsed)}`);
  }
  return parsed;
}

async function submitClassicTx(
  rpcClient: SorobanRpcClient,
  networkPassphrase: string,
  source: Keypair,
  signers: Keypair[],
  ops: xdr.Operation[],
): Promise<{ txHash: string; ledger: number }> {
  const account = await rpcClient.server.getAccount(source.publicKey());
  const builder = new TransactionBuilder(account, {
    fee: '100000',
    networkPassphrase,
  });
  for (const op of ops) builder.addOperation(op);
  const tx = builder.setTimeout(60).build();
  tx.sign(...signers);

  const sent = await rpcClient.server.sendTransaction(tx);
  if (sent.status === 'ERROR') {
    throw new Error(`Classic tx ERROR: ${sent.errorResult?.toXDR('base64') ?? 'unknown'}`);
  }
  for (let i = 0; i < 40; i++) {
    const res = await rpcClient.server.getTransaction(sent.hash);
    if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return { txHash: sent.hash, ledger: res.ledger };
    }
    if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Classic tx FAILED (${sent.hash})`);
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`Timeout waiting for classic tx ${sent.hash}`);
}

async function submitSacTransfer(
  rpcClient: SorobanRpcClient,
  networkPassphrase: string,
  sacContractId: string,
  sender: Keypair,
  toAddress: string,
  amount: bigint,
): Promise<{ txHash: string; ledger: number }> {
  const sac = new Contract(sacContractId);
  const account = await rpcClient.server.getAccount(sender.publicKey());
  const built = new TransactionBuilder(account, {
    fee: '100000',
    networkPassphrase,
  })
    .addOperation(
      sac.call(
        'transfer',
        Address.fromString(sender.publicKey()).toScVal(),
        Address.fromString(toAddress).toScVal(),
        nativeToScVal(amount, { type: 'i128' }),
      ) as xdr.Operation,
    )
    .setTimeout(60)
    .build();

  const prepared = await rpcClient.server.prepareTransaction(built);
  prepared.sign(sender);
  const sent = await rpcClient.server.sendTransaction(prepared);
  if (sent.status === 'ERROR') {
    throw new Error(`SAC transfer ERROR: ${sent.errorResult?.toXDR('base64') ?? 'unknown'}`);
  }
  for (let i = 0; i < 40; i++) {
    const tx = await rpcClient.server.getTransaction(sent.hash);
    if (tx.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return { txHash: sent.hash, ledger: tx.ledger };
    }
    if (tx.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`SAC transfer FAILED (${sent.hash})`);
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`Timeout waiting for SAC transfer ${sent.hash}`);
}

export async function runBenchmark(count = 1_000_000, dbRows = 10_000) {
  const config = loadConfig();
  const baseContract =
    config.vaultContractId || 'CDNWA2Y6DGIPOO2A4NVNRBBKF3RDAQK3ZCDWB66UHY2L7U2TE6C7NRUW';

  console.log(`\n=== OmniMux Scale Benchmark: Off-Chain CAP-84 Encoding + Real PostgreSQL Persistence ===`);
  console.log(`Base OmnibusVault (C...): ${baseContract}`);

  // Part 1: Off-chain CAP-84 StrKey derivation (1,000,000 W-addresses)
  const t0 = performance.now();
  let sampleFirst = '';
  let sampleMid = '';
  let sampleLast = '';
  const mid = Math.floor(count / 2);

  for (let i = 1; i <= count; i++) {
    const w = encodeMuxedContractAddress(baseContract, BigInt(i));
    if (i === 1) sampleFirst = w;
    else if (i === mid) sampleMid = w;
    else if (i === count) sampleLast = w;
  }
  const encodeMs = performance.now() - t0;

  const sampleMax = encodeMuxedContractAddress(baseContract, UINT64_MAX);
  for (const [w, expectedId] of [
    [sampleFirst, 1n],
    [sampleMid, BigInt(mid)],
    [sampleLast, BigInt(count)],
    [sampleMax, UINT64_MAX],
  ] as Array<[string, bigint]>) {
    const dec = decodeMuxedContractAddress(w);
    if (dec.contractId !== baseContract || dec.muxedId !== expectedId) {
      throw new Error(`Round-trip mismatch for ${w}`);
    }
  }
  const rate = Math.round((count / encodeMs) * 1000);

  // Part 2: Real PostgreSQL 18 bulk provisioning + indexed (vault_id, muxed_id) lookup on isolated omnibus_test DB
  let pgMetrics: {
    rowsInserted: number;
    bulkInsertMs: number;
    indexedLookupP50Ms: number;
  } | null = null;

  const testDbUrl =
    process.env.TEST_DATABASE_URL ?? 'postgres://omnibus:omnibus@127.0.0.1:5432/omnibus_test';
  try {
    execSync(`pnpm exec tsx db/migrate.ts up "${testDbUrl}"`, { cwd: ROOT_DIR, stdio: 'ignore' });
    const db = new Database(testDbUrl);
    try {
      await db.query(`TRUNCATE TABLE virtual_accounts, beneficiaries, vaults CASCADE`);
      const vRes = await db.query<{ id: string }>(
        `INSERT INTO vaults (network, name, contract_id, admin_address, operator_address, guardian_address)
         VALUES ('testnet', 'bench-vault', $1, 'GADMIN', 'GOPER', 'GGUARD')
         RETURNING id`,
        [baseContract],
      );
      const vid = vRes.rows[0].id;

      const refs: string[] = [];
      const names: string[] = [];
      const ids: string[] = [];
      const addrs: string[] = [];
      for (let i = 1; i <= dbRows; i++) {
        const midId = BigInt(100_000 + i);
        refs.push(`user-${i}`);
        names.push(`User ${i}`);
        ids.push(midId.toString());
        addrs.push(encodeMuxedContractAddress(baseContract, midId));
      }

      const dbStart = performance.now();
      await db.withTransaction(async (client) => {
        await client.query(
          `WITH ins_ben AS (
             INSERT INTO beneficiaries (vault_id, external_ref, display_name)
             SELECT $1, r, n FROM UNNEST($2::text[], $3::text[]) AS t(r, n)
             RETURNING id, external_ref
           ),
           mapped AS (
             SELECT b.id AS ben_id, m.muxed_id, m.w_addr
             FROM ins_ben b
             JOIN UNNEST($2::text[], $4::numeric[], $5::text[]) AS m(r, muxed_id, w_addr)
               ON m.r = b.external_ref
           )
           INSERT INTO virtual_accounts (vault_id, beneficiary_id, muxed_id, w_address, status)
           SELECT $1, ben_id, muxed_id, w_addr, 'ACTIVE' FROM mapped`,
          [vid, refs, names, ids, addrs],
        );
      });
      const bulkInsertMs = performance.now() - dbStart;

      // Measure 50 indexed lookups by (vault_id, muxed_id) — hot path during event ingestion
      const lookupTimes: number[] = [];
      for (let k = 0; k < 50; k++) {
        const targetId = String(100_000 + Math.floor(((k + 1) * dbRows) / 51));
        const ls = performance.now();
        await db.query(
          `SELECT beneficiary_id, status FROM virtual_accounts WHERE vault_id = $1 AND muxed_id = $2`,
          [vid, targetId],
        );
        lookupTimes.push(performance.now() - ls);
      }
      lookupTimes.sort((a, b) => a - b);
      pgMetrics = {
        rowsInserted: dbRows,
        bulkInsertMs: Math.round(bulkInsertMs),
        indexedLookupP50Ms: Number(lookupTimes[Math.floor(lookupTimes.length / 2)].toFixed(3)),
      };
    } finally {
      await db.close();
    }
  } catch {
    pgMetrics = null;
  }

  console.table([
    {
      benchmark: `Off-chain CAP-84 W... encoding`,
      volume: `${count.toLocaleString('en-US')} addresses`,
      onChainCost: '0 XLM (1 contract)',
      result: `${(encodeMs / 1000).toFixed(2)}s (${rate.toLocaleString('en-US')} addr/s)`,
    },
    ...(pgMetrics
      ? [
          {
            benchmark: `PostgreSQL 18 persisted provisioning + B-tree lookup`,
            volume: `${pgMetrics.rowsInserted.toLocaleString('en-US')} rows`,
            onChainCost: '0 XLM',
            result: `${pgMetrics.bulkInsertMs}ms insert · p50 lookup ${pgMetrics.indexedLookupP50Ms}ms`,
          },
        ]
      : []),
    {
      benchmark: 'Baseline: 1 Soroban contract per user',
      volume: `${count.toLocaleString('en-US')} contracts`,
      onChainCost: `${count.toLocaleString('en-US')} deploys + rent`,
      result: 'Hours/days on-chain',
    },
  ]);

  return {
    count,
    baseContract,
    elapsedMs: Math.round(encodeMs),
    addressesPerSec: rate,
    onChainDeploymentsRequired: 1,
    marginalOnChainCostXlm: '0',
    sampleFirst,
    sampleLast,
    sampleUint64Max: sampleMax,
    postgresPersistenceBenchmark: pgMetrics,
  };
}

async function runDemo() {
  const config = loadConfig();
  if (
    !config.vaultContractId ||
    !config.vaultOperatorSecret ||
    !config.vaultAdminSecret ||
    !config.vaultGuardianSecret
  ) {
    throw new Error('Missing VAULT_* env vars. Run `pnpm deploy:vault` first.');
  }

  const db = new Database(config.databaseUrl);
  const rpcClient = new SorobanRpcClient(config.stellarRpcUrl, config.stellarNetworkPassphrase);
  const ledger = new LedgerService(db);
  const vaService = new VirtualAccountsService(db, ledger);
  const ingestion = new IngestionService(db, ledger, rpcClient);
  const withdrawals = new WithdrawalService(db, ledger, rpcClient);
  const reconciliation = new ReconciliationService(db, ledger, rpcClient);

  const hasTusdc = Boolean(config.tusdcSacContractId && config.tusdcIssuerSecret);
  const hasPq = Boolean(config.vaultPqSecretSeedHex);

  const evidence: Record<string, unknown> = {
    project: 'OmniMux',
    protocol: 'Stellar Protocol 30 (Bell) — CAP-84 + ML-DSA-44 Post-Quantum',
    executedAt: new Date().toISOString(),
    network: config.stellarNetwork,
    vaultContractId: config.vaultContractId,
    sacContractId: config.sacContractId,
    tusdcSacContractId: config.tusdcSacContractId || null,
    coldWalletAddress: config.vaultColdWalletAddress || null,
  };

  try {
    console.log('\n=== OmniMux — Live Stellar Testnet E2E Demo (Protocol 30: CAP-84 + ML-DSA-44) ===');
    const vaultRes = await db.query<{ id: string }>(
      `SELECT id FROM vaults WHERE contract_id = $1`,
      [config.vaultContractId],
    );
    const vaultId = vaultRes.rows[0]?.id;
    if (!vaultId) {
      throw new Error(`Vault ${config.vaultContractId} not found in DB`);
    }

    // 1. Provision 3 beneficiaries via lock-free PG sequence
    const suffix = Date.now().toString().slice(-5);
    console.log('\n[1/8] Provisioning Alice, Bruno, and Carla with CAP-84 W... addresses...');
    const alice = await vaService.createBeneficiaryWithVirtualAccount(vaultId, `alice-${suffix}`, 'Alice');
    const bruno = await vaService.createBeneficiaryWithVirtualAccount(vaultId, `bruno-${suffix}`, 'Bruno');
    const carla = await vaService.createBeneficiaryWithVirtualAccount(vaultId, `carla-${suffix}`, 'Carla');
    console.table([
      { name: 'Alice', muxedId: alice.virtualAccount.muxedId, wAddress: alice.virtualAccount.wAddress },
      { name: 'Bruno', muxedId: bruno.virtualAccount.muxedId, wAddress: bruno.virtualAccount.wAddress },
      { name: 'Carla', muxedId: carla.virtualAccount.muxedId, wAddress: carla.virtualAccount.wAddress },
    ]);
    evidence.beneficiaries = {
      alice: alice.virtualAccount,
      bruno: bruno.virtualAccount,
      carla: carla.virtualAccount,
    };

    // 2. Real Testnet SAC deposits (XLM + tUSDC to Alice's SAME W... address!)
    console.log(
      `\n[2/8] Sending real SAC deposits on Testnet (Alice 150 XLM + 250 tUSDC on SAME W..., Bruno 60 XLM, Carla 40 XLM, 10 XLM direct C...)...`,
    );
    const depositor = Keypair.random();
    const payoutRecipient = Keypair.random();
    await Promise.all([
      fundTestnetAccount(depositor.publicKey(), rpcClient),
      fundTestnetAccount(payoutRecipient.publicKey(), rpcClient),
    ]);

    const txDepAliceXlm = await submitSacTransfer(
      rpcClient,
      config.stellarNetworkPassphrase,
      config.sacContractId,
      depositor,
      alice.virtualAccount.wAddress,
      1_500_000_000n, // 150 XLM (enough for hot + Tier-2 ML-DSA-44 75 XLM payout!)
    );
    const txDepBrunoXlm = await submitSacTransfer(
      rpcClient,
      config.stellarNetworkPassphrase,
      config.sacContractId,
      depositor,
      bruno.virtualAccount.wAddress,
      600_000_000n, // 60 XLM
    );
    const txDepCarlaXlm = await submitSacTransfer(
      rpcClient,
      config.stellarNetworkPassphrase,
      config.sacContractId,
      depositor,
      carla.virtualAccount.wAddress,
      400_000_000n, // 40 XLM
    );
    const txDepUnassigned = await submitSacTransfer(
      rpcClient,
      config.stellarNetworkPassphrase,
      config.sacContractId,
      depositor,
      config.vaultContractId,
      100_000_000n, // 10 XLM direct to C... (unassigned quarantine)
    );

    let txDepAliceTusdc: { txHash: string; ledger: number } | null = null;
    if (hasTusdc) {
      const tusdcIssuer = Keypair.fromSecret(config.tusdcIssuerSecret);
      const tusdcAsset = new Asset('tUSDC', tusdcIssuer.publicKey());

      await submitClassicTx(
        rpcClient,
        config.stellarNetworkPassphrase,
        depositor,
        [depositor, payoutRecipient, tusdcIssuer],
        [
          Operation.changeTrust({ asset: tusdcAsset, source: depositor.publicKey() }),
          Operation.changeTrust({ asset: tusdcAsset, source: payoutRecipient.publicKey() }),
          Operation.payment({
            destination: depositor.publicKey(),
            asset: tusdcAsset,
            amount: '500.0000000',
            source: tusdcIssuer.publicKey(),
          }),
        ],
      );

      txDepAliceTusdc = await submitSacTransfer(
        rpcClient,
        config.stellarNetworkPassphrase,
        config.tusdcSacContractId,
        depositor,
        alice.virtualAccount.wAddress,
        2_500_000_000n, // 250 tUSDC
      );
    }

    evidence.deposits = {
      txDepAliceXlm,
      txDepAliceTusdc,
      txDepBrunoXlm,
      txDepCarlaXlm,
      txDepUnassigned,
    };

    // 3. Multi-asset ingestion + idempotent replay
    console.log('\n[3/8] Running multi-asset ingestion (pass 1) + idempotent replay (pass 2)...');
    const startLedger = Math.min(
      txDepAliceXlm.ledger,
      txDepBrunoXlm.ledger,
      txDepCarlaXlm.ledger,
      txDepUnassigned.ledger,
    );
    const ingestPass1 = await ingestion.ingestVaultOnce(vaultId);
    const ingestReplay = await ingestion.ingestVaultOnce(vaultId, startLedger);
    if (ingestReplay.creditedCount !== 0 || ingestReplay.unassignedCount !== 0) {
      throw new Error('Idempotency violation on replay!');
    }
    evidence.ingestion = { ingestPass1, ingestReplay };

    // 4. Healthy multi-asset reconciliation
    console.log('\n[4/8] Running multi-asset reconciliation in healthy state...');
    const reconHealthy = await reconciliation.runForVault(vaultId, {
      autoPauseOnDivergence: config.autoPauseOnDivergence,
      guardianSecret: config.vaultGuardianSecret,
    });
    console.table(
      reconHealthy.map((r) => ({
        asset: r.assetCode,
        onChain: r.onChainBalance,
        ledgerAsset: r.ledgerAssetBalance,
        available: r.totalAvailable,
        unassigned: r.totalUnassigned,
        divergence: r.divergence,
        status: r.status,
      })),
    );
    evidence.reconHealthy = reconHealthy;

    // 5. Tier-1 hot policies + Tier-2 ML-DSA-44 Post-Quantum Dual-Control Payout!
    console.log('\n[5/8] Testing Tier-1 hot policies + Tier-2 ML-DSA-44 Post-Quantum payout on Protocol 30...');
    const wdValidXlm = await withdrawals.createAndExecuteWithdrawal({
      vaultId,
      assetCode: 'XLM',
      beneficiaryId: alice.beneficiaryId,
      destinationAddress: payoutRecipient.publicKey(),
      amount: 300_000_000n, // 30 XLM
      idempotencyKey: `demo-valid-xlm-${suffix}`,
      operatorSecret: config.vaultOperatorSecret,
      validTtlLedgers: 60,
    });
    console.log('Tier-1 XLM payout (30 XLM):', { status: wdValidXlm.status, txHash: wdValidXlm.txHash });

    // 75 XLM > 50 XLM hot cap -> REJECTED by Tier-1 hot policy!
    const wdOverTx = await withdrawals.createAndExecuteWithdrawal({
      vaultId,
      assetCode: 'XLM',
      beneficiaryId: alice.beneficiaryId,
      destinationAddress: payoutRecipient.publicKey(),
      amount: 750_000_000n, // 75 XLM > 50 XLM hot limit
      idempotencyKey: `demo-over-tx-${suffix}`,
      operatorSecret: config.vaultOperatorSecret,
      validTtlLedgers: 60,
    });
    console.log('Tier-1 hot attempt (75 > 50 XLM) BLOCKED:', {
      status: wdOverTx.status,
      failureCode: wdOverTx.failureCode,
    });

    // SAME 75 XLM payout approved with FIPS 204 ML-DSA-44 post-quantum signature -> CONFIRMED on-chain!
    let wdTier2Pq: { status: string; txHash: string | null } | null = null;
    if (hasPq) {
      const pqWd = await withdrawals.createAndExecuteWithdrawal({
        vaultId,
        assetCode: 'XLM',
        beneficiaryId: alice.beneficiaryId,
        destinationAddress: payoutRecipient.publicKey(),
        amount: 750_000_000n, // 75 XLM (above 50 hot cap, inside 200 Tier-2 ML-DSA cap!)
        idempotencyKey: `demo-tier2-pq-${suffix}`,
        operatorSecret: config.vaultOperatorSecret,
        validTtlLedgers: 60,
        pqSeedHex: config.vaultPqSecretSeedHex,
      });
      wdTier2Pq = { status: pqWd.status, txHash: pqWd.txHash };
      console.log('Tier-2 ML-DSA-44 Post-Quantum payout (75 XLM) CONFIRMED on-chain:', wdTier2Pq);
      if (pqWd.status !== 'CONFIRMED') {
        throw new Error(`Tier-2 ML-DSA-44 payout failed: ${JSON.stringify(pqWd)}`);
      }
    }

    const wdWindow1 = await withdrawals.createAndExecuteWithdrawal({
      vaultId,
      assetCode: 'XLM',
      beneficiaryId: bruno.beneficiaryId,
      destinationAddress: payoutRecipient.publicKey(),
      amount: 400_000_000n, // 40 XLM -> hot window 70/80
      idempotencyKey: `demo-window-1-${suffix}`,
      operatorSecret: config.vaultOperatorSecret,
      validTtlLedgers: 60,
    });
    console.log('Second Tier-1 XLM payout (40 XLM -> window 70/80):', {
      status: wdWindow1.status,
      txHash: wdWindow1.txHash,
    });

    const wdOverWindow = await withdrawals.createAndExecuteWithdrawal({
      vaultId,
      assetCode: 'XLM',
      beneficiaryId: carla.beneficiaryId,
      destinationAddress: payoutRecipient.publicKey(),
      amount: 200_000_000n, // 70 + 20 > 80 XLM/hr
      idempotencyKey: `demo-over-window-${suffix}`,
      operatorSecret: config.vaultOperatorSecret,
      validTtlLedgers: 60,
    });
    console.log('Over XLM fixed-window cap (70+20 > 80 XLM/hr):', {
      status: wdOverWindow.status,
      failureCode: wdOverWindow.failureCode,
    });

    let wdValidTusdc: { status: string; txHash: string | null } | null = null;
    if (hasTusdc) {
      const wdT = await withdrawals.createAndExecuteWithdrawal({
        vaultId,
        assetCode: 'tUSDC',
        beneficiaryId: alice.beneficiaryId,
        destinationAddress: payoutRecipient.publicKey(),
        amount: 1_500_000_000n, // 150 tUSDC (independent policy!)
        idempotencyKey: `demo-valid-tusdc-${suffix}`,
        operatorSecret: config.vaultOperatorSecret,
        validTtlLedgers: 60,
      });
      wdValidTusdc = { status: wdT.status, txHash: wdT.txHash };
      console.log('Independent tUSDC payout (150 tUSDC):', wdValidTusdc);
    }

    // 6. Concurrent reservation race test on Bruno
    console.log('\n[6/8] Testing concurrent withdrawal reservations on Bruno (20 XLM left, 2x 15 XLM)...');
    const conc = await Promise.allSettled([
      withdrawals.reserveWithdrawal({
        vaultId,
        assetCode: 'XLM',
        beneficiaryId: bruno.beneficiaryId,
        destinationAddress: payoutRecipient.publicKey(),
        amount: 150_000_000n,
        idempotencyKey: `demo-conc-1-${suffix}`,
      }),
      withdrawals.reserveWithdrawal({
        vaultId,
        assetCode: 'XLM',
        beneficiaryId: bruno.beneficiaryId,
        destinationAddress: payoutRecipient.publicKey(),
        amount: 150_000_000n,
        idempotencyKey: `demo-conc-2-${suffix}`,
      }),
    ]);
    const concFulfilled = conc.filter((r) => r.status === 'fulfilled');
    const concRejected = conc.filter((r) => r.status === 'rejected');
    console.log('Concurrency result:', {
      reserved: concFulfilled.length,
      rejectedInsufficient: concRejected.filter(
        (r) => (r as PromiseRejectedResult).reason instanceof InsufficientBalanceError,
      ).length,
    });
    if (concFulfilled[0]?.status === 'fulfilled') {
      await withdrawals.finalizeFailedRelease(
        concFulfilled[0].value.withdrawal.id,
        null,
        'DEMO_CLEANUP',
        'Released synthetic concurrency reservation',
      );
    }

    // 7. Cold wallet sweep + Controlled divergence -> Guardian pause() -> Post-Quantum ML-DSA-44 unpause_pq()!
    console.log('\n[7/8] Testing Cold Wallet Sweep + Controlled Divergence -> Guardian Pause -> ML-DSA-44 Post-Quantum Unpause...');
    // First demonstrate allowlisted cold-wallet sweep (10 XLM swept to cold_wallet, creating a controlled -10 XLM shortfall in vault until accounted)
    let coldSweepTxHash: string | null = null;
    if (config.vaultColdWalletAddress) {
      const latestL = await rpcClient.getLatestLedger();
      const sweepRes = await rpcClient.submitVaultSweepToCold({
        vaultContractId: config.vaultContractId,
        operatorSecret: config.vaultOperatorSecret,
        requestIdHex: randomBytes(32).toString('hex'),
        sacContractId: config.sacContractId,
        amount: 100_000_000n, // 10 XLM swept to allowlisted cold_wallet
        validUntilLedger: latestL + 60,
      });
      if (sweepRes.outcome !== 'CONFIRMED') {
        throw new Error(`Cold wallet sweep failed: ${JSON.stringify(sweepRes)}`);
      }
      coldSweepTxHash = sweepRes.txHash ?? null;
      console.log('Allowlisted Cold Wallet Sweep (10 XLM) CONFIRMED:', coldSweepTxHash);
    }

    // Because 10 XLM was swept out on-chain without a ledger debit, reconciliation detects a real NEGATIVE SHORTFALL (-10 XLM) and immediately fires guardian pause()!
    const reconDivAll = await reconciliation.runForVault(vaultId, {
      autoPauseOnDivergence: true,
      pauseOnPositiveDivergence: false, // DoS-safe default!
      guardianSecret: config.vaultGuardianSecret,
    });
    const reconDiv = reconDivAll.find((r) => r.assetCode === 'XLM') ?? reconDivAll[0];
    console.log('Shortfall divergence reconciliation result:', {
      status: reconDiv.status,
      divergence: reconDiv.divergence,
      actionTaken: reconDiv.actionTaken,
      pauseTxHash: reconDiv.pauseTxHash,
    });
    if (reconDiv.actionTaken !== 'VAULT_PAUSED') {
      throw new Error(`Expected VAULT_PAUSED on shortfall, got ${JSON.stringify(reconDiv)}`);
    }

    const wdWhilePaused = await withdrawals.createAndExecuteWithdrawal({
      vaultId,
      assetCode: 'XLM',
      beneficiaryId: carla.beneficiaryId,
      destinationAddress: payoutRecipient.publicKey(),
      amount: 50_000_000n,
      idempotencyKey: `demo-paused-${suffix}`,
      operatorSecret: config.vaultOperatorSecret,
      validTtlLedgers: 60,
    });
    console.log('Payout while paused:', {
      status: wdWhilePaused.status,
      failureCode: wdWhilePaused.failureCode,
    });

    // Return the swept 10 XLM directly from the allowlisted cold wallet back into the vault.
    // Ingestion classifies direct inflows from vault.cold_wallet_address as COLD_REPLENISHMENT
    // (audited in chain_events without creating a synthetic customer unassigned_deposits row).
    if (!config.vaultColdWalletSecret) {
      throw new Error('VAULT_COLD_WALLET_SECRET is required in .env to return swept Testnet funds');
    }
    const coldWalletKp = Keypair.fromSecret(config.vaultColdWalletSecret);
    const coldReturnTx = await submitSacTransfer(
      rpcClient,
      config.stellarNetworkPassphrase,
      config.sacContractId,
      coldWalletKp,
      config.vaultContractId,
      100_000_000n, // 10 XLM cold replenishment back into omnibus vault
    );
    console.log('Cold Wallet Replenishment (10 XLM) CONFIRMED:', coldReturnTx.txHash);

    const ingestReplenish = await ingestion.ingestVaultOnce(vaultId);
    console.log('Replenishment ingestion stats (expected 0 new unassigned rows):', ingestReplenish);

    // Verify 1:1 accounting integrity: UNASSIGNED_LIABILITY must match OPEN unassigned_deposits rows exactly
    const openUnassigned = await db.query<{ cnt: string; total: string }>(
      `SELECT COUNT(*)::text AS cnt, COALESCE(SUM(amount), 0)::text AS total
       FROM unassigned_deposits
       WHERE vault_id = $1 AND status = 'OPEN'`,
      [vaultId],
    );
    if (openUnassigned.rows[0]?.cnt !== '1' || openUnassigned.rows[0]?.total !== '100000000') {
      throw new Error(
        `Accounting mismatch: expected exactly 1 OPEN unassigned deposit of 10 XLM, got ${JSON.stringify(openUnassigned.rows[0])}`,
      );
    }

    // Unpause using Protocol 30 ML-DSA-44 offline pre-signed signature (NO hot admin key needed!)
    let pqUnpauseTxHash: string;
    if (hasPq) {
      const latestL = await rpcClient.getLatestLedger();
      const nonceHex = randomBytes(32).toString('hex');
      const validUntilLedger = latestL + 60;
      const offlineSigBytes = signPqUnpause({
        networkPassphrase: config.stellarNetworkPassphrase,
        vaultContractId: config.vaultContractId,
        nonceHex,
        validUntilLedger,
        pqSeedHex: config.vaultPqSecretSeedHex,
      });
      const pqUnpauseTx = await rpcClient.submitVaultUnpausePq({
        vaultContractId: config.vaultContractId,
        submitterSecret: config.vaultOperatorSecret,
        nonceHex,
        validUntilLedger,
        pqSignatureHex: Buffer.from(offlineSigBytes).toString('hex'),
      });
      pqUnpauseTxHash = pqUnpauseTx.txHash;
      console.log(
        'Vault recovered via offline-signed ML-DSA-44 Post-Quantum unpause_pq() tx:',
        pqUnpauseTxHash,
      );
    } else {
      const unpauseTx = await rpcClient.submitVaultUnpause({
        vaultContractId: config.vaultContractId,
        adminSecret: config.vaultAdminSecret,
      });
      pqUnpauseTxHash = unpauseTx.txHash;
    }
    await db.query(`UPDATE vaults SET is_paused = FALSE WHERE id = $1`, [vaultId]);

    const reconFinal = await reconciliation.runForVault(vaultId, {
      autoPauseOnDivergence: true,
      pauseOnPositiveDivergence: false,
      reingestBeforePause: () => ingestion.ingestVaultOnce(vaultId),
      reconcileWithdrawalsBeforePause: () => withdrawals.reconcilePendingWithdrawals(),
      guardianSecret: config.vaultGuardianSecret,
    });
    console.log('Final multi-asset reconciliation after PQ recovery:', reconFinal.map((r) => ({
      asset: r.assetCode,
      status: r.status,
      divergence: r.divergence,
      onChain: r.onChainBalance,
    })));
    for (const r of reconFinal) {
      if (r.divergence !== '0' || !r.accountingBalanced) {
        throw new Error(`Expected final 0 divergence for ${r.assetCode}, got ${JSON.stringify(r)}`);
      }
    }

    evidence.withdrawals = {
      wdValidXlm: { status: wdValidXlm.status, txHash: wdValidXlm.txHash },
      wdOverTx: { status: wdOverTx.status, failureCode: wdOverTx.failureCode },
      wdTier2Pq,
      wdWindow1: { status: wdWindow1.status, txHash: wdWindow1.txHash },
      wdOverWindow: { status: wdOverWindow.status, failureCode: wdOverWindow.failureCode },
      wdValidTusdc,
      coldSweepTxHash,
      coldReturnTxHash: coldReturnTx.txHash,
      concurrency: { reserved: concFulfilled.length, rejected: concRejected.length },
    };

    evidence.circuitBreaker = {
      reconDiv,
      wdWhilePaused: { status: wdWhilePaused.status, failureCode: wdWhilePaused.failureCode },
      pqUnpauseTxHash,
      reconFinal,
    };

    // 8. Scale Benchmark (1M off-chain CAP-84 + 10k real Postgres persistence & lookup)
    console.log('\n[8/8] Running Scale Benchmark...');
    evidence.benchmark = await runBenchmark(1_000_000, 10_000);

    const outPath = resolve(ROOT_DIR, 'docs/demo-evidence.json');
    writeFileSync(outPath, JSON.stringify(evidence, null, 2));
    console.log(`\n✅ Full Protocol 30 (CAP-84 + ML-DSA-44) Multi-Asset Testnet Demo PASSED!`);
    console.log(`🔎 Stellar Expert (Vault): https://stellar.expert/explorer/testnet/contract/${config.vaultContractId}`);
    console.log(`📄 Evidence saved to: docs/demo-evidence.json`);
  } finally {
    await db.close();
  }
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const args = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs;
  const cmd = args[0];
  const sub = args[1];
  const config = loadConfig();
  const baseUrl = config.apiBaseUrl;

  if (cmd === 'demo') {
    await runDemo();
    return;
  }

  if (cmd === 'benchmark') {
    const count = Number(getFlag(args, '--count') ?? '1000000');
    const dbRows = Number(getFlag(args, '--db-rows') ?? '10000');
    await runBenchmark(count, dbRows);
    return;
  }

  if (cmd === 'vault' && sub === 'status') {
    console.log(JSON.stringify(await apiRequest(baseUrl, 'GET', '/v1/vault'), null, 2));
    return;
  }

  const opAuth: Record<string, string> = config.apiOperatorKey
    ? { 'X-API-Key': config.apiOperatorKey }
    : {};
  const guardAuth: Record<string, string> = config.apiGuardianKey
    ? { 'X-API-Key': config.apiGuardianKey }
    : {};
  const adminAuth: Record<string, string> = config.apiAdminKey
    ? { 'X-API-Key': config.apiAdminKey }
    : {};

  if (cmd === 'pq-sign') {
    const pqSeedHex = getFlag(args, '--seed') ?? config.vaultPqSecretSeedHex;
    if (!pqSeedHex) {
      throw new Error('Provide --seed <64-hex> or set VAULT_PQ_SECRET_SEED_HEX for offline ML-DSA-44 signing');
    }
    const vaultContractId = getFlag(args, '--vault') ?? config.vaultContractId;
    if (!vaultContractId) {
      throw new Error('Provide --vault <C...> or set VAULT_CONTRACT_ID');
    }
    if (sub === 'unpause') {
      const nonceHex = getFlag(args, '--nonce') ?? randomBytes(32).toString('hex');
      const validUntilLedger = Number(getFlag(args, '--valid-until'));
      if (!Number.isInteger(validUntilLedger) || validUntilLedger <= 0) {
        throw new Error('Usage: cli pq-sign unpause --valid-until <ledger> [--nonce <64-hex>] [--vault <C..>]');
      }
      const sigBytes = signPqUnpause({
        networkPassphrase: config.stellarNetworkPassphrase,
        vaultContractId,
        nonceHex,
        validUntilLedger,
        pqSeedHex,
      });
      console.log(
        JSON.stringify(
          {
            action: 'unpause_pq',
            networkPassphrase: config.stellarNetworkPassphrase,
            vaultContractId,
            nonceHex,
            validUntilLedger,
            pqSignatureHex: Buffer.from(sigBytes).toString('hex'),
          },
          null,
          2,
        ),
      );
      return;
    }
    if (sub === 'payout') {
      const requestIdHex = getFlag(args, '--request-id');
      const sacContractId = getFlag(args, '--asset') ?? config.sacContractId;
      const destinationAddress = getFlag(args, '--to');
      const amountRaw = getFlag(args, '--amount');
      const validUntilLedger = Number(getFlag(args, '--valid-until'));
      if (!requestIdHex || !destinationAddress || !amountRaw || !Number.isInteger(validUntilLedger)) {
        throw new Error(
          'Usage: cli pq-sign payout --request-id <64-hex> --asset <C..> --to <G..|C..> --amount <int> --valid-until <ledger>',
        );
      }
      const sigBytes = signTier2PayoutPq({
        networkPassphrase: config.stellarNetworkPassphrase,
        vaultContractId,
        requestIdHex,
        sacContractId,
        destinationAddress,
        amount: BigInt(amountRaw),
        validUntilLedger,
        pqSeedHex,
      });
      console.log(
        JSON.stringify(
          {
            action: 'payout_pq_approved',
            networkPassphrase: config.stellarNetworkPassphrase,
            vaultContractId,
            requestIdHex,
            sacContractId,
            destinationAddress,
            amount: amountRaw,
            validUntilLedger,
            pqSignatureHex: Buffer.from(sigBytes).toString('hex'),
          },
          null,
          2,
        ),
      );
      return;
    }
    throw new Error('Usage: cli pq-sign <unpause|payout> ...');
  }

  if (cmd === 'pause') {
    const reasonCode = getFlag(args, '--reason') ?? 'MANUAL';
    console.log(
      JSON.stringify(
        await apiRequest(baseUrl, 'POST', '/v1/vault/pause', { reasonCode }, guardAuth),
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === 'unpause') {
    console.log(
      JSON.stringify(await apiRequest(baseUrl, 'POST', '/v1/vault/unpause', {}, adminAuth), null, 2),
    );
    return;
  }

  if (cmd === 'unpause-pq') {
    const pqSignatureHex = getFlag(args, '--sig');
    const nonceHex = getFlag(args, '--nonce');
    const validUntilRaw = getFlag(args, '--valid-until');
    const body = pqSignatureHex
      ? { pqSignatureHex, nonceHex, validUntilLedger: Number(validUntilRaw) }
      : {};
    console.log(
      JSON.stringify(
        await apiRequest(baseUrl, 'POST', '/v1/vault/unpause-pq', body, adminAuth),
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === 'beneficiary' && sub === 'create') {
    const externalRef = getFlag(args, '--ref');
    const displayName = getFlag(args, '--name');
    if (!externalRef || !displayName) {
      throw new Error('Usage: cli beneficiary create --ref alice --name "Alice"');
    }
    console.log(
      JSON.stringify(
        await apiRequest(
          baseUrl,
          'POST',
          '/v1/beneficiaries',
          { externalRef, displayName },
          opAuth,
        ),
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === 'balances') {
    const vault = (await apiRequest(baseUrl, 'GET', '/v1/vault')) as { assets: unknown[] };
    const bens = (await apiRequest(baseUrl, 'GET', '/v1/beneficiaries')) as {
      beneficiaries: Array<{
        externalRef: string;
        virtualAccount: { muxedId: string; wAddress: string };
        balances: Record<string, { available: string; reserved: string }>;
      }>;
    };
    console.log('=== Vault Assets ===');
    console.log(JSON.stringify(vault.assets, null, 2));
    console.log('\n=== Beneficiaries ===');
    console.table(
      bens.beneficiaries.map((b) => ({
        ref: b.externalRef,
        muxedId: b.virtualAccount.muxedId,
        XLM: b.balances.XLM?.available ?? '0',
        tUSDC: b.balances.tUSDC?.available ?? '0',
        wAddress: b.virtualAccount.wAddress,
      })),
    );
    return;
  }

  if (cmd === 'ingest') {
    const fromLedger = getFlag(args, '--from-ledger');
    console.log(
      JSON.stringify(
        await apiRequest(
          baseUrl,
          'POST',
          '/v1/ingestion/run',
          fromLedger ? { fromLedger: Number(fromLedger) } : {},
          opAuth,
        ),
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === 'withdraw') {
    const beneficiaryId = getFlag(args, '--beneficiary');
    const destinationAddress = getFlag(args, '--to');
    const amount = getFlag(args, '--amount');
    const assetCode = getFlag(args, '--asset') ?? 'XLM';
    const key = getFlag(args, '--key') ?? `cli-${Date.now()}`;
    const tier2PqApproved = args.includes('--pq');
    const pqSignatureHex = getFlag(args, '--pq-sig');
    const validUntilRaw = getFlag(args, '--valid-until');
    if (!beneficiaryId || !destinationAddress || !amount) {
      throw new Error(
        'Usage: cli withdraw --beneficiary <uuid> --to <G..> --amount <int> [--asset XLM|tUSDC] [--pq] [--pq-sig <hex> --valid-until <N>] [--key <key>]',
      );
    }
    console.log(
      JSON.stringify(
        await apiRequest(
          baseUrl,
          'POST',
          '/v1/withdrawals',
          {
            beneficiaryId,
            assetCode,
            destinationAddress,
            amount,
            tier2PqApproved: tier2PqApproved || Boolean(pqSignatureHex),
            ...(pqSignatureHex
              ? { pqSignatureHex, validUntilLedger: Number(validUntilRaw) }
              : {}),
          },
          { ...opAuth, 'Idempotency-Key': key },
        ),
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === 'reconcile') {
    console.log(
      JSON.stringify(
        await apiRequest(baseUrl, 'POST', '/v1/reconciliation/run', {}, guardAuth),
        null,
        2,
      ),
    );
    return;
  }

  console.log(`OmniMux CLI — Programmable Omnibus Infrastructure (Protocol 30: CAP-84 + ML-DSA-44)
Commands:
  demo                                                                           Run full live Testnet Multi-Asset + ML-DSA-44 E2E demo
  benchmark [--count 1000000] [--db-rows 10000]                                  Benchmark CAP-84 encoding + real PostgreSQL provisioning
  vault status                                                                   Show vault status, policies, PQ key & balances
  beneficiary create --ref <ref> --name <name>                                   Provision beneficiary + CAP-84 W... address
  balances                                                                       Show vault and multi-asset beneficiary balances
  ingest [--from-ledger <N>]                                                     Trigger event ingestion / replay
  withdraw --beneficiary <id> --to <G..> --amount <int> [--asset XLM] [--pq]     Request Tier-1 or Tier-2 ML-DSA-44 payout
  pq-sign <unpause|payout> ...                                                   Air-gapped offline ML-DSA-44 signature generator
  reconcile                                                                      Run DoS-safe on-chain vs ledger reconciliation
  pause [--reason <CODE>]                                                        Pause vault on-chain
  unpause                                                                        Unpause vault on-chain (admin)
  unpause-pq [--sig <hex> --nonce <hex> --valid-until <N>]                       Unpause vault via ML-DSA-44 post-quantum signature
`);
}

main().catch((err) => {
  console.error('❌ CLI error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
