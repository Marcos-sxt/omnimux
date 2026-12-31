# AGENTS.md — OmniMux

Quick runbook for judges, developers, and AI agents evaluating **OmniMux** (Programmable Omnibus Infrastructure on Stellar Protocol 30: CAP-84 + ML-DSA-44 Post-Quantum Governance).

## One-Command Demo

Run the entire stack end-to-end on Stellar Testnet (starts PostgreSQL 18 via Docker, builds TS workspaces, deploys the Protocol 30 multi-asset + ML-DSA-44 `OmnibusVault` using the prebuilt reproducible `.wasm` artifact if Rust/Stellar CLI is not installed, runs real Testnet CAP-84 deposits, Tier-1/Tier-2 ML-DSA-44 payouts, cold sweep, DoS-safe shortfall circuit breaker, post-quantum recovery, and the 1M-address + PostgreSQL benchmarks):

```bash
pnpm install
pnpm demo:all --fresh --serve
```

The Protocol Landing Page is live at `http://127.0.0.1:3000/`, the Operations Console Web UI at `http://127.0.0.1:3000/console`, and the OpenAPI 3.1 spec at `http://127.0.0.1:3000/v1/openapi.json`.

## Prerequisites

- **Node.js** `22.12+` (tested on `24.16`) and **pnpm** `12+`
- **Docker** (runs PostgreSQL 18 via `docker-compose.yml`)
- **Optional (only to rebuild the Soroban WASM from Rust source):** Rust (`wasm32v1-none`) + Stellar CLI `30.0.0+`. A reproducible prebuilt binary is committed at `contracts/omnibus-vault/artifacts/omnibus_vault.wasm` (with `SHA256SUMS`).

## Environment Variables (No Secrets Committed)

Copy `.env.example` to `.env` or let `pnpm demo:all --fresh` populate ephemeral Testnet keys automatically:

- `STELLAR_NETWORK=testnet`, `STELLAR_RPC_URL=https://soroban-testnet.stellar.org`
- `DATABASE_URL=postgres://omnibus:omnibus@127.0.0.1:5432/omnibus`
- `TEST_DATABASE_URL=postgres://omnibus:omnibus@127.0.0.1:5432/omnibus_test`
- `VAULT_CONTRACT_ID`, `SAC_CONTRACT_ID`, `TUSDC_SAC_CONTRACT_ID`, `VAULT_COLD_WALLET_ADDRESS`
- `VAULT_ADMIN_SECRET`, `VAULT_OPERATOR_SECRET`, `VAULT_GUARDIAN_SECRET`, `VAULT_COLD_WALLET_SECRET`, `VAULT_PQ_SECRET_SEED_HEX`, `TUSDC_ISSUER_SECRET` (Testnet-only ephemeral keys; never commit `.env`)
- Optional HTTP role guards: `API_OPERATOR_KEY`, `API_GUARDIAN_KEY`, `API_ADMIN_KEY` (`X-API-Key` header)

## Verification & Test Commands (34/34 Tests)

```bash
# 1. Soroban smart contract tests (Rust, 18 tests incl. PQ governance anti-bypass, capped cold sweep & 60-step property invariants)
pnpm test:contract

# 2. Rebuild optimized Protocol 30 WASM (optional; prebuilt artifact included)
pnpm build:contract

# 3. TypeScript unit tests (CAP-84 codec, real Testnet fixtures, clawback/burn, ML-DSA-44, 8 tests)
pnpm test

# 4. PostgreSQL 18 integration tests (isolated omnibus_test DB, 6 tests incl. simultaneous deposit/withdrawal & advisory-lock races)
pnpm test:integration

# 5. NestJS HTTP API + Operations Console E2E tests (isolated omnibus_test DB, 2 tests)
pnpm test:api

# 6. Dual scale benchmark: 1,000,000 CAP-84 W... addresses + 10,000 persisted Postgres rows
pnpm benchmark
```

## Repository Map

- `contracts/omnibus-vault/` — Soroban Rust contract (`soroban-sdk 30.1.0`, zero `unsafe`): atomic `__constructor`, PQ-enforced governance (`configure_asset_pq`, `set_roles_pq`, `set_cold_wallet_pq`, `rotate_pq_treasury_key_pq`, `unpause_pq`), tightening-only classical `configure_asset`, `pause`, `payout`, `payout_pq_approved` (Tier-2 ML-DSA-44), and rate-limited `sweep_to_cold`. Prebuilt WASM in `artifacts/`.
- `packages/shared/` — CAP-84 `W...` codec (`muxed.ts`), FIPS 204 ML-DSA-44 signer (`pq.ts`), CAP-67/CAP-84 SAC parser incl. `clawback`/`burn` (`event-parser.ts`), double-entry PostgreSQL ledger (`ledger.service.ts`), lock-free sequence virtual accounts, safe-pagination ingestion, withdrawal state machine, DoS-safe reconciliation.
- `apps/api/` — NestJS REST API (`/v1/*`, `/v1/openapi.json`, `/v1/demo/deposit`) + minimalist Protocol Landing Page with live CAP-84 `W...` deriver (`/`) and Operations Console Web UI (`/console`) in `apps/api/public/`.
- `apps/worker/` — Standalone ingestion, pending-withdrawal recovery, and DoS-safe reconciliation worker.
- `apps/cli/` — Operations CLI (`demo`, `benchmark`, `vault status`, `balances`, `beneficiary create`, `withdraw [--pq] [--pq-sig]`, `pq-sign <unpause|payout>`, `reconcile`, `pause`, `unpause`, `unpause-pq`).
- `docs/` — `PRD.md`, `SPEC.md`, `BACKLOG.md`, `protocol-spike.md`, `demo-evidence.json`, `screenshots/`.

## Browser Support Policy (Operations Console)

Modern baseline HTML/CSS/JS (native `<dialog>`, `@container` responsive tables, `color-scheme: light dark` with `light-dark()` and `@media` / light-dismiss progressive fallbacks; zero frontend build step or external CDN dependencies).
