import { createHash, randomBytes } from 'node:crypto';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { Address } from '@stellar/stellar-sdk';

export const PQ_CONTEXT = new Uint8Array(Buffer.from('omnimux:v1:p30', 'utf8'));
const TAG_TIER2_PAYOUT = Buffer.from('OMNIMUX_T2_PAYOUT', 'utf8');
const TAG_PQ_UNPAUSE = Buffer.from('OMNIMUX_PQ_UNPAUSE', 'utf8');
const TAG_PQ_CFG_ASSET = Buffer.from('OMNIMUX_PQ_CFG_ASSET', 'utf8');
const TAG_PQ_SET_ROLES = Buffer.from('OMNIMUX_PQ_SET_ROLES', 'utf8');
const TAG_PQ_SET_COLD = Buffer.from('OMNIMUX_PQ_SET_COLD', 'utf8');

export interface PqKeypair {
  seedHex: string;
  publicKey: Uint8Array; // 1312 bytes (FIPS 204 ML-DSA-44)
  secretKey: Uint8Array; // 2560 bytes
  publicKeyHex: string;
}

export function computeNetworkId(networkPassphrase: string): Buffer {
  return createHash('sha256').update(networkPassphrase, 'utf8').digest();
}

export function generatePqTreasuryKeypair(seedHex?: string): PqKeypair {
  const seed = seedHex ? Buffer.from(seedHex, 'hex') : randomBytes(32);
  if (seed.length !== 32) {
    throw new Error(`ML-DSA-44 seed must be 32 bytes (64 hex chars), got ${seed.length}`);
  }
  const { publicKey, secretKey } = ml_dsa44.keygen(new Uint8Array(seed));
  return {
    seedHex: seed.toString('hex'),
    publicKey,
    secretKey,
    publicKeyHex: Buffer.from(publicKey).toString('hex'),
  };
}

function encodeSignedI128BE(value: bigint): Buffer {
  const buf = Buffer.alloc(16);
  const unsigned = value < 0n ? (1n << 128n) + value : value;
  buf.writeBigUInt64BE(unsigned >> 64n, 0);
  buf.writeBigUInt64BE(unsigned & 0xffffffffffffffffn, 8);
  return buf;
}

function encodeU32BE(value: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(value >>> 0, 0);
  return buf;
}

function encodeU64BE(value: bigint): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(value, 0);
  return buf;
}

export function buildTier2PayoutMessage(params: {
  networkPassphrase: string;
  vaultContractId: string;
  requestIdHex: string;
  sacContractId: string;
  destinationAddress: string;
  amount: bigint;
  validUntilLedger: number;
}): Uint8Array {
  const reqBytes = Buffer.from(params.requestIdHex, 'hex');
  if (reqBytes.length !== 32) {
    throw new Error('requestIdHex must be 32 bytes');
  }
  const chunks = [
    TAG_TIER2_PAYOUT,
    computeNetworkId(params.networkPassphrase),
    Address.fromString(params.vaultContractId).toScVal().toXDR(),
    reqBytes,
    Address.fromString(params.sacContractId).toScVal().toXDR(),
    Address.fromString(params.destinationAddress).toScVal().toXDR(),
    encodeSignedI128BE(params.amount),
    encodeU32BE(params.validUntilLedger),
  ];
  return new Uint8Array(Buffer.concat(chunks));
}

export function buildPqUnpauseMessage(params: {
  networkPassphrase: string;
  vaultContractId: string;
  nonceHex: string;
  validUntilLedger: number;
}): Uint8Array {
  const nonceBytes = Buffer.from(params.nonceHex, 'hex');
  if (nonceBytes.length !== 32) {
    throw new Error('nonceHex must be 32 bytes');
  }
  const chunks = [
    TAG_PQ_UNPAUSE,
    computeNetworkId(params.networkPassphrase),
    Address.fromString(params.vaultContractId).toScVal().toXDR(),
    nonceBytes,
    encodeU32BE(params.validUntilLedger),
  ];
  return new Uint8Array(Buffer.concat(chunks));
}

export function buildPqConfigureAssetMessage(params: {
  networkPassphrase: string;
  vaultContractId: string;
  sacContractId: string;
  enabled: boolean;
  maxPayoutPerTx: bigint;
  maxTier2PayoutPerTx: bigint;
  maxPayoutPerWindow: bigint;
  maxSweepPerWindow: bigint;
  windowSeconds: bigint;
  nonceHex: string;
  validUntilLedger: number;
}): Uint8Array {
  const nonceBytes = Buffer.from(params.nonceHex, 'hex');
  if (nonceBytes.length !== 32) {
    throw new Error('nonceHex must be 32 bytes');
  }
  const chunks = [
    TAG_PQ_CFG_ASSET,
    computeNetworkId(params.networkPassphrase),
    Address.fromString(params.vaultContractId).toScVal().toXDR(),
    Address.fromString(params.sacContractId).toScVal().toXDR(),
    Buffer.from([params.enabled ? 1 : 0]),
    encodeSignedI128BE(params.maxPayoutPerTx),
    encodeSignedI128BE(params.maxTier2PayoutPerTx),
    encodeSignedI128BE(params.maxPayoutPerWindow),
    encodeSignedI128BE(params.maxSweepPerWindow),
    encodeU64BE(params.windowSeconds),
    nonceBytes,
    encodeU32BE(params.validUntilLedger),
  ];
  return new Uint8Array(Buffer.concat(chunks));
}

