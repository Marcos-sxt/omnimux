export type LedgerAccountType =
  | 'VAULT_ASSET'
  | 'BENEFICIARY_AVAILABLE'
  | 'BENEFICIARY_RESERVED'
  | 'UNASSIGNED_LIABILITY';

export type JournalEntryType =
  | 'DEPOSIT'
  | 'UNASSIGNED_DEPOSIT'
  | 'UNASSIGNED_ASSIGNED'
  | 'WITHDRAWAL_RESERVE'
  | 'WITHDRAWAL_CONFIRM'
  | 'WITHDRAWAL_RELEASE'
  | 'ADJUSTMENT';

export type JournalDirection = 'DEBIT' | 'CREDIT';

export type UnassignedReason =
  | 'MISSING_MUXED_ID'
  | 'UNKNOWN_MUXED_ID'
  | 'DISABLED_VIRTUAL_ACCOUNT'
  | 'NON_UINT64_MUXED_ID';

export type WithdrawalStatus =
  | 'RESERVED'
  | 'SUBMITTED'
  | 'CONFIRMED'
  | 'FAILED_RELEASED'
  | 'UNCERTAIN_RECONCILING';

export const VAULT_ERROR_MAP: Record<number, { code: string; message: string }> = {
  1: { code: 'ALREADY_INITIALIZED', message: 'Vault is already initialized' },
  2: { code: 'NOT_INITIALIZED', message: 'Vault is not initialized' },
  3: { code: 'UNAUTHORIZED', message: 'Caller is not authorized' },
  4: { code: 'VAULT_PAUSED', message: 'Vault is paused by circuit breaker' },
  5: { code: 'ASSET_NOT_ENABLED', message: 'Asset is not enabled in vault policy' },
  6: { code: 'INVALID_AMOUNT', message: 'Amount must be greater than zero' },
  7: { code: 'INVALID_POLICY', message: 'Invalid asset or vault policy parameters' },
  8: { code: 'EXCEEDS_PER_TX_LIMIT', message: 'Payout exceeds max_payout_per_tx limit' },
  9: { code: 'EXCEEDS_WINDOW_LIMIT', message: 'Payout exceeds max_payout_per_window velocity cap' },
  10: { code: 'REQUEST_EXPIRED', message: 'Payout request valid_until_ledger has expired' },
  11: { code: 'REQUEST_TTL_TOO_LONG', message: 'Payout valid_until_ledger exceeds max TTL' },
  12: { code: 'DUPLICATE_REQUEST', message: 'Payout request_id was already executed' },
  13: { code: 'ARITHMETIC_OVERFLOW', message: 'Arithmetic overflow in policy calculation' },
  14: { code: 'PQ_KEY_NOT_CONFIGURED', message: 'Post-quantum ML-DSA-44 treasury key is not configured' },
  15: { code: 'EXCEEDS_TIER2_LIMIT', message: 'Payout exceeds max_tier2_payout_per_tx limit' },
  16: { code: 'COLD_WALLET_NOT_CONFIGURED', message: 'Cold wallet allowlist destination is not configured' },
  17: { code: 'INVALID_DESTINATION', message: 'Invalid payout destination address' },
  18: { code: 'PQ_APPROVAL_REQUIRED', message: 'ML-DSA-44 post-quantum governance signature is required' },
  19: { code: 'EXCEEDS_SWEEP_LIMIT', message: 'Cold wallet sweep exceeds max_sweep_per_window cap' },
  20: { code: 'INVALID_COLD_WALLET', message: 'Cold wallet must be distinct from vault, operator, and guardian' },
};

