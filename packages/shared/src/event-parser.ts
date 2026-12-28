import { scValToNative, xdr } from '@stellar/stellar-sdk';
import { parsePositiveI128, parseUint64 } from './money.js';

export interface RawContractEventInput {
  id: string;
  ledger: number;
  txHash: string;
  contractId: string;
  topicsXdr?: string[];
  valueXdr?: string;
  topicsDecoded?: unknown[];
  valueDecoded?: unknown;
  valueSwitch?: string;
}

export interface ParsedSacEvent {
  rpcEventId: string;
  ledger: number;
  txHash: string;
  sacContractId: string;
  eventType: 'transfer' | 'mint';
  direction: 'INFLOW' | 'OUTFLOW' | 'IGNORED';
  fromAddress: string | null;
  toAddress: string;
  amount: bigint;
  toMuxedId: bigint | null;
  nonUint64MuxedId: boolean;
}

function getScValKind(val: xdr.ScVal): string {
  const anyVal = val as unknown as { type?: string; switch?: () => { name: string } };
  if (typeof anyVal.type === 'string') return anyVal.type;
  if (typeof anyVal.switch === 'function') return anyVal.switch().name;
  return 'unknown';
}

export function parseSacEvent(
  ev: RawContractEventInput,
  vaultContractId: string,
): ParsedSacEvent | null {
  let topics: unknown[];
  let valueKind: string;
  let valueNative: unknown;

  if (ev.topicsXdr && ev.valueXdr) {
    topics = ev.topicsXdr.map((t) => scValToNative(xdr.ScVal.fromXDR(t, 'base64')));
    const valueScVal = xdr.ScVal.fromXDR(ev.valueXdr, 'base64');
    valueKind = getScValKind(valueScVal);
    valueNative = scValToNative(valueScVal);
  } else if (ev.topicsDecoded && ev.valueDecoded !== undefined) {
    topics = ev.topicsDecoded;
    valueKind = ev.valueSwitch ?? (typeof ev.valueDecoded === 'object' ? 'scvMap' : 'scvI128');
    valueNative = ev.valueDecoded;
  } else {
    return null;
  }

  const eventName = topics[0];
  if (eventName !== 'transfer' && eventName !== 'mint') {
    return null;
  }

  let fromAddress: string | null = null;
  let toAddress: string;

  if (eventName === 'transfer') {
    if (topics.length < 3 || typeof topics[1] !== 'string' || typeof topics[2] !== 'string') {
      return null;
    }
    fromAddress = topics[1];
    toAddress = topics[2];
  } else {
    // mint: ["mint", to, ...] or ["mint", admin, to, ...]
    if (topics.length >= 3 && typeof topics[2] === 'string' && (topics[2].startsWith('C') || topics[2].startsWith('G'))) {
      fromAddress = typeof topics[1] === 'string' ? topics[1] : null;
      toAddress = topics[2];
    } else if (topics.length >= 2 && typeof topics[1] === 'string') {
      toAddress = topics[1];
    } else {
      return null;
    }
  }

  let direction: 'INFLOW' | 'OUTFLOW' | 'IGNORED' = 'IGNORED';
  if (toAddress === vaultContractId && fromAddress !== vaultContractId) {
    direction = 'INFLOW';
  } else if (fromAddress === vaultContractId && toAddress !== vaultContractId) {
    direction = 'OUTFLOW';
  }

  let amount: bigint;
  let toMuxedId: bigint | null = null;
  let nonUint64MuxedId = false;

  if (valueKind === 'scvI128' || typeof valueNative === 'bigint' || typeof valueNative === 'string') {
    amount = parsePositiveI128(valueNative as bigint | string);
  } else if (valueKind === 'scvMap' && valueNative && typeof valueNative === 'object') {
    const mapObj = valueNative as Record<string, unknown>;
    if (mapObj.amount === undefined || mapObj.amount === null) {
      return null;
    }
    amount = parsePositiveI128(mapObj.amount as bigint | string);

    if (mapObj.to_muxed_id !== undefined && mapObj.to_muxed_id !== null) {
      const rawId = mapObj.to_muxed_id;
      if (typeof rawId === 'bigint' || (typeof rawId === 'string' && /^\d+$/.test(rawId))) {
        try {
          toMuxedId = parseUint64(rawId);
        } catch {
          nonUint64MuxedId = true;
        }
      } else {
        // Classic memo (e.g., MEMO_TEXT / MEMO_HASH) mapped by CAP-67
        nonUint64MuxedId = true;
      }
    }
  } else {
    return null;
  }

  return {
    rpcEventId: ev.id,
    ledger: ev.ledger,
    txHash: ev.txHash,
    sacContractId: ev.contractId,
    eventType: eventName,
    direction,
    fromAddress,
    toAddress,
    amount,
    toMuxedId,
    nonUint64MuxedId,
  };
}

