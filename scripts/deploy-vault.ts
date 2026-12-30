import { config as loadDotenv } from 'dotenv';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Address,
  Asset,
  Contract,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import {
  Database,
  SorobanRpcClient,
  fundTestnetAccount,
  generatePqTreasuryKeypair,
  loadConfig,
  signPqConfigureAsset,
} from '@omnibus/shared';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');
loadDotenv({ path: resolve(ROOT_DIR, '.env'), override: true });

const BUILT_WASM_PATH = resolve(ROOT_DIR, 'target/wasm32v1-none/release/omnibus_vault.wasm');
const PREBUILT_WASM_PATH = resolve(ROOT_DIR, 'contracts/omnibus-vault/artifacts/omnibus_vault.wasm');
const ENV_PATH = resolve(ROOT_DIR, '.env');

function resolveWasmPath(): string {
  if (existsSync(BUILT_WASM_PATH)) return BUILT_WASM_PATH;
  if (existsSync(PREBUILT_WASM_PATH)) return PREBUILT_WASM_PATH;
  throw new Error(
    `omnibus_vault.wasm not found at ${BUILT_WASM_PATH} or ${PREBUILT_WASM_PATH}. Run pnpm build:contract.`,
  );
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function submitOp(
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
  for (let i = 0; i < 40; i++) {
    const tx = await server.getTransaction(sent.hash);
    if (tx.status === rpc.Api.GetTransactionStatus.SUCCESS) return tx;
    if (tx.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Transaction FAILED (${sent.hash})`);
    }
    await sleep(1500);
  }
  throw new Error(`Timeout waiting for tx ${sent.hash}`);
}

function upsertEnvKeys(updates: Record<string, string>): void {
  let content = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, 'utf8') : '';
  for (const [key, value] of Object.entries(updates)) {
    const line = `${key}=${value}`;
    const re = new RegExp(`^${key}=.*$`, 'm');
    if (re.test(content)) {
      content = content.replace(re, line);
    } else {
      content = content.trimEnd() + '\n' + line + '\n';
    }
  }
  writeFileSync(ENV_PATH, content);
}

async function main() {
  const fresh = process.argv.includes('--fresh');
  const config = loadConfig();
  const networkPassphrase = config.stellarNetworkPassphrase || Networks.TESTNET;
  const rpcClient = new SorobanRpcClient(config.stellarRpcUrl, networkPassphrase);

  const admin = !fresh && config.vaultAdminSecret
    ? Keypair.fromSecret(config.vaultAdminSecret)
    : Keypair.random();
  const operator = !fresh && config.vaultOperatorSecret
    ? Keypair.fromSecret(config.vaultOperatorSecret)
    : Keypair.random();
  const guardian = !fresh && config.vaultGuardianSecret
    ? Keypair.fromSecret(config.vaultGuardianSecret)
    : Keypair.random();
  const tusdcIssuer = !fresh && config.tusdcIssuerSecret
    ? Keypair.fromSecret(config.tusdcIssuerSecret)
    : Keypair.random();
  const coldWallet = !fresh && config.vaultColdWalletSecret
    ? Keypair.fromSecret(config.vaultColdWalletSecret)
    : Keypair.random();
  const pqKeys = generatePqTreasuryKeypair(
    !fresh && config.vaultPqSecretSeedHex ? config.vaultPqSecretSeedHex : undefined,
  );

  console.log('Ensuring Testnet role accounts (admin, operator, guardian, cold wallet, tUSDC issuer) are funded via Friendbot...');
  for (const kp of [admin, operator, guardian, coldWallet, tusdcIssuer]) {
    try {
      await rpcClient.server.getAccount(kp.publicKey());
    } catch {
      await fundTestnetAccount(kp.publicKey(), rpcClient);
    }
  }

  console.log('Admin:             ', admin.publicKey());
  console.log('Operator:          ', operator.publicKey());
  console.log('Guardian:          ', guardian.publicKey());
  console.log('Cold Wallet:       ', coldWallet.publicKey());
  console.log('tUSDC Issuer:      ', tusdcIssuer.publicKey());
  console.log('ML-DSA-44 PubKey:  ', `${pqKeys.publicKeyHex.slice(0, 24)}... (${pqKeys.publicKey.length} bytes)`);

  // 1. Upload & Deploy OmnibusVault with atomic Protocol 30 __constructor
  const wasmPath = resolveWasmPath();
  const wasmBytes = readFileSync(wasmPath);
  console.log(`Uploading omnibus_vault.wasm from ${wasmPath} (${wasmBytes.length} bytes)...`);
  const uploadTx = await submitOp(
    rpcClient.server,
    networkPassphrase,
    admin,
    Operation.uploadContractWasm({ wasm: wasmBytes }),
  );
  const wasmHash = Buffer.from(scValToNative(uploadTx.returnValue!) as Uint8Array);

  console.log('Deploying OmniMux OmnibusVault via atomic Protocol 30 __constructor...');
  const deployTx = await submitOp(
    rpcClient.server,
    networkPassphrase,
    admin,
    Operation.createCustomContract({
      address: Address.fromString(admin.publicKey()),
      wasmHash,
      salt: randomBytes(32),
      constructorArgs: [
        Address.fromString(admin.publicKey()).toScVal(),
        Address.fromString(operator.publicKey()).toScVal(),
        Address.fromString(guardian.publicKey()).toScVal(),
        nativeToScVal(200, { type: 'u32' }),
        Address.fromString(coldWallet.publicKey()).toScVal(),
        nativeToScVal(Buffer.from(pqKeys.publicKey), { type: 'bytes' }),
      ],
    }),
  );
  const contractId = Address.fromScVal(deployTx.returnValue!).toString();
  console.log('Deployed & atomically initialized OmnibusVault:', contractId, 'tx:', deployTx.txHash);

  const vaultContract = new Contract(contractId);

  // 2. Configure Asset #1 via ML-DSA-44 PQ governance: Native XLM SAC
  //    (Hot 50 XLM/tx, Tier-2 ML-DSA 200 XLM/tx, Window 80 XLM/hr, Cold Sweep 50 XLM/hr)
  const xlmSacContractId = config.sacContractId || Asset.native().contractId(networkPassphrase);
  const xlmMaxPerTx = 500_000_000n; // 50 XLM
  const xlmMaxTier2 = 2_000_000_000n; // 200 XLM (requires ML-DSA-44 post-quantum dual-control)
  const xlmMaxPerWindow = 800_000_000n; // 80 XLM
  const xlmMaxSweepPerWindow = 500_000_000n; // 50 XLM/hr rate-limited cold sweep
  const windowSeconds = 3600n;

  const xlmCfgLedger = await rpcClient.getLatestLedger();
  const xlmCfgNonce = randomBytes(32);
  const xlmCfgValidUntil = xlmCfgLedger + 60;
  const xlmCfgSig = signPqConfigureAsset({
    networkPassphrase,
    vaultContractId: contractId,
    sacContractId: xlmSacContractId,
    enabled: true,
    maxPayoutPerTx: xlmMaxPerTx,
    maxTier2PayoutPerTx: xlmMaxTier2,
    maxPayoutPerWindow: xlmMaxPerWindow,
    maxSweepPerWindow: xlmMaxSweepPerWindow,
    windowSeconds,
    nonceHex: xlmCfgNonce.toString('hex'),
    validUntilLedger: xlmCfgValidUntil,
    pqSeedHex: pqKeys.seedHex,
  });

  const cfgXlmTx = await submitOp(
    rpcClient.server,
    networkPassphrase,
    admin,
    vaultContract.call(
      'configure_asset_pq',
      Address.fromString(xlmSacContractId).toScVal(),
      nativeToScVal(true, { type: 'bool' }),
      nativeToScVal(xlmMaxPerTx, { type: 'i128' }),
      nativeToScVal(xlmMaxTier2, { type: 'i128' }),
      nativeToScVal(xlmMaxPerWindow, { type: 'i128' }),
      nativeToScVal(xlmMaxSweepPerWindow, { type: 'i128' }),
      nativeToScVal(windowSeconds, { type: 'u64' }),
      nativeToScVal(xlmCfgNonce, { type: 'bytes' }),
      nativeToScVal(xlmCfgValidUntil, { type: 'u32' }),
      nativeToScVal(Buffer.from(xlmCfgSig), { type: 'bytes' }),
    ),
  );
  console.log('Configured XLM SAC policy via ML-DSA-44 configure_asset_pq tx:', cfgXlmTx.txHash);

  // 3. Deploy & Configure Asset #2 via ML-DSA-44 PQ governance: Real Testnet tUSDC SAC
  const tusdcAsset = new Asset('tUSDC', tusdcIssuer.publicKey());
  const tusdcSacContractId = tusdcAsset.contractId(networkPassphrase);
  console.log('Wrapping classic tUSDC into Stellar Asset Contract (SAC)...');
  try {
    const wrapTx = await submitOp(
      rpcClient.server,
      networkPassphrase,
      tusdcIssuer,
      Operation.createStellarAssetContract({ asset: tusdcAsset }),
    );
    console.log('Deployed tUSDC SAC:', tusdcSacContractId, 'tx:', wrapTx.txHash);
  } catch (err) {
    console.log('tUSDC SAC wrap note:', err instanceof Error ? err.message : String(err));
  }

  const tusdcMaxPerTx = 5_000_000_000n; // 500 tUSDC
  const tusdcMaxTier2 = 20_000_000_000n; // 2000 tUSDC
  const tusdcMaxPerWindow = 10_000_000_000n; // 1000 tUSDC
  const tusdcMaxSweepPerWindow = 5_000_000_000n; // 500 tUSDC/hr rate-limited cold sweep

  const tusdcCfgLedger = await rpcClient.getLatestLedger();
  const tusdcCfgNonce = randomBytes(32);
  const tusdcCfgValidUntil = tusdcCfgLedger + 60;
  const tusdcCfgSig = signPqConfigureAsset({
    networkPassphrase,
    vaultContractId: contractId,
    sacContractId: tusdcSacContractId,
    enabled: true,
    maxPayoutPerTx: tusdcMaxPerTx,
    maxTier2PayoutPerTx: tusdcMaxTier2,
    maxPayoutPerWindow: tusdcMaxPerWindow,
    maxSweepPerWindow: tusdcMaxSweepPerWindow,
    windowSeconds,
    nonceHex: tusdcCfgNonce.toString('hex'),
    validUntilLedger: tusdcCfgValidUntil,
    pqSeedHex: pqKeys.seedHex,
  });

  const cfgTusdcTx = await submitOp(
    rpcClient.server,
    networkPassphrase,
    admin,
    vaultContract.call(
      'configure_asset_pq',
      Address.fromString(tusdcSacContractId).toScVal(),
      nativeToScVal(true, { type: 'bool' }),
      nativeToScVal(tusdcMaxPerTx, { type: 'i128' }),
      nativeToScVal(tusdcMaxTier2, { type: 'i128' }),
      nativeToScVal(tusdcMaxPerWindow, { type: 'i128' }),
      nativeToScVal(tusdcMaxSweepPerWindow, { type: 'i128' }),
      nativeToScVal(windowSeconds, { type: 'u64' }),
      nativeToScVal(tusdcCfgNonce, { type: 'bytes' }),
      nativeToScVal(tusdcCfgValidUntil, { type: 'u32' }),
      nativeToScVal(Buffer.from(tusdcCfgSig), { type: 'bytes' }),
    ),
  );
  console.log('Configured tUSDC SAC policy via ML-DSA-44 configure_asset_pq tx:', cfgTusdcTx.txHash, 'ledger:', cfgTusdcTx.ledger);

  // Verify on-chain config readback
  const onChainCfg = await rpcClient.getVaultConfig(contractId);
  console.log('On-chain get_config verified:', onChainCfg);

  upsertEnvKeys({
    VAULT_CONTRACT_ID: contractId,
    SAC_CONTRACT_ID: xlmSacContractId,
    TUSDC_SAC_CONTRACT_ID: tusdcSacContractId,
    VAULT_ADMIN_SECRET: admin.secret(),
    VAULT_OPERATOR_SECRET: operator.secret(),
    VAULT_GUARDIAN_SECRET: guardian.secret(),
    VAULT_COLD_WALLET_ADDRESS: coldWallet.publicKey(),
    VAULT_COLD_WALLET_SECRET: coldWallet.secret(),
    VAULT_PQ_SECRET_SEED_HEX: pqKeys.seedHex,
    TUSDC_ISSUER_SECRET: tusdcIssuer.secret(),
  });
  console.log('Updated .env with deployed Protocol 30 multi-asset + ML-DSA-44 vault configuration.');

  const db = new Database(config.databaseUrl);
  try {
    const vRes = await db.query<{ id: string }>(
      `INSERT INTO vaults (
         network, name, contract_id, admin_address, operator_address, guardian_address,
         cold_wallet_address, pq_treasury_pubkey_hex, next_muxed_id, is_paused
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1001, FALSE)
       ON CONFLICT (contract_id) DO UPDATE
         SET admin_address = EXCLUDED.admin_address,
             operator_address = EXCLUDED.operator_address,
             guardian_address = EXCLUDED.guardian_address,
             cold_wallet_address = EXCLUDED.cold_wallet_address,
             pq_treasury_pubkey_hex = EXCLUDED.pq_treasury_pubkey_hex,
             is_paused = FALSE
       RETURNING id`,
      [
        config.stellarNetwork,
        'omnimux-primary-vault',
        contractId,
        admin.publicKey(),
        operator.publicKey(),
        guardian.publicKey(),
        coldWallet.publicKey(),
        pqKeys.publicKeyHex,
      ],
    );
    const vaultId = vRes.rows[0].id;

    for (const a of [
      {
        code: 'XLM',
        sac: xlmSacContractId,
        maxTx: xlmMaxPerTx,
        maxT2: xlmMaxTier2,
        maxWin: xlmMaxPerWindow,
        maxSweep: xlmMaxSweepPerWindow,
      },
      {
        code: 'tUSDC',
        sac: tusdcSacContractId,
        maxTx: tusdcMaxPerTx,
        maxT2: tusdcMaxTier2,
        maxWin: tusdcMaxPerWindow,
        maxSweep: tusdcMaxSweepPerWindow,
      },
    ]) {
      await db.query(
        `INSERT INTO assets (
           vault_id, code, sac_contract_id, decimals, max_payout_per_tx,
           max_tier2_payout_per_tx, max_payout_per_window, max_sweep_per_window,
           window_seconds, enabled
         ) VALUES ($1, $2, $3, 7, $4, $5, $6, $7, $8, TRUE)
         ON CONFLICT (vault_id, sac_contract_id) DO UPDATE
           SET max_payout_per_tx = EXCLUDED.max_payout_per_tx,
               max_tier2_payout_per_tx = EXCLUDED.max_tier2_payout_per_tx,
               max_payout_per_window = EXCLUDED.max_payout_per_window,
               max_sweep_per_window = EXCLUDED.max_sweep_per_window,
               window_seconds = EXCLUDED.window_seconds,
               enabled = TRUE`,
        [
          vaultId,
          a.code,
          a.sac,
          a.maxTx.toString(),
          a.maxT2.toString(),
          a.maxWin.toString(),
          a.maxSweep.toString(),
          windowSeconds.toString(),
        ],
      );
    }

    await db.query(
      `INSERT INTO ingestion_checkpoints (vault_id, last_processed_ledger)
       VALUES ($1, $2)
       ON CONFLICT (vault_id) DO UPDATE
         SET last_processed_ledger = EXCLUDED.last_processed_ledger, updated_at = now()`,
      [vaultId, cfgTusdcTx.ledger],
    );

    console.log('✅ Protocol 30 OmniMux vault seeded in PostgreSQL with id:', vaultId);
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error('❌ deploy-vault failed:', err);
  process.exit(1);
});
