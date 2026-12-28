# OmniMux — Programmable Omnibus Infrastructure on Stellar Protocol 30

> **One Soroban contract. One million multi-asset CAP-84 (`W...`) deposit addresses. Post-quantum ML-DSA-44 treasury governance and DoS-safe automated circuit breakers.**  
> Built for **Stellar Hacks: Full Orbit (2026)** combining two flagship **Protocol 30 ("Bell")** primitives: **CAP-84 (Muxed Contract Addresses)** + **FIPS 204 ML-DSA-44 Post-Quantum Signature Verification**.  
> License: [MIT](./LICENSE)

![OmniMux Operations Console (Live Stellar Testnet Protocol 30 Data)](./docs/screenshots/console-dark.png)

---

## What It Does

**OmniMux** is an open-source reference omnibus infrastructure built for fintechs, exchanges, PSPs, and RWA platforms on Stellar:

1. **One Contract, Unlimited Multi-Asset Deposit Addresses (`W...`):** Provision dedicated CAP-84 deposit addresses off-chain (`0 XLM` marginal cost, `0` on-chain transactions) pointing to a single shared Soroban **`OmnibusVault` (`C...`)**. A single `W...` address receives multiple Stellar Asset Contracts (**XLM SAC** and **tUSDC SAC** live on Testnet) with independent per-asset ledger accounting and independent on-chain payout policies.
2. **Protocol 30 ML-DSA-44 Post-Quantum Governance & Tier-2 Dual-Control:**
   - **Atomic `__constructor` deployment** (Soroban SDK 30.1.0, eliminating initialization front-running) registers a 1,312-byte **FIPS 204 ML-DSA-44** post-quantum treasury verifying key on-chain.
   - **Tier-1 Hot Payouts (`payout`):** Fast operator payouts capped by per-tx limits (`max_payout_per_tx`) and a **fixed-window (tumbling bucket) velocity cap** (`max_payout_per_window` / `window_seconds`) with conservative TTLs safe for Protocol 28/30 faster ledgers.
   - **Tier-2 High-Value Payouts (`payout_pq_approved`):** Payouts exceeding the hot-wallet cap (up to `max_tier2_payout_per_tx`) require BOTH hot `operator` auth AND an offline **ML-DSA-44 post-quantum signature** verified natively by Protocol 30's `env.crypto().ml_dsa_44_verify` host function.
   - **Quantum-Safe Emergency Recovery (`unpause_pq`):** Recover a paused vault via a replay-protected ML-DSA-44 signature without keeping an Ed25519 `admin` secret on any online server.
   - **Allowlisted Cold Wallet Sweep (`sweep_to_cold`):** Operator can sweep excess liquidity strictly to an admin-configured cold storage address.
   - **Bounded Anti-Replay Without Unbounded Rent:** `request_id: BytesN<32>` stored in `Temporary` storage with TTL extending past `valid_until_ledger` (capped safely below network max TTL).
3. **Production-Style Off-Chain Core (PostgreSQL 18 + NestJS):**
   - Append-only **double-entry ledger** (`NUMERIC(38,0)` / `bigint`, zero floats, deterministic `ORDER BY id ASC FOR UPDATE` locking against concurrent double-spend);
   - Lock-free PostgreSQL `SEQUENCE` for `muxed_id` allocation + paginated `GET /v1/beneficiaries`;
   - **Idempotent CAP-67/CAP-84 ingestion** with safe cursor pagination (never skips events above page cap), unassigned deposit quarantine, and explicit detection of regulated asset **`clawback` and `burn`** events;
   - **DoS-safe reconciliation:** positive surplus triggers a re-ingest double-check (preventing 1-stroop griefing attacks from pausing the vault), while negative shortfall (`onChain < ledger`) immediately triggers on-chain `guardian` `pause()`;
   - **Role-scoped API key enforcement** (`X-API-Key` for `operator` / `guardian` / `admin`), strict DTO validation, OpenAPI 3.1 spec at `/v1/openapi.json`, and an interactive **Operations Console Web UI** at `http://127.0.0.1:3000/` (including live Testnet deposits and ML-DSA-44 actions).

