import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InsufficientBalanceError } from '@omnibus/shared';
import { OmnibusContext } from './omnibus.context.js';

@Controller('v1')
export class OmnibusController {
  constructor(@Inject(OmnibusContext) private readonly ctx: OmnibusContext) {}

  private async requireVault() {
    const vault = await this.ctx.resolvePrimaryVault();
    if (!vault) {
      throw new NotFoundException('No vault configured in database. Run pnpm deploy:vault first.');
    }
    return vault;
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
      max_payout_per_window: string;
      window_seconds: string;
      enabled: boolean;
    }>(
      `SELECT id, code, sac_contract_id, decimals, max_payout_per_tx::text,
              max_payout_per_window::text, window_seconds::text, enabled
       FROM assets WHERE vault_id = $1`,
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
            maxPayoutPerWindow: a.max_payout_per_window,
            windowSeconds: a.window_seconds,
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
  async pauseVault(@Body() body: { reasonCode?: string } = {}) {
    const vault = await this.requireVault();
    const callerSecret =
      this.ctx.config.vaultGuardianSecret || this.ctx.config.vaultAdminSecret;
    if (!callerSecret) {
      throw new BadRequestException('VAULT_GUARDIAN_SECRET or VAULT_ADMIN_SECRET not configured');
    }
    const reasonCode = (body?.reasonCode ?? 'MANUAL_OPS').slice(0, 9);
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
  async unpauseVault() {
    const vault = await this.requireVault();
    if (!this.ctx.config.vaultAdminSecret) {
      throw new BadRequestException('VAULT_ADMIN_SECRET not configured');
    }
    const tx = await this.ctx.rpc.submitVaultUnpause({
      vaultContractId: vault.contract_id,
      adminSecret: this.ctx.config.vaultAdminSecret,
    });
    await this.ctx.db.query(`UPDATE vaults SET is_paused = FALSE WHERE id = $1`, [vault.id]);
    return { status: 'ACTIVE', txHash: tx.txHash, ledger: tx.ledger };
  }

  @Post('beneficiaries')
  async createBeneficiary(@Body() body: { externalRef?: string; displayName?: string }) {
    const vault = await this.requireVault();
    if (!body?.externalRef || !body?.displayName) {
      throw new BadRequestException('externalRef and displayName are required');
    }
    try {
      return await this.ctx.virtualAccounts.createBeneficiaryWithVirtualAccount(
        vault.id,
        body.externalRef,
        body.displayName,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('duplicate key')) {
        throw new ConflictException(`Beneficiary with externalRef '${body.externalRef}' already exists`);
      }
      throw new BadRequestException(msg);
    }
  }

  @Get('beneficiaries')
  async listBeneficiaries() {
    const vault = await this.requireVault();
    const rows = await this.ctx.virtualAccounts.listBeneficiariesWithBalances(vault.id);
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

    for (const r of rows) {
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
      beneficiaries: [...grouped.values()],
    };
  }

  @Get('beneficiaries/:id/ledger')
  async getBeneficiaryLedger(@Param('id') beneficiaryId: string) {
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
       ORDER BY ud.created_at DESC`,
      [vault.id],
    );
    return { vaultId: vault.id, unassignedDeposits: res.rows };
  }

  @Post('deposits/unassigned/:id/assign')
  @HttpCode(200)
  async assignUnassignedDeposit(
    @Param('id') id: string,
    @Body() body: { beneficiaryId?: string },
  ) {
    if (!body?.beneficiaryId) {
      throw new BadRequestException('beneficiaryId is required');
    }
    try {
      return await this.ctx.ledger.assignUnassignedDeposit(id, body.beneficiaryId);
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : String(err));
    }
  }

  @Post('ingestion/run')
  @HttpCode(200)
  async runIngestion(@Body() body: { fromLedger?: number } = {}) {
    const vault = await this.requireVault();
    return this.ctx.ingestion.ingestVaultOnce(vault.id, body?.fromLedger);
  }

  @Post('withdrawals')
  async createWithdrawal(
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body()
    body: {
      beneficiaryId?: string;
      assetCode?: string;
      destinationAddress?: string;
      amount?: string;
    },
  ) {
    const vault = await this.requireVault();
    if (!idempotencyKey) {
      throw new BadRequestException('Idempotency-Key header is required');
    }
    if (!body?.beneficiaryId || !body?.destinationAddress || !body?.amount) {
      throw new BadRequestException('beneficiaryId, destinationAddress, and amount are required');
    }
    if (!this.ctx.config.vaultOperatorSecret) {
      throw new BadRequestException('VAULT_OPERATOR_SECRET is not configured');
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
    const record = await this.ctx.withdrawals.getById(id);
    if (!record) {
      throw new NotFoundException(`Withdrawal not found: ${id}`);
    }
    return record;
  }

  @Post('reconciliation/run')
  @HttpCode(200)
  async runReconciliation(@Body() body: { autoPause?: boolean } = {}) {
    const vault = await this.requireVault();
    const autoPause = body?.autoPause ?? this.ctx.config.autoPauseOnDivergence;
    const results = await this.ctx.reconciliation.runForVault(vault.id, {
      autoPauseOnDivergence: autoPause,
      guardianSecret: this.ctx.config.vaultGuardianSecret,
    });
    return { vaultId: vault.id, results };
  }

  @Get('reconciliation/alerts')
  async listReconciliationAlerts() {
    const vault = await this.requireVault();
    const alerts = await this.ctx.reconciliation.listAlerts(vault.id);
    return { vaultId: vault.id, alerts };
  }
}

