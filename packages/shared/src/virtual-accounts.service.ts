import { Database } from './db.js';
import { LedgerService } from './ledger.service.js';
import { encodeMuxedContractAddress } from './muxed.js';

export interface ProvisionBeneficiaryResult {
  beneficiaryId: string;
  externalRef: string;
  displayName: string;
  status: string;
  virtualAccount: {
    id: string;
    muxedId: string;
    wAddress: string;
    baseContractId: string;
    status: string;
  };
}

export class VirtualAccountsService {
  constructor(
    private readonly db: Database,
    private readonly ledger: LedgerService,
  ) {}

  async createBeneficiaryWithVirtualAccount(
    vaultId: string,
    externalRef: string,
    displayName: string,
  ): Promise<ProvisionBeneficiaryResult> {
    if (!externalRef.trim() || !displayName.trim()) {
      throw new Error('externalRef and displayName are required');
    }

    return this.db.withTransaction(async (client) => {
      // Lock vault row to allocate muxed_id sequentially without collision or reuse
      const vaultRes = await client.query<{
        id: string;
        contract_id: string;
        next_muxed_id: string;
      }>(
        `SELECT id, contract_id, next_muxed_id::text
         FROM vaults
         WHERE id = $1
         FOR UPDATE`,
        [vaultId],
      );
      const vault = vaultRes.rows[0];
      if (!vault) {
        throw new Error(`Vault not found: ${vaultId}`);
      }

      const allocatedId = BigInt(vault.next_muxed_id);
      const nextId = allocatedId + 1n;
      const wAddress = encodeMuxedContractAddress(vault.contract_id, allocatedId);

      const benRes = await client.query<{
        id: string;
        external_ref: string;
        display_name: string;
        status: string;
      }>(
        `INSERT INTO beneficiaries (vault_id, external_ref, display_name)
         VALUES ($1, $2, $3)
         RETURNING id, external_ref, display_name, status`,
        [vaultId, externalRef.trim(), displayName.trim()],
      );
      const beneficiary = benRes.rows[0];

      const vaRes = await client.query<{
        id: string;
        muxed_id: string;
        w_address: string;
        status: string;
      }>(
        `INSERT INTO virtual_accounts (vault_id, beneficiary_id, muxed_id, w_address, status)
         VALUES ($1, $2, $3, $4, 'ACTIVE')
         RETURNING id, muxed_id::text, w_address, status`,
        [vaultId, beneficiary.id, allocatedId.toString(), wAddress],
      );

      await client.query(
        `UPDATE vaults SET next_muxed_id = $1 WHERE id = $2`,
        [nextId.toString(), vaultId],
      );

      // Ensure zero-balance ledger accounts for all configured vault assets
      const assetsRes = await client.query<{ id: string }>(
        `SELECT id FROM assets WHERE vault_id = $1`,
        [vaultId],
      );
      for (const asset of assetsRes.rows) {
        await this.ledger.ensureAccountInTx(
          client,
          vaultId,
          asset.id,
          'BENEFICIARY_AVAILABLE',
          beneficiary.id,
        );
        await this.ledger.ensureAccountInTx(
          client,
          vaultId,
          asset.id,
          'BENEFICIARY_RESERVED',
          beneficiary.id,
        );
      }

      const va = vaRes.rows[0];
      return {
        beneficiaryId: beneficiary.id,
        externalRef: beneficiary.external_ref,
        displayName: beneficiary.display_name,
        status: beneficiary.status,
        virtualAccount: {
          id: va.id,
          muxedId: va.muxed_id,
          wAddress: va.w_address,
          baseContractId: vault.contract_id,
          status: va.status,
        },
      };
    });
  }

  async disableVirtualAccount(virtualAccountId: string): Promise<void> {
    const res = await this.db.query(
      `UPDATE virtual_accounts
       SET status = 'DISABLED', disabled_at = now()
       WHERE id = $1`,
      [virtualAccountId],
    );
    if (res.rowCount === 0) {
      throw new Error(`Virtual account not found: ${virtualAccountId}`);
    }
  }

  async listBeneficiariesWithBalances(vaultId: string) {
    const res = await this.db.query<{
      beneficiary_id: string;
      external_ref: string;
      display_name: string;
      status: string;
      muxed_id: string;
      w_address: string;
      va_status: string;
      asset_code: string | null;
      available_balance: string | null;
      reserved_balance: string | null;
    }>(
      `SELECT
         b.id AS beneficiary_id,
         b.external_ref,
         b.display_name,
         b.status,
         va.muxed_id::text AS muxed_id,
         va.w_address,
         va.status AS va_status,
         a.code AS asset_code,
         COALESCE(la_avail.balance, 0)::text AS available_balance,
         COALESCE(la_res.balance, 0)::text AS reserved_balance
       FROM beneficiaries b
       JOIN virtual_accounts va ON va.beneficiary_id = b.id
       LEFT JOIN assets a ON a.vault_id = b.vault_id
       LEFT JOIN ledger_accounts la_avail
         ON la_avail.vault_id = b.vault_id
        AND la_avail.asset_id = a.id
        AND la_avail.beneficiary_id = b.id
        AND la_avail.account_type = 'BENEFICIARY_AVAILABLE'
       LEFT JOIN ledger_accounts la_res
         ON la_res.vault_id = b.vault_id
        AND la_res.asset_id = a.id
        AND la_res.beneficiary_id = b.id
        AND la_res.account_type = 'BENEFICIARY_RESERVED'
       WHERE b.vault_id = $1
       ORDER BY va.muxed_id ASC`,
      [vaultId],
    );
    return res.rows;
  }
}

