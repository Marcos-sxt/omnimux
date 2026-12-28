import { describe, expect, it } from 'vitest';
import {
  UINT64_MAX,
  decodeMuxedContractAddress,
  deriveRequestIdHex,
  encodeMuxedContractAddress,
  isValidMuxedContractAddress,
  parsePositiveI128,
  parseUint64,
} from './index.js';

const SAMPLE_CONTRACT_ID = 'CDKGKJDY66HNUDZ67YG3UENI4R6MZQSMEEJVTTZ4U5KI5DGO75IW7FCL';

describe('CAP-84 Muxed Contract Addresses & Money Helpers', () => {
  it('round-trips W... addresses across uint64 boundaries including 2^64 - 1', () => {
    const cases: bigint[] = [0n, 1001n, 1002n, BigInt(Number.MAX_SAFE_INTEGER) + 42n, UINT64_MAX];

    for (const id of cases) {
      const w = encodeMuxedContractAddress(SAMPLE_CONTRACT_ID, id);
      expect(w.startsWith('W')).toBe(true);
      expect(w.length).toBe(69);
      expect(isValidMuxedContractAddress(w)).toBe(true);

      const decoded = decodeMuxedContractAddress(w);
      expect(decoded.contractId).toBe(SAMPLE_CONTRACT_ID);
      expect(decoded.muxedId).toBe(id);
    }
  });

  it('matches exact Testnet spike W-address for muxed_id 1001', () => {
    const w = encodeMuxedContractAddress(SAMPLE_CONTRACT_ID, '1001');
    expect(w).toBe('WDKGKJDY66HNUDZ67YG3UENI4R6MZQSMEEJVTTZ4U5KI5DGO75IW6AAAAAAAAAAD5HANC');
  });

  it('rejects out-of-range uint64, invalid base contract, and corrupted checksum', () => {
    expect(() => encodeMuxedContractAddress(SAMPLE_CONTRACT_ID, -1n)).toThrow();
    expect(() => encodeMuxedContractAddress(SAMPLE_CONTRACT_ID, UINT64_MAX + 1n)).toThrow();
    expect(() => encodeMuxedContractAddress('GBJ43GPRGLA6GUN5S3FQ43QF6JNLEWBMHACYBZNGD34XJE35GYNGCQHC', 1n)).toThrow();

    const validW = encodeMuxedContractAddress(SAMPLE_CONTRACT_ID, 1001n);
    const corrupted = validW.slice(0, -1) + (validW.endsWith('A') ? 'B' : 'A');
    expect(isValidMuxedContractAddress(corrupted)).toBe(false);
    expect(() => decodeMuxedContractAddress(corrupted)).toThrow();
  });

  it('validates integer money parsers and deterministic request_id derivation', () => {
    expect(parseUint64('18446744073709551615')).toBe(UINT64_MAX);
    expect(() => parseUint64('18446744073709551616')).toThrow();
    expect(() => parseUint64('10.5')).toThrow();

    expect(parsePositiveI128('100000000')).toBe(100_000_000n);
    expect(() => parsePositiveI128('0')).toThrow();
    expect(() => parsePositiveI128('-1')).toThrow();

    const r1 = deriveRequestIdHex('vault-1', 'key-abc');
    const r2 = deriveRequestIdHex('vault-1', 'key-abc');
    const r3 = deriveRequestIdHex('vault-1', 'key-def');
    expect(r1).toHaveLength(64);
    expect(r1).toBe(r2);
    expect(r1).not.toBe(r3);
  });
});

