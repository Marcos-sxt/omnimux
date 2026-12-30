import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildPqConfigureAssetMessage,
  buildPqUnpauseMessage,
  buildTier2PayoutMessage,
  formatFixedUnits,
  generatePqTreasuryKeypair,
  parseSacEvent,
  signPqConfigureAsset,
  signPqUnpause,
  signTier2PayoutPq,
  verifyPqSignature,
} from './index.js';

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

describe('CAP-67 / CAP-84 SAC Event Parser & ML-DSA-44 Post-Quantum Codec', () => {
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

  it('classifies outflows, regulated clawback/burn events, and unrelated transfers accurately', () => {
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

    const clawback = parseSacEvent(
      {
        id: 'ev-clawback',
        ledger: 125,
        txHash: 'cb1',
        contractId: 'CSAC',
        topicsDecoded: ['clawback', 'GADMIN', 'CVAULT', 'RWA:GADMIN'],
        valueSwitch: 'scvI128',
        valueDecoded: 500n,
      },
      'CVAULT',
    );
    expect(clawback).toMatchObject({
      eventType: 'clawback',
      direction: 'CLAWBACK',
      amount: 500n,
    });

    const burn = parseSacEvent(
      {
        id: 'ev-burn',
        ledger: 126,
        txHash: 'bn1',
        contractId: 'CSAC',
        topicsDecoded: ['burn', 'CVAULT', 'RWA:GADMIN'],
        valueSwitch: 'scvI128',
        valueDecoded: 250n,
      },
      'CVAULT',
    );
    expect(burn).toMatchObject({
      eventType: 'burn',
      direction: 'BURN',
      amount: 250n,
    });

    const ignored = parseSacEvent(
      {
        id: 'ev-other',
        ledger: 127,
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

  it('signs and verifies FIPS 204 ML-DSA-44 Tier-2 payout and PQ unpause messages with network_id domain separation', () => {
    const kp = generatePqTreasuryKeypair('07'.repeat(32));
    expect(kp.publicKey.length).toBe(1312);
    expect(formatFixedUnits(250_000_000n, 7)).toBe('25.0000000');
    expect(formatFixedUnits(1n, 7)).toBe('0.0000001');

    const payoutParams = {
      networkPassphrase: 'Test SDF Network ; September 2015',
      vaultContractId: 'CDNWA2Y6DGIPOO2A4NVNRBBKF3RDAQK3ZCDWB66UHY2L7U2TE6C7NRUW',
      requestIdHex: 'aa'.repeat(32),
      sacContractId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
      destinationAddress: 'GBJALOMYXIN2JJLJW42UKIHZIKPE7F4KH2M2XP6KUHCUY56F7XQVIO4Y',
      amount: 750_000_000n,
      validUntilLedger: 6500000,
    };
    const sig = signTier2PayoutPq({ ...payoutParams, pqSeedHex: kp.seedHex });
    expect(sig.length).toBe(2420);

    const msg = buildTier2PayoutMessage(payoutParams);
    expect(verifyPqSignature(sig, msg, kp.publicKey)).toBe(true);
    // Tampered amount must fail
    const tamperedMsg = buildTier2PayoutMessage({ ...payoutParams, amount: 750_000_001n });
    expect(verifyPqSignature(sig, tamperedMsg, kp.publicKey)).toBe(false);
    // Cross-network replay (Testnet -> Mainnet passphrase) must fail!
    const crossNetMsg = buildTier2PayoutMessage({
      ...payoutParams,
      networkPassphrase: 'Public Global Stellar Network ; September 2015',
    });
    expect(verifyPqSignature(sig, crossNetMsg, kp.publicKey)).toBe(false);

    const unpauseParams = {
      networkPassphrase: payoutParams.networkPassphrase,
      vaultContractId: payoutParams.vaultContractId,
      nonceHex: 'bb'.repeat(32),
      validUntilLedger: 6500000,
    };
    const uSig = signPqUnpause({ ...unpauseParams, pqSeedHex: kp.seedHex });
    expect(verifyPqSignature(uSig, buildPqUnpauseMessage(unpauseParams), kp.publicKey)).toBe(true);
    expect(
      verifyPqSignature(
        uSig,
        buildPqUnpauseMessage({
          ...unpauseParams,
          networkPassphrase: 'Public Global Stellar Network ; September 2015',
        }),
        kp.publicKey,
      ),
    ).toBe(false);

    const cfgParams = {
      networkPassphrase: payoutParams.networkPassphrase,
      vaultContractId: payoutParams.vaultContractId,
      sacContractId: payoutParams.sacContractId,
      enabled: true,
      maxPayoutPerTx: 500_000_000n,
      maxTier2PayoutPerTx: 2_000_000_000n,
      maxPayoutPerWindow: 800_000_000n,
      maxSweepPerWindow: 500_000_000n,
      windowSeconds: 3600n,
      nonceHex: 'cc'.repeat(32),
      validUntilLedger: 6500000,
    };
    const cfgSig = signPqConfigureAsset({ ...cfgParams, pqSeedHex: kp.seedHex });
    expect(verifyPqSignature(cfgSig, buildPqConfigureAssetMessage(cfgParams), kp.publicKey)).toBe(true);
    expect(
      verifyPqSignature(
        cfgSig,
        buildPqConfigureAssetMessage({ ...cfgParams, maxSweepPerWindow: 500_000_001n }),
        kp.publicKey,
      ),
    ).toBe(false);
  });
});
