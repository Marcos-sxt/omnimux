import { randomBytes } from 'node:crypto';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  GatewayTimeoutException,
  Get,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  Address,
  Asset,
  Contract,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  type xdr,
} from '@stellar/stellar-sdk';
import {
  InsufficientBalanceError,
  decodeMuxedContractAddress,
  formatFixedUnits,
  fundTestnetAccount,
  parsePositiveI128,
} from '@omnibus/shared';
import { OmnibusContext } from './omnibus.context.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_SYMBOL_RE = /^[A-Za-z0-9_]{1,9}$/;
const DEMO_DEPOSIT_RATE_WINDOW_MS = 60_000;
const DEMO_DEPOSIT_MAX_PER_WINDOW = 6;

@Controller('v1')
export class OmnibusController {
  private readonly demoDepositTimestamps: number[] = [];

  constructor(@Inject(OmnibusContext) private readonly ctx: OmnibusContext) {}

  private assertRoleKey(role: 'operator' | 'guardian' | 'admin', providedKey?: string) {
    const expected =
      role === 'operator'
        ? this.ctx.config.apiOperatorKey
        : role === 'guardian'
          ? this.ctx.config.apiGuardianKey
          : this.ctx.config.apiAdminKey;
    // Enforced whenever role API keys are configured in environment
    if (expected && providedKey !== expected) {
      throw new UnauthorizedException(`Valid X-API-Key for role '${role}' is required`);
    }
  }

  private assertUuid(value: string, label: string) {
    if (!UUID_RE.test(value)) {
      throw new BadRequestException(`Invalid UUID for ${label}`);
    }
  }

  private async requireVault() {
    const vault = await this.ctx.resolvePrimaryVault();
    if (!vault) {
      throw new NotFoundException('No vault configured in database. Run pnpm deploy:vault first.');
    }
    return vault;
  }

  @Get('openapi.json')
  openApiSpec() {
    return {
      openapi: '3.1.0',
      info: {
        title: 'OmniMux Programmable Omnibus API',
        version: '0.2.0',
        description:
          'CAP-84 (W...) multi-asset omnibus vault API with double-entry PostgreSQL ledger, Soroban Protocol 30 ML-DSA-44 post-quantum dual-control, and automated circuit breakers.',
      },
      paths: {
        '/v1/health': { get: { summary: 'API, DB, checkpoint, and latest Stellar ledger health' } },
        '/v1/vault': { get: { summary: 'Vault config, on-chain policies, balances, and PQ status' } },
        '/v1/vault/pause': { post: { summary: 'Trigger guardian/admin circuit breaker pause()' } },
        '/v1/vault/unpause': { post: { summary: 'Admin unpause()' } },
        '/v1/vault/unpause-pq': {
          post: { summary: 'Protocol 30 ML-DSA-44 post-quantum emergency unpause_pq()' },
        },
        '/v1/beneficiaries': {
          get: { summary: 'Paginated beneficiaries with CAP-84 W... addresses and multi-asset balances' },
          post: { summary: 'Provision beneficiary + lock-free CAP-84 W... address' },
        },
        '/v1/beneficiaries/{id}/ledger': { get: { summary: 'Double-entry audit statement' } },
        '/v1/deposits/unassigned': { get: { summary: 'List quarantined unassigned deposits' } },
        '/v1/deposits/unassigned/{id}/assign': {
          post: { summary: 'Reclassify unassigned deposit via compensating journal entry' },
        },
        '/v1/withdrawals': {
          post: {
            summary: 'Idempotent payout (Tier-1 hot cap or Tier-2 ML-DSA-44 post-quantum dual-control)',
          },
        },
        '/v1/withdrawals/{id}': { get: { summary: 'Inspect withdrawal state machine status' } },
        '/v1/reconciliation/run': { post: { summary: 'Run DoS-safe on-chain vs ledger reconciliation' } },
        '/v1/reconciliation/alerts': { get: { summary: 'List reconciliation & circuit breaker alerts' } },
        '/v1/demo/deposit': {
          post: { summary: 'Testnet-only helper: send live SAC deposit to a beneficiary W... address' },
        },
      },
    };
  }

