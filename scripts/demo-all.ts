import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');

function run(cmd: string): void {
  console.log(`\n▶ ${cmd}`);
  execSync(cmd, { cwd: ROOT_DIR, stdio: 'inherit' });
}

async function waitForPostgres(): Promise<void> {
  for (let i = 0; i < 30; i++) {
    try {
      execSync('docker exec omnibus-postgres pg_isready -U omnibus -d omnibus', {
        stdio: 'ignore',
      });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw new Error('PostgreSQL container did not become ready within 30s');
}

async function main() {
  const fresh = process.argv.includes('--fresh');
  const serve = process.argv.includes('--serve');

  console.log('================================================================');
  console.log('  OmniMux — One-Command End-to-End Demo (Stellar Protocol 30)');
  console.log('================================================================');

  // 1. Ensure PostgreSQL 18 is running
  run('docker compose up -d postgres');
  await waitForPostgres();

  // 2. Build contract WASM if missing
  const wasmPath = resolve(ROOT_DIR, 'target/wasm32v1-none/release/omnibus_vault.wasm');
  if (!existsSync(wasmPath)) {
    run('pnpm build:contract');
  }

  // 3. Build TypeScript workspaces
  run('pnpm build');

  // 4. Reset or apply migrations
  loadDotenv({ path: resolve(ROOT_DIR, '.env') });
  const needsDeploy =
    fresh ||
    !process.env.VAULT_CONTRACT_ID ||
    !process.env.TUSDC_SAC_CONTRACT_ID;

  if (needsDeploy) {
    run('pnpm db:reset');
    run(`tsx scripts/deploy-vault.ts${fresh ? ' --fresh' : ''}`);
    // Reload updated .env so child processes receive newly deployed contract IDs & secrets
    loadDotenv({ path: resolve(ROOT_DIR, '.env'), override: true });
  } else {
    run('pnpm db:migrate');
  }

  // 5. Run live Multi-Asset Testnet E2E Demo + 1,000,000 W-address scale benchmark
  run('pnpm cli demo');

  // 6. Print clickable Stellar Expert links from docs/demo-evidence.json
  const evidencePath = resolve(ROOT_DIR, 'docs/demo-evidence.json');
  if (existsSync(evidencePath)) {
    const ev = JSON.parse(readFileSync(evidencePath, 'utf8'));
    console.log('\n================================================================');
    console.log('  Verifiable Testnet Links (Stellar Expert)');
    console.log('================================================================');
    console.log(`Vault Contract: https://stellar.expert/explorer/testnet/contract/${ev.vaultContractId}`);
    if (ev.tusdcSacContractId) {
      console.log(`tUSDC SAC:      https://stellar.expert/explorer/testnet/contract/${ev.tusdcSacContractId}`);
    }
    if (ev.deposits?.txDepAliceXlm?.txHash) {
      console.log(`Deposit (XLM):  https://stellar.expert/explorer/testnet/tx/${ev.deposits.txDepAliceXlm.txHash}`);
    }
    if (ev.deposits?.txDepAliceTusdc?.txHash) {
      console.log(`Deposit(tUSDC): https://stellar.expert/explorer/testnet/tx/${ev.deposits.txDepAliceTusdc.txHash}`);
    }
    if (ev.circuitBreaker?.reconDiv?.pauseTxHash) {
      console.log(`Guardian Pause: https://stellar.expert/explorer/testnet/tx/${ev.circuitBreaker.reconDiv.pauseTxHash}`);
    }
    if (ev.circuitBreaker?.unpauseTxHash) {
      console.log(`Admin Unpause:  https://stellar.expert/explorer/testnet/tx/${ev.circuitBreaker.unpauseTxHash}`);
    }
  }

  console.log('\n🎉 Demo complete! Start the Operations Console Web UI + API with:');
  console.log('   pnpm api:dev   →   http://127.0.0.1:3000/');

  if (serve) {
    run('pnpm api:dev');
  }
}

main().catch((err) => {
  console.error('❌ demo:all failed:', err);
  process.exit(1);
});

