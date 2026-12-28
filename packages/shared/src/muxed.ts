import { StrKey } from '@stellar/stellar-sdk';
import { parseUint64 } from './money.js';

export interface DecodedMuxedContract {
  contractId: string;
  muxedId: bigint;
}

export function encodeMuxedContractAddress(
  contractId: string,
  muxedIdInput: bigint | string,
): string {
  if (!StrKey.isValidContract(contractId)) {
    throw new Error(`Invalid base Soroban contract address (expected C...): ${contractId}`);
  }
  const muxedId = parseUint64(muxedIdInput);
  const contractBytes = Buffer.from(StrKey.decodeContract(contractId));
  const idBytes = Buffer.alloc(8);
  idBytes.writeBigUInt64BE(muxedId, 0);
  return StrKey.encodeMuxedContract(Buffer.concat([contractBytes, idBytes]));
}

export function decodeMuxedContractAddress(wAddress: string): DecodedMuxedContract {
  if (!StrKey.isValidMuxedContract(wAddress)) {
    throw new Error(`Invalid CAP-84 muxed contract address (expected W...): ${wAddress}`);
  }
  const raw = Buffer.from(StrKey.decodeMuxedContract(wAddress));
  if (raw.length !== 40) {
    throw new Error(`Invalid muxed contract payload length: expected 40, got ${raw.length}`);
  }
  const contractId = StrKey.encodeContract(raw.subarray(0, 32));
  const muxedId = raw.readBigUInt64BE(32);
  return { contractId, muxedId };
}

export function isValidMuxedContractAddress(wAddress: string): boolean {
  return StrKey.isValidMuxedContract(wAddress);
}