  @Get('health')
  async health() {
    await this.ctx.db.query('SELECT 1');
    const vault = await this.ctx.resolvePrimaryVault();
    let checkpointLedger: number | null = null;
    if (vault) {
      const cp = await this.ctx.db.query<{ last_processed_ledger: string }>(
        `SELECT last_processed_ledger::text FROM ingestion_checkpoints WHERE vault_id = $1`,
        [vault.id],
      );
      checkpointLedger = cp.rows[0] ? Number(cp.rows[0].last_processed_ledger) : null;
    }
    let latestLedger: number | null = null;
    try {
      latestLedger = await this.ctx.rpc.getLatestLedger();
    } catch {
      latestLedger = null;
    }
    return {
      status: 'ok',
      network: this.ctx.config.stellarNetwork,
      vaultContractId: vault?.contract_id ?? null,
      checkpointLedger,
      latestLedger,
    };
  }

  @Get('vault')
  async getVault() {
    const vault = await this.requireVault();
    const assetsRes = await this.ctx.db.query<{
      id: string;
      code: string;
      sac_contract_id: string;
      decimals: number;
      max_payout_per_tx: string;
      max_tier2_payout_per_tx: string;
      max_payout_per_window: string;
      max_sweep_per_window: string;
      window_seconds: string;
      enabled: boolean;
    }>(
      `SELECT id, code, sac_contract_id, decimals, max_payout_per_tx::text,
              max_tier2_payout_per_tx::text, max_payout_per_window::text,
              max_sweep_per_window::text, window_seconds::text, enabled
       FROM assets WHERE vault_id = $1 ORDER BY code ASC`,
      [vault.id],
    );

    let onChainConfig = null;
    try {
      onChainConfig = await this.ctx.rpc.getVaultConfig(vault.contract_id);
    } catch {
      onChainConfig = null;
    }

    const assetSummaries = await Promise.all(
      assetsRes.rows.map(async (a) => {
        const accounting = await this.ctx.ledger.getVaultAccountingSummary(vault.id, a.id);
        let onChainBalance: string | null = null;
        try {
          const bal = await this.ctx.rpc.getSacBalance(a.sac_contract_id, vault.contract_id);
          onChainBalance = bal.balance.toString();
        } catch {
          onChainBalance = null;
        }
        return {
          assetId: a.id,
          code: a.code,
          sacContractId: a.sac_contract_id,
          decimals: a.decimals,
          enabled: a.enabled,
          policy: {
            maxPayoutPerTx: a.max_payout_per_tx,
            maxTier2PayoutPerTx: a.max_tier2_payout_per_tx,
            maxPayoutPerWindow: a.max_payout_per_window,
            maxSweepPerWindow: a.max_sweep_per_window,
            windowSeconds: a.window_seconds,
            windowType: 'FIXED_TUMBLING_BUCKET',
          },
          onChainBalance,
          ledger: {
            vaultAssetBalance: accounting.vaultAssetBalance.toString(),
            totalAvailable: accounting.totalAvailable.toString(),
            totalReserved: accounting.totalReserved.toString(),
            totalUnassigned: accounting.totalUnassigned.toString(),
            totalLiabilities: accounting.totalLiabilities.toString(),
            balanced: accounting.balanced,
          },
        };
      }),
    );

    return {
      vaultId: vault.id,
      network: vault.network,
      name: vault.name,
      contractId: vault.contract_id,
      roles: {
        admin: vault.admin_address,
        operator: vault.operator_address,
        guardian: vault.guardian_address,
        coldWallet: onChainConfig?.coldWallet ?? vault.cold_wallet_address ?? null,
        hasPqTreasuryKey: onChainConfig?.hasPqTreasuryKey ?? Boolean(vault.pq_treasury_pubkey_hex),
      },
      isPaused: onChainConfig?.paused ?? vault.is_paused,
      onChainConfig,
      assets: assetSummaries,
      trustModelNotice:
        'Custodial omnibus reference infrastructure: W... addresses identify logical beneficiaries off-chain and do not confer independent on-chain custody or signing authority.',
    };
  }

