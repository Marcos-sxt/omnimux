import { Database } from './db.js';
import {
  type RawContractEventInput,
  parseSacEvent,
} from './event-parser.js';
import { LedgerService } from './ledger.service.js';
import { formatJsonLog } from './money.js';
import type { StellarRpcAdapter } from './stellar-rpc.js';
import type { UnassignedReason } from './types.js';

export interface IngestionRunStats {
  vaultId: string;
  startLedger: number;
  endLedger: number;
  eventsFetched: number;
  creditedCount: number;
  unassignedCount: number;
  duplicateSkippedCount: number;
  outflowRecordedCount: number;
  regulatedEventsCount: number;
  truncatedByPageCap: boolean;
}

const MAX_PAGES_PER_CYCLE = 25;
const PAGE_LIMIT = 100;

export class IngestionService {
  constructor(
    private readonly db: Database,
    private readonly ledger: LedgerService,
    private readonly rpc: StellarRpcAdapter,
  ) {}

  async processRawEvent(params: {
    network: string;
    vaultId: string;
    vaultContractId: string;
    assetId: string;
    rawEvent: RawContractEventInput;
    coldWalletAddress?: string | null;
  }): Promise<
    'CREDITED' | 'UNASSIGNED' | 'OUTFLOW' | 'CLAWBACK' | 'BURN' | 'COLD_REPLENISHMENT' | 'DUPLICATE' | 'IGNORED'
  > {
    const parsed = parseSacEvent(params.rawEvent, params.vaultContractId);
    if (!parsed || parsed.direction === 'IGNORED') {
      return 'IGNORED';
    }

    return this.db.withTransaction(async (client) => {
      let classification:
        | 'CREDITED'
        | 'UNASSIGNED'
        | 'OUTFLOW'
        | 'CLAWBACK'
        | 'BURN'
        | 'COLD_REPLENISHMENT' = 'OUTFLOW';
      let beneficiaryId: string | null = null;
      let unassignedReason: UnassignedReason | null = null;

      if (parsed.direction === 'CLAWBACK') {
        classification = 'CLAWBACK';
      } else if (parsed.direction === 'BURN') {
        classification = 'BURN';
      } else if (parsed.direction === 'INFLOW') {
        if (
          parsed.toMuxedId === null &&
          !parsed.nonUint64MuxedId &&
          params.coldWalletAddress &&
          parsed.fromAddress === params.coldWalletAddress
        ) {
          classification = 'COLD_REPLENISHMENT';
        } else if (parsed.nonUint64MuxedId) {
          classification = 'UNASSIGNED';
          unassignedReason = 'NON_UINT64_MUXED_ID';
        } else if (parsed.toMuxedId === null) {
          classification = 'UNASSIGNED';
          unassignedReason = 'MISSING_MUXED_ID';
        } else {
          const vaRes = await client.query<{
            beneficiary_id: string;
            status: string;
          }>(
            `SELECT beneficiary_id, status
             FROM virtual_accounts
             WHERE vault_id = $1 AND muxed_id = $2`,
            [params.vaultId, parsed.toMuxedId.toString()],
          );
          const va = vaRes.rows[0];
          if (!va) {
            classification = 'UNASSIGNED';
            unassignedReason = 'UNKNOWN_MUXED_ID';
          } else if (va.status !== 'ACTIVE') {
            classification = 'UNASSIGNED';
            unassignedReason = 'DISABLED_VIRTUAL_ACCOUNT';
          } else {
            classification = 'CREDITED';
            beneficiaryId = va.beneficiary_id;
          }
        }
      }

      const evInsert = await client.query<{ id: string }>(
        `INSERT INTO chain_events (
           network, vault_id, asset_id, rpc_event_id, ledger_sequence, tx_hash,
           event_type, from_address, to_address, to_muxed_id, amount, classification, raw_event
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb)
         ON CONFLICT (rpc_event_id) DO NOTHING
         RETURNING id`,
        [
          params.network,
          params.vaultId,
          params.assetId,
          parsed.rpcEventId,
          parsed.ledger,
          parsed.txHash,
          parsed.eventType,
          parsed.fromAddress,
          parsed.toAddress,
          parsed.toMuxedId !== null ? parsed.toMuxedId.toString() : null,
          parsed.amount.toString(),
          classification,
          JSON.stringify(params.rawEvent, (_k, v) =>
            typeof v === 'bigint' ? v.toString() : v,
          ),
        ],
      );

      if (!evInsert.rows[0]) {
        return 'DUPLICATE';
      }

      const chainEventId = evInsert.rows[0].id;

      if (classification === 'CREDITED' && beneficiaryId) {
        await this.ledger.postEntryInTx(client, {
          vaultId: params.vaultId,
          assetId: params.assetId,
          entryType: 'DEPOSIT',
          idempotencyKey: `deposit:${parsed.rpcEventId}`,
          referenceType: 'CHAIN_EVENT',
          referenceId: chainEventId,
          metadata: {
            txHash: parsed.txHash,
            ledger: parsed.ledger,
            toMuxedId: parsed.toMuxedId?.toString() ?? null,
          },
          lines: [
            { accountType: 'VAULT_ASSET', direction: 'DEBIT', amount: parsed.amount },
            {
              accountType: 'BENEFICIARY_AVAILABLE',
              beneficiaryId,
              direction: 'CREDIT',
              amount: parsed.amount,
            },
          ],
        });
        return 'CREDITED';
      }

      if (classification === 'UNASSIGNED' && unassignedReason) {
        await client.query(
          `INSERT INTO unassigned_deposits (
             vault_id, asset_id, chain_event_id, received_muxed_id, reason, amount, status
           ) VALUES ($1, $2, $3, $4, $5, $6, 'OPEN')
           ON CONFLICT (chain_event_id) DO NOTHING`,
          [
            params.vaultId,
            params.assetId,
            chainEventId,
            parsed.toMuxedId !== null ? parsed.toMuxedId.toString() : null,
            unassignedReason,
            parsed.amount.toString(),
          ],
        );

        await this.ledger.postEntryInTx(client, {
          vaultId: params.vaultId,
          assetId: params.assetId,
          entryType: 'UNASSIGNED_DEPOSIT',
          idempotencyKey: `unassigned:${parsed.rpcEventId}`,
          referenceType: 'CHAIN_EVENT',
          referenceId: chainEventId,
          metadata: {
            txHash: parsed.txHash,
            ledger: parsed.ledger,
            reason: unassignedReason,
            receivedMuxedId: parsed.toMuxedId?.toString() ?? null,
          },
          lines: [
            { accountType: 'VAULT_ASSET', direction: 'DEBIT', amount: parsed.amount },
            { accountType: 'UNASSIGNED_LIABILITY', direction: 'CREDIT', amount: parsed.amount },
          ],
        });
        return 'UNASSIGNED';
      }

      if (classification === 'CLAWBACK' || classification === 'BURN') {
        console.log(
          formatJsonLog('WARN', 'regulated_asset_intervention_detected', {
            classification,
            txHash: parsed.txHash,
            ledger: parsed.ledger,
            amount: parsed.amount.toString(),
            assetId: params.assetId,
          }),
        );
        return classification;
      }

      if (classification === 'COLD_REPLENISHMENT') {
        console.log(
          formatJsonLog('INFO', 'cold_wallet_replenishment_recorded', {
            txHash: parsed.txHash,
            ledger: parsed.ledger,
            amount: parsed.amount.toString(),
            assetId: params.assetId,
          }),
        );
        return 'COLD_REPLENISHMENT';
      }

      return 'OUTFLOW';
    });
  }

