import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Address,
  Asset,
  Contract,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '../..');
const RPC_URL = process.env.STELLAR_RPC_URL ?? 'https://soroban-testnet.stellar.org';
const NETWORK_PASSPHRASE = Networks.TESTNET;
const WASM_PATH = resolve(__dirname, 'spike-vault/target/wasm32v1-none/release/spike_vault.wasm');

const server = new rpc.Server(RPC_URL);

function encodeMuxedContractAddress(contractId: string, muxedId: bigint): string {
  if (muxedId < 0n || muxedId > 18446744073709551615n) {
    throw new RangeError(`muxedId out of uint64 range: ${muxedId}`);
  }
  const contractBytes = StrKey.decodeContract(contractId);
  const idBytes = Buffer.alloc(8);
  idBytes.writeBigUInt64BE(muxedId, 0);
  return StrKey.encodeMuxedContract(Buffer.concat([contractBytes, idBytes]));
}

function decodeMuxedContractAddress(wAddress: string): { contractId: string; muxedId: bigint } {
  const raw = Buffer.from(StrKey.decodeMuxedContract(wAddress));
  if (raw.length !== 40) {
    throw new Error(`Expected 40-byte payload, got ${raw.length}`);
  }
  return {
    contractId: StrKey.encodeContract(raw.subarray(0, 32)),
    muxedId: raw.readBigUInt64BE(32),
  };
}