  @Post('vault/pause')
  @HttpCode(200)
  async pauseVault(
    @Headers('x-api-key') apiKey: string | undefined,
    @Body() body: { reasonCode?: string } = {},
  ) {
    this.assertRoleKey('guardian', apiKey);
    const vault = await this.requireVault();
    const callerSecret =
      this.ctx.config.vaultGuardianSecret || this.ctx.config.vaultAdminSecret;
    if (!callerSecret) {
      throw new BadRequestException('VAULT_GUARDIAN_SECRET or VAULT_ADMIN_SECRET not configured');
    }
    const reasonCode = (body?.reasonCode ?? 'MANUAL_OP').trim();
    if (!SHORT_SYMBOL_RE.test(reasonCode)) {
      throw new BadRequestException(
        'reasonCode must be 1..9 ASCII alphanumeric/underscore characters (Soroban short Symbol)',
      );
    }
    const tx = await this.ctx.rpc.submitVaultPause({
      vaultContractId: vault.contract_id,
      callerSecret,
      reasonCode,
    });
    await this.ctx.db.query(`UPDATE vaults SET is_paused = TRUE WHERE id = $1`, [vault.id]);
    return { status: 'PAUSED', reasonCode, txHash: tx.txHash, ledger: tx.ledger };
  }

  @Post('vault/unpause')
  @HttpCode(200)
  async unpauseVault(@Headers('x-api-key') apiKey: string | undefined) {
    this.assertRoleKey('admin', apiKey);
    const vault = await this.requireVault();
    if (!this.ctx.config.vaultAdminSecret) {
      throw new BadRequestException('VAULT_ADMIN_SECRET not configured');
    }
    const tx = await this.ctx.rpc.submitVaultUnpause({
      vaultContractId: vault.contract_id,
      adminSecret: this.ctx.config.vaultAdminSecret,
    });
    await this.ctx.db.query(`UPDATE vaults SET is_paused = FALSE WHERE id = $1`, [vault.id]);
    return { status: 'ACTIVE', method: 'ED25519_ADMIN', txHash: tx.txHash, ledger: tx.ledger };
  }

  @Post('vault/unpause-pq')
  @HttpCode(200)
  async unpauseVaultPq(
    @Headers('x-api-key') apiKey: string | undefined,
    @Body()
    body: {
      pqSignatureHex?: string;
      nonceHex?: string;
      validUntilLedger?: number;
    } = {},
  ) {
    this.assertRoleKey('admin', apiKey);
    const vault = await this.requireVault();
    const hasOfflineSig = Boolean(body?.pqSignatureHex);
    if (!hasOfflineSig && !this.ctx.config.vaultPqSecretSeedHex) {
      throw new BadRequestException(
        'Provide offline pqSignatureHex (+ nonceHex + validUntilLedger) or configure VAULT_PQ_SECRET_SEED_HEX',
      );
    }
    if (hasOfflineSig && (!body.nonceHex || !body.validUntilLedger)) {
      throw new BadRequestException(
        'When supplying offline pqSignatureHex, nonceHex (64 hex chars) and validUntilLedger are required',
      );
    }
    const submitterSecret =
      this.ctx.config.vaultOperatorSecret || this.ctx.config.vaultGuardianSecret;
    if (!submitterSecret) {
      throw new BadRequestException('No fee-paying submitter key configured');
    }
    const latestLedger = await this.ctx.rpc.getLatestLedger();
    const nonceHex = body?.nonceHex ?? randomBytes(32).toString('hex');
    const validUntilLedger = body?.validUntilLedger ?? latestLedger + 60;
    const tx = await this.ctx.rpc.submitVaultUnpausePq({
      vaultContractId: vault.contract_id,
      submitterSecret,
      nonceHex,
      validUntilLedger,
      pqSeedHex: hasOfflineSig ? undefined : this.ctx.config.vaultPqSecretSeedHex,
      pqSignatureHex: body?.pqSignatureHex,
    });
    await this.ctx.db.query(`UPDATE vaults SET is_paused = FALSE WHERE id = $1`, [vault.id]);
    return {
      status: 'ACTIVE',
      method: hasOfflineSig ? 'ML_DSA_44_OFFLINE_SIGNATURE' : 'ML_DSA_44_POST_QUANTUM',
      nonceHex,
      txHash: tx.txHash,
      ledger: tx.ledger,
    };
  }

