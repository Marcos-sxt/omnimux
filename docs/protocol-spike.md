# Protocol Spike — Evidências CAP-84 na Stellar Testnet

> **Data da execução:** 2026-12-28T01:27:51.728Z  
> **Parecer Go/No-Go:** **GO** — Fluxo CAP-84 validado empiricamente em Testnet (Protocol 30).

## 1. Versões e Ambiente Validados

| Componente | Versão / Valor |
| --- | --- |
| **Stellar Testnet RPC** | `https://soroban-testnet.stellar.org` |
| **RPC Version** | `30.0.1-6b6ec60c8bde5a93984b6290065d3882d384b25d` |
| **Captive Core** | `stellar-core 30.0.0 (0e49751aa9ddf892302cca02cea7f3f5d97df9f1)` |
| **Protocol Version** | `30` |
| **Latest Ledger no início** | `6479513` |
| **`soroban-sdk`** | `30.1.0` (target `wasm32v1-none`) |
| **`@stellar/stellar-sdk`** | `17.5.0` |

## 2. Contratos e Endereços Gerados

| Item | Valor |
| --- | --- |
| **SpikeVault Contract (`C...`)** | `CDKGKJDY66HNUDZ67YG3UENI4R6MZQSMEEJVTTZ4U5KI5DGO75IW7FCL` |
| **Native XLM SAC (`C...`)** | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| **Operator (`G...`)** | `GBJ43GPRGLA6GUN5S3FQ43QF6JNLEWBMHACYBZNGD34XJE35GYNGCQHC` |
| **W-address Alice (`muxed_id = 1001`)** | `WDKGKJDY66HNUDZ67YG3UENI4R6MZQSMEEJVTTZ4U5KI5DGO75IW6AAAAAAAAAAD5HANC` |
| **W-address Bob (`muxed_id = 1002`)** | `WDKGKJDY66HNUDZ67YG3UENI4R6MZQSMEEJVTTZ4U5KI5DGO75IW6AAAAAAAAAAD5KR6C` |
| **W-address Max (`muxed_id = 2^64 - 1`)** | `WDKGKJDY66HNUDZ67YG3UENI4R6MZQSMEEJVTTZ4U5KI5DGO75IW777777777777752U4` |

Round-trip `StrKey.encodeMuxedContract` / `StrKey.decodeMuxedContract` validado com `bigint` para `1001`, `1002` e `18446744073709551615`.

## 3. Transações Executadas na Testnet

| Operação | Tx Hash | Ledger | Resultado |
| --- | --- | ---: | --- |
| Upload WASM | `8a9df0677d5bde8fe61b2698ed629e556009b3eeadd7e8c69c3938c81905add8` | `6479515` | SUCCESS |
| Deploy SpikeVault | `f3c401406a0abc71157c5b9d40a486d489e7e93e0b58fe04b33359471e02905f` | `6479516` | SUCCESS |
| Initialize SpikeVault | `bbfec93bc6a68354b70fe1b46492566b91dfb3823eb6619bdd4d48bec2106aa3` | `6479517` | SUCCESS |
| Depósito Alice → `W(C, 1001)` (10 XLM) | `543e2d773873971cee2b816abdd2ba5a86835c5ef7cc6b81110ec35c03b520a0` | `6479518` | SUCCESS |
| Depósito Bob → `W(C, 1002)` (25 XLM) | `c131db2e67b34801370eaf9a4098cf90b4dbac66a1f7508e755e903b0820921b` | `6479519` | SUCCESS |
| Depósito Direto → `C` sem ID (5 XLM) | `fa828294f146220e59ddfb1758942bec88fa6ca59773ac5a27e1ded74d9f3622` | `6479520` | SUCCESS |
| Payout Autorizado (`operator`, 3 XLM) | `161b6473772f1ecf0ada418ac0f44e9478e4402bef5a86e6a92a645047278f86` | `6479521` | SUCCESS |
| Payout Não Autorizado (`attacker`, 1 XLM) | — | — | REJEITADO |

## 4. Saldo Agregado vs. Endereço `W...`

- **`sac.balance(C)` após 3 depósitos (10 + 25 + 5 XLM):** `400000000` stroops (40 XLM)
- **`sac.balance(W1)`:** Rejected as expected: HostError: Error(Value, UnexpectedType)
- **`sac.balance(C)` após payout autorizado de 3 XLM:** `370000000` stroops (37 XLM)
- **Payout não autorizado (`attacker`):** `Transaction FAILED (a445efcf3e59c42c3729350dcac314bcb2369262bd031db218099f629ca1a31f): AAAAAAAAInH/////AAAAAQAAAAAAAAAY/////gAAAAA=`

## 5. Formato Real dos Eventos CAP-67 / CAP-84 Capturados via `getEvents`

Fixtures brutos salvos em `scripts/spike/fixtures/testnet-events.json`.