  async ingestVaultOnce(
    vaultId: string,
    overrideFromLedger?: number,
  ): Promise<IngestionRunStats> {
    const vaultRes = await this.db.query<{
      id: string;
      network: string;
      contract_id: string;
      cold_wallet_address: string | null;
    }>(`SELECT id, network, contract_id, cold_wallet_address FROM vaults WHERE id = $1`, [vaultId]);
    const vault = vaultRes.rows[0];
    if (!vault) {
      throw new Error(`Vault not found: ${vaultId}`);
    }

    const assetsRes = await this.db.query<{ id: string; sac_contract_id: string }>(
      `SELECT id, sac_contract_id FROM assets WHERE vault_id = $1 AND enabled = TRUE`,
      [vaultId],
    );
    if (assetsRes.rows.length === 0) {
      throw new Error(`No enabled assets configured for vault ${vaultId}`);
    }
    const sacToAssetId = new Map(assetsRes.rows.map((a) => [a.sac_contract_id, a.id]));
    const sacIds = assetsRes.rows.map((a) => a.sac_contract_id);

    const cpRes = await this.db.query<{
      last_processed_ledger: string;
      last_cursor: string | null;
    }>(
      `SELECT last_processed_ledger::text, last_cursor FROM ingestion_checkpoints WHERE vault_id = $1`,
      [vaultId],
    );
    const latestLedger = await this.rpc.getLatestLedger();
    const savedCheckpointLedger = cpRes.rows[0]
      ? Number(cpRes.rows[0].last_processed_ledger)
      : latestLedger - 1;
    const savedCursor =
      overrideFromLedger === undefined ? (cpRes.rows[0]?.last_cursor ?? undefined) : undefined;
    const startLedger = overrideFromLedger ?? savedCheckpointLedger + 1;

    const stats: IngestionRunStats = {
      vaultId,
      startLedger,
      endLedger: startLedger - 1,
      eventsFetched: 0,
      creditedCount: 0,
      unassignedCount: 0,
      duplicateSkippedCount: 0,
      outflowRecordedCount: 0,
      regulatedEventsCount: 0,
      truncatedByPageCap: false,
    };

    if (!savedCursor && startLedger > latestLedger) {
      stats.endLedger = latestLedger;
      return stats;
    }

    let cursor: string | undefined = savedCursor;
    let highestObservedLedger = latestLedger;
    let lastEventLedger = savedCheckpointLedger;
    let exhausted = false;

    for (let page = 0; page < MAX_PAGES_PER_CYCLE; page++) {
      const resp = await this.rpc.getVaultSacEvents({
        sacContractIds: sacIds,
        vaultContractId: vault.contract_id,
        startLedger,
        cursor,
        limit: PAGE_LIMIT,
      });
      highestObservedLedger = resp.latestLedger;
      stats.eventsFetched += resp.events.length;

      for (const rawEv of resp.events) {
        if (rawEv.ledger > lastEventLedger) {
          lastEventLedger = rawEv.ledger;
        }
        const assetId = sacToAssetId.get(rawEv.contractId);
        if (!assetId) continue;

        const outcome = await this.processRawEvent({
          network: vault.network,
          vaultId: vault.id,
          vaultContractId: vault.contract_id,
          assetId,
          rawEvent: rawEv,
          coldWalletAddress: vault.cold_wallet_address,
        });

        if (outcome === 'CREDITED') stats.creditedCount++;
        else if (outcome === 'UNASSIGNED') stats.unassignedCount++;
        else if (outcome === 'DUPLICATE') stats.duplicateSkippedCount++;
        else if (outcome === 'OUTFLOW') stats.outflowRecordedCount++;
        else if (outcome === 'CLAWBACK' || outcome === 'BURN') stats.regulatedEventsCount++;
      }

      cursor = resp.cursor;
      if (resp.events.length < PAGE_LIMIT || !resp.cursor) {
        exhausted = true;
        break;
      }
    }

    stats.truncatedByPageCap = !exhausted;

    // CRITICAL INVARIANT: Never skip unconsumed events when page cap is hit!
    // If exhausted, advance last_processed_ledger to highestObservedLedger and clear resume cursor.
    // If truncated, preserve last_cursor and only advance safely up to (lastEventLedger - 1).
    if (overrideFromLedger === undefined) {
      const nextCheckpointLedger = exhausted
        ? highestObservedLedger
        : Math.max(savedCheckpointLedger, lastEventLedger - 1);
      const nextCursor = exhausted ? null : (cursor ?? null);

      await this.db.query(
        `INSERT INTO ingestion_checkpoints (vault_id, last_processed_ledger, last_cursor, updated_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (vault_id) DO UPDATE
           SET last_processed_ledger = GREATEST(ingestion_checkpoints.last_processed_ledger, EXCLUDED.last_processed_ledger),
               last_cursor = EXCLUDED.last_cursor,
               updated_at = now()`,
        [vaultId, nextCheckpointLedger, nextCursor],
      );
      stats.endLedger = nextCheckpointLedger;
    } else {
      stats.endLedger = exhausted ? highestObservedLedger : lastEventLedger;
    }

    console.log(formatJsonLog('INFO', 'ingestion_cycle_complete', { ...stats }));
    return stats;
  }
}