  @Post('beneficiaries')
  async createBeneficiary(
    @Headers('x-api-key') apiKey: string | undefined,
    @Body() body: { externalRef?: string; displayName?: string },
  ) {
    this.assertRoleKey('operator', apiKey);
    const vault = await this.requireVault();
    const ref = body?.externalRef?.trim() ?? '';
    const name = body?.displayName?.trim() ?? '';
    if (!ref || !name || ref.length > 80 || name.length > 120) {
      throw new BadRequestException(
        'externalRef (1..80 chars) and displayName (1..120 chars) are required',
      );
    }
    try {
      return await this.ctx.virtualAccounts.createBeneficiaryWithVirtualAccount(
        vault.id,
        ref,
        name,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('duplicate key')) {
        throw new ConflictException(`Beneficiary with externalRef '${ref}' already exists`);
      }
      throw new BadRequestException(msg);
    }
  }

  @Get('beneficiaries')
  async listBeneficiaries(
    @Query('limit') limitRaw?: string,
    @Query('offset') offsetRaw?: string,
  ) {
    const vault = await this.requireVault();
    const limit = limitRaw ? Number(limitRaw) : 50;
    const offset = offsetRaw ? Number(offsetRaw) : 0;
    const paged = await this.ctx.virtualAccounts.listBeneficiariesWithBalances(vault.id, {
      limit,
      offset,
    });

    const grouped = new Map<
      string,
      {
        beneficiaryId: string;
        externalRef: string;
        displayName: string;
        status: string;
        virtualAccount: {
          muxedId: string;
          wAddress: string;
          status: string;
        };
        balances: Record<string, { available: string; reserved: string }>;
      }
    >();

    for (const r of paged.rows) {
      let entry = grouped.get(r.beneficiary_id);
      if (!entry) {
        entry = {
          beneficiaryId: r.beneficiary_id,
          externalRef: r.external_ref,
          displayName: r.display_name,
          status: r.status,
          virtualAccount: {
            muxedId: r.muxed_id,
            wAddress: r.w_address,
            status: r.va_status,
          },
          balances: {},
        };
        grouped.set(r.beneficiary_id, entry);
      }
      if (r.asset_code) {
        entry.balances[r.asset_code] = {
          available: r.available_balance ?? '0',
          reserved: r.reserved_balance ?? '0',
        };
      }
    }

    return {
      vaultId: vault.id,
      contractId: vault.contract_id,
      total: paged.total,
      limit: paged.limit,
      offset: paged.offset,
      beneficiaries: [...grouped.values()],
    };
  }

  @Get('beneficiaries/:id/ledger')
  async getBeneficiaryLedger(@Param('id') beneficiaryId: string) {
    this.assertUuid(beneficiaryId, 'beneficiaryId');
    const lines = await this.ctx.ledger.getBeneficiaryLedger(beneficiaryId);
    return { beneficiaryId, entries: lines };
  }

  @Get('deposits/unassigned')
  async listUnassignedDeposits() {
    const vault = await this.requireVault();
    const res = await this.ctx.db.query(
      `SELECT ud.id, ud.reason, ud.amount::text, ud.received_muxed_id::text, ud.status,
              ud.resolved_beneficiary_id, ud.created_at, ud.resolved_at,
              a.code AS asset_code, ce.tx_hash, ce.ledger_sequence::text, ce.from_address
       FROM unassigned_deposits ud
       JOIN assets a ON a.id = ud.asset_id
       JOIN chain_events ce ON ce.id = ud.chain_event_id
       WHERE ud.vault_id = $1
       ORDER BY ud.created_at DESC
       LIMIT 100`,
      [vault.id],
    );
    return { vaultId: vault.id, unassignedDeposits: res.rows };
  }