```json
[
  {
    "id": "0027829317904023552-0000000000",
    "type": "contract",
    "ledger": 6479518,
    "ledgerClosedAt": "2026-12-28T01:27:30Z",
    "contractId": "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    "txHash": "543e2d773873971cee2b816abdd2ba5a86835c5ef7cc6b81110ec35c03b520a0",
    "topicsDecoded": [
      "transfer",
      "GCIHUZBWALPVPU45CQ5LJSURGEFNASV6ERCJDEXEMJ34R52BM3RS3CDC",
      "CDKGKJDY66HNUDZ67YG3UENI4R6MZQSMEEJVTTZ4U5KI5DGO75IW7FCL",
      "native"
    ],
    "topicsXdr": [
      "AAAADwAAAAh0cmFuc2Zlcg==",
      "AAAAEgAAAAAAAAAAkHpkNgLfV9OdFDq0ypExCtBKviREkZLkYnfI90Fm4y0=",
      "AAAAEgAAAAHUZSR4947aDz7+DboRqOR8zMJMIRNZzzynVI6Mzv9Rbw==",
      "AAAADgAAAAZuYXRpdmUAAA=="
    ],
    "valueSwitch": "scvMap",
    "valueDecoded": {
      "amount": "100000000",
      "to_muxed_id": "1001"
    },
    "valueXdr": "AAAAEQAAAAEAAAACAAAADwAAAAZhbW91bnQAAAAAAAoAAAAAAAAAAAAAAAAF9eEAAAAADwAAAAt0b19tdXhlZF9pZAAAAAAFAAAAAAAAA+k="
  },
  {
    "id": "0027829322199015424-0000000000",
    "type": "contract",
    "ledger": 6479519,
    "ledgerClosedAt": "2026-12-28T01:27:35Z",
    "contractId": "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    "txHash": "c131db2e67b34801370eaf9a4098cf90b4dbac66a1f7508e755e903b0820921b",
    "topicsDecoded": [
      "transfer",
      "GCLBPK3RWHXBZS4EX6NTKLDV6N5ZE5NJEDVQQSZPGCYGAZRHZW6G6BLO",
      "CDKGKJDY66HNUDZ67YG3UENI4R6MZQSMEEJVTTZ4U5KI5DGO75IW7FCL",
      "native"
    ],
    "topicsXdr": [
      "AAAADwAAAAh0cmFuc2Zlcg==",
      "AAAAEgAAAAAAAAAAlhercbHuHMuEv5s1LHXze5J1qSDrCEsvMLBgZifNvG8=",
      "AAAAEgAAAAHUZSR4947aDz7+DboRqOR8zMJMIRNZzzynVI6Mzv9Rbw==",
      "AAAADgAAAAZuYXRpdmUAAA=="
    ],
    "valueSwitch": "scvMap",
    "valueDecoded": {
      "amount": "250000000",
      "to_muxed_id": "1002"
    },
    "valueXdr": "AAAAEQAAAAEAAAACAAAADwAAAAZhbW91bnQAAAAAAAoAAAAAAAAAAAAAAAAO5rKAAAAADwAAAAt0b19tdXhlZF9pZAAAAAAFAAAAAAAAA+o="
  },
  {
    "id": "0027829326493847552-0000000000",
    "type": "contract",
    "ledger": 6479520,
    "ledgerClosedAt": "2026-12-28T01:27:40Z",
    "contractId": "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    "txHash": "fa828294f146220e59ddfb1758942bec88fa6ca59773ac5a27e1ded74d9f3622",
    "topicsDecoded": [
      "transfer",
      "GCIHUZBWALPVPU45CQ5LJSURGEFNASV6ERCJDEXEMJ34R52BM3RS3CDC",
      "CDKGKJDY66HNUDZ67YG3UENI4R6MZQSMEEJVTTZ4U5KI5DGO75IW7FCL",
      "native"
    ],
    "topicsXdr": [
      "AAAADwAAAAh0cmFuc2Zlcg==",
      "AAAAEgAAAAAAAAAAkHpkNgLfV9OdFDq0ypExCtBKviREkZLkYnfI90Fm4y0=",
      "AAAAEgAAAAHUZSR4947aDz7+DboRqOR8zMJMIRNZzzynVI6Mzv9Rbw==",
      "AAAADgAAAAZuYXRpdmUAAA=="
    ],
    "valueSwitch": "scvI128",
    "valueDecoded": "50000000",
    "valueXdr": "AAAACgAAAAAAAAAAAAAAAAL68IA="
  }
]
```

## 6. Conclusões e Limitações Observadas

1. Transferências SAC para endereços `W...` creditam o contrato base `C...` e emitem `topics = ["transfer", from, base_C]` (e eventualmente 4º tópico se aplicável, conforme JSON acima) com `value` em formato `scvMap` contendo `amount` e `to_muxed_id`.
2. Transferência direta para `C...` (sem muxed ID) emite `value` como `scvI128` simples, distinguível determinística e seguramente para classificação em `unassigned_deposits`.
3. Endereços `W...` não possuem saldo independente no SAC (`balance(W)` falha) e não conferem autoridade de assinatura.
4. O build via `stellar contract build` (`stellar-cli 30.0.1`, exigido pelo `soroban-sdk 30.1.0`) + deploy/invocação via `@stellar/stellar-sdk@17.5.0` funcionou sem atrito no Protocol 30.
