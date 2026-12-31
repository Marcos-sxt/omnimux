# AGENTS.md — OmniMux Technical Evaluation Runbook

Self-contained runbook for engineers and automated coding agents evaluating **OmniMux** (Programmable Omnibus Infrastructure on Stellar Protocol 30).

---

## Project Overview

**OmniMux** is an open-source reference omnibus custody platform built on **Stellar Protocol 30 ("Bell")**.

- **Problem addressed:** Fintechs, exchanges, payment service providers (PSPs), and tokenized real-world asset (RWA) issuers need dedicated deposit addresses per user without deploying and paying state rent on a separate smart contract per customer, while constraining hot-key payout risk on-chain.
- **Intended users:** Engineering and treasury risk teams at fintechs, PSPs, exchanges, and RWA platforms building custodial settlement infrastructure on Stellar.
- **Why CAP-84 and ML-DSA-44:**
  - **CAP-84 (`W...` Muxed Contract Addresses)** lets a platform derive unlimited `uint64`-indexed deposit addresses off-chain (`0 XLM` marginal on-chain cost) that route Stellar Asset Contract (SAC) transfers into a single shared Soroban **`OmnibusVault` (`C...`)** while emitting `to_muxed_id` in SAC transfer events for deterministic ledger attribution.
  - **FIPS 204 ML-DSA-44 (`env.crypto().ml_dsa_44_verify`)** enforces post-quantum dual-control on-chain for high-value Tier-2 payouts, emergency recovery (`unpause_pq`), and security-relaxing governance mutations so a compromised classical Ed25519 `admin` or `operator` key cannot raise caps, redirect the cold wallet, or remove the post-quantum verifying key.
- **Stellar Protocol 30 primitives implemented:**
  - CAP-84 `W...` address encoding/decoding (SEP-23 version byte `0xb0`, 32-byte contract hash, 8-byte big-endian `uint64`, CRC16-XModem) and CAP-67/CAP-84 SAC event parsing (`transfer`, `mint`, `clawback`, `burn`).
  - Atomic Soroban contract initialization via `pub fn __constructor(...)` (`soroban-sdk 30.1.0`, zero `unsafe`).
  - Native on-chain FIPS 204 verification via `env.crypto().ml_dsa_44_verify(...)` with 32-byte `env.ledger().network_id()` domain separation.
  - Bounded anti-replay and fixed-window accounting using Soroban `Temporary` storage TTLs alongside `Instance` and `Persistent` TTL extensions.