  @Post('deposits/unassigned/:id/assign')
  @HttpCode(200)
  async assignUnassignedDeposit(
    @Headers('x-api-key') apiKey: string | undefined,
    @Param('id') id: string,
    @Body() body: { beneficiaryId?: string },
  ) {
    this.assertRoleKey('operator', apiKey);
    this.assertUuid(id, 'unassignedDepositId');
    if (!body?.beneficiaryId) {
      throw new BadRequestException('beneficiaryId is required');
    }
    this.assertUuid(body.beneficiaryId, 'beneficiaryId');
    try {
      return await this.ctx.ledger.assignUnassignedDeposit(id, body.beneficiaryId);
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : String(err));
    }
  }

  @Post('ingestion/run')
  @HttpCode(200)
  async runIngestion(
    @Headers('x-api-key') apiKey: string | undefined,
    @Body() body: { fromLedger?: number } = {},
  ) {
    this.assertRoleKey('operator', apiKey);
    const vault = await this.requireVault();
    return this.ctx.ingestion.ingestVaultOnce(vault.id, body?.fromLedger);
  }

  @Post('withdrawals')
  async createWithdrawal(
    @Headers('x-api-key') apiKey: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body()
    body: {
      beneficiaryId?: string;
      assetCode?: string;
      destinationAddress?: string;
      amount?: string;
      tier2PqApproved?: boolean;
      pqSignatureHex?: string;
      validUntilLedger?: number;
    },
  ) {
    this.assertRoleKey('operator', apiKey);
    const vault = await this.requireVault();
    if (!idempotencyKey || idempotencyKey.length > 128) {
      throw new BadRequestException('Idempotency-Key header (1..128 chars) is required');
    }
    if (!body?.beneficiaryId || !body?.destinationAddress || !body?.amount) {
      throw new BadRequestException('beneficiaryId, destinationAddress, and amount are required');
    }
    this.assertUuid(body.beneficiaryId, 'beneficiaryId');
    if (!this.ctx.config.vaultOperatorSecret) {
      throw new BadRequestException('VAULT_OPERATOR_SECRET is not configured');
    }
    if (body.pqSignatureHex && !body.validUntilLedger) {
      throw new BadRequestException('validUntilLedger is required when supplying offline pqSignatureHex');
    }
    if (body.tier2PqApproved && !body.pqSignatureHex && !this.ctx.config.vaultPqSecretSeedHex) {
      throw new BadRequestException(
        'Provide offline pqSignatureHex or configure VAULT_PQ_SECRET_SEED_HEX for Tier-2 PQ payout',
      );
    }

    try {
      return await this.ctx.withdrawals.createAndExecuteWithdrawal({
        vaultId: vault.id,
        assetCode: body.assetCode ?? this.ctx.config.vaultAssetCode,
        beneficiaryId: body.beneficiaryId,
        destinationAddress: body.destinationAddress,
        amount: body.amount,
        idempotencyKey,
        operatorSecret: this.ctx.config.vaultOperatorSecret,
        validTtlLedgers: this.ctx.config.withdrawalValidTtlLedgers,
        validUntilLedger: body.validUntilLedger,
        pqSeedHex:
          body.tier2PqApproved && !body.pqSignatureHex
            ? this.ctx.config.vaultPqSecretSeedHex
            : undefined,
        pqSignatureHex: body.pqSignatureHex,
      });
    } catch (err) {
      if (err instanceof InsufficientBalanceError) {
        throw new UnprocessableEntityException({
          code: 'INSUFFICIENT_BALANCE',
          message: err.message,
        });
      }
      throw new BadRequestException(err instanceof Error ? err.message : String(err));
    }
  }

  @Get('withdrawals/:id')
  async getWithdrawal(@Param('id') id: string) {
    this.assertUuid(id, 'withdrawalId');
    const record = await this.ctx.withdrawals.getById(id);
    if (!record) {
      throw new NotFoundException(`Withdrawal not found: ${id}`);
    }
    return record;
  }

  @Post('reconciliation/run')
  @HttpCode(200)
  async runReconciliation(
    @Headers('x-api-key') apiKey: string | undefined,
    @Body() body: { autoPause?: boolean; pauseOnPositiveDivergence?: boolean } = {},
  ) {
    this.assertRoleKey('guardian', apiKey);
    const vault = await this.requireVault();
    const autoPause = body?.autoPause ?? this.ctx.config.autoPauseOnDivergence;
    const results = await this.ctx.reconciliation.runForVault(vault.id, {
      autoPauseOnDivergence: autoPause,
      pauseOnPositiveDivergence: body?.pauseOnPositiveDivergence ?? false,
      reingestBeforePause: () => this.ctx.ingestion.ingestVaultOnce(vault.id),
      reconcileWithdrawalsBeforePause: () => this.ctx.withdrawals.reconcilePendingWithdrawals(),
      guardianSecret: this.ctx.config.vaultGuardianSecret,
    });
    return { vaultId: vault.id, results };
  }

  @Get('reconciliation/alerts')
  async listReconciliationAlerts() {
    const vault = await this.requireVault();
    const alerts = await this.ctx.reconciliation.listAlerts(vault.id);
    const regEvents = await this.ctx.db.query(
      `SELECT ce.id, ce.classification, ce.tx_hash, ce.ledger_sequence::text, ce.amount::text,
              ce.created_at, a.code AS asset_code
       FROM chain_events ce
       JOIN assets a ON a.id = ce.asset_id
       WHERE ce.vault_id = $1 AND ce.classification IN ('CLAWBACK', 'BURN')
       ORDER BY ce.created_at DESC
       LIMIT 20`,
      [vault.id],
    );
    return { vaultId: vault.id, alerts, regulatedEvents: regEvents.rows };
  }

  /**
   * Testnet-only interactive demo endpoint allowing evaluators in the Operations Console
   * to send a real on-chain SAC deposit (XLM or tUSDC) to any W... address and watch live ingestion.
   */
  @Post('demo/deposit')
  @HttpCode(200)
  async demoTestnetDeposit(
    @Headers('x-api-key') apiKey: string | undefined,
    @Body() body: { wAddress?: string; assetCode?: string; amount?: string },
  ) {
    this.assertRoleKey('operator', apiKey);
    if (this.ctx.config.stellarNetwork !== 'testnet') {
      throw new BadRequestException('Demo deposit helper is only available on testnet');
    }

    // Simple in-memory rate limit to prevent Friendbot/RPC flooding
    const now = Date.now();
    while (
      this.demoDepositTimestamps.length > 0 &&
      now - this.demoDepositTimestamps[0] > DEMO_DEPOSIT_RATE_WINDOW_MS
    ) {
      this.demoDepositTimestamps.shift();
    }
    if (this.demoDepositTimestamps.length >= DEMO_DEPOSIT_MAX_PER_WINDOW) {
      throw new HttpException(
        'Too many demo deposit requests; please wait a minute before retrying.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    this.demoDepositTimestamps.push(now);

    const vault = await this.requireVault();
    const wAddress = body?.wAddress?.trim() ?? '';
    const assetCode = body?.assetCode ?? 'XLM';

    if (StrKey.isValidMuxedContract(wAddress)) {
      const decoded = decodeMuxedContractAddress(wAddress);
      if (decoded.contractId !== vault.contract_id) {
        throw new BadRequestException(
          `CAP-84 W... address belongs to contract ${decoded.contractId}, not active vault ${vault.contract_id}`,
        );
      }
    } else if (StrKey.isValidContract(wAddress)) {
      if (wAddress !== vault.contract_id) {
        throw new BadRequestException(
          `Destination contract ${wAddress} does not match active vault ${vault.contract_id}`,
        );
      }
    } else {
      throw new BadRequestException(
        'Valid CAP-84 W... address (or base vault C... address) is required',
      );
    }

    const amount = parsePositiveI128(body?.amount ?? '100000000');

    const assetRes = await this.ctx.db.query<{ sac_contract_id: string; decimals: number }>(
      `SELECT sac_contract_id, decimals FROM assets WHERE vault_id = $1 AND code = $2 AND enabled = TRUE`,
      [vault.id, assetCode],
    );
    const assetRow = assetRes.rows[0];
    if (!assetRow) {
      throw new BadRequestException(`Asset ${assetCode} not enabled in vault`);
    }

    const sender = Keypair.random();
    await fundTestnetAccount(sender.publicKey(), this.ctx.rpc);

    if (assetCode === 'tUSDC') {
      if (!this.ctx.config.tusdcIssuerSecret) {
        throw new BadRequestException('TUSDC_ISSUER_SECRET not configured');
      }
      const issuer = Keypair.fromSecret(this.ctx.config.tusdcIssuerSecret);
      const tusdc = new Asset('tUSDC', issuer.publicKey());
      const acc = await this.ctx.rpc.server.getAccount(sender.publicKey());
      // Pure BigInt formatting — zero floating-point arithmetic
      const humanStr = formatFixedUnits(amount, assetRow.decimals);
      const trustTx = new TransactionBuilder(acc, {
        fee: '100000',
        networkPassphrase: this.ctx.config.stellarNetworkPassphrase,
      })
        .addOperation(Operation.changeTrust({ asset: tusdc, source: sender.publicKey() }))
        .addOperation(
          Operation.payment({
            destination: sender.publicKey(),
            asset: tusdc,
            amount: humanStr,
            source: issuer.publicKey(),
          }),
        )
        .setTimeout(60)
        .build();
      trustTx.sign(sender, issuer);
      const sentTrust = await this.ctx.rpc.server.sendTransaction(trustTx);
      let trustConfirmed = false;
      for (let i = 0; i < 30; i++) {
        const st = await this.ctx.rpc.server.getTransaction(sentTrust.hash);
        if (st.status === rpc.Api.GetTransactionStatus.SUCCESS) {
          trustConfirmed = true;
          break;
        }
        if (st.status === rpc.Api.GetTransactionStatus.FAILED) {
          throw new BadRequestException('Failed to issue testnet tUSDC to sender');
        }
        await new Promise((r) => setTimeout(r, 1200));
      }
      if (!trustConfirmed) {
        throw new GatewayTimeoutException('Timed out confirming testnet tUSDC issuance transaction');
      }
    }

    const sac = new Contract(assetRow.sac_contract_id);
    const senderAcc = await this.ctx.rpc.server.getAccount(sender.publicKey());
    const built = new TransactionBuilder(senderAcc, {
      fee: '100000',
      networkPassphrase: this.ctx.config.stellarNetworkPassphrase,
    })
      .addOperation(
        sac.call(
          'transfer',
          Address.fromString(sender.publicKey()).toScVal(),
          Address.fromString(wAddress).toScVal(),
          nativeToScVal(amount, { type: 'i128' }),
        ) as xdr.Operation,
      )
      .setTimeout(60)
      .build();

    const prepared = await this.ctx.rpc.server.prepareTransaction(built);
    prepared.sign(sender);
    const sent = await this.ctx.rpc.server.sendTransaction(prepared);
    let confirmedLedger = 0;
    for (let i = 0; i < 35; i++) {
      const tx = await this.ctx.rpc.server.getTransaction(sent.hash);
      if (tx.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        confirmedLedger = tx.ledger;
        break;
      }
      if (tx.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new BadRequestException(`Testnet deposit tx failed (${sent.hash})`);
      }
      await new Promise((r) => setTimeout(r, 1200));
    }
    if (confirmedLedger === 0) {
      throw new GatewayTimeoutException(
        `Timed out waiting for Testnet deposit tx ${sent.hash} confirmation`,
      );
    }

    const ingestionStats = await this.ctx.ingestion.ingestVaultOnce(vault.id);
    return {
      txHash: sent.hash,
      ledger: confirmedLedger,
      assetCode,
      amount: amount.toString(),
      toAddress: wAddress,
      ingestion: ingestionStats,
    };
  }
}
