# OmniMux — Programmable Omnibus Infrastructure on Stellar (CAP-84)

> **One Soroban contract. One million multi-asset deposit addresses. On-chain treasury policies and automated circuit breakers.**  
> Built for **Stellar Hacks: Full Orbit (2026)** on **Stellar Protocol 30 (Bell)** and **CAP-84 (Muxed Contract Addresses)**.

---

## What It Does

**OmniMux** is an open-source reference omnibus infrastructure built on Stellar's new **CAP-84 (`W...`) muxed contract addresses**:

1. **One Contract, Unlimited Deposit Addresses (`W...`):** Provision dedicated deposit addresses for millions of users off-chain (`0 XLM` marginal cost, `0` on-chain transactions) pointing to a single shared Soroban **`OmnibusVault` (`C...`)**.
2. **Multi-Asset Routing on the Same `W...` Address:** A single `W...` address (e.g. Alice's `muxed_id = 1001`) receives multiple Stellar Asset Contracts (**XLM SAC** and **tUSDC SAC** live on Testnet) with independent per-asset ledger accounting and independent on-chain payout policies.
3. **Programmable On-Chain Treasury Guardrails (Soroban):** Unlike classic `G...`/`M...` accounts, the Soroban vault enforces hard rules even if an application's hot operator key is compromised:
   - **Role separation:** `admin` (config/unpause), `operator` (payouts only), `guardian` (emergency pause only);
   - **Per-transaction payout cap** (`max_payout_per_tx`);
   - **Rolling-window velocity cap** (`max_payout_per_window` per `window_seconds`);
   - **Bounded anti-replay protection without unbounded state rent:** `request_id: BytesN<32>` stored in Soroban `Temporary` storage with TTL extending past `valid_until_ledger`;
   - **Emergency circuit breaker (`pause` / `unpause`).**
4. **Production-Style Off-Chain Core:** Append-only **double-entry PostgreSQL 18 ledger** (integer/bigint math only, ordered row locks against concurrent double-spend), **idempotent CAP-67/CAP-84 event ingestion** with unassigned deposit quarantine, **uncertain-withdrawal recovery** (`is_request_used` + `valid_until_ledger`), and **reconciliation coupled to automatic `guardian` `pause()`** on balance divergence.
5. **Operations Console Web UI + REST API + CLI:** Live dashboard served directly at `http://127.0.0.1:3000/` alongside `/v1/*` NestJS endpoints and an operational CLI.

## Who It Is For

Stellar crossed **\$18.5B/month in payment volume**, **\$5B+ in tokenized real-world assets**, and added multiple new regulated stablecoins in 2026. **Fintechs, PSPs, exchanges, remittance apps, and RWA platforms** building on Stellar need pooled smart-contract custody with per-user deposit routing—without deploying a contract per user or losing programmable treasury controls.

---

## How to Run

### Prerequisites

- **Node.js `24+`** and **`pnpm 12+`**
- **Docker** (runs PostgreSQL 18 via `docker-compose.yml`)
- **Rust** (`wasm32v1-none` target) and **`stellar` CLI `30.0.0+`** (only required if rebuilding the Soroban WASM; pre-tested source included)

### One-Command Demo (Stellar Testnet)

Clone, install, and run the **single command** that starts PostgreSQL 18, compiles all workspaces, deploys a fresh multi-asset `OmnibusVault` (`XLM` + `tUSDC` SACs) on Stellar Testnet via Friendbot, executes real CAP-84 deposits, idempotent replay, policy rejections, concurrency checks, divergence → automatic `guardian` circuit breaker, and runs the 1,000,000 `W...` address benchmark:

```bash
pnpm install
pnpm demo:all --fresh
```

Then launch the **Operations Console Web UI + REST API** at **`http://127.0.0.1:3000/`**:

```bash
pnpm api:dev
```

*(Optional)* Start the standalone ingestion & reconciliation worker in a second terminal:

```bash
pnpm worker:dev
```

### Environment Variables

No secrets are committed. Copy `.env.example` to `.env` if running manually, or let `pnpm demo:all --fresh` generate ephemeral Testnet Friendbot keys into `.env` automatically. See [AGENTS.md](./AGENTS.md) for the full variable reference.

---

## Live Testnet Verification (Protocol 30)

All transactions below were executed on **Stellar Testnet (Protocol 30.0.1)** and recorded in [docs/demo-evidence.json](./docs/demo-evidence.json) and [docs/protocol-spike.md](./docs/protocol-spike.md):

| Artifact / Flow | Testnet Address / Tx Hash | Explorer Link |
| --- | --- | --- |
| **OmnibusVault (`C...`)** | `CDNWA2Y6DGIPOO2A4NVNRBBKF3RDAQK3ZCDWB66UHY2L7U2TE6C7NRUW` | [View Contract](https://stellar.expert/explorer/testnet/contract/CDNWA2Y6DGIPOO2A4NVNRBBKF3RDAQK3ZCDWB66UHY2L7U2TE6C7NRUW) |
| **Native XLM SAC** | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` | [View SAC](https://stellar.expert/explorer/testnet/contract/CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC) |
| **tUSDC SAC (Multi-Asset)** | `CDMQ44FB25YN2FK37IFG4V5YUFE3U5GCTF6KNLPA3D6RQGQKFQ3FT3WP` | [View SAC](https://stellar.expert/explorer/testnet/contract/CDMQ44FB25YN2FK37IFG4V5YUFE3U5GCTF6KNLPA3D6RQGQKFQ3FT3WP) |
| **Alice CAP-84 `W...` (`1001`)** | `WDNWA2Y6DGIPOO2A4NVNRBBKF3RDAQK3ZCDWB66UHY2L7U2TE6C7MAAAAAAAAAAD5E2TW` | *(Encoded off-chain; 0 XLM)* |
| **Deposit: 100 XLM → Alice `W...`** | `8b2232a19c2251d2095f31b5aa57030189a7150856733d6cbaa3af9d6472462a` | [View Tx](https://stellar.expert/explorer/testnet/tx/8b2232a19c2251d2095f31b5aa57030189a7150856733d6cbaa3af9d6472462a) |
| **Deposit: 250 tUSDC → Alice SAME `W...`** | `acded612ba52af417f15e0b05f79d13f39e5c886a03c8e68e02a509b81f632c8` | [View Tx](https://stellar.expert/explorer/testnet/tx/acded612ba52af417f15e0b05f79d13f39e5c886a03c8e68e02a509b81f632c8) |
| **Deposit: 10 XLM → Direct `C...` (Unassigned)** | `516f8ce23fc4d6e3ee03cb66edfcfede67d01d1876648e0e144ddf8b2f751b28` | [View Tx](https://stellar.expert/explorer/testnet/tx/516f8ce23fc4d6e3ee03cb66edfcfede67d01d1876648e0e144ddf8b2f751b28) |
| **Payout: 30 XLM (Confirmed)** | `3cf12e530ec2d97a2b33c307480e17069965e510cbf3275b0e691008c14f4788` | [View Tx](https://stellar.expert/explorer/testnet/tx/3cf12e530ec2d97a2b33c307480e17069965e510cbf3275b0e691008c14f4788) |
| **Payout: 150 tUSDC (Independent Policy)** | `1543d325d118dabad8729cf3d6812c8917200ea097b14cf80cf51dec0d38e28f` | [View Tx](https://stellar.expert/explorer/testnet/tx/1543d325d118dabad8729cf3d6812c8917200ea097b14cf80cf51dec0d38e28f) |
| **Circuit Breaker: Guardian `pause()`** | `3469b0d3529de4ca8fa8c8864ab53b541bd7abe798c1e4ff0634d6b74b802685` | [View Tx](https://stellar.expert/explorer/testnet/tx/3469b0d3529de4ca8fa8c8864ab53b541bd7abe798c1e4ff0634d6b74b802685) |
| **Recovery: Admin `unpause()`** | `9910251bd749e0741cb2405fd2090835efa4b1e4829d1fe9faf4caf4296cb0bd` | [View Tx](https://stellar.expert/explorer/testnet/tx/9910251bd749e0741cb2405fd2090835efa4b1e4829d1fe9faf4caf4296cb0bd) |

**On-chain rejections verified live during demo:**
- `60 XLM > 50 XLM` per-tx cap → `EXCEEDS_PER_TX_LIMIT` (reservation released automatically)
- `70 + 20 > 80 XLM` hourly velocity cap → `EXCEEDS_WINDOW_LIMIT` (while `150 tUSDC` succeeded under its own `500/tx, 1000/hr` policy)
- Payout attempted after guardian pause → `VAULT_PAUSED`

---

## Scale Benchmark: "One Contract, 1,000,000 Deposit Addresses"

Measured locally via `pnpm benchmark` against `CDNWA2Y6DGIPOO2A4NVNRBBKF3RDAQK3ZCDWB66UHY2L7U2TE6C7NRUW`:

| Architecture | Deposit Addresses | Contracts Deployed | On-Chain Onboarding Txs | Measured Generation Time |
| --- | ---: | ---: | ---: | --- |
| **OmniMux (CAP-84 `W...`)** | **1,000,000** | **1** | **0** | **1.78s (561,081 addr/s)** |
| 1 Contract per User | 1,000,000 | 1,000,000 | 1,000,000 | Hours/days + state rent per instance |

---

## Architecture & Automated Tests

```mermaid
flowchart LR
    A["Alice (W / 1001)\nXLM + tUSDC"] --> V["OmnibusVault (C...)\nSoroban Protocol 30"]
    B["Bruno (W / 1002)"] --> V
    C["Carla (W / 1003)"] --> V
    V --> E["CAP-67/84 SAC Events\n(to_muxed_id)"]
    E --> W["Worker (apps/worker)"]
    W --> DB[("PostgreSQL 18\nDouble-Entry Ledger")]
    W -->|"divergence != 0 -> pause()"| V
    API["NestJS API + Web Console\n(apps/api @ :3000)"] --> DB
    API -->|"simulate + payout()"| V
    CLI["CLI (apps/cli)"] --> API
```

Run the complete test suite (**22/22 automated tests** — integration & API tests run against an isolated `omnibus_test` database):

```bash
pnpm test:contract      # 8 Rust/Soroban unit tests (auth, caps, velocity window reset, TTL replay, pause/unpause)
pnpm test               # 7 TS unit tests (CAP-84 uint64 codec + real Testnet Protocol 30 event fixtures)
pnpm test:integration   # 5 PostgreSQL 18 integration tests (concurrency double-spend, 3x replay, uncertain recovery, circuit breaker)
pnpm test:api           # 2 NestJS HTTP E2E tests (REST endpoints + Operations Console HTML delivery)
```

---

## Honest Scope: What's Done vs. Out of Scope

### Implemented & Verified
- Protocol 30 / CAP-84 `OmnibusVault` Soroban contract (`soroban-sdk 30.1.0`, optimized `8,924`-byte WASM) deployed and verified on Testnet.
- Multi-asset SAC support (`XLM` + `tUSDC`) routed through the same `W...` addresses with independent policies.
- Append-only double-entry PostgreSQL 18 ledger, idempotent CAP-67/84 ingestion, unassigned deposit quarantine & reclassification, concurrent withdrawal locking, uncertain withdrawal recovery, and automatic guardian circuit breaker.
- NestJS REST API, Operations Console Web UI (`http://127.0.0.1:3000/`), standalone worker, CLI, 1M-address benchmark, and 22 automated tests.

### Explicitly Out of Scope / Not Production-Ready
- **Custodial trust model:** OmniMux is custodial omnibus infrastructure for operators; `W...` addresses do not provide trustless segregation or per-user on-chain signing keys.
- **No mainnet funds, KYC/KYB, or HSM/KMS:** Testnet uses ephemeral Friendbot keys stored in local `.env` (gitignored); production deployment requires KMS/HSM key custody, audited contracts, and compliance controls.
- **Public RPC retention:** Public Stellar RPC nodes retain a limited event window; production deployments require a dedicated RPC node or archival backfill layer.
- **P1 roadmap (not yet implemented):** CAP-71 delegated authorization PoC, publishable external `@omnimux/sdk` package, and multi-tier approval thresholds.

---

## Documentation

- [AGENTS.md](./AGENTS.md) — Quick runbook for judges & AI agents
- [docs/PRD.md](./docs/PRD.md) — Product requirements & acceptance criteria
- [docs/SPEC.md](./docs/SPEC.md) — Technical specification
- [docs/BACKLOG.md](./docs/BACKLOG.md) — Epics & tasks breakdown
- [docs/protocol-spike.md](./docs/protocol-spike.md) — Protocol 30 CAP-84 spike report & raw Testnet events
- [docs/demo-evidence.json](./docs/demo-evidence.json) — Machine-readable Testnet execution evidence