- **Scope boundary:** OmniMux is **reference infrastructure** built and verified on Stellar Testnet. It is **not** a production-certified regulated custody deployment (see [Known Limitations and Trust Model](#known-limitations-and-trust-model)).

---

## Quick Start: Headless Verification

The primary evaluation flow is non-interactive and terminates with exit code `0` upon completion.

**Prerequisites at a glance:** Node.js `22.12+`, `pnpm 12+`, Docker Compose v2, and outbound HTTPS access to Stellar Testnet RPC and Friendbot. Rust and Stellar CLI are **not** required (a precompiled WASM artifact is committed). See [Runtime Requirements](#runtime-requirements) for full version, setup, and network details.

> **Warning — Destructive local operations:** `pnpm demo:all --fresh` performs state-modifying and destructive operations in the local workspace and configured databases:
> - Resets the configured demo database schema (`DROP SCHEMA public CASCADE; CREATE SCHEMA public;` on `DATABASE_URL`, default `omnibus`, via `pnpm db:reset`) and truncates benchmark tables (`virtual_accounts`, `beneficiaries`, `vaults`) in `TEST_DATABASE_URL` (default `omnibus_test`) during stage `[8/8]`.
> - Applies database migrations `001` through `004`.
> - Creates or updates the local `.env` file in the repository root.
> - Generates ephemeral Stellar Testnet credentials and funds them via Friendbot.
> - Deploys a new `OmnibusVault` contract and wraps a fresh `tUSDC` SAC on Stellar Testnet.
> - Overwrites the local `docs/demo-evidence.json` file.
>
> Run `pnpm demo:all --fresh` in an isolated repository clone backed by a dedicated disposable PostgreSQL database. **Do not** point `DATABASE_URL` or `TEST_DATABASE_URL` at production databases or any database containing important existing data.

```bash
pnpm install --frozen-lockfile
pnpm demo:all --fresh
```

This command requires no browser interaction, no manual wallet setup, no manually supplied secrets, no persistent foreground server, and no manual contract deployment. To keep the Landing Page, Operations Console, and HTTP API running after the demo completes, pass `--serve` (see [Interactive Operations Console](#interactive-operations-console)).

### What `pnpm demo:all --fresh` Executes

Orchestrated by `scripts/demo-all.ts`:

1. Starts PostgreSQL 18 via `docker compose up -d postgres` and waits for `pg_isready`.
2. Builds all TypeScript workspaces (`pnpm build`: `packages/shared`, `apps/api`, `apps/worker`, `apps/cli`).
3. Resets the configured `DATABASE_URL` schema (`omnibus`) and applies SQL migrations `001` through `004` (`pnpm db:reset`).
4. Runs `pnpm exec tsx scripts/deploy-vault.ts --fresh`:
   - Generates ephemeral Testnet keys (`admin`, `operator`, `guardian`, `coldWallet`, `tusdcIssuer`, and a 32-byte ML-DSA-44 seed) and funds accounts via Friendbot.
   - Uploads `omnibus_vault.wasm` and deploys `OmnibusVault` via atomic Protocol 30 `__constructor`.
   - Wraps classic `tUSDC` into a Stellar Asset Contract (SAC).
   - Configures both `XLM` and `tUSDC` policies on-chain using **ML-DSA-44-signed `configure_asset_pq`** (hot cap, Tier-2 ML-DSA cap, fixed-window cap, and cold-sweep window cap).
   - Writes ephemeral Testnet configuration to `.env` (gitignored) and seeds the vault and assets in PostgreSQL.
5. Runs `pnpm cli demo` (`apps/cli/src/main.ts`) executing all 8 live Testnet verification stages (including the `TEST_DATABASE_URL` persistence benchmark in stage `[8/8]`), overwriting `docs/demo-evidence.json`, and printing clickable Stellar Expert links before exiting cleanly.

---

## Runtime Requirements

### Mandatory (Demo, TypeScript Tests, Integration Tests, API E2E, Benchmarks)

| Dependency | Version | Purpose |
| --- | --- | --- |
| **Node.js** | `22.12+` (verified on `24.16.0`) | Runs TypeScript build, CLI, NestJS API, worker, and Vitest suites |
| **pnpm** | `12+` (verified on `12.4.2`) | Workspace dependency install (`pnpm-lock.yaml`) and script execution |
| **Docker & Docker Compose v2** | Current release | Runs `postgres:18-alpine` via `docker-compose.yml` (`omnibus` and `omnibus_test` DBs) |

### Optional (Contract Source Tests and WASM Rebuild Only)

| Dependency | Version | Required For |
| --- | --- | --- |
| **Rust (`rustc` / `cargo`)** | Rust 2021 edition | `pnpm test:contract` (18 Soroban unit/property tests) |
| **Rust `wasm32v1-none` target + Stellar CLI** | Stellar CLI `30.0.0+` (verified on `30.0.1`) | `pnpm build:contract` (optional WASM rebuild from Rust source) |

> **Precompiled WASM artifact:** Rust and Stellar CLI are **not required** to run `pnpm demo:all --fresh`, `pnpm test`, `pnpm test:integration`, `pnpm test:api`, or `pnpm benchmark`. A reproducible precompiled binary is committed at `contracts/omnibus-vault/artifacts/omnibus_vault.wasm` with its checksum in `contracts/omnibus-vault/artifacts/SHA256SUMS`. `scripts/deploy-vault.ts` automatically falls back to this artifact when `target/wasm32v1-none/release/omnibus_vault.wasm` is absent.

### Dependencies by Verification Suite

| Command | Node + pnpm | Docker (Postgres 18) | Rust / Cargo | Stellar CLI | Stellar RPC / Friendbot (Post-Setup) |
| --- | :---: | :---: | :---: | :---: | :---: |
| `pnpm test` | Required | No | No | No | No |
| `pnpm test:integration` | Required | Required | No | No | No |
| `pnpm test:api` | Required | Required | No | No | No |
| `pnpm test:contract` | Optional (`cargo test` directly) | No | Required | No | No |
| `pnpm build:contract` | Optional | No | Required (`wasm32v1-none`) | Required | No |
| `pnpm benchmark` | Required | Optional (required for Postgres persistence section) | No | No | No |
| `pnpm demo:all --fresh` | Required | Required | No (uses prebuilt WASM) | No | Required (Testnet RPC + Friendbot) |

*Note:* The final column reflects runtime dependencies **after** initial setup. On a fresh machine without local caches, initial dependency installation (`pnpm install --frozen-lockfile`), Docker image acquisition (`postgres:18-alpine`), and Rust crate acquisition/compilation (`cargo test` / `stellar contract build`) require standard registry network access.

### External Network Dependencies

- **Initial setup and asset acquisition:** Installing workspace packages (`pnpm install --frozen-lockfile`), pulling the `postgres:18-alpine` Docker image, and fetching Rust crates from crates.io require network access unless those packages, images, and crates are already cached locally.
- **Local verification after setup:** After the required dependencies and container images have been acquired, the local verification suites (`pnpm test`, `pnpm test:integration`, `pnpm test:api`, `pnpm test:contract`, `pnpm build:contract`, and `pnpm benchmark`) do not depend on Stellar Testnet RPC or Friendbot.
- **Live Stellar Testnet commands:** `pnpm demo:all --fresh`, `pnpm deploy:vault`, and interactive `POST /v1/demo/deposit` require outbound HTTPS access to:
  - Stellar Testnet RPC: `https://soroban-testnet.stellar.org` (override via `STELLAR_RPC_URL`)
  - Stellar Testnet Friendbot: `https://friendbot.stellar.org`

---

## Interactive Operations Console

To run the fresh Testnet demo and keep the HTTP API, Protocol Landing Page, and Operations Console running in the foreground:

```bash
pnpm demo:all --fresh --serve
```

To launch the server directly against an already-populated local database (without redeploying):

```bash
pnpm api:dev
```

To run the standalone ingestion, pending-withdrawal recovery, and reconciliation worker in a separate terminal:

```bash
pnpm worker:dev          # continuous polling loop (Ctrl+C to stop)
pnpm worker:dev -- --once # single pass and exit
```

### Local Endpoints

- **Protocol Landing Page (with live Testnet telemetry & browser CAP-84 `W...` deriver):** `http://127.0.0.1:3000/`
- **Operations Console Web UI:** `http://127.0.0.1:3000/console`
- **OpenAPI 3.1 Specification:** `http://127.0.0.1:3000/v1/openapi.json`
- **Health & Checkpoint Status:** `http://127.0.0.1:3000/v1/health`

### Hosted Live Demo (Vercel + Neon Postgres + Stellar Testnet)

A publicly accessible full-stack deployment backed by Neon Postgres and a dedicated Stellar Testnet `OmnibusVault` (`CBGVBO65YH7WOJVIWZ3ITBLMORAPQXI2NVKFOG2QVOWWTHX5JNQHTQHF`, `tUSDC` SAC `CDNIZXNQSSWWOFFZLUBQ3JEN47F3LOCHIYAQX5PJGWWW2XYCAPOVNU5Z`) is available for browser-based evaluation without local setup:

- **Landing Page & Browser CAP-84 Deriver:** `https://omnimux-marcossxts-projects.vercel.app/`
- **Interactive Operations Console:** `https://omnimux-marcossxts-projects.vercel.app/console/`
- **OpenAPI 3.1 Specification:** `https://omnimux-marcossxts-projects.vercel.app/v1/openapi.json`
- **Health & Checkpoint Status:** `https://omnimux-marcossxts-projects.vercel.app/v1/health`

> `--serve` and `pnpm api:dev` start a persistent foreground process intended for interactive inspection (stop with `Ctrl+C`). Use `pnpm demo:all --fresh` (without `--serve`) for automated headless runs.

---

## Environment Configuration

No manual `.env` creation is required for `pnpm demo:all --fresh`. Running `scripts/deploy-vault.ts` (invoked automatically by `pnpm demo:all --fresh`) creates or updates `.env` in the repository root. `.env` is listed in `.gitignore` and no secrets are committed. See `.env.example` for the full template.

| Variable | Required / Default | Scope & Behavior |
| --- | --- | --- |
| `STELLAR_NETWORK` | Default `testnet` | Network label (`POST /v1/demo/deposit` is restricted to `testnet`) |
| `STELLAR_NETWORK_PASSPHRASE` | Default `"Test SDF Network ; September 2015"` | Hashed with SHA-256 to compute 32-byte `network_id` for ML-DSA-44 signing |
| `STELLAR_RPC_URL` | Default `https://soroban-testnet.stellar.org` | Soroban RPC endpoint |
| `DATABASE_URL` | Default `postgres://omnibus:omnibus@127.0.0.1:5432/omnibus` | Primary ledger and demo database |
| `TEST_DATABASE_URL` | Default `postgres://omnibus:omnibus@127.0.0.1:5432/omnibus_test` | Isolated database used by `test:integration`, `test:api`, and `benchmark` |
| `VAULT_CONTRACT_ID`, `SAC_CONTRACT_ID`, `TUSDC_SAC_CONTRACT_ID`, `VAULT_COLD_WALLET_ADDRESS` | Auto-populated by `deploy-vault.ts` | Public Stellar contract and allowlisted cold-wallet identifiers |
| `VAULT_ADMIN_SECRET`, `VAULT_OPERATOR_SECRET`, `VAULT_GUARDIAN_SECRET`, `VAULT_COLD_WALLET_SECRET`, `VAULT_PQ_SECRET_SEED_HEX`, `TUSDC_ISSUER_SECRET` | Auto-populated by `deploy-vault.ts` | **Strictly Testnet-only ephemeral credentials**; never use mainnet keys here |
| `API_OPERATOR_KEY`, `API_GUARDIAN_KEY`, `API_ADMIN_KEY` | Optional (empty by default) | When set, mutating API endpoints enforce matching `X-API-Key` role headers |
| `API_PORT`, `API_BASE_URL` | Defaults `3000`, `http://127.0.0.1:3000` | HTTP listener port and CLI target base URL |
| `WORKER_POLL_INTERVAL_MS`, `RECONCILE_INTERVAL_MS`, `AUTO_PAUSE_ON_DIVERGENCE`, `WITHDRAWAL_VALID_TTL_LEDGERS` | Defaults `5000`, `30000`, `true`, `60` | Worker loop timing, auto-pause behavior, and payout request TTL window |

---

## Expected Results

A successful `pnpm demo:all --fresh` run exits with status `0` and produces the following observable milestones in stdout and `docs/demo-evidence.json`:

1. **PostgreSQL 18 initialization:** Container starts healthy; migrations `001_initial_schema.sql`, `002_hardening_sequence_and_regulated_events.sql`, `003_cold_replenishment_classification.sql`, and `004_sweep_window_cap.sql` apply cleanly.
2. **Contract deployment & PQ-enforced policy setup:** `OmnibusVault` deploys via atomic `__constructor` with a 1,312-byte ML-DSA-44 public key and allowlisted `cold_wallet`; `XLM` and `tUSDC` policies are configured on-chain via `configure_asset_pq` and verified via `get_config`.
3. **CAP-84 multi-asset deposit routing (`[1/8]`–`[3/8]`):**
   - Provisions 3 beneficiaries (`Alice #1001`, `Bruno #1002`, `Carla #1003`) with unique `W...` addresses.
   - Submits real Testnet SAC deposits: `150 XLM` and `250 tUSDC` to **Alice's same `W...` address**, `60 XLM` to Bruno, `40 XLM` to Carla, and `10 XLM` directly to base contract `C...` (quarantined in `unassigned_deposits`).
   - Pass 1 credits `4` identified deposits and quarantines `1` unassigned deposit; Pass 2 replay skips `5` duplicates with `0` duplicate credits.
4. **Healthy multi-asset reconciliation (`[4/8]`):** Both `XLM` (`260 XLM`) and `tUSDC` (`250 tUSDC`) report `status: OK`, `divergence: "0"`, and `accountingBalanced: true`.
5. **Tier-1, Tier-2 ML-DSA-44, fixed-window, and multi-asset payouts (`[5/8]`):**
   - Tier-1 hot payout `30 XLM` → `CONFIRMED`.
   - Over-cap hot payout `75 XLM` (`> 50 XLM`) → `FAILED_RELEASED` (`EXCEEDS_PER_TX_LIMIT`).
   - Same `75 XLM` approved via `payout_pq_approved` (ML-DSA-44) → `CONFIRMED` on-chain.
   - Second Tier-1 payout `40 XLM` → `CONFIRMED` (window `70/80 XLM`); subsequent `20 XLM` attempt → `FAILED_RELEASED` (`EXCEEDS_WINDOW_LIMIT`).
   - Independent `150 tUSDC` payout → `CONFIRMED`.
6. **Concurrent double-spend guard (`[6/8]`):** Two simultaneous `15 XLM` reservation attempts against Bruno's remaining `20 XLM` result in `reserved: 1`, `rejectedInsufficient: 1` (synthetic reservation released cleanly afterward).
7. **Cold sweep, shortfall circuit breaker, clean replenishment, and offline-signed PQ recovery (`[7/8]`):**
   - `sweep_to_cold` transfers `10 XLM` to `cold_wallet` (within `50 XLM/hr` sweep cap).
   - Reconciliation detects `-10 XLM` shortfall and executes on-chain `guardian` `pause()` (`actionTaken: VAULT_PAUSED`).
   - Payout while paused fails with `VAULT_PAUSED`.
   - `coldWallet` returns `10 XLM` to `C...`; ingestion classifies it as `COLD_REPLENISHMENT` (`unassignedCount: 0`), preserving exact 1:1 parity (`1` `OPEN` row of `10 XLM` in `unassigned_deposits` == `UNASSIGNED_LIABILITY`).
   - Vault recovers via offline-signed `unpause_pq()` (signature produced by `signPqUnpause` and submitted via `pqSignatureHex` without passing the PQ seed to the RPC submitter).
   - Final reconciliation reports `divergence: "0"` and `accountingBalanced: true` for both `XLM` (`115 XLM`) and `tUSDC` (`100 tUSDC`).
8. **Scale benchmark & evidence artifact (`[8/8]`):** Encodes `1,000,000` CAP-84 `W...` addresses off-chain, inserts `10,000` rows into PostgreSQL `omnibus_test`, measures 50 indexed B-tree lookups, writes `docs/demo-evidence.json`, and prints Stellar Expert links.

**Previously measured duration (not a guarantee):** End-to-end `pnpm demo:all --fresh` completed in **2m16s** in an isolated clean clone and **2m22s** locally; wall-clock time depends on public Testnet Friendbot and RPC confirmation latency.

---

## Feature-to-Evidence Matrix

Live Testnet hashes below reference the latest committed run (`docs/demo-evidence.json` and `README.md`) unless explicitly marked as local automated test evidence.

| Implemented feature | Implementation | Verification | Evidence |
| --- | --- | --- | --- |
| **CAP-84 muxed contract addresses (`W...`)** | `packages/shared/src/muxed.ts`, `packages/shared/src/virtual-accounts.service.ts`, `apps/api/public/landing.js` | `pnpm test` (`packages/shared/src/muxed.spec.ts`), `pnpm demo:all --fresh` | Local unit tests (`4` tests incl. `0..2^64-1` & checksum tamper) + live Testnet `W...` addresses in `docs/demo-evidence.json` & `docs/protocol-spike.md` |
| **Multi-asset deposit routing (same `W...`)** | `packages/shared/src/event-parser.ts`, `packages/shared/src/ingestion.service.ts`, `scripts/deploy-vault.ts` | `pnpm demo:all --fresh` | Live Testnet deposits to Alice `W...`: `150 XLM` (`675ae776...`) and `250 tUSDC` (`637368f7...`) in `docs/demo-evidence.json` |
| **Double-entry accounting (`NUMERIC(38,0)`)** | `packages/shared/src/ledger.service.ts`, `db/migrations/001_initial_schema.sql` | `pnpm test:integration`, `pnpm test:api`, `pnpm demo:all --fresh` | Local Postgres integration tests + live Testnet `accountingBalanced: true`, `divergence: "0"` in `docs/demo-evidence.json` |
| **Idempotent event ingestion & quarantine** | `packages/shared/src/ingestion.service.ts`, `packages/shared/src/stellar-rpc.ts`, `db/migrations/003_cold_replenishment_classification.sql` | `pnpm test:integration` (`3x replay -> 1 credit`), `pnpm demo:all --fresh` | Live Testnet `ingestReplay` (`duplicateSkippedCount: 5`, `creditedCount: 0`) & direct `C...` unassigned deposit (`b071bcd8...`) in `docs/demo-evidence.json` |
| **Concurrent double-spend protection** | `packages/shared/src/ledger.service.ts` (`ORDER BY id ASC FOR UPDATE`), `packages/shared/src/withdrawal.service.ts` | `pnpm test:integration` (`5 concurrent withdrawals`), `pnpm demo:all --fresh` (`[6/8]`) | Local Postgres 5-way concurrency test + demo concurrency check (`reserved: 1, rejected: 1`) in `docs/demo-evidence.json` |
| **ML-DSA-44 signature verification** | `contracts/omnibus-vault/src/lib.rs` (`ml_dsa_44_verify`), `packages/shared/src/pq.ts` (`@noble/post-quantum`) | `pnpm test:contract`, `pnpm test`, `pnpm demo:all --fresh` | Rust tamper/verify tests + TS unit tests + live Testnet txs: `configure_asset_pq` (`b687dd13...`), `payout_pq_approved` (`beda1751...`), `unpause_pq` (`e23fb5b6...`) |
| **Cross-network replay protection (`network_id`)** | `contracts/omnibus-vault/src/lib.rs` (`env.ledger().network_id()`), `packages/shared/src/pq.ts` (`computeNetworkId`) | `pnpm test:contract` (`mldsa44_signature_rejects_cross_network_replay`), `pnpm test` (`event-parser.spec.ts`) | Local Rust panic test + TS cross-network passphrase failure assertions |
| **Post-quantum governance anti-bypass** | `contracts/omnibus-vault/src/lib.rs` (`configure_asset_pq`, `set_roles_pq`, `set_cold_wallet_pq`, `rotate_pq_treasury_key_pq`, `unpause_pq`, `PqApprovalRequired`) | `pnpm test:contract` (`classical_admin_cannot_bypass_pq_governance_via_policy_roles_cold_wallet_key_or_unpause`), `pnpm demo:all --fresh` | Local Rust negative tests blocking all classical bypass routes + live Testnet `configure_asset_pq` txs (`b687dd13...`, `476f17bc...`) |
| **Tightening-only classical administration** | `contracts/omnibus-vault/src/policy.rs` (`is_policy_strictly_tightening`), `contracts/omnibus-vault/src/lib.rs` (`configure_asset`) | `pnpm test:contract` (`classical_admin_cannot_bypass_pq_governance_...`) | Local Rust test proving classical `admin` can lower caps/disable asset defensively but cannot re-enable or raise caps |
| **PQ treasury key rotation** | `contracts/omnibus-vault/src/lib.rs` (`rotate_pq_treasury_key_pq`) | `pnpm test:contract` (`pq_governance_legitimately_updates_roles_cold_wallet_policy_and_rotates_pq_key`) | Local Rust test rotating to a new ML-DSA-44 keypair and verifying `unpause_pq` under the new key |
| **Tier-1 & Tier-2 payout policies** | `contracts/omnibus-vault/src/policy.rs`, `contracts/omnibus-vault/src/lib.rs` (`payout`, `payout_pq_approved`) | `pnpm test:contract` (incl. 60-step property invariants), `pnpm demo:all --fresh` | Rust policy/property tests + live Testnet Tier-1 (`a1f0703a...`), Tier-1 rejects (`EXCEEDS_PER_TX_LIMIT`, `EXCEEDS_WINDOW_LIMIT`), Tier-2 ML-DSA (`beda1751...`), `tUSDC` (`1edcb0a5...`) |
| **Cold wallet allowlisting & sweep limits** | `contracts/omnibus-vault/src/lib.rs` (`sweep_to_cold`, `validate_cold_wallet_separation`), `contracts/omnibus-vault/src/policy.rs` (`check_sweep_limits`), `db/migrations/004_sweep_window_cap.sql` | `pnpm test:contract` (`cold_wallet_sweep_enforces_window_cap_and_cannot_bypass_limits`, `constructor_rejects_cold_wallet_equal_to_operator`), `pnpm demo:all --fresh` | Local Rust cap & role-separation tests + live Testnet `sweep_to_cold` (`80f783c0...`) & `COLD_REPLENISHMENT` return (`1dc4539d...`) |
| **Advisory-locked reconciliation** | `packages/shared/src/db.ts` (`withAdvisoryLock`), `packages/shared/src/reconciliation.service.ts` | `pnpm test:integration` (`handles simultaneous deposit + withdrawal races and serializes parallel reconciliations via advisory lock`) | Local Postgres 18 test running `Promise.all([recon, recon])` verifying `submitVaultPause` executes exactly once |
| **Concurrent reconciliation race protection** | `packages/shared/src/reconciliation.service.ts` (2-pass `reingestBeforePause` + `reconcileWithdrawalsBeforePause`) | `pnpm test:integration` (1-stroop surplus DoS test + simultaneous deposit/withdrawal race test) | Local Postgres 18 tests verifying `0` false pauses on surplus or simultaneous in-flight deposit/withdrawal races |
| **Circuit breaker & emergency recovery** | `contracts/omnibus-vault/src/lib.rs` (`pause`, `unpause_pq`), `packages/shared/src/reconciliation.service.ts`, `apps/worker/src/main.ts` | `pnpm test:contract`, `pnpm test:integration`, `pnpm test:api`, `pnpm demo:all --fresh` | Live Testnet guardian shortfall `pause()` (`ae0abde5...`), `VAULT_PAUSED` rejection, and offline-signed `unpause_pq()` (`e23fb5b6...`) |
| **Clawback and burn detection** | `packages/shared/src/event-parser.ts`, `packages/shared/src/stellar-rpc.ts` (dual `EventFilter` for 3/4-topic `clawback` + `burn`), `packages/shared/src/ingestion.service.ts`, `apps/api/src/omnibus.controller.ts` | `pnpm test` (`event-parser.spec.ts`), `pnpm test:integration` (`ledger.integration.spec.ts`), `pnpm test:api` | Local TS unit, Postgres integration (`CLAWBACK` audit row), and HTTP E2E (`regulatedEvents` endpoint field) tests |
| **API role authorization (`X-API-Key`)** | `apps/api/src/omnibus.controller.ts` (`assertRoleKey`), `apps/api/public/app.js` (`sessionStorage` modal) | `pnpm test:api` (`apps/api/src/api.e2e.spec.ts`) | Local NestJS HTTP E2E assertions (`401` without `X-API-Key`, role-gated `operator`/`guardian`/`admin` routes) |
| **Offline air-gapped ML-DSA-44 signing** | `apps/cli/src/main.ts` (`pq-sign <unpause\|payout>`), `packages/shared/src/pq.ts`, `apps/api/src/omnibus.controller.ts` (`pqSignatureHex`) | `pnpm test:api` (`ML_DSA_44_OFFLINE_SIGNATURE`), `pnpm demo:all --fresh` (`[7/8]`) | Local HTTP E2E offline signature validation + live Testnet offline-signed `unpause_pq()` (`e23fb5b6...`) |
| **Address provisioning & persistence benchmarks** | `apps/cli/src/main.ts` (`runBenchmark`), `db/migrations/002_hardening_sequence_and_regulated_events.sql` | `pnpm benchmark` | Clean-clone measurements recorded in `docs/demo-evidence.json` (`1,000,000` off-chain `W...` + `10,000` Postgres rows + 50 B-tree lookups) |

---

## Automated Verification

The repository contains **34 automated tests** across four independent suites. Previously recorded counts below were verified against repository source; evaluators should run each applicable suite in their own environment.

### Runtime & Off-Chain Suites (No Rust, Stellar RPC, or Friendbot Required After Setup)

After the required dependencies and the `postgres:18-alpine` container image have been acquired, these suites do not depend on Stellar Testnet RPC or Friendbot:

```bash
# 1. TypeScript unit tests (8 tests: CAP-84 codec, real Testnet fixtures, clawback/burn, ML-DSA-44 network_id)
# Requires: Node.js + pnpm only
pnpm test

# 2. Ensure Docker PostgreSQL 18 is running for DB-backed suites below
pnpm db:up

# 3. PostgreSQL 18 integration tests (6 tests on isolated omnibus_test DB:
#    lock-free sequence, 3x replay + clawback + COLD_REPLENISHMENT, 5x concurrent double-spend,
#    uncertain withdrawal recovery, 1-stroop DoS defense, simultaneous deposit/withdrawal & advisory-lock races)
pnpm test:integration

# 4. NestJS HTTP API & Web E2E tests (2 tests on isolated omnibus_test DB:
#    Landing Page /, Operations Console /console, OpenAPI 3.1, role-scoped X-API-Key,
#    offline ML-DSA-44 unpause-pq, /v1/demo/deposit validation, shortfall circuit breaker)
pnpm test:api
```

### Precompiled WASM Checksum Check (No Rust Required)

```bash
(cd contracts/omnibus-vault/artifacts && sha256sum -c SHA256SUMS)
```

Expected checksum: `2c88e37ae513aac0670b637723bbc38f5d57a21da7f3a2d78c22ae4f0d509642  omnibus_vault.wasm` (`23,456` bytes).

### Contract Source Verification (Requires Optional Rust / Stellar CLI)

```bash
# 5. Soroban Rust smart contract tests (18 tests: atomic __constructor, PQ governance anti-bypass,
#    ML-DSA-44 key rotation, cross-network replay panic, capped cold sweep, 60-step property invariants)
# Requires: Rust / cargo
pnpm test:contract

# 6. Optional: rebuild optimized Protocol 30 WASM from Rust source
# Requires: Rust (wasm32v1-none target) + Stellar CLI 30.0.0+
pnpm build:contract
```

---

## Live Stellar Testnet Evidence

The table below reflects the latest committed clean-machine Testnet run recorded in [`docs/demo-evidence.json`](./docs/demo-evidence.json) (executed `2026-12-30T02:03:23.348Z`) and [`README.md`](./README.md):

| Artifact / Transaction | Testnet Identifier | Stellar Expert |
| --- | --- | --- |
| **OmnibusVault (`C...`)** | `CCGDI2FRMFGFESIZYPYPTDLSYNJRAMSCZ7XJ5YHAGBAAILCCF4BSLQZD` | [Contract](https://stellar.expert/explorer/testnet/contract/CCGDI2FRMFGFESIZYPYPTDLSYNJRAMSCZ7XJ5YHAGBAAILCCF4BSLQZD) |
| **Native XLM SAC** | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` | [SAC](https://stellar.expert/explorer/testnet/contract/CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC) |
| **tUSDC SAC** | `CA326WL6DO6FUC3VE64B5OVE7FB2MN37CIPNGRE5GDBHRF22BF3CAPMU` | [SAC](https://stellar.expert/explorer/testnet/contract/CA326WL6DO6FUC3VE64B5OVE7FB2MN37CIPNGRE5GDBHRF22BF3CAPMU) |
| **PQ Policy Setup (`configure_asset_pq`, XLM)** | `b687dd1347858124578af13992fbf2ef77352134136616667b31ea97d3147eb8` | [Tx](https://stellar.expert/explorer/testnet/tx/b687dd1347858124578af13992fbf2ef77352134136616667b31ea97d3147eb8) |
| **PQ Policy Setup (`configure_asset_pq`, tUSDC)** | `476f17bca8000ddc64b2e6cac84161672e6e9200e2031561bf581807035d54d5` | [Tx](https://stellar.expert/explorer/testnet/tx/476f17bca8000ddc64b2e6cac84161672e6e9200e2031561bf581807035d54d5) |
| **Deposit `150 XLM` → Alice `W...` (`#1001`)** | `675ae776abf438baedb7371dd1bbce8abe5b24e5094421fb87439b686c5bec3a` | [Tx](https://stellar.expert/explorer/testnet/tx/675ae776abf438baedb7371dd1bbce8abe5b24e5094421fb87439b686c5bec3a) |
| **Deposit `250 tUSDC` → Alice same `W...`** | `637368f77e2daa5e3daa35e80639737e664dde469ff3fbfb8976e5d5926bb707` | [Tx](https://stellar.expert/explorer/testnet/tx/637368f77e2daa5e3daa35e80639737e664dde469ff3fbfb8976e5d5926bb707) |
| **Direct Deposit `10 XLM` → `C...` (Unassigned)** | `b071bcd8c10d091e265de10fc799c703939b5236b83984a1005d62e61134fb2f` | [Tx](https://stellar.expert/explorer/testnet/tx/b071bcd8c10d091e265de10fc799c703939b5236b83984a1005d62e61134fb2f) |
| **Tier-1 Hot Payout (`30 XLM`)** | `a1f0703ab8c3864c1bd4f5b0d7c1888d9211e52edaa10461a047482bfeeb04c8` | [Tx](https://stellar.expert/explorer/testnet/tx/a1f0703ab8c3864c1bd4f5b0d7c1888d9211e52edaa10461a047482bfeeb04c8) |
| **Tier-2 ML-DSA-44 Payout (`75 XLM`)** | `beda1751cfe1ecf0a340dc83a3d33935ba3c0980b6f9b7111985a7972128953e` | [Tx](https://stellar.expert/explorer/testnet/tx/beda1751cfe1ecf0a340dc83a3d33935ba3c0980b6f9b7111985a7972128953e) |
| **Independent Policy Payout (`150 tUSDC`)** | `1edcb0a5d7c4d8b3097cfcef9188eb6c89ea1655b6a0e795f312c6ad65f2b239` | [Tx](https://stellar.expert/explorer/testnet/tx/1edcb0a5d7c4d8b3097cfcef9188eb6c89ea1655b6a0e795f312c6ad65f2b239) |
| **Rate-Limited Cold Sweep (`10 XLM`)** | `80f783c096254bcb55ed1935a7027c28921d23bba086b618770ae6ae8b678def` | [Tx](https://stellar.expert/explorer/testnet/tx/80f783c096254bcb55ed1935a7027c28921d23bba086b618770ae6ae8b678def) |
| **Guardian Circuit Breaker (`pause()`)** | `ae0abde5d9b34da05862ca168c0c388ec0ea5edc89b28d2632ed47dbb8c5e620` | [Tx](https://stellar.expert/explorer/testnet/tx/ae0abde5d9b34da05862ca168c0c388ec0ea5edc89b28d2632ed47dbb8c5e620) |
| **Cold Wallet Return (`COLD_REPLENISHMENT`)** | `1dc4539d313700a32165400d6b50013d1dad90e7d11857686d1443d6ac50d3ab` | [Tx](https://stellar.expert/explorer/testnet/tx/1dc4539d313700a32165400d6b50013d1dad90e7d11857686d1443d6ac50d3ab) |
| **Offline-Signed ML-DSA-44 Recovery (`unpause_pq`)** | `e23fb5b68224c1b1d4452f140637d1f890aa4783dd700ded440daee4bca44145` | [Tx](https://stellar.expert/explorer/testnet/tx/e23fb5b68224c1b1d4452f140637d1f890aa4783dd700ded440daee4bca44145) |

### Repository Evidence & Documentation Links

- Machine-readable execution output: [`docs/demo-evidence.json`](./docs/demo-evidence.json)
- Protocol 30 CAP-84 spike report and raw Testnet event fixtures: [`docs/protocol-spike.md`](./docs/protocol-spike.md), [`scripts/spike/fixtures/testnet-events.json`](./scripts/spike/fixtures/testnet-events.json)
- Product & technical specifications: [`docs/PRD.md`](./docs/PRD.md), [`docs/SPEC.md`](./docs/SPEC.md), [`docs/BACKLOG.md`](./docs/BACKLOG.md)
- UI screenshots: [`docs/screenshots/landing-dark.png`](./docs/screenshots/landing-dark.png), [`docs/screenshots/landing-light.png`](./docs/screenshots/landing-light.png), [`docs/screenshots/console-dark.png`](./docs/screenshots/console-dark.png), [`docs/screenshots/console-light.png`](./docs/screenshots/console-light.png)

> **Important notes on historical Testnet records:** Running `pnpm demo:all --fresh` deploys a new `OmnibusVault` contract and produces new transaction hashes (overwriting local `docs/demo-evidence.json`). Stellar Testnet undergoes periodic network resets; historical transaction hashes are not guaranteed to remain queryable on public explorers indefinitely.

---

## Scale Benchmarks

Run the standalone benchmark (requires `pnpm build` first; runs the PostgreSQL persistence portion automatically when Docker Postgres is available):

```bash
pnpm build
pnpm benchmark
```

Optional flags: `pnpm benchmark -- --count 1000000 --db-rows 10000`.

### Benchmark Scope & Previously Measured Results

The benchmark intentionally separates **off-chain CPU address derivation** from **database persistence and query latency**. Off-chain encoding throughput is **not** on-chain Stellar transaction throughput.

| Metric | What Is Measured | Marginal On-Chain Cost | Previously Measured (`docs/demo-evidence.json`) |
| --- | --- | --- | --- |
| **Off-chain CAP-84 encoding** | `1,000,000` `W...` addresses derived via `encodeMuxedContractAddress` + round-trip verification | `0 XLM` (1 contract total) | `1,757 ms` (`569,301 addr/s`) |
| **PostgreSQL 18 bulk provisioning** | `10,000` `beneficiaries` + `virtual_accounts` rows inserted in a single transaction into `omnibus_test` | `0 XLM` | `248 ms` |
| **Indexed ingestion lookup** | Median (`p50`) of 50 lookups by `(vault_id, muxed_id)` on the 10,000-row table | `0 XLM` | `0.043 ms` |

*(Previously measured on local developer hardware in a clean clone; actual numbers vary by CPU and disk I/O.)*

---

## Repository Map

- **Smart contract (Rust / Soroban SDK 30.1.0):**
  - `contracts/omnibus-vault/src/lib.rs` — Entrypoints (`__constructor`, `configure_asset`, `configure_asset_pq`, `set_roles`, `set_roles_pq`, `set_cold_wallet`, `set_cold_wallet_pq`, `set_pq_treasury_key`, `rotate_pq_treasury_key_pq`, `pause`, `unpause`, `unpause_pq`, `payout`, `payout_pq_approved`, `sweep_to_cold`, getters)
  - `contracts/omnibus-vault/src/{storage.rs,policy.rs,events.rs,error.rs}` — Storage keys/TTLs, policy & sweep limit checks, events, `VaultError` (`#1`–`#20`)
  - `contracts/omnibus-vault/src/test.rs` — 18 Rust/Soroban unit and property-invariant tests
  - `contracts/omnibus-vault/artifacts/{omnibus_vault.wasm,SHA256SUMS}` — Precompiled reproducible Protocol 30 WASM and SHA-256 manifest
- **Shared domain library (`packages/shared/src/`):**
  - `muxed.ts`, `money.ts`, `pq.ts`, `types.ts` — CAP-84 codec, integer `BigInt` helpers, FIPS 204 ML-DSA-44 domain-separated signing/verification, error map & config loader
  - `db.ts`, `ledger.service.ts`, `virtual-accounts.service.ts` — Postgres pool + `pg_advisory_lock`, append-only double-entry ledger, lock-free sequence virtual accounts
  - `stellar-rpc.ts`, `event-parser.ts`, `ingestion.service.ts` — Soroban RPC adapter, CAP-67/CAP-84 SAC parser (`transfer`/`mint`/`clawback`/`burn`), paginated idempotent ingestion & `COLD_REPLENISHMENT`
  - `withdrawal.service.ts`, `reconciliation.service.ts` — Idempotent withdrawal state machine & advisory-locked symmetric reconciler
  - `muxed.spec.ts`, `event-parser.spec.ts`, `ledger.integration.spec.ts` — 8 TS unit tests + 6 Postgres 18 integration tests
- **PostgreSQL schema & migrations (`db/`):**
  - `db/migrate.ts` — Migration runner (`up` / `reset`) with automatic database creation (`ensureDatabaseExists`)
  - `db/init/01-create-test-db.sql` — Docker init script creating `omnibus_test` on fresh volumes
  - `db/migrations/001_initial_schema.sql` .. `004_sweep_window_cap.sql` — Schema, `SEQUENCE`, `COLD_REPLENISHMENT`, `max_sweep_per_window`
- **Applications (`apps/`):**
  - `apps/api/src/{main.ts,app.module.ts,omnibus.context.ts,omnibus.controller.ts,api.e2e.spec.ts}` — NestJS REST API (`/v1/*`) and 2 HTTP E2E tests
  - `apps/api/public/{index.html,landing.css,landing.js}` — Protocol Landing Page (`/`) with live CAP-84 `W...` deriver
  - `apps/api/public/{console/index.html,styles.css,app.js}` — Operations Console Web UI (`/console`)
  - `apps/worker/src/main.ts` — Standalone ingestion, pending-withdrawal recovery, and reconciliation worker
  - `apps/cli/src/main.ts` — Operations CLI (`demo`, `benchmark`, `vault status`, `balances`, `beneficiary create`, `ingest`, `withdraw`, `pq-sign`, `reconcile`, `pause`, `unpause`, `unpause-pq`)
- **Scripts & documentation:**
  - `scripts/demo-all.ts`, `scripts/deploy-vault.ts`, `scripts/spike/` — End-to-end demo runner, Protocol 30 deployer, CAP-84 spike & raw fixtures
  - `docs/{PRD.md,SPEC.md,BACKLOG.md,protocol-spike.md,demo-evidence.json,screenshots/}`

---

## Troubleshooting

| Symptom / Failure | Cause Type | Recovery Procedure |
| --- | --- | --- |
| `Cannot connect to the Docker daemon` / `docker compose` fails | External / local environment | Start Docker Desktop or `sudo systemctl start docker`. Verify with `docker info`. Without Docker, `pnpm test` and (once Rust crates are available locally) `pnpm test:contract` still run without a database or Stellar Testnet access. |
| Port `5432` already in use (`Bind for 0.0.0.0:5432 failed`) | External / local environment | Stop the conflicting local PostgreSQL service, or point `DATABASE_URL` and `TEST_DATABASE_URL` in `.env` at an existing PostgreSQL 18 instance (or adjust the host port mapping in `docker-compose.yml`). |
| `pnpm: command not found` or Node version mismatch | External / local environment | Install Node.js `22.12+` and enable pnpm (`corepack enable && corepack prepare pnpm@latest --activate`), then run `pnpm install --frozen-lockfile`. |
| `cargo: command not found` or `stellar: command not found` | Missing optional tooling | Not needed for `pnpm demo:all --fresh`, `pnpm test`, `pnpm test:integration`, `pnpm test:api`, or `pnpm benchmark` (prebuilt WASM is used automatically). Install Rust (`rustup target add wasm32v1-none`) only to run `pnpm test:contract`, and Stellar CLI `30.0.0+` only to run `pnpm build:contract`. |
| `soroban-testnet.stellar.org` timeout / `5xx` / `fetch failed` | External Stellar Testnet RPC outage | Retry after a short wait or set `STELLAR_RPC_URL` to an alternate Protocol 30 Testnet RPC. Do **not** treat an RPC failure as a passing demo; use the [Local Verification Path](#local-verification-path-when-stellar-testnet-is-temporarily-unavailable) below to audit local functionality separately. |
| Friendbot funding error (`429` or `5xx`) | External Stellar Friendbot throttling | `fundTestnetAccount` already retries with backoff. Wait 30–60 seconds and re-run `pnpm demo:all --fresh`. |
| Historical Stellar Expert links return 404 | Stellar Testnet periodic reset | Testnet state resets periodically. Run `pnpm demo:all --fresh` to generate a fresh contract ID and live transactions on the current Testnet ledger. |
| `sha256sum -c SHA256SUMS` reports mismatch | Artifact integrity defect | Inspect `git status` and `git diff contracts/omnibus-vault/artifacts/`. Restore the committed artifact with `git checkout -- contracts/omnibus-vault/artifacts/` or rebuild cleanly with `pnpm build:contract`. |
| Interrupted `pnpm demo:all --fresh` run leaves partial DB state | Interrupted execution | Re-run `pnpm demo:all --fresh` (it executes `pnpm db:reset` and deploys a fresh vault cleanly). Do not reuse a half-initialized `.env` without `--fresh`. |

### Local Verification Path (When Stellar Testnet Is Temporarily Unavailable)

After the required dependencies, `postgres:18-alpine` container image, and (optionally) Rust crates have been acquired, the local verification suites do not depend on Stellar Testnet RPC or Friendbot. If public Testnet RPC or Friendbot is unreachable, evaluators can still verify local contract, ledger, and API logic and inspect historical artifacts without representing them as a fresh live Testnet run:

```bash
pnpm install --frozen-lockfile   # requires npm registry access if not already cached
pnpm build
(cd contracts/omnibus-vault/artifacts && sha256sum -c SHA256SUMS)
pnpm test
pnpm db:up                       # requires postgres:18-alpine image if not already pulled
pnpm test:integration
pnpm test:api
pnpm test:contract               # requires optional Rust toolchain and crates
```

Historical live execution records remain inspectable in `docs/demo-evidence.json` and `docs/protocol-spike.md`.

---

## Known Limitations and Trust Model

- **Custodial omnibus trust model:** OmniMux is custodial omnibus infrastructure. CAP-84 `W...` addresses identify logical beneficiaries off-chain and do **not** confer independent on-chain custody, withdrawal authority, or non-custodial ownership over vault funds.
- **Hybrid classical and post-quantum security boundary:** Once an ML-DSA-44 key is configured on the vault, all security-relaxing governance mutations (`configure_asset_pq`, `set_roles_pq`, `set_cold_wallet_pq`, `rotate_pq_treasury_key_pq`, `unpause_pq`) and Tier-2 payouts (`payout_pq_approved`) enforce on-chain `ml_dsa_44_verify` with `network_id()` domain separation. Defensive emergency containment (`pause()` and strictly policy-tightening `configure_asset`) remains callable by classical `admin`/`guardian` accounts for low-latency response. Stellar transaction fee envelopes still use standard Ed25519 signatures.
- **Fixed (tumbling) velocity windows:** `WindowSpent` and `SweepWindowSpent` use `timestamp / window_seconds` buckets for O(1) Soroban storage and gas cost. Burst traffic straddling a bucket boundary can theoretically reach up to 2× the single-bucket cap; rolling sub-buckets are not implemented.
- **External RPC availability and event retention:** Public Stellar RPC endpoints retain a short rolling window of ledger events. Production deployments require a dedicated RPC node or archival event backfill pipeline.
- **Testnet-only credentials vs. production custody:** For self-contained evaluation, `scripts/deploy-vault.ts` writes ephemeral Testnet keys (including `VAULT_PQ_SECRET_SEED_HEX`) into local `.env`. Production deployments must isolate `admin`, `operator`, `guardian`, and ML-DSA-44 keys across separate KMS/HSM boundaries, using air-gapped signing (`pnpm cli pq-sign <unpause|payout>`) and submitting only `pqSignatureHex` to the API.
- **Cold-storage accounting scope:** `sweep_to_cold` and `COLD_REPLENISHMENT` are tracked on-chain and in `chain_events` without creating synthetic customer `unassigned_deposits`, but a dedicated off-chain `VAULT_COLD_ASSET` ledger account (splitting hot vs. cold treasury balances in the double-entry chart of accounts) is not yet implemented.
- **Future roadmap (not implemented):** Browser wallet signing (Varial/Freighter via Stellar Wallets Kit), CAP-71 delegated authorization evaluation, and a publishable external TypeScript SDK package.
- **Browser baseline (Web UI):** Modern baseline HTML/CSS/JS (native `<dialog>`, `@container` responsive tables, `color-scheme: light dark` with `light-dark()` and `@media` progressive fallbacks; zero frontend build step or external CDN dependencies).
