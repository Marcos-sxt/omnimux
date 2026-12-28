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
  type xdr,
} from '@stellar/stellar-sdk';
import { Database, SorobanRpcClient, fundTestnetAccount, loadConfig } from '@omnibus/shared';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');
loadDotenv({ path: resolve(ROOT_DIR, '.env') });

const WASM_PATH = resolve(ROOT_DIR, 'target/wasm32v1-none/release/omnibus_vault.wasm');
const ENV_PATH = resolve(ROOT_DIR, '.env');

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
    fee: '100000',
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

  console.log('Ensuring Testnet accounts (admin, operator, guardian, tUSDC issuer) are funded via Friendbot...');
  for (const kp of [admin, operator, guardian, tusdcIssuer]) {
    try {
      await rpcClient.server.getAccount(kp.publicKey());
    } catch {
      await fundTestnetAccount(kp.publicKey(), rpcClient);
    }
  }

  console.log('Admin:        ', admin.publicKey());
  console.log('Operator:     ', operator.publicKey());
  console.log('Guardian:     ', guardian.publicKey());
  console.log('tUSDC Issuer: ', tusdcIssuer.publicKey());

  // 1. Deploy OmnibusVault WASM
  const wasmBytes = readFileSync(WASM_PATH);
  console.log(`Uploading omnibus_vault.wasm (${wasmBytes.length} bytes)...`);
  const uploadTx = await submitOp(
    rpcClient.server,
    networkPassphrase,
    admin,
    Operation.uploadContractWasm({ wasm: wasmBytes }),
  );
  const wasmHash = Buffer.from(scValToNative(uploadTx.returnValue!) as Uint8Array);

  console.log('Deploying OmniMux OmnibusVault contract...');
  const deployTx = await submitOp(
    rpcClient.server,
    networkPassphrase,
    admin,
    Operation.createCustomContract({
      address: Address.fromString(admin.publicKey()),
      wasmHash,
      salt: randomBytes(32),
    }),
  );
  const contractId = Address.fromScVal(deployTx.returnValue!).toString();
  console.log('Deployed OmnibusVault contractId:', contractId);

  const vaultContract = new Contract(contractId);
  const initTx = await submitOp(
    rpcClient.server,
    networkPassphrase,
    admin,
    vaultContract.call(
      'initialize',
      Address.fromString(admin.publicKey()).toScVal(),
      Address.fromString(operator.publicKey()).toScVal(),
      Address.fromString(guardian.publicKey()).toScVal(),
      nativeToScVal(200, { type: 'u32' }),
    ),
  );
  console.log('Initialized OmnibusVault tx:', initTx.txHash);

  // 2. Configure Asset #1: Native XLM SAC (50 XLM/tx, 80 XLM/hour)
  const xlmSacContractId = config.sacContractId || Asset.native().contractId(networkPassphrase);
  const xlmMaxPerTx = 500_000_000n; // 50 XLM
  const xlmMaxPerWindow = 800_000_000n; // 80 XLM
  const windowSeconds = 3600n;

  const cfgXlmTx = await submitOp(
    rpcClient.server,
    networkPassphrase,
    admin,
    vaultContract.call(
      'configure_asset',
      Address.fromString(xlmSacContractId).toScVal(),
      nativeToScVal(true, { type: 'bool' }),
      nativeToScVal(xlmMaxPerTx, { type: 'i128' }),
      nativeToScVal(xlmMaxPerWindow, { type: 'i128' }),
      nativeToScVal(windowSeconds, { type: 'u64' }),
    ),
  );
  console.log('Configured XLM SAC policy tx:', cfgXlmTx.txHash);

  // 3. Deploy & Configure Asset #2: Real Testnet tUSDC SAC (500 tUSDC/tx, 1000 tUSDC/hour)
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
    // If SAC already exists for this issuer, continue cleanly
    const msg = err instanceof Error ? err.message : String(err);
    console.log('tUSDC SAC wrap note:', msg);
  }

  const tusdcMaxPerTx = 5_000_000_000n; // 500 tUSDC
  const tusdcMaxPerWindow = 10_000_000_000n; // 1000 tUSDC
  const cfgTusdcTx = await submitOp(
    rpcClient.server,
    networkPassphrase,
    admin,
    vaultContract.call(
      'configure_asset',
      Address.fromString(tusdcSacContractId).toScVal(),
      nativeToScVal(true, { type: 'bool' }),
      nativeToScVal(tusdcMaxPerTx, { type: 'i128' }),
      nativeToScVal(tusdcMaxPerWindow, { type: 'i128' }),
      nativeToScVal(windowSeconds, { type: 'u64' }),
    ),
  );
  console.log('Configured tUSDC SAC policy tx:', cfgTusdcTx.txHash, 'ledger:', cfgTusdcTx.ledger);

  // Verify on-chain config readback
  const onChainCfg = await rpcClient.getVaultConfig(contractId);
  console.log('On-chain get_config verified:', onChainCfg);

  // Persist into .env
  upsertEnvKeys({
    VAULT_CONTRACT_ID: contractId,
    SAC_CONTRACT_ID: xlmSacContractId,
    TUSDC_SAC_CONTRACT_ID: tusdcSacContractId,
    VAULT_ADMIN_SECRET: admin.secret(),
    VAULT_OPERATOR_SECRET: operator.secret(),
    VAULT_GUARDIAN_SECRET: guardian.secret(),
    TUSDC_ISSUER_SECRET: tusdcIssuer.secret(),
  });
  console.log('Updated .env with deployed multi-asset vault configuration.');

  // Seed PostgreSQL vault, both assets, and initial checkpoint
  const db = new Database(config.databaseUrl);
  try {
    const vRes = await db.query<{ id: string }>(
      `INSERT INTO vaults (
         network, name, contract_id, admin_address, operator_address, guardian_address, next_muxed_id, is_paused
       ) VALUES ($1, $2, $3, $4, $5, $6, 1001, FALSE)
       ON CONFLICT (contract_id) DO UPDATE
         SET admin_address = EXCLUDED.admin_address,
             operator_address = EXCLUDED.operator_address,
             guardian_address = EXCLUDED.guardian_address,
             is_paused = FALSE
       RETURNING id`,
      [
        config.stellarNetwork,
        'omnimux-primary-vault',
        contractId,
        admin.publicKey(),
        operator.publicKey(),
        guardian.publicKey(),
      ],
    );
    const vaultId = vRes.rows[0].id;

    for (const a of [
      {
        code: 'XLM',
        sac: xlmSacContractId,
        maxTx: xlmMaxPerTx,
        maxWin: xlmMaxPerWindow,
      },
      {
        code: 'tUSDC',
        sac: tusdcSacContractId,
        maxTx: tusdcMaxPerTx,
        maxWin: tusdcMaxPerWindow,
      },
    ]) {
      await db.query(
        `INSERT INTO assets (
           vault_id, code, sac_contract_id, decimals, max_payout_per_tx, max_payout_per_window, window_seconds, enabled
         ) VALUES ($1, $2, $3, 7, $4, $5, $6, TRUE)
         ON CONFLICT (vault_id, sac_contract_id) DO UPDATE
           SET max_payout_per_tx = EXCLUDED.max_payout_per_tx,
               max_payout_per_window = EXCLUDED.max_payout_per_window,
               window_seconds = EXCLUDED.window_seconds,
               enabled = TRUE`,
        [
          vaultId,
          a.code,
          a.sac,
          a.maxTx.toString(),
          a.maxWin.toString(),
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

    console.log('✅ Multi-asset OmniMux vault seeded in PostgreSQL with id:', vaultId);
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error('❌ deploy-vault failed:', err);
  process.exit(1);
});
