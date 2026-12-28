import {
  Address,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import type { RawContractEventInput } from './event-parser.js';
import { parsePqSignatureHex, signPqUnpause, signTier2PayoutPq } from './pq.js';
import { parseContractError } from './types.js';

export interface SubmitPayoutParams {
  vaultContractId: string;
  operatorSecret: string;
  requestIdHex: string;
  sacContractId: string;
  destinationAddress: string;
  amount: bigint;
  validUntilLedger: number;
}

export interface SubmitPqPayoutParams extends SubmitPayoutParams {
  pqSeedHex?: string;
  /** Optional pre-signed offline ML-DSA-44 signature (4840 hex chars / 2420 bytes) */
  pqSignatureHex?: string;
}

export interface SubmitPayoutResult {
  outcome: 'CONFIRMED' | 'FAILED_DEFINITIVE' | 'UNCERTAIN';
  txHash?: string;
  ledger?: number;
  errorCode?: string;
  errorMessage?: string;
}

export interface OnChainVaultConfig {
  admin: string;
  operator: string;
  guardian: string;
  paused: boolean;
  maxRequestTtlLedgers: number;
  coldWallet: string | null;
  hasPqTreasuryKey: boolean;
}

export interface StellarRpcAdapter {
  getLatestLedger(): Promise<number>;
  getVaultSacEvents(params: {
    sacContractIds: string[];
    vaultContractId: string;
    startLedger: number;
    cursor?: string;
    limit?: number;
  }): Promise<{ events: RawContractEventInput[]; latestLedger: number; cursor?: string }>;
  getSacBalance(sacContractId: string, holderAddress: string): Promise<{ balance: bigint; ledger: number }>;
  isRequestUsed(vaultContractId: string, requestIdHex: string): Promise<boolean>;
  getVaultConfig(vaultContractId: string): Promise<OnChainVaultConfig>;
  getTransactionStatus(txHash: string): Promise<{ status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND'; ledger?: number }>;
  submitVaultPayout(params: SubmitPayoutParams): Promise<SubmitPayoutResult>;
  submitVaultPayoutPq(params: SubmitPqPayoutParams): Promise<SubmitPayoutResult>;
  submitVaultSweepToCold(params: {
    vaultContractId: string;
    operatorSecret: string;
    requestIdHex: string;
    sacContractId: string;
    amount: bigint;
    validUntilLedger: number;
  }): Promise<SubmitPayoutResult>;
  submitVaultPause(params: {
    vaultContractId: string;
    callerSecret: string;
    reasonCode: string;
  }): Promise<{ txHash: string; ledger: number }>;
  submitVaultUnpause(params: {
    vaultContractId: string;
    adminSecret: string;
  }): Promise<{ txHash: string; ledger: number }>;
  submitVaultUnpausePq(params: {
    vaultContractId: string;
    submitterSecret: string;
    nonceHex: string;
    validUntilLedger: number;
    pqSeedHex?: string;
    pqSignatureHex?: string;
  }): Promise<{ txHash: string; ledger: number }>;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function withRpcRetry<T>(fn: () => Promise<T>, maxAttempts = 4): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (
        attempt < maxAttempts &&
        (msg.includes('fetch failed') || msg.includes('ECONNRESET') || msg.includes('ETIMEDOUT'))
      ) {
        await sleep(800 * attempt);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

export class SorobanRpcClient implements StellarRpcAdapter {
  public readonly server: rpc.Server;
  private readonly simulationSourcePublicKey: string;

  constructor(
    rpcUrl: string,
    private readonly networkPassphrase: string,
    simulationSourcePublicKey?: string,
  ) {
    this.server = new rpc.Server(rpcUrl);
    this.simulationSourcePublicKey =
      simulationSourcePublicKey ?? Keypair.random().publicKey();
  }

  async getLatestLedger(): Promise<number> {
    const res = await withRpcRetry(() => this.server.getLatestLedger());
    return res.sequence;
  }

  async getVaultSacEvents(params: {
    sacContractIds: string[];
    vaultContractId: string;
    startLedger: number;
    cursor?: string;
    limit?: number;
  }): Promise<{ events: RawContractEventInput[]; latestLedger: number; cursor?: string }> {
    const vaultScValB64 = Address.fromString(params.vaultContractId).toScVal().toXDR('base64');
    const transferSymB64 = xdr.ScVal.scvSymbol('transfer').toXDR('base64');
    const mintSymB64 = xdr.ScVal.scvSymbol('mint').toXDR('base64');
    const clawbackSymB64 = xdr.ScVal.scvSymbol('clawback').toXDR('base64');
    const burnSymB64 = xdr.ScVal.scvSymbol('burn').toXDR('base64');

    // Split across 2 EventFilter entries to stay under Stellar RPC's 5-topic-filter limit per filter
    // and cover BOTH 4-topic ["clawback", admin, vault, "**"] and 3-topic ["clawback", vault, "**"]
    const filters: rpc.Api.EventFilter[] = [
      {
        type: 'contract',
        contractIds: params.sacContractIds,
        topics: [
          [transferSymB64, '*', vaultScValB64, '**'],
          [transferSymB64, vaultScValB64, '*', '**'],
          [mintSymB64, vaultScValB64, '**'],
        ],
      },
      {
        type: 'contract',
        contractIds: params.sacContractIds,
        topics: [
          [clawbackSymB64, '*', vaultScValB64, '**'],
          [clawbackSymB64, vaultScValB64, '**'],
          [burnSymB64, vaultScValB64, '**'],
        ],
      },
    ];

    const req = params.cursor
      ? { cursor: params.cursor, filters, limit: params.limit ?? 100 }
      : { startLedger: params.startLedger, filters, limit: params.limit ?? 100 };

    const resp = await withRpcRetry(() => this.server.getEvents(req));
    const events: RawContractEventInput[] = resp.events.map((ev) => ({
      id: ev.id,
      ledger: ev.ledger,
      txHash: ev.txHash,
      contractId: ev.contractId?.contractId() ?? '',
      topicsXdr: ev.topic.map((t) => t.toXDR('base64')),
      valueXdr: ev.value.toXDR('base64'),
    }));

    return {
      events,
      latestLedger: resp.latestLedger,
      cursor: resp.cursor,
    };
  }

  private async simulateCall(
    op: xdr.Operation,
    sourceAccountKey?: string,
  ): Promise<rpc.Api.SimulateTransactionResponse> {
    const pubKey = sourceAccountKey ?? this.simulationSourcePublicKey;
    let account: Awaited<ReturnType<rpc.Server['getAccount']>>;
    try {
      account = await this.server.getAccount(pubKey);
    } catch {
      const { Account } = await import('@stellar/stellar-sdk');
      account = new Account(pubKey, '0');
    }

    const tx = new TransactionBuilder(account, {
      fee: '100',
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(op)
      .setTimeout(30)
      .build();

    return withRpcRetry(() => this.server.simulateTransaction(tx));
  }

  async getSacBalance(
    sacContractId: string,
    holderAddress: string,
  ): Promise<{ balance: bigint; ledger: number }> {
    const sac = new Contract(sacContractId);
    const sim = await this.simulateCall(
      sac.call('balance', Address.fromString(holderAddress).toScVal()),
    );
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
      throw new Error(`getSacBalance simulation failed: ${JSON.stringify(sim)}`);
    }
    return {
      balance: BigInt(scValToNative(sim.result.retval)),
      ledger: sim.latestLedger,
    };
  }

  async isRequestUsed(vaultContractId: string, requestIdHex: string): Promise<boolean> {
    const vault = new Contract(vaultContractId);
    const sim = await this.simulateCall(
      vault.call(
        'is_request_used',
        nativeToScVal(Buffer.from(requestIdHex, 'hex'), { type: 'bytes' }),
      ),
    );
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
      throw new Error(`is_request_used simulation failed: ${JSON.stringify(sim)}`);
    }
    return Boolean(scValToNative(sim.result.retval));
  }

  async getVaultConfig(vaultContractId: string): Promise<OnChainVaultConfig> {
    const vault = new Contract(vaultContractId);
    const sim = await this.simulateCall(vault.call('get_config'));
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
      throw new Error(`get_config simulation failed: ${JSON.stringify(sim)}`);
    }
    const raw = scValToNative(sim.result.retval) as {
      admin: string;
      operator: string;
      guardian: string;
      paused: boolean;
      max_request_ttl_ledgers: number;
      cold_wallet?: string | null;
      pq_treasury_pubkey?: Uint8Array | null;
    };
    return {
      admin: raw.admin,
      operator: raw.operator,
      guardian: raw.guardian,
      paused: Boolean(raw.paused),
      maxRequestTtlLedgers: Number(raw.max_request_ttl_ledgers),
      coldWallet: raw.cold_wallet ?? null,
      hasPqTreasuryKey: Boolean(raw.pq_treasury_pubkey && raw.pq_treasury_pubkey.length === 1312),
    };
  }

  async getTransactionStatus(
    txHash: string,
  ): Promise<{ status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND'; ledger?: number }> {
    const tx = await withRpcRetry(() => this.server.getTransaction(txHash));
    if (tx.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return { status: 'SUCCESS', ledger: tx.ledger };
    }
    if (tx.status === rpc.Api.GetTransactionStatus.FAILED) {
      return { status: 'FAILED', ledger: tx.ledger };
    }
    return { status: 'NOT_FOUND' };
  }

  private async submitSignedOp(
    signer: Keypair,
    op: xdr.Operation,
  ): Promise<{ txHash: string; ledger: number }> {
    const account = await withRpcRetry(() => this.server.getAccount(signer.publicKey()));
    const built = new TransactionBuilder(account, {
      fee: '200000',
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(op)
      .setTimeout(60)
      .build();

    const prepared = await this.server.prepareTransaction(built);
    prepared.sign(signer);

    const sent = await this.server.sendTransaction(prepared);
    if (sent.status === 'ERROR') {
      throw new Error(`sendTransaction ERROR: ${sent.errorResult?.toXDR('base64') ?? 'unknown'}`);
    }

    for (let i = 0; i < 40; i++) {
      const tx = await this.server.getTransaction(sent.hash);
      if (tx.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return { txHash: sent.hash, ledger: tx.ledger };
      }
      if (tx.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new Error(`Transaction FAILED (${sent.hash})`);
      }
      await sleep(1500);
    }
    throw new Error(`TIMEOUT waiting for tx ${sent.hash}`);
  }

  private async simulateAndSubmitContractOp(
    signer: Keypair,
    op: xdr.Operation,
  ): Promise<SubmitPayoutResult> {
    let sim: rpc.Api.SimulateTransactionResponse;
    let built: ReturnType<TransactionBuilder['build']>;
    try {
      const account = await withRpcRetry(() => this.server.getAccount(signer.publicKey()));
      built = new TransactionBuilder(account, {
        fee: '200000',
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(op)
        .setTimeout(60)
        .build();
      sim = await withRpcRetry(() => this.server.simulateTransaction(built));
    } catch (err) {
      // Pre-submission RPC failure: transaction was NEVER broadcast on-chain, safe to release reservation
      return {
        outcome: 'FAILED_DEFINITIVE',
        errorCode: 'SIMULATION_RPC_ERROR',
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }

    if (!rpc.Api.isSimulationSuccess(sim)) {
      const parsed = parseContractError(sim.error);
      // Transaction was never broadcast; distinguish deterministic contract policy rejection vs simulation error
      return {
        outcome: 'FAILED_DEFINITIVE',
        errorCode: parsed.isDeterministicPolicyError ? parsed.code : 'SIMULATION_RPC_ERROR',
        errorMessage: parsed.message,
      };
    }

    const prepared = rpc.assembleTransaction(built, sim).build();
    prepared.sign(signer);

    let txHash: string | undefined;
    try {
      const sent = await this.server.sendTransaction(prepared);
      txHash = sent.hash;
      if (sent.status === 'ERROR') {
        return {
          outcome: 'FAILED_DEFINITIVE',
          txHash,
          errorCode: 'SEND_TRANSACTION_ERROR',
          errorMessage: sent.errorResult?.toXDR('base64') ?? 'sendTransaction ERROR',
        };
      }

      for (let i = 0; i < 35; i++) {
        const tx = await this.server.getTransaction(sent.hash);
        if (tx.status === rpc.Api.GetTransactionStatus.SUCCESS) {
          return { outcome: 'CONFIRMED', txHash: sent.hash, ledger: tx.ledger };
        }
        if (tx.status === rpc.Api.GetTransactionStatus.FAILED) {
          return {
            outcome: 'FAILED_DEFINITIVE',
            txHash: sent.hash,
            ledger: tx.ledger,
            errorCode: 'ONCHAIN_TX_FAILED',
            errorMessage: `Transaction failed on-chain (${sent.hash})`,
          };
        }
        await sleep(1500);
      }

      return {
        outcome: 'UNCERTAIN',
        txHash,
        errorCode: 'CONFIRMATION_TIMEOUT',
        errorMessage: `Timed out waiting for confirmation of ${txHash}`,
      };
    } catch (err) {
      return {
        outcome: 'UNCERTAIN',
        txHash,
        errorCode: 'RPC_NETWORK_ERROR',
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async submitVaultPayout(params: SubmitPayoutParams): Promise<SubmitPayoutResult> {
    const operator = Keypair.fromSecret(params.operatorSecret);
    const vault = new Contract(params.vaultContractId);
    const op = vault.call(
      'payout',
      nativeToScVal(Buffer.from(params.requestIdHex, 'hex'), { type: 'bytes' }),
      Address.fromString(params.sacContractId).toScVal(),
      Address.fromString(params.destinationAddress).toScVal(),
      nativeToScVal(params.amount, { type: 'i128' }),
      nativeToScVal(params.validUntilLedger, { type: 'u32' }),
    );
    return this.simulateAndSubmitContractOp(operator, op);
  }

  async submitVaultPayoutPq(params: SubmitPqPayoutParams): Promise<SubmitPayoutResult> {
    const operator = Keypair.fromSecret(params.operatorSecret);
    const vault = new Contract(params.vaultContractId);
    let pqSignature: Uint8Array;
    if (params.pqSignatureHex) {
      pqSignature = parsePqSignatureHex(params.pqSignatureHex);
    } else if (params.pqSeedHex) {
      pqSignature = signTier2PayoutPq({
        networkPassphrase: this.networkPassphrase,
        vaultContractId: params.vaultContractId,
        requestIdHex: params.requestIdHex,
        sacContractId: params.sacContractId,
        destinationAddress: params.destinationAddress,
        amount: params.amount,
        validUntilLedger: params.validUntilLedger,
        pqSeedHex: params.pqSeedHex,
      });
    } else {
      throw new Error('Either pqSignatureHex (offline) or pqSeedHex is required for Tier-2 PQ payout');
    }
    const op = vault.call(
      'payout_pq_approved',
      nativeToScVal(Buffer.from(params.requestIdHex, 'hex'), { type: 'bytes' }),
      Address.fromString(params.sacContractId).toScVal(),
      Address.fromString(params.destinationAddress).toScVal(),
      nativeToScVal(params.amount, { type: 'i128' }),
      nativeToScVal(params.validUntilLedger, { type: 'u32' }),
      nativeToScVal(Buffer.from(pqSignature), { type: 'bytes' }),
    );
    return this.simulateAndSubmitContractOp(operator, op);
  }

  async submitVaultSweepToCold(params: {
    vaultContractId: string;
    operatorSecret: string;
    requestIdHex: string;
    sacContractId: string;
    amount: bigint;
    validUntilLedger: number;
  }): Promise<SubmitPayoutResult> {
    const operator = Keypair.fromSecret(params.operatorSecret);
    const vault = new Contract(params.vaultContractId);
    const op = vault.call(
      'sweep_to_cold',
      nativeToScVal(Buffer.from(params.requestIdHex, 'hex'), { type: 'bytes' }),
      Address.fromString(params.sacContractId).toScVal(),
      nativeToScVal(params.amount, { type: 'i128' }),
      nativeToScVal(params.validUntilLedger, { type: 'u32' }),
    );
    return this.simulateAndSubmitContractOp(operator, op);
  }

  async submitVaultPause(params: {
    vaultContractId: string;
    callerSecret: string;
    reasonCode: string;
  }): Promise<{ txHash: string; ledger: number }> {
    const caller = Keypair.fromSecret(params.callerSecret);
    const vault = new Contract(params.vaultContractId);
    return this.submitSignedOp(
      caller,
      vault.call(
        'pause',
        Address.fromString(caller.publicKey()).toScVal(),
        nativeToScVal(params.reasonCode, { type: 'symbol' }),
      ),
    );
  }

  async submitVaultUnpause(params: {
    vaultContractId: string;
    adminSecret: string;
  }): Promise<{ txHash: string; ledger: number }> {
    const admin = Keypair.fromSecret(params.adminSecret);
    const vault = new Contract(params.vaultContractId);
    return this.submitSignedOp(admin, vault.call('unpause'));
  }

  async submitVaultUnpausePq(params: {
    vaultContractId: string;
    submitterSecret: string;
    nonceHex: string;
    validUntilLedger: number;
    pqSeedHex?: string;
    pqSignatureHex?: string;
  }): Promise<{ txHash: string; ledger: number }> {
    const submitter = Keypair.fromSecret(params.submitterSecret);
    const vault = new Contract(params.vaultContractId);
    let pqSignature: Uint8Array;
    if (params.pqSignatureHex) {
      pqSignature = parsePqSignatureHex(params.pqSignatureHex);
    } else if (params.pqSeedHex) {
      pqSignature = signPqUnpause({
        networkPassphrase: this.networkPassphrase,
        vaultContractId: params.vaultContractId,
        nonceHex: params.nonceHex,
        validUntilLedger: params.validUntilLedger,
        pqSeedHex: params.pqSeedHex,
      });
    } else {
      throw new Error('Either pqSignatureHex (offline) or pqSeedHex is required for unpause_pq');
    }
    return this.submitSignedOp(
      submitter,
      vault.call(
        'unpause_pq',
        nativeToScVal(Buffer.from(params.nonceHex, 'hex'), { type: 'bytes' }),
        nativeToScVal(params.validUntilLedger, { type: 'u32' }),
        nativeToScVal(Buffer.from(pqSignature), { type: 'bytes' }),
      ),
    );
  }
}

export async function fundTestnetAccount(
  publicKey: string,
  rpcClient?: SorobanRpcClient,
): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(publicKey)}`);
      if (res.ok) {
        lastErr = undefined;
        break;
      }
      const body = await res.text();
      if (body.includes('createAccountAlreadyExist')) {
        lastErr = undefined;
        break;
      }
      lastErr = new Error(`Friendbot failed for ${publicKey}: ${res.status} ${body}`);
    } catch (err) {
      lastErr = err;
    }
    await sleep(1500 * attempt);
  }
  if (lastErr) {
    throw lastErr;
  }
  if (rpcClient) {
    for (let i = 0; i < 15; i++) {
      try {
        await rpcClient.server.getAccount(publicKey);
        return;
      } catch {
        await sleep(1000);
      }
    }
  }
}
