import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseSacEvent } from './event-parser.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SPIKE_FIXTURE_PATH = resolve(
  __dirname,
  '../../../scripts/spike/fixtures/testnet-events.json',
);

interface SpikeFixture {
  contractId: string;
  sacContractId: string;
  events: Array<{
    id: string;
    ledger: number;
    txHash: string;
    contractId: string;
    topicsXdr: string[];
    valueXdr: string;
  }>;
}

describe('CAP-67 / CAP-84 SAC Event Parser (Real Testnet Protocol 30 Fixtures)', () => {
  it('parses real Testnet muxed deposits (1001, 1002) and direct deposit (no muxed_id)', () => {
    const fixture = JSON.parse(readFileSync(SPIKE_FIXTURE_PATH, 'utf8')) as SpikeFixture;
    expect(fixture.events).toHaveLength(3);

    const parsed = fixture.events.map((ev) => parseSacEvent(ev, fixture.contractId));
    expect(parsed[0]).toMatchObject({
      eventType: 'transfer',
      direction: 'INFLOW',
      toAddress: fixture.contractId,
      amount: 100_000_000n,
      toMuxedId: 1001n,
      nonUint64MuxedId: false,
    });

    expect(parsed[1]).toMatchObject({
      eventType: 'transfer',
      direction: 'INFLOW',
      toAddress: fixture.contractId,
      amount: 250_000_000n,
      toMuxedId: 1002n,
      nonUint64MuxedId: false,
    });

    expect(parsed[2]).toMatchObject({
      eventType: 'transfer',
      direction: 'INFLOW',
      toAddress: fixture.contractId,
      amount: 50_000_000n,
      toMuxedId: null,
      nonUint64MuxedId: false,
    });
  });

  it('classifies non-uint64 to_muxed_id (e.g., classic MEMO_TEXT) safely as nonUint64MuxedId', () => {
    const ev = parseSacEvent(
      {
        id: 'ev-memo-text',
        ledger: 123,
        txHash: 'abc',
        contractId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
        topicsDecoded: ['transfer', 'GFROM', 'CVAULT', 'native'],
        valueSwitch: 'scvMap',
        valueDecoded: { amount: 42n, to_muxed_id: 'invoice-hello' },
      },
      'CVAULT',
    );
    expect(ev).toMatchObject({
      direction: 'INFLOW',
      amount: 42n,
      toMuxedId: null,
      nonUint64MuxedId: true,
    });
  });

  it('classifies outflows and unrelated transfers accurately', () => {
    const outflow = parseSacEvent(
      {
        id: 'ev-out',
        ledger: 124,
        txHash: 'def',
        contractId: 'CSAC',
        topicsDecoded: ['transfer', 'CVAULT', 'GRECIPIENT', 'native'],
        valueSwitch: 'scvI128',
        valueDecoded: 30_000_000n,
      },
      'CVAULT',
    );
    expect(outflow?.direction).toBe('OUTFLOW');

    const ignored = parseSacEvent(
      {
        id: 'ev-other',
        ledger: 125,
        txHash: 'ghi',
        contractId: 'CSAC',
        topicsDecoded: ['transfer', 'GOTHER1', 'GOTHER2', 'native'],
        valueSwitch: 'scvI128',
        valueDecoded: 10n,
      },
      'CVAULT',
    );
    expect(ignored?.direction).toBe('IGNORED');
  });
});