## Who It Is For

Stellar crossed **\$18.5B/month in payment volume** and **\$5B+ in tokenized real-world assets** in 2026 alongside new regulated stablecoins. **Fintechs, PSPs, exchanges, remittance apps, and RWA issuers** need pooled smart-contract custody with per-user deposit routing—without deploying a contract per user or leaving hot keys unconstrained.

---

## How to Run

### Prerequisites

- **Node.js `22.12+`** (tested on Node `24.16`) and **`pnpm 12+`**
- **Docker** (runs PostgreSQL 18 via `docker-compose.yml`)
- **Optional (only if rebuilding Rust WASM from source):** Rust with `wasm32v1-none` target + `stellar` CLI `30.0.0+`. A verified, reproducible Protocol 30 `.wasm` artifact is included at [`contracts/omnibus-vault/artifacts/omnibus_vault.wasm`](./contracts/omnibus-vault/artifacts/omnibus_vault.wasm) (with [`SHA256SUMS`](./contracts/omnibus-vault/artifacts/SHA256SUMS)), so judges can run the full Testnet demo with **only Node + Docker**.

### One-Command Demo (Stellar Testnet)

Clone, install, and run **one command** to start PostgreSQL 18, compile TypeScript, deploy a fresh Protocol 30 multi-asset + ML-DSA-44 `OmnibusVault` on Testnet, execute real CAP-84 deposits, Tier-1/Tier-2 ML-DSA-44 payouts, cold sweep, shortfall circuit breaker, post-quantum recovery, and the scale benchmarks—and launch the Operations Console at `http://127.0.0.1:3000/`:

```bash
pnpm install
pnpm demo:all --fresh --serve
```

*(Omit `--serve` to exit after printing the Stellar Expert links; start the Operations Console & API anytime with `pnpm api:dev`, and the standalone worker with `pnpm worker:dev`.)*

### Environment Variables

No secrets are committed. `.env.example` lists all variables (including optional `API_OPERATOR_KEY`, `API_GUARDIAN_KEY`, `API_ADMIN_KEY`). `pnpm demo:all --fresh` automatically generates ephemeral Testnet Friendbot keys into `.env` (gitignored). See [AGENTS.md](./AGENTS.md) for the full runbook.

---

## Live Testnet Verification (Protocol 30 "Bell")

All transactions below were executed on **Stellar Testnet (Protocol 30.0.1)** and recorded in [docs/demo-evidence.json](./docs/demo-evidence.json) and [docs/protocol-spike.md](./docs/protocol-spike.md):

