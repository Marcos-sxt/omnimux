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
  LedgerService,
  ReconciliationService,
  SorobanRpcClient,
  VirtualAccountsService,
  fundTestnetAccount,
  generatePqTreasuryKeypair,
  loadConfig,
} from '@omnibus/shared';
import { runMigrations } from '../db/migrate.js';

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function waitForTx(
  server: rpc.Server,
  hash: string,
): Promise<rpc.Api.GetSuccessfulTransactionResponse> {
  for (let i = 0; i < 40; i++) {
    const tx = await server.getTransaction(hash);
    if (tx.status === rpc.Api.GetTransactionStatus.SUCCESS) return tx;
    if (tx.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Transaction FAILED (${hash})`);
    }
    await sleep(1500);
  }
  throw new Error(`Timeout waiting for tx ${hash}`);
}

async function submitSorobanOp(
  server: rpc.Server,
  networkPassphrase: string,
  signer: Keypair,
  op: xdr.Operation,
): Promise<rpc.Api.GetSuccessfulTransactionResponse> {
  const account = await server.getAccount(signer.publicKey());
  const built = new TransactionBuilder(account, {
    fee: '200000',
    networkPassphrase,
  })
    .addOperation(op)
    .setTimeout(60)
    .build();
  const prepared = await server.prepareTransaction(built);
  prepared.sign(signer);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === 'ERROR') {
    throw new Error(`sendTransaction ERROR: ${sent.errorResult?.toXDR('base64') ?? 'unknown'}`);
  }
  return waitForTx(server, sent.hash);
}

async function submitClassicOp(
  server: rpc.Server,
  networkPassphrase: string,
  signer: Keypair,
  op: xdr.Operation,
): Promise<rpc.Api.GetSuccessfulTransactionResponse> {
  const account = await server.getAccount(signer.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: '100000',
    networkPassphrase,
  })
    .addOperation(op)
    .setTimeout(60)
    .build();
  tx.sign(signer);
  const sent = await server.sendTransaction(tx);
  if (sent.status === 'ERROR') {
    throw new Error(`sendTransaction ERROR: ${sent.errorResult?.toXDR('base64') ?? 'unknown'}`);
  }
  return waitForTx(server, sent.hash);
}

async function ensureBeneficiary(
  db: Database,
  vaService: VirtualAccountsService,
  vaultId: string,
  externalRef: string,
  displayName: string,
): Promise<{ muxedId: string; wAddress: string }> {
  const existing = await db.query<{ muxed_id: string; w_address: string }>(
    `SELECT va.muxed_id::text AS muxed_id, va.w_address
     FROM beneficiaries b
     JOIN virtual_accounts va ON va.beneficiary_id = b.id
     WHERE b.vault_id = $1 AND b.external_ref = $2
     LIMIT 1`,
    [vaultId, externalRef],
  );
  if (existing.rows[0]) {
    return {
      muxedId: existing.rows[0].muxed_id,
      wAddress: existing.rows[0].w_address,
    };
  }
  const created = await vaService.createBeneficiaryWithVirtualAccount(
    vaultId,
    externalRef,
    displayName,
  );
  return {
    muxedId: created.virtualAccount.muxedId,
    wAddress: created.virtualAccount.wAddress,
  };
}

async function main() {
  if (!process.env.VERCEL) {
    return;
  }

  const config = loadConfig();
  const hasCloudDb = Boolean(
    process.env.DATABASE_URL_UNPOOLED ||
      process.env.DATABASE_URL ||
      process.env.POSTGRES_URL_NON_POOLING ||
      process.env.POSTGRES_URL,
  );
  if (!hasCloudDb) {
    console.log('[vercel-bootstrap] No Postgres URL configured; skipping DB migration & seed.');
    return;
  }

  console.log('[vercel-bootstrap] Applying PostgreSQL migrations...');
  await runMigrations(config.databaseUrl, 'up');

  if (!config.vaultContractId) {
    console.log('[vercel-bootstrap] VAULT_CONTRACT_ID not set; skipping vault seed.');
    return;
  }

  const db = new Database(config.databaseUrl);
  try {
    const rpcClient = new SorobanRpcClient(config.stellarRpcUrl, config.stellarNetworkPassphrase);

    let vaultId: string;
    const existingVault = await db.query<{ id: string }>(
      `SELECT id FROM vaults WHERE contract_id = $1 LIMIT 1`,
      [config.vaultContractId],
    );

    if (existingVault.rows[0]) {
      vaultId = existingVault.rows[0].id;
    } else {
      const onChainCfg = await rpcClient.getVaultConfig(config.vaultContractId);
      const startLedger = await rpcClient.getLatestLedger();
      const pqPubHex = config.vaultPqSecretSeedHex
        ? generatePqTreasuryKeypair(config.vaultPqSecretSeedHex).publicKeyHex
        : null;

      const vRes = await db.query<{ id: string }>(
        `INSERT INTO vaults (
           network, name, contract_id, admin_address, operator_address, guardian_address,
           cold_wallet_address, pq_treasury_pubkey_hex, next_muxed_id, is_paused
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1001, $9)
         RETURNING id`,
        [
          config.stellarNetwork,
          'omnimux-primary-vault',
          config.vaultContractId,
          onChainCfg.admin,
          onChainCfg.operator,
          onChainCfg.guardian,
          onChainCfg.coldWallet,
          pqPubHex,
          onChainCfg.paused,
        ],
      );
      vaultId = vRes.rows[0].id;

      const assetsToSeed = [
        {
          code: 'XLM',
          sac: config.sacContractId,
          maxTx: '500000000',
          maxT2: '2000000000',
          maxWin: '800000000',
          maxSweep: '500000000',
        },
        ...(config.tusdcSacContractId
          ? [
              {
                code: 'tUSDC',
                sac: config.tusdcSacContractId,
                maxTx: '5000000000',
                maxT2: '20000000000',
                maxWin: '10000000000',
                maxSweep: '5000000000',
              },
            ]
          : []),
      ];

      for (const a of assetsToSeed) {
        await db.query(
          `INSERT INTO assets (
             vault_id, code, sac_contract_id, decimals, max_payout_per_tx,
             max_tier2_payout_per_tx, max_payout_per_window, max_sweep_per_window,
             window_seconds, enabled
           ) VALUES ($1, $2, $3, 7, $4, $5, $6, $7, 3600, TRUE)
           ON CONFLICT (vault_id, sac_contract_id) DO NOTHING`,
          [vaultId, a.code, a.sac, a.maxTx, a.maxT2, a.maxWin, a.maxSweep],
        );
      }

      await db.query(
        `INSERT INTO ingestion_checkpoints (vault_id, last_processed_ledger)
         VALUES ($1, $2)
         ON CONFLICT (vault_id) DO UPDATE
           SET last_processed_ledger = EXCLUDED.last_processed_ledger, updated_at = now()`,
        [vaultId, startLedger],
      );
    }

    const eventCountRes = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM chain_events WHERE vault_id = $1`,
      [vaultId],
    );
    if ((eventCountRes.rows[0]?.cnt ?? 0) > 0) {
      console.log(
        `[vercel-bootstrap] Vault ${config.vaultContractId} already has ${eventCountRes.rows[0].cnt} ingested events; skipping initial Testnet seed.`,
      );
      return;
    }

    const ledger = new LedgerService(db);
    const vaService = new VirtualAccountsService(db, ledger);
    const ingestion = new IngestionService(db, ledger, rpcClient);
    const reconciliation = new ReconciliationService(db, ledger, rpcClient);

    const alice = await ensureBeneficiary(db, vaService, vaultId, 'alice-001', 'Alice Treasury');
    const bruno = await ensureBeneficiary(db, vaService, vaultId, 'bruno-002', 'Bruno Payments');
    const carla = await ensureBeneficiary(db, vaService, vaultId, 'carla-003', 'Carla Custody');
    console.log(
      `[vercel-bootstrap] Beneficiaries ready: Alice (#${alice.muxedId}), Bruno (#${bruno.muxedId}), Carla (#${carla.muxedId})`,
    );

    if (config.stellarNetwork === 'testnet') {
      const depositor = Keypair.random();
      console.log('[vercel-bootstrap] Funding ephemeral Testnet depositor via Friendbot...');
      await fundTestnetAccount(depositor.publicKey(), rpcClient);

      const xlmSac = new Contract(config.sacContractId);
      const depositPlan: Array<{ label: string; sac: Contract; to: string; amount: bigint }> = [
        { label: '150 XLM -> Alice W...', sac: xlmSac, to: alice.wAddress, amount: 1_500_000_000n },
        { label: '60 XLM -> Bruno W...', sac: xlmSac, to: bruno.wAddress, amount: 600_000_000n },
        { label: '40 XLM -> Carla W...', sac: xlmSac, to: carla.wAddress, amount: 400_000_000n },
        {
          label: '10 XLM -> direct C... (quarantine)',
          sac: xlmSac,
          to: config.vaultContractId,
          amount: 100_000_000n,
        },
      ];

      if (config.tusdcSacContractId && config.tusdcIssuerSecret) {
        const issuer = Keypair.fromSecret(config.tusdcIssuerSecret);
        const tusdcAsset = new Asset('tUSDC', issuer.publicKey());
        await submitClassicOp(
          rpcClient.server,
          config.stellarNetworkPassphrase,
          depositor,
          Operation.changeTrust({ asset: tusdcAsset, limit: '1000000' }),
        );
        await submitClassicOp(
          rpcClient.server,
          config.stellarNetworkPassphrase,
          issuer,
          Operation.payment({
            destination: depositor.publicKey(),
            asset: tusdcAsset,
            amount: '500',
          }),
        );
        const tusdcSac = new Contract(config.tusdcSacContractId);
        depositPlan.push({
          label: '250 tUSDC -> Alice same W...',
          sac: tusdcSac,
          to: alice.wAddress,
          amount: 2_500_000_000n,
        });
      }

      for (const dep of depositPlan) {
        const tx = await submitSorobanOp(
          rpcClient.server,
          config.stellarNetworkPassphrase,
          depositor,
          dep.sac.call(
            'transfer',
            Address.fromString(depositor.publicKey()).toScVal(),
            Address.fromString(dep.to).toScVal(),
            nativeToScVal(dep.amount, { type: 'i128' }),
          ),
        );
        console.log(`[vercel-bootstrap] Sent ${dep.label} (tx=${tx.txHash})`);
      }

      const ingestRes = await ingestion.ingestVaultOnce(vaultId);
      console.log('[vercel-bootstrap] Initial ingestion:', {
        credited: ingestRes.creditedCount,
        unassigned: ingestRes.unassignedCount,
      });

      const reconRes = await reconciliation.runForVault(vaultId, {
        autoPauseOnDivergence: false,
      });
      console.log(
        '[vercel-bootstrap] Initial reconciliation:',
        reconRes.map((r) => ({
          asset: r.assetCode,
          onChain: r.onChainBalance,
          divergence: r.divergence,
          status: r.status,
        })),
      );
    }
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error('[vercel-bootstrap] Failed:', err);
  process.exit(1);
});