export function parseContractError(rawMessage: string): {
  code: string;
  message: string;
  isDeterministicPolicyError: boolean;
} {
  const match = rawMessage.match(/Error\(Contract,\s*#(\d+)\)/);
  if (match) {
    const num = Number(match[1]);
    const mapped = VAULT_ERROR_MAP[num];
    if (mapped) {
      return { ...mapped, isDeterministicPolicyError: true };
    }
    return {
      code: `CONTRACT_ERROR_${num}`,
      message: rawMessage,
      isDeterministicPolicyError: true,
    };
  }
  if (rawMessage.includes('Error(Auth,') || rawMessage.includes('InvalidAction')) {
    return {
      code: 'UNAUTHORIZED',
      message: rawMessage,
      isDeterministicPolicyError: true,
    };
  }
  if (rawMessage.includes('Error(Crypto,')) {
    return {
      code: 'INVALID_PQ_SIGNATURE',
      message: 'ML-DSA-44 post-quantum signature verification failed on-chain',
      isDeterministicPolicyError: true,
    };
  }
  return {
    code: 'SIMULATION_RPC_ERROR',
    message: rawMessage,
    isDeterministicPolicyError: false,
  };
}

export interface VaultRow {
  id: string;
  network: string;
  name: string;
  contract_id: string;
  admin_address: string;
  operator_address: string;
  guardian_address: string;
  cold_wallet_address: string | null;
  pq_treasury_pubkey_hex: string | null;
  next_muxed_id: string;
  is_paused: boolean;
  created_at: Date;
}

export interface AssetRow {
  id: string;
  vault_id: string;
  code: string;
  sac_contract_id: string;
  decimals: number;
  max_payout_per_tx: string;
  max_tier2_payout_per_tx: string;
  max_payout_per_window: string;
  max_sweep_per_window: string;
  window_seconds: string;
  enabled: boolean;
}

export interface AppConfig {
  stellarNetwork: string;
  stellarNetworkPassphrase: string;
  stellarRpcUrl: string;
  databaseUrl: string;
  vaultContractId: string;
  sacContractId: string;
  tusdcSacContractId: string;
  tusdcIssuerSecret: string;
  vaultAssetCode: string;
  vaultAssetDecimals: number;
  vaultAdminSecret: string;
  vaultOperatorSecret: string;
  vaultGuardianSecret: string;
  vaultColdWalletAddress: string;
  vaultColdWalletSecret: string;
  vaultPqSecretSeedHex: string;
  apiPort: number;
  apiBaseUrl: string;
  apiOperatorKey: string;
  apiGuardianKey: string;
  apiAdminKey: string;
  workerPollIntervalMs: number;
  reconcileIntervalMs: number;
  autoPauseOnDivergence: boolean;
  withdrawalValidTtlLedgers: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    stellarNetwork: env.STELLAR_NETWORK ?? 'testnet',
    stellarNetworkPassphrase:
      env.STELLAR_NETWORK_PASSPHRASE ?? 'Test SDF Network ; September 2015',
    stellarRpcUrl: env.STELLAR_RPC_URL ?? 'https://soroban-testnet.stellar.org',
    databaseUrl:
      env.DATABASE_URL_UNPOOLED ||
      env.DATABASE_URL ||
      env.POSTGRES_URL_NON_POOLING ||
      env.POSTGRES_URL ||
      'postgres://omnibus:omnibus@127.0.0.1:5432/omnibus',
    vaultContractId: env.VAULT_CONTRACT_ID ?? '',
    sacContractId:
      env.SAC_CONTRACT_ID ??
      'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    tusdcSacContractId: env.TUSDC_SAC_CONTRACT_ID ?? '',
    tusdcIssuerSecret: env.TUSDC_ISSUER_SECRET ?? '',
    vaultAssetCode: env.VAULT_ASSET_CODE ?? 'XLM',
    vaultAssetDecimals: Number(env.VAULT_ASSET_DECIMALS ?? '7'),
    vaultAdminSecret: env.VAULT_ADMIN_SECRET ?? '',
    vaultOperatorSecret: env.VAULT_OPERATOR_SECRET ?? '',
    vaultGuardianSecret: env.VAULT_GUARDIAN_SECRET ?? '',
    vaultColdWalletAddress: env.VAULT_COLD_WALLET_ADDRESS ?? '',
    vaultColdWalletSecret: env.VAULT_COLD_WALLET_SECRET ?? '',
    vaultPqSecretSeedHex: env.VAULT_PQ_SECRET_SEED_HEX ?? '',
    apiPort: Number(env.API_PORT ?? '3000'),
    apiBaseUrl: env.API_BASE_URL ?? 'http://127.0.0.1:3000',
    apiOperatorKey: env.API_OPERATOR_KEY ?? '',
    apiGuardianKey: env.API_GUARDIAN_KEY ?? '',
    apiAdminKey: env.API_ADMIN_KEY ?? '',
    workerPollIntervalMs: Number(env.WORKER_POLL_INTERVAL_MS ?? '5000'),
    reconcileIntervalMs: Number(env.RECONCILE_INTERVAL_MS ?? '30000'),
    autoPauseOnDivergence: (env.AUTO_PAUSE_ON_DIVERGENCE ?? 'true').toLowerCase() === 'true',
    withdrawalValidTtlLedgers: Number(env.WITHDRAWAL_VALID_TTL_LEDGERS ?? '60'),
  };
}
