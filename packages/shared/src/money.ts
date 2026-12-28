import { createHash } from 'node:crypto';

export const UINT64_MAX = 18446744073709551615n;
export const I128_MAX = (1n << 127n) - 1n;
export const I128_MIN = -(1n << 127n);

const DECIMAL_UINT_RE = /^\d+$/;
const DECIMAL_INT_RE = /^-?\d+$/;

export function parseUint64(value: string | bigint): bigint {
  let n: bigint;
  if (typeof value === 'bigint') {
    n = value;
  } else if (typeof value === 'string' && DECIMAL_UINT_RE.test(value)) {
    n = BigInt(value);
  } else {
    throw new RangeError(`Invalid uint64 decimal string: ${String(value)}`);
  }

  if (n < 0n || n > UINT64_MAX) {
    throw new RangeError(`Value out of uint64 range: ${n.toString()}`);
  }
  return n;
}

export function parsePositiveI128(value: string | bigint): bigint {
  let n: bigint;
  if (typeof value === 'bigint') {
    n = value;
  } else if (typeof value === 'string' && DECIMAL_UINT_RE.test(value)) {
    n = BigInt(value);
  } else {
    throw new RangeError(`Invalid positive integer amount: ${String(value)}`);
  }

  if (n <= 0n || n > I128_MAX) {
    throw new RangeError(`Amount out of positive i128 range: ${n.toString()}`);
  }
  return n;
}

export function parseSignedI128(value: string | bigint): bigint {
  let n: bigint;
  if (typeof value === 'bigint') {
    n = value;
  } else if (typeof value === 'string' && DECIMAL_INT_RE.test(value)) {
    n = BigInt(value);
  } else {
    throw new RangeError(`Invalid integer amount: ${String(value)}`);
  }

  if (n < I128_MIN || n > I128_MAX) {
    throw new RangeError(`Amount out of i128 range: ${n.toString()}`);
  }
  return n;
}

export function deriveRequestIdHex(vaultId: string, idempotencyKey: string): string {
  if (!vaultId || !idempotencyKey) {
    throw new Error('vaultId and idempotencyKey are required to derive request_id');
  }
  return createHash('sha256').update(`${vaultId}:${idempotencyKey}`).digest('hex');
}

/**
 * Pure BigInt fixed-decimal formatter (zero floating-point math) for classic Stellar amounts.
 */
export function formatFixedUnits(amount: bigint, decimals = 7): string {
  if (amount < 0n) {
    throw new RangeError('formatFixedUnits requires non-negative amount');
  }
  const factor = 10n ** BigInt(decimals);
  const whole = amount / factor;
  const frac = (amount % factor).toString().padStart(decimals, '0');
  return `${whole.toString()}.${frac}`;
}

export function formatJsonLog(level: 'INFO' | 'WARN' | 'ERROR', event: string, data: Record<string, unknown> = {}): string {
  return JSON.stringify(
    {
      ts: new Date().toISOString(),
      level,
      event,
      ...data,
    },
    (_k, v) => (typeof v === 'bigint' ? v.toString() : v),
  );
}

