import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import {
  type AppConfig,
  Database,
  IngestionService,
  LedgerService,
  ReconciliationService,
  SorobanRpcClient,
  VirtualAccountsService,
  WithdrawalService,
  loadConfig,
} from '@omnibus/shared';

@Injectable()
export class OmnibusContext implements OnModuleDestroy {
  public readonly config: AppConfig;
  public readonly db: Database;
  public readonly rpc: SorobanRpcClient;
  public readonly ledger: LedgerService;
  public readonly virtualAccounts: VirtualAccountsService;
  public readonly ingestion: IngestionService;
  public readonly withdrawals: WithdrawalService;
  public readonly reconciliation: ReconciliationService;

  constructor() {
    this.config = loadConfig();
    this.db = new Database(this.config.databaseUrl);
    this.rpc = new SorobanRpcClient(
      this.config.stellarRpcUrl,
      this.config.stellarNetworkPassphrase,
    );
    this.ledger = new LedgerService(this.db);
    this.virtualAccounts = new VirtualAccountsService(this.db, this.ledger);
    this.ingestion = new IngestionService(this.db, this.ledger, this.rpc);
    this.withdrawals = new WithdrawalService(this.db, this.ledger, this.rpc);
    this.reconciliation = new ReconciliationService(this.db, this.ledger, this.rpc);
  }

  async resolvePrimaryVault() {
    const res = await this.db.query<{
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
    }>(
      this.config.vaultContractId
        ? `SELECT * FROM vaults WHERE contract_id = $1 LIMIT 1`
        : `SELECT * FROM vaults ORDER BY created_at DESC LIMIT 1`,
      this.config.vaultContractId ? [this.config.vaultContractId] : [],
    );
    return res.rows[0] ?? null;
  }

  async onModuleDestroy(): Promise<void> {
    await this.db.close();
  }
}