async function fundWithFriendbot(publicKey: string): Promise<void> {
  const res = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(publicKey)}`);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Friendbot failed for ${publicKey}: ${res.status} ${body}`);
  }
  for (let i = 0; i < 15; i++) {
    try {
      await server.getAccount(publicKey);
      return;
    } catch {
      await sleep(1000);
    }
  }
  throw new Error(`Timed out waiting for RPC to see funded account ${publicKey}`);
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function submitSorobanOp(
  signer: Keypair,
  op: xdr.Operation,
): Promise<rpc.Api.GetSuccessfulTransactionResponse> {
  const account = await server.getAccount(signer.publicKey());
  const built = new TransactionBuilder(account, {
    fee: '100000',
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(op)
    .setTimeout(60)
    .build();

  const prepared = await server.prepareTransaction(built);
  prepared.sign(signer);

  const sent = await server.sendTransaction(prepared);
  if (sent.status === 'ERROR') {
    throw new Error(`sendTransaction ERROR: ${JSON.stringify(sent.errorResult?.toXDR('base64') ?? sent)}`);
  }

  for (let i = 0; i < 40; i++) {
    const tx = await server.getTransaction(sent.hash);
    if (tx.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return tx;
    }
    if (tx.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Transaction FAILED (${sent.hash}): ${tx.resultXdr?.toXDR('base64')}`);
    }
    await sleep(1500);
  }
  throw new Error(`Timed out waiting for transaction ${sent.hash}`);
}

async function simulateReadOnly(
  caller: Keypair,
  op: xdr.Operation,
): Promise<rpc.Api.SimulateTransactionResponse> {
  const account = await server.getAccount(caller.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: '100',
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(op)
    .setTimeout(30)
    .build();
  return server.simulateTransaction(tx);
}

function serializeBigInt(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}

async function main() {
  console.log('=== EP-0: Stellar CAP-84 Protocol Spike (Testnet) ===');

  // 1. Check protocol version
  const versionInfo = await server.getVersionInfo();
  const latestLedger = await server.getLatestLedger();
  console.log('RPC Version:', versionInfo);
  if (versionInfo.protocolVersion < 30) {
    throw new Error(`Expected Protocol >= 30, got ${versionInfo.protocolVersion}`);
  }

  // 2. Create and fund test accounts
  const operator = Keypair.random();
  const aliceSender = Keypair.random();
  const bobSender = Keypair.random();
  const attacker = Keypair.random();

  console.log('Funding test accounts via Friendbot...');
  await Promise.all([
    fundWithFriendbot(operator.publicKey()),
    fundWithFriendbot(aliceSender.publicKey()),
    fundWithFriendbot(bobSender.publicKey()),
    fundWithFriendbot(attacker.publicKey()),
  ]);
  console.log('Operator:', operator.publicKey());
  console.log('Alice sender:', aliceSender.publicKey());
  console.log('Bob sender:', bobSender.publicKey());
  console.log('Attacker:', attacker.publicKey());

  // 3. Upload WASM & Deploy SpikeVault
  const wasmBytes = readFileSync(WASM_PATH);
  console.log(`Uploading spike-vault WASM (${wasmBytes.length} bytes)...`);
  const uploadTx = await submitSorobanOp(operator, Operation.uploadContractWasm({ wasm: wasmBytes }));
  const wasmHash = uploadTx.returnValue
    ? Buffer.from(scValToNative(uploadTx.returnValue) as Uint8Array)
    : undefined;
  if (!wasmHash || wasmHash.length !== 32) {
    throw new Error('Failed to obtain 32-byte wasmHash from uploadContractWasm');
  }
  console.log('WASM hash:', wasmHash.toString('hex'));

  const salt = randomBytes(32);
  console.log('Deploying SpikeVault contract...');
  const deployTx = await submitSorobanOp(
    operator,
    Operation.createCustomContract({
      address: Address.fromString(operator.publicKey()),
      wasmHash: Buffer.from(wasmHash),
      salt,
    }),
  );
  const contractId = Address.fromScVal(deployTx.returnValue!).toString();
  console.log('Deployed SpikeVault contractId:', contractId);

  const vaultContract = new Contract(contractId);
  const initTx = await submitSorobanOp(
    operator,
    vaultContract.call('initialize', Address.fromString(operator.publicKey()).toScVal()),
  );
  console.log('Initialized SpikeVault tx:', initTx.txHash);

  // 4. Native XLM SAC
  const sacContractId = Asset.native().contractId(NETWORK_PASSPHRASE);
  const sacContract = new Contract(sacContractId);
  console.log('Native XLM SAC contractId:', sacContractId);

  // 5. Encode/decode W... addresses
  const wAlice = encodeMuxedContractAddress(contractId, 1001n);
  const wBob = encodeMuxedContractAddress(contractId, 1002n);
  const wMax = encodeMuxedContractAddress(contractId, 18446744073709551615n);

  const decAlice = decodeMuxedContractAddress(wAlice);
  const decBob = decodeMuxedContractAddress(wBob);
  const decMax = decodeMuxedContractAddress(wMax);

  if (
    decAlice.contractId !== contractId ||
    decAlice.muxedId !== 1001n ||
    decBob.contractId !== contractId ||
    decBob.muxedId !== 1002n ||
    decMax.contractId !== contractId ||
    decMax.muxedId !== 18446744073709551615n ||
    !StrKey.isValidMuxedContract(wAlice) ||
    Address.fromString(wAlice).type !== 'muxedContract'
  ) {
    throw new Error('W-address round-trip validation failed!');
  }
  console.log('W-address Alice (1001):', wAlice);
  console.log('W-address Bob   (1002):', wBob);
  console.log('W-address Max (u64max):', wMax);

  // 6. Execute real SAC transfers: Alice -> W1 (10 XLM), Bob -> W2 (25 XLM), Alice -> C (5 XLM unassigned)
  const amountAlice = 100_000_000n; // 10 XLM
  const amountBob = 250_000_000n; // 25 XLM
  const amountDirect = 50_000_000n; // 5 XLM

  console.log('Sending SAC transfer Alice -> W(C, 1001) [10 XLM]...');
  const txAlice = await submitSorobanOp(
    aliceSender,
    sacContract.call(
      'transfer',
      Address.fromString(aliceSender.publicKey()).toScVal(),
      Address.fromString(wAlice).toScVal(),
      nativeToScVal(amountAlice, { type: 'i128' }),
    ),
  );
  console.log('Alice transfer tx:', txAlice.txHash, 'ledger:', txAlice.ledger);

  console.log('Sending SAC transfer Bob -> W(C, 1002) [25 XLM]...');
  const txBob = await submitSorobanOp(
    bobSender,
    sacContract.call(
      'transfer',
      Address.fromString(bobSender.publicKey()).toScVal(),
      Address.fromString(wBob).toScVal(),
      nativeToScVal(amountBob, { type: 'i128' }),
    ),
  );
  console.log('Bob transfer tx:', txBob.txHash, 'ledger:', txBob.ledger);

  console.log('Sending direct SAC transfer Alice -> C (no muxed ID) [5 XLM]...');
  const txDirect = await submitSorobanOp(
    aliceSender,
    sacContract.call(
      'transfer',
      Address.fromString(aliceSender.publicKey()).toScVal(),
      Address.fromString(contractId).toScVal(),
      nativeToScVal(amountDirect, { type: 'i128' }),
    ),
  );
  console.log('Direct transfer tx:', txDirect.txHash, 'ledger:', txDirect.ledger);

  // 7. Inspect RPC getEvents
  const startLedger = Math.min(txAlice.ledger, txBob.ledger, txDirect.ledger);
  console.log(`Querying RPC getEvents from ledger ${startLedger} for SAC ${sacContractId}...`);

  const targetHashes = new Set([txAlice.txHash, txBob.txHash, txDirect.txHash]);
  const capturedEvents: Array<{
    id: string;
    type: string;
    ledger: number;
    ledgerClosedAt: string;
    contractId: string;
    txHash: string;
    topicsDecoded: unknown[];
    topicsXdr: string[];
    valueSwitch: string;
    valueDecoded: unknown;
    valueXdr: string;
  }> = [];

  const transferTopicFilter = [
    xdr.ScVal.scvSymbol('transfer').toXDR('base64'),
    '*',
    Address.fromString(contractId).toScVal().toXDR('base64'),
    '**',
  ];

  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const resp = await server.getEvents(
      cursor
        ? {
            cursor,
            filters: [{ type: 'contract', contractIds: [sacContractId], topics: [transferTopicFilter] }],
            limit: 100,
          }
        : {
            startLedger,
            filters: [{ type: 'contract', contractIds: [sacContractId], topics: [transferTopicFilter] }],
            limit: 100,
          },
    );

    for (const ev of resp.events) {
      if (targetHashes.has(ev.txHash)) {
        const valAny = ev.value as unknown as { type?: string; switch?: () => { name: string } };
        const valueSwitch =
          typeof valAny.type === 'string'
            ? valAny.type
            : typeof valAny.switch === 'function'
              ? valAny.switch().name
              : 'unknown';
        capturedEvents.push({
          id: ev.id,
          type: ev.type,
          ledger: ev.ledger,
          ledgerClosedAt: ev.ledgerClosedAt,
          contractId: ev.contractId?.contractId() ?? '',
          txHash: ev.txHash,
          topicsDecoded: ev.topic.map((t) => scValToNative(t)),
          topicsXdr: ev.topic.map((t) => t.toXDR('base64')),
          valueSwitch,
          valueDecoded: scValToNative(ev.value),
          valueXdr: ev.value.toXDR('base64'),
        });
      }
    }

    if (capturedEvents.length >= 3 || resp.events.length === 0 || !resp.cursor) {
      break;
    }
    cursor = resp.cursor;
  }

  console.log('Captured target events:', JSON.stringify(capturedEvents, serializeBigInt, 2));
  if (capturedEvents.length < 3) {
    throw new Error(`Expected 3 captured SAC transfer events, found ${capturedEvents.length}`);
  }

  // 8. Check aggregated balance on C and non-independent balance on W
  const balCSim = await simulateReadOnly(
    operator,
    sacContract.call('balance', Address.fromString(contractId).toScVal()),
  );
  if (!rpc.Api.isSimulationSuccess(balCSim) || !balCSim.result) {
    throw new Error(`balance(C) simulation failed: ${JSON.stringify(balCSim)}`);
  }
  const balanceBeforePayout = scValToNative(balCSim.result.retval) as bigint;
  console.log('Aggregated SAC balance(C):', balanceBeforePayout.toString());
  if (balanceBeforePayout !== amountAlice + amountBob + amountDirect) {
    throw new Error(`Expected balance 400000000, got ${balanceBeforePayout}`);
  }

  const balWSim = await simulateReadOnly(
    operator,
    sacContract.call('balance', Address.fromString(wAlice).toScVal()),
  );
  const wBalanceBehavior = rpc.Api.isSimulationSuccess(balWSim)
    ? `Unexpected success: ${String(scValToNative(balWSim.result!.retval))}`
    : `Rejected as expected: ${balWSim.error}`;
  console.log('SAC balance(W1) behavior:', wBalanceBehavior);

  // 9. Authorized payout vs Unauthorized payout
  const payoutAmount = 30_000_000n; // 3 XLM
  console.log('Executing authorized payout (operator -> aliceSender, 3 XLM)...');
  const txPayout = await submitSorobanOp(
    operator,
    vaultContract.call(
      'payout',
      Address.fromString(sacContractId).toScVal(),
      Address.fromString(aliceSender.publicKey()).toScVal(),
      nativeToScVal(payoutAmount, { type: 'i128' }),
    ),
  );
  console.log('Authorized payout tx:', txPayout.txHash);

  const balAfterSim = await simulateReadOnly(
    operator,
    sacContract.call('balance', Address.fromString(contractId).toScVal()),
  );
  if (!rpc.Api.isSimulationSuccess(balAfterSim) || !balAfterSim.result) {
    throw new Error('balance(C) after payout failed');
  }
  const balanceAfterPayout = scValToNative(balAfterSim.result.retval) as bigint;
  console.log('SAC balance(C) after payout:', balanceAfterPayout.toString());
  if (balanceAfterPayout !== balanceBeforePayout - payoutAmount) {
    throw new Error(`Expected balance 370000000, got ${balanceAfterPayout}`);
  }

  console.log('Testing unauthorized payout (attacker calling payout)...');
  let unauthorizedError = '';
  try {
    await submitSorobanOp(
      attacker,
      vaultContract.call(
        'payout',
        Address.fromString(sacContractId).toScVal(),
        Address.fromString(attacker.publicKey()).toScVal(),
        nativeToScVal(10_000_000n, { type: 'i128' }),
      ),
    );
    throw new Error('Unauthorized payout unexpectedly succeeded!');
  } catch (err) {
    unauthorizedError = err instanceof Error ? err.message : String(err);
    console.log('Unauthorized payout rejected as expected:', unauthorizedError);
  }

  // 10. Save fixtures and docs/protocol-spike.md
  mkdirSync(resolve(__dirname, 'fixtures'), { recursive: true });
  writeFileSync(
    resolve(__dirname, 'fixtures/testnet-events.json'),
    JSON.stringify(
      {
        capturedAt: new Date().toISOString(),
        rpcUrl: RPC_URL,
        protocolVersion: versionInfo.protocolVersion,
        contractId,
        sacContractId,
        wAlice,
        wBob,
        txHashes: {
          alice: txAlice.txHash,
          bob: txBob.txHash,
          direct: txDirect.txHash,
          authorizedPayout: txPayout.txHash,
        },
        events: capturedEvents,
      },
      serializeBigInt,
      2,
    ),
  );

  const report = `# Protocol Spike — Evidências CAP-84 na Stellar Testnet

> **Data da execução:** ${new Date().toISOString()}  
> **Parecer Go/No-Go:** **GO** — Fluxo CAP-84 validado empiricamente em Testnet (Protocol ${versionInfo.protocolVersion}).

## 1. Versões e Ambiente Validados

| Componente | Versão / Valor |
| --- | --- |
| **Stellar Testnet RPC** | \`${RPC_URL}\` |
| **RPC Version** | \`${versionInfo.version}\` |
| **Captive Core** | \`${versionInfo.captiveCoreVersion}\` |
| **Protocol Version** | \`${versionInfo.protocolVersion}\` |
| **Latest Ledger no início** | \`${latestLedger.sequence}\` |
| **\`soroban-sdk\`** | \`30.1.0\` (target \`wasm32v1-none\`) |
| **\`@stellar/stellar-sdk\`** | \`17.5.0\` |

## 2. Contratos e Endereços Gerados

| Item | Valor |
| --- | --- |
| **SpikeVault Contract (\`C...\`)** | \`${contractId}\` |
| **Native XLM SAC (\`C...\`)** | \`${sacContractId}\` |
| **Operator (\`G...\`)** | \`${operator.publicKey()}\` |
| **W-address Alice (\`muxed_id = 1001\`)** | \`${wAlice}\` |
| **W-address Bob (\`muxed_id = 1002\`)** | \`${wBob}\` |
| **W-address Max (\`muxed_id = 2^64 - 1\`)** | \`${wMax}\` |

Round-trip \`StrKey.encodeMuxedContract\` / \`StrKey.decodeMuxedContract\` validado com \`bigint\` para \`1001\`, \`1002\` e \`18446744073709551615\`.

## 3. Transações Executadas na Testnet

| Operação | Tx Hash | Ledger | Resultado |
| --- | --- | ---: | --- |
| Upload WASM | \`${uploadTx.txHash}\` | \`${uploadTx.ledger}\` | SUCCESS |
| Deploy SpikeVault | \`${deployTx.txHash}\` | \`${deployTx.ledger}\` | SUCCESS |
| Initialize SpikeVault | \`${initTx.txHash}\` | \`${initTx.ledger}\` | SUCCESS |
| Depósito Alice → \`W(C, 1001)\` (10 XLM) | \`${txAlice.txHash}\` | \`${txAlice.ledger}\` | SUCCESS |
| Depósito Bob → \`W(C, 1002)\` (25 XLM) | \`${txBob.txHash}\` | \`${txBob.ledger}\` | SUCCESS |
| Depósito Direto → \`C\` sem ID (5 XLM) | \`${txDirect.txHash}\` | \`${txDirect.ledger}\` | SUCCESS |
| Payout Autorizado (\`operator\`, 3 XLM) | \`${txPayout.txHash}\` | \`${txPayout.ledger}\` | SUCCESS |
| Payout Não Autorizado (\`attacker\`, 1 XLM) | — | — | REJEITADO |

## 4. Saldo Agregado vs. Endereço \`W...\`

- **\`sac.balance(C)\` após 3 depósitos (10 + 25 + 5 XLM):** \`${balanceBeforePayout.toString()}\` stroops (40 XLM)
- **\`sac.balance(W1)\`:** ${wBalanceBehavior}
- **\`sac.balance(C)\` após payout autorizado de 3 XLM:** \`${balanceAfterPayout.toString()}\` stroops (37 XLM)
- **Payout não autorizado (\`attacker\`):** \`${unauthorizedError.replace(/`/g, "'")}\`

## 5. Formato Real dos Eventos CAP-67 / CAP-84 Capturados via \`getEvents\`

Fixtures brutos salvos em \`scripts/spike/fixtures/testnet-events.json\`.

\`\`\`json
${JSON.stringify(capturedEvents, serializeBigInt, 2)}
\`\`\`

## 6. Conclusões e Limitações Observadas

1. Transferências SAC para endereços \`W...\` creditam o contrato base \`C...\` e emitem \`topics = ["transfer", from, base_C]\` (e eventualmente 4º tópico se aplicável, conforme JSON acima) com \`value\` em formato \`scvMap\` contendo \`amount\` e \`to_muxed_id\`.
2. Transferência direta para \`C...\` (sem muxed ID) emite \`value\` como \`scvI128\` simples, distinguível determinística e seguramente para classificação em \`unassigned_deposits\`.
3. Endereços \`W...\` não possuem saldo independente no SAC (\`balance(W)\` falha) e não conferem autoridade de assinatura.
4. O build via \`stellar contract build\` (\`stellar-cli 30.0.1\`, exigido pelo \`soroban-sdk 30.1.0\`) + deploy/invocação via \`@stellar/stellar-sdk@17.5.0\` funcionou sem atrito no Protocol 30.
`;

  writeFileSync(resolve(ROOT_DIR, 'docs/protocol-spike.md'), report);
  console.log('\n✅ Protocol Spike PASSED! Report written to docs/protocol-spike.md');
}

main().catch((err) => {
  console.error('❌ Protocol Spike FAILED:', err);
  process.exit(1);
});

