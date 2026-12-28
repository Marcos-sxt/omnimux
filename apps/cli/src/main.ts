import { config as loadDotenv } from 'dotenv';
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

export function runBenchmark(count = 1_000_000) {
  const config = loadConfig();
  const baseContract =
    config.vaultContractId || 'CB5O5KPHBMTXNJHDIEVTOBE2NLVHENK4JAWQ2W63IZQAFPAUJXZAKMZJ';

  console.log(`\n=== OmniMux Scale Benchmark: "One Contract, ${count.toLocaleString('en-US')} Deposit Addresses" ===`);
  console.log(`Base OmnibusVault (C...): ${baseContract}`);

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

  // Verify round-trip decoding on boundaries including uint64 max
  const sampleMax = encodeMuxedContractAddress(baseContract, UINT64_MAX);
  const checks: Array<[string, bigint]> = [
    [sampleFirst, 1n],
    [sampleMid, BigInt(mid)],
    [sampleLast, BigInt(count)],
    [sampleMax, UINT64_MAX],
  ];
  for (const [w, expectedId] of checks) {
    const dec = decodeMuxedContractAddress(w);
    if (dec.contractId !== baseContract || dec.muxedId !== expectedId) {
      throw new Error(`Round-trip mismatch for ${w}`);
    }
  }

  const rate = Math.round((count / encodeMs) * 1000);
  const summary = {
    count,
    baseContract,
    elapsedMs: Math.round(encodeMs),
    addressesPerSec: rate,
    onChainDeploymentsRequired: 1,
    marginalOnChainCostXlm: '0',
    sampleFirst,
    sampleLast,
    sampleUint64Max: sampleMax,
  };

  console.table([
    {
      model: 'OmniMux (CAP-84 W...)',
      addresses: count.toLocaleString('en-US'),
      contractsDeployed: '1',
      onChainTxsForOnboarding: '0',
      timeToGenerate: `${(encodeMs / 1000).toFixed(2)}s (${rate.toLocaleString('en-US')} addr/s)`,
    },
    {
      model: '1 Contract per User',
      addresses: count.toLocaleString('en-US'),
      contractsDeployed: count.toLocaleString('en-US'),
      onChainTxsForOnboarding: count.toLocaleString('en-US'),
      timeToGenerate: 'Hours/days + state rent per instance',
    },
  ]);

  return summary;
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

  const evidence: Record<string, unknown> = {
    project: 'OmniMux',
    executedAt: new Date().toISOString(),
    network: config.stellarNetwork,
    vaultContractId: config.vaultContractId,
    sacContractId: config.sacContractId,
    tusdcSacContractId: config.tusdcSacContractId || null,
  };

  try {
    console.log('\n=== OmniMux — Live Stellar Testnet E2E Demo (Protocol 30 / CAP-84) ===');
    const vaultRes = await db.query<{ id: string }>(
      `SELECT id FROM vaults WHERE contract_id = $1`,
      [config.vaultContractId],
    );
    const vaultId = vaultRes.rows[0]?.id;
    if (!vaultId) {
      throw new Error(`Vault ${config.vaultContractId} not found in DB`);
    }

    // 1. Provision 3 beneficiaries (zero on-chain deploy!)
    const suffix = Date.now().toString().slice(-5);
    console.log('\n[1/7] Provisioning Alice, Bruno, and Carla with CAP-84 W... addresses...');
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

    // 2. Fund depositors and execute real Testnet SAC transfers (XLM + tUSDC on Alice's SAME W-address!)
    console.log(
      `\n[2/7] Sending real SAC deposits on Testnet (3x XLM W..., 1x direct C... unassigned${hasTusdc ? ', + tUSDC to Alice SAME W...' : ''})...`,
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
      1_000_000_000n, // 100 XLM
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
      100_000_000n, // 10 XLM direct to C... (no muxed ID)
    );

    let txDepAliceTusdc: { txHash: string; ledger: number } | null = null;
    if (hasTusdc) {
      const tusdcIssuer = Keypair.fromSecret(config.tusdcIssuerSecret);
      const tusdcAsset = new Asset('tUSDC', tusdcIssuer.publicKey());

      // Establish trustlines for depositor & payoutRecipient and issue 500 tUSDC to depositor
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

      // Transfer 250 tUSDC to Alice's EXACT SAME W... address!
      txDepAliceTusdc = await submitSacTransfer(
        rpcClient,
        config.stellarNetworkPassphrase,
        config.tusdcSacContractId,
        depositor,
        alice.virtualAccount.wAddress,
        2_500_000_000n, // 250 tUSDC
      );
    }

    console.log('Deposits confirmed on Testnet:', {
      alice100XLM: txDepAliceXlm.txHash,
      alice250tUSDC_sameW: txDepAliceTusdc?.txHash ?? 'skipped',
      bruno60XLM: txDepBrunoXlm.txHash,
      carla40XLM: txDepCarlaXlm.txHash,
      directUnassigned10XLM: txDepUnassigned.txHash,
    });
    evidence.deposits = {
      txDepAliceXlm,
      txDepAliceTusdc,
      txDepBrunoXlm,
      txDepCarlaXlm,
      txDepUnassigned,
    };

    // 3. Ingest events across ALL enabled SACs + prove idempotent replay
    console.log('\n[3/7] Running multi-asset ingestion (pass 1) + idempotent replay (pass 2)...');
    const startLedger = Math.min(
      txDepAliceXlm.ledger,
      txDepBrunoXlm.ledger,
      txDepCarlaXlm.ledger,
      txDepUnassigned.ledger,
    );
    const ingestPass1 = await ingestion.ingestVaultOnce(vaultId);
    const ingestReplay = await ingestion.ingestVaultOnce(vaultId, startLedger);
    console.log('Pass 1 stats:', ingestPass1);
    console.log('Replay stats (must be 0 new credits):', ingestReplay);
    if (ingestReplay.creditedCount !== 0 || ingestReplay.unassignedCount !== 0) {
      throw new Error('Idempotency violation on replay!');
    }
    evidence.ingestion = { ingestPass1, ingestReplay };

    // 4. Reconcile healthy state for ALL assets
    console.log('\n[4/7] Running multi-asset reconciliation in healthy state...');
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
    for (const r of reconHealthy) {
      if (r.divergence !== '0' || !r.accountingBalanced) {
        throw new Error(`Expected balanced reconciliation for ${r.assetCode}, got ${JSON.stringify(r)}`);
      }
    }
    evidence.reconHealthy = reconHealthy;

    // 5. Withdrawals: valid XLM + per-tx block + velocity cap block + independent tUSDC payout!
    console.log('\n[5/7] Testing Soroban on-chain policies across XLM and tUSDC...');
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
    console.log('Valid XLM payout (30 XLM):', { status: wdValidXlm.status, txHash: wdValidXlm.txHash });

    const wdOverTx = await withdrawals.createAndExecuteWithdrawal({
      vaultId,
      assetCode: 'XLM',
      beneficiaryId: alice.beneficiaryId,
      destinationAddress: payoutRecipient.publicKey(),
      amount: 600_000_000n, // 60 XLM > 50 XLM/tx
      idempotencyKey: `demo-over-tx-${suffix}`,
      operatorSecret: config.vaultOperatorSecret,
      validTtlLedgers: 60,
    });
    console.log('Over XLM per-tx limit (60 > 50 XLM):', {
      status: wdOverTx.status,
      failureCode: wdOverTx.failureCode,
    });

    const wdWindow1 = await withdrawals.createAndExecuteWithdrawal({
      vaultId,
      assetCode: 'XLM',
      beneficiaryId: bruno.beneficiaryId,
      destinationAddress: payoutRecipient.publicKey(),
      amount: 400_000_000n, // 40 XLM -> window 70/80
      idempotencyKey: `demo-window-1-${suffix}`,
      operatorSecret: config.vaultOperatorSecret,
      validTtlLedgers: 60,
    });
    console.log('Second XLM payout (40 XLM -> window 70/80):', {
      status: wdWindow1.status,
      txHash: wdWindow1.txHash,
    });

    const wdOverWindow = await withdrawals.createAndExecuteWithdrawal({
      vaultId,
      assetCode: 'XLM',
      beneficiaryId: carla.beneficiaryId,
      destinationAddress: payoutRecipient.publicKey(),
      amount: 200_000_000n, // 70 + 20 > 80 XLM/window
      idempotencyKey: `demo-over-window-${suffix}`,
      operatorSecret: config.vaultOperatorSecret,
      validTtlLedgers: 60,
    });
    console.log('Over XLM velocity cap (70+20 > 80 XLM/hr):', {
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
        amount: 1_500_000_000n, // 150 tUSDC (independent policy: 500/tx, 1000/window!)
        idempotencyKey: `demo-valid-tusdc-${suffix}`,
        operatorSecret: config.vaultOperatorSecret,
        validTtlLedgers: 60,
      });
      wdValidTusdc = { status: wdT.status, txHash: wdT.txHash };
      console.log('Independent tUSDC payout (150 tUSDC while XLM cap is near full):', wdValidTusdc);
    }

    // 6. Concurrent reservation test on Bruno (20 XLM left -> 2x 15 XLM)
    console.log('\n[6/7] Testing concurrent withdrawal reservations on Bruno (20 XLM left, 2x 15 XLM)...');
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

    evidence.withdrawals = {
      wdValidXlm: { status: wdValidXlm.status, txHash: wdValidXlm.txHash },
      wdOverTx: { status: wdOverTx.status, failureCode: wdOverTx.failureCode },
      wdWindow1: { status: wdWindow1.status, txHash: wdWindow1.txHash },
      wdOverWindow: { status: wdOverWindow.status, failureCode: wdOverWindow.failureCode },
      wdValidTusdc,
      concurrency: { reserved: concFulfilled.length, rejected: concRejected.length },
    };

    // 7. Controlled divergence -> Reconciliation -> Guardian pause() -> Payout blocked -> Ingest + Admin unpause()
    console.log(
      '\n[7/7] Controlled divergence (+5 XLM unindexed) -> Reconciliation -> Guardian Circuit Breaker...',
    );
    const txDivergence = await submitSacTransfer(
      rpcClient,
      config.stellarNetworkPassphrase,
      config.sacContractId,
      depositor,
      config.vaultContractId,
      50_000_000n,
    );
    const reconDivAll = await reconciliation.runForVault(vaultId, {
      autoPauseOnDivergence: true,
      guardianSecret: config.vaultGuardianSecret,
    });
    const reconDiv = reconDivAll.find((r) => r.assetCode === 'XLM') ?? reconDivAll[0];
    console.log('Divergence reconciliation result:', {
      status: reconDiv.status,
      divergence: reconDiv.divergence,
      actionTaken: reconDiv.actionTaken,
      pauseTxHash: reconDiv.pauseTxHash,
    });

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

    await ingestion.ingestVaultOnce(vaultId);
    const unpauseTx = await rpcClient.submitVaultUnpause({
      vaultContractId: config.vaultContractId,
      adminSecret: config.vaultAdminSecret,
    });
    await db.query(`UPDATE vaults SET is_paused = FALSE WHERE id = $1`, [vaultId]);
    const reconFinal = await reconciliation.runForVault(vaultId, {
      autoPauseOnDivergence: true,
      guardianSecret: config.vaultGuardianSecret,
    });
    console.log('After ingestion + admin unpause:', {
      unpauseTxHash: unpauseTx.txHash,
      results: reconFinal.map((r) => ({
        asset: r.assetCode,
        status: r.status,
        divergence: r.divergence,
        onChain: r.onChainBalance,
      })),
    });

    evidence.circuitBreaker = {
      divergenceTxHash: txDivergence.txHash,
      reconDiv,
      wdWhilePaused: { status: wdWhilePaused.status, failureCode: wdWhilePaused.failureCode },
      unpauseTxHash: unpauseTx.txHash,
      reconFinal,
    };

    // Scale benchmark summary attached to evidence
    evidence.benchmark = runBenchmark(1_000_000);

    const outPath = resolve(ROOT_DIR, 'docs/demo-evidence.json');
    writeFileSync(outPath, JSON.stringify(evidence, null, 2));
    console.log(`\n✅ Full Multi-Asset Testnet E2E Demo PASSED!`);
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
    runBenchmark(count);
    return;
  }

  if (cmd === 'vault' && sub === 'status') {
    console.log(JSON.stringify(await apiRequest(baseUrl, 'GET', '/v1/vault'), null, 2));
    return;
  }

  if (cmd === 'pause') {
    const reasonCode = getFlag(args, '--reason') ?? 'MANUAL';
    console.log(JSON.stringify(await apiRequest(baseUrl, 'POST', '/v1/vault/pause', { reasonCode }), null, 2));
    return;
  }

  if (cmd === 'unpause') {
    console.log(JSON.stringify(await apiRequest(baseUrl, 'POST', '/v1/vault/unpause'), null, 2));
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
        await apiRequest(baseUrl, 'POST', '/v1/beneficiaries', { externalRef, displayName }),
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
        await apiRequest(baseUrl, 'POST', '/v1/ingestion/run', fromLedger ? { fromLedger: Number(fromLedger) } : {}),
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
    if (!beneficiaryId || !destinationAddress || !amount) {
      throw new Error(
        'Usage: cli withdraw --beneficiary <uuid> --to <G..> --amount <int> [--asset XLM|tUSDC] [--key <key>]',
      );
    }
    console.log(
      JSON.stringify(
        await apiRequest(
          baseUrl,
          'POST',
          '/v1/withdrawals',
          { beneficiaryId, assetCode, destinationAddress, amount },
          { 'Idempotency-Key': key },
        ),
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === 'reconcile') {
    console.log(JSON.stringify(await apiRequest(baseUrl, 'POST', '/v1/reconciliation/run'), null, 2));
    return;
  }

  console.log(`OmniMux CLI — Programmable Omnibus Infrastructure (CAP-84)
Commands:
  demo                                                                   Run full live Testnet Multi-Asset E2E demo
  benchmark [--count 1000000]                                            Benchmark CAP-84 W... address generation at scale
  vault status                                                           Show vault status, policies & balances
  beneficiary create --ref <ref> --name <name>                           Provision beneficiary + W... address
  balances                                                               Show vault and multi-asset beneficiary balances
  ingest [--from-ledger <N>]                                             Trigger event ingestion / replay
  withdraw --beneficiary <id> --to <G..> --amount <int> [--asset XLM]    Request withdrawal
  reconcile                                                              Run on-chain vs ledger reconciliation
  pause [--reason <CODE>]                                                Pause vault on-chain
  unpause                                                                Unpause vault on-chain (admin)
`);
}

main().catch((err) => {
  console.error('❌ CLI error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