export function buildPqSetRolesMessage(params: {
  networkPassphrase: string;
  vaultContractId: string;
  operatorAddress: string;
  guardianAddress: string;
  nonceHex: string;
  validUntilLedger: number;
}): Uint8Array {
  const nonceBytes = Buffer.from(params.nonceHex, 'hex');
  if (nonceBytes.length !== 32) {
    throw new Error('nonceHex must be 32 bytes');
  }
  const chunks = [
    TAG_PQ_SET_ROLES,
    computeNetworkId(params.networkPassphrase),
    Address.fromString(params.vaultContractId).toScVal().toXDR(),
    Address.fromString(params.operatorAddress).toScVal().toXDR(),
    Address.fromString(params.guardianAddress).toScVal().toXDR(),
    nonceBytes,
    encodeU32BE(params.validUntilLedger),
  ];
  return new Uint8Array(Buffer.concat(chunks));
}

export function buildPqSetColdWalletMessage(params: {
  networkPassphrase: string;
  vaultContractId: string;
  coldWalletAddress: string | null;
  nonceHex: string;
  validUntilLedger: number;
}): Uint8Array {
  const nonceBytes = Buffer.from(params.nonceHex, 'hex');
  if (nonceBytes.length !== 32) {
    throw new Error('nonceHex must be 32 bytes');
  }
  const chunks = [
    TAG_PQ_SET_COLD,
    computeNetworkId(params.networkPassphrase),
    Address.fromString(params.vaultContractId).toScVal().toXDR(),
    params.coldWalletAddress
      ? Buffer.concat([
          Buffer.from([1]),
          Address.fromString(params.coldWalletAddress).toScVal().toXDR(),
        ])
      : Buffer.from([0]),
    nonceBytes,
    encodeU32BE(params.validUntilLedger),
  ];
  return new Uint8Array(Buffer.concat(chunks));
}

export function signTier2PayoutPq(
  params: Parameters<typeof buildTier2PayoutMessage>[0] & { pqSeedHex: string },
): Uint8Array {
  const kp = generatePqTreasuryKeypair(params.pqSeedHex);
  const msg = buildTier2PayoutMessage(params);
  return ml_dsa44.sign(msg, kp.secretKey, { context: PQ_CONTEXT });
}

export function signPqUnpause(
  params: Parameters<typeof buildPqUnpauseMessage>[0] & { pqSeedHex: string },
): Uint8Array {
  const kp = generatePqTreasuryKeypair(params.pqSeedHex);
  const msg = buildPqUnpauseMessage(params);
  return ml_dsa44.sign(msg, kp.secretKey, { context: PQ_CONTEXT });
}

export function signPqConfigureAsset(
  params: Parameters<typeof buildPqConfigureAssetMessage>[0] & { pqSeedHex: string },
): Uint8Array {
  const kp = generatePqTreasuryKeypair(params.pqSeedHex);
  const msg = buildPqConfigureAssetMessage(params);
  return ml_dsa44.sign(msg, kp.secretKey, { context: PQ_CONTEXT });
}

export function signPqSetRoles(
  params: Parameters<typeof buildPqSetRolesMessage>[0] & { pqSeedHex: string },
): Uint8Array {
  const kp = generatePqTreasuryKeypair(params.pqSeedHex);
  const msg = buildPqSetRolesMessage(params);
  return ml_dsa44.sign(msg, kp.secretKey, { context: PQ_CONTEXT });
}

export function signPqSetColdWallet(
  params: Parameters<typeof buildPqSetColdWalletMessage>[0] & { pqSeedHex: string },
): Uint8Array {
  const kp = generatePqTreasuryKeypair(params.pqSeedHex);
  const msg = buildPqSetColdWalletMessage(params);
  return ml_dsa44.sign(msg, kp.secretKey, { context: PQ_CONTEXT });
}

export function parsePqSignatureHex(pqSignatureHex: string): Uint8Array {
  const clean = pqSignatureHex.trim();
  if (!/^[0-9a-fA-F]{4840}$/.test(clean)) {
    throw new Error('pqSignatureHex must be exactly 2420 bytes (4840 hex characters) for ML-DSA-44');
  }
  return new Uint8Array(Buffer.from(clean, 'hex'));
}

export function verifyPqSignature(
  signature: Uint8Array,
  message: Uint8Array,
  publicKey: Uint8Array,
): boolean {
  return ml_dsa44.verify(signature, message, publicKey, { context: PQ_CONTEXT });
}