| Artifact / On-Chain Event | Testnet Address / Tx Hash | Explorer |
| --- | --- | --- |
| **OmnibusVault (`C...`, atomic `__constructor`)** | `CDNRWYYKBM5VYXBVLB6BICXAEMI4XGRVZHYXRAM5NR3YGZRQGY5VMKEQ` | [View Contract](https://stellar.expert/explorer/testnet/contract/CDNRWYYKBM5VYXBVLB6BICXAEMI4XGRVZHYXRAM5NR3YGZRQGY5VMKEQ) |
| **Native XLM SAC** | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` | [View SAC](https://stellar.expert/explorer/testnet/contract/CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC) |
| **tUSDC SAC (Multi-Asset)** | `CDGUKEPUWQ73YKIB6RUQWCFGFM2DAHCUWT4Y7IZU25BPBBMNJBFQSUCI` | [View SAC](https://stellar.expert/explorer/testnet/contract/CDGUKEPUWQ73YKIB6RUQWCFGFM2DAHCUWT4Y7IZU25BPBBMNJBFQSUCI) |
| **Alice CAP-84 `W...` (`1001`)** | `WDNRWYYKBM5VYXBVLB6BICXAEMI4XGRVZHYXRAM5NR3YGZRQGY5VMAAAAAAAAAAD5GKZC` | *(Encoded off-chain; 0 XLM)* |
| **Deposit: 150 XLM → Alice `W...`** | `e775af0bced8367db66bd4646ebf2c24b2cb3b32173ab942731787a395c0e1bb` | [View Tx](https://stellar.expert/explorer/testnet/tx/e775af0bced8367db66bd4646ebf2c24b2cb3b32173ab942731787a395c0e1bb) |
| **Deposit: 250 tUSDC → Alice SAME `W...`** | `fdab837f7375778012fbecb04c5a1c9f1463d10e7ff716ad01da1cb18987d38e` | [View Tx](https://stellar.expert/explorer/testnet/tx/fdab837f7375778012fbecb04c5a1c9f1463d10e7ff716ad01da1cb18987d38e) |
| **Deposit: 10 XLM → Direct `C...` (Unassigned)** | `c23eac59891b557fb1886dc4e13645334f794612b79c7cf5f934ade5ed5a18e1` | [View Tx](https://stellar.expert/explorer/testnet/tx/c23eac59891b557fb1886dc4e13645334f794612b79c7cf5f934ade5ed5a18e1) |
| **Tier-1 Hot Payout: 30 XLM** | `f1cede198dd5a94791ec82b2908d16a10f2ab688a90f040c5f23f2324fcdfb15` | [View Tx](https://stellar.expert/explorer/testnet/tx/f1cede198dd5a94791ec82b2908d16a10f2ab688a90f040c5f23f2324fcdfb15) |
| **Tier-2 ML-DSA-44 PQ Payout: 75 XLM (> 50 hot cap!)** | `fac62e5e6ea67a1e32be39aaf3059b359f98d0d6f1db5849c7fbea9f728bbcff` | [View Tx](https://stellar.expert/explorer/testnet/tx/fac62e5e6ea67a1e32be39aaf3059b359f98d0d6f1db5849c7fbea9f728bbcff) |
| **Independent Policy Payout: 150 tUSDC** | `06222e01eef1f4510a2999d26422d43b8b697946a61b4634ed426e77bb847fb3` | [View Tx](https://stellar.expert/explorer/testnet/tx/06222e01eef1f4510a2999d26422d43b8b697946a61b4634ed426e77bb847fb3) |
| **Allowlisted Cold Wallet Sweep: 10 XLM** | `a015eaeb78989a1e42eb927c8a310d740a2fa52e51ae410a563ac7af3b6c35ef` | [View Tx](https://stellar.expert/explorer/testnet/tx/a015eaeb78989a1e42eb927c8a310d740a2fa52e51ae410a563ac7af3b6c35ef) |
| **Circuit Breaker: Guardian `pause()` on `-10 XLM` shortfall** | `0a3de3d8753111fe7374b6e54ec94e1e3728be3f5fc112de1f93455bd07be090` | [View Tx](https://stellar.expert/explorer/testnet/tx/0a3de3d8753111fe7374b6e54ec94e1e3728be3f5fc112de1f93455bd07be090) |
| **Post-Quantum Recovery: ML-DSA-44 `unpause_pq()`** | `c5849c685902e40797762e875b41e0f01e02174418cecf24b9b38b4be766b4ca` | [View Tx](https://stellar.expert/explorer/testnet/tx/c5849c685902e40797762e875b41e0f01e02174418cecf24b9b38b4be766b4ca) |

---

## Dual Scale Benchmark: Off-Chain Encoding + Real PostgreSQL 18 Persistence

Measured via `pnpm benchmark` (transparently separating pure CAP-84 `W...` encoding from real PostgreSQL 18 persistence and indexed ingestion lookups):

| Benchmark | Volume | On-Chain Cost | Measured Result |
| --- | ---: | --- | --- |
| **Off-chain CAP-84 `W...` encoding** | **1,000,000 addresses** | **0 XLM (1 contract)** | **1.77s (`566,275 addr/s`)** |
| **PostgreSQL 18 persisted provisioning + B-tree lookup** | **10,000 rows** | **0 XLM** | **249ms insert · p50 lookup `0.062ms`** |
| Baseline: 1 Soroban contract per user | 1,000,000 contracts | 1,000,000 deploys + state rent | Hours/days on-chain |

---

## Architecture & Automated Tests (29/29 Passing)

```mermaid
flowchart LR
    A["Alice (W / 1001)\nXLM + tUSDC"] --> V["OmnibusVault (C...)\nProtocol 30: CAP-84 + ML-DSA-44"]
    B["Bruno (W / 1002)"] --> V
    C["Carla (W / 1003)"] --> V
    V -->|"sweep_to_cold"| COLD["Allowlisted Cold Wallet"]
    V --> E["CAP-67/84 SAC Events\n(transfer, mint, clawback, burn)"]
    E --> W["Worker (apps/worker)"]
    W --> DB[("PostgreSQL 18\nDouble-Entry Ledger + SEQUENCE")]
    W -->|"shortfall < 0 -> pause()"| V
    PQ["Offline ML-DSA-44 Key"] -.->|"Tier-2 payout / unpause_pq"| V
    API["NestJS API + Web Console\n(apps/api @ :3000)"] --> DB
    API -->|"simulate + payout"| V
```

All integration and HTTP E2E tests run against an isolated `omnibus_test` database (leaving your demo DB untouched):

```bash
pnpm test:contract      # 14 Rust/Soroban tests (atomic __constructor, ML-DSA-44 verify/tamper/replay, cold sweep, 60-step property invariants)
pnpm test               # 8 TS unit tests (CAP-84 uint64 codec, real Testnet fixtures, clawback/burn, ML-DSA-44 sign/verify)
pnpm test:integration   # 5 PostgreSQL 18 tests (lock-free sequence, 3x replay, 5x concurrent double-spend, uncertain recovery, 1-stroop DoS defense)
pnpm test:api           # 2 NestJS HTTP E2E tests (console HTML, OpenAPI, role-scoped API auth, pagination, validation, shortfall pause)
```

---

## Honest Scope: Implemented vs. Out of Scope / Trade-offs

### Implemented & Verified
- Protocol 30 `OmnibusVault` (`soroban-sdk 30.1.0`, zero `unsafe`, atomic `__constructor`, `ml_dsa_44_verify`, `sweep_to_cold`, conservative TTLs) + reproducible `.wasm` artifact.
- Multi-asset SAC routing (`XLM` + `tUSDC` on the same `W...` address), double-entry PostgreSQL 18 ledger, DoS-safe reconciliation, regulated `clawback`/`burn` event capture, NestJS API with role-scoped API keys + OpenAPI 3.1, Operations Console Web UI with live Testnet deposit + ML-DSA-44 actions, and 29 automated tests.

### Known Trade-offs & Out of Scope (Not Production Custody)
- **Fixed (tumbling) velocity window:** Uses `timestamp / window_seconds` buckets for O(1) Soroban storage/gas efficiency. Boundary bursts across two adjacent buckets can theoretically reach up to 2× the bucket cap; rolling sub-buckets are a straightforward follow-up if stricter boundary smoothing is required.
- **Custodial trust model:** `W...` addresses identify logical beneficiaries off-chain; they do not confer independent on-chain custody or user signing authority.
- **Testnet-only keys:** Local `.env` stores ephemeral Friendbot keys and a Testnet ML-DSA-44 seed for demonstration; production deployments must isolate `admin`, `operator`, `guardian`, and ML-DSA-44 keys across separate KMS/HSM boundaries (never on the same host).
- **Public RPC retention:** Public Stellar RPC nodes retain a short rolling event window; production requires a dedicated RPC node or archival backfill pipeline.
- **Future roadmap (P1):** Browser wallet signing via Stellar Wallets Kit (Varial/Freighter), CAP-71 delegated auth evaluation, and publishable external SDK package.

---

## Documentation

- [AGENTS.md](./AGENTS.md) — Quick runbook for judges & AI agents
- [docs/PRD.md](./docs/PRD.md) — Product requirements & acceptance criteria
- [docs/SPEC.md](./docs/SPEC.md) — Technical specification
- [docs/BACKLOG.md](./docs/BACKLOG.md) — Epics & tasks breakdown
- [docs/protocol-spike.md](./docs/protocol-spike.md) — Protocol 30 CAP-84 spike report & raw Testnet events
- [docs/demo-evidence.json](./docs/demo-evidence.json) — Machine-readable Testnet execution evidence
