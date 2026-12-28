# AGENTS.md — OmniMux

Quick runbook for judges, developers, and AI agents evaluating **OmniMux** (Programmable Omnibus Infrastructure on Stellar Protocol 30 / CAP-84).

## One-Command Demo

Run the entire stack end-to-end on Stellar Testnet (starts PostgreSQL 18 via Docker, builds workspaces, deploys the multi-asset `OmnibusVault` with XLM + tUSDC SACs if needed, executes real Testnet CAP-84 deposits/payouts/policy rejections/circuit breaker, and runs the 1,000,000 `W...` address benchmark):

```bash
pnpm install
pnpm demo:all --fresh
```

Then start the REST API + Operations Console Web UI at `http://127.0.0.1:3000/`:

```bash
pnpm api:dev
```

## Prerequisites

- **Node.js** `24+` and **pnpm** `12+`
- **Rust** with target `wasm32v1-none`
- **Stellar CLI** `30.0.0+` (`stellar --version`) — required by `soroban-sdk 30.1.0`
- **Docker** (used to run PostgreSQL 18 via `docker-compose.yml`)

## Environment Variables (No Secrets Committed)

Copy `.env.example` to `.env` (or let `pnpm demo:all` populate Testnet keys automatically):

- `STELLAR_NETWORK=testnet`
- `STELLAR_RPC_URL=https://soroban-testnet.stellar.org`
- `DATABASE_URL=postgres://omnibus:omnibus@127.0.0.1:5432/omnibus`
- `TEST_DATABASE_URL=postgres://omnibus:omnibus@127.0.0.1:5432/omnibus_test`
- `VAULT_CONTRACT_ID`, `SAC_CONTRACT_ID`, `TUSDC_SAC_CONTRACT_ID` (populated by `pnpm deploy:vault`)
- `VAULT_ADMIN_SECRET`, `VAULT_OPERATOR_SECRET`, `VAULT_GUARDIAN_SECRET`, `TUSDC_ISSUER_SECRET` (Testnet-only ephemeral keys generated via Friendbot by `pnpm deploy:vault`; never commit `.env`)

## Verification & Test Commands

```bash
# 1. Soroban smart contract unit tests (Rust, 8 tests)
pnpm test:contract

# 2. Build optimized Protocol 30 WASM
pnpm build:contract

# 3. TypeScript unit tests (CAP-84 W... encoding + real Testnet event fixtures, 7 tests)
pnpm test

# 4. PostgreSQL 18 integration tests (runs on isolated omnibus_test DB, 5 tests)
pnpm test:integration

# 5. NestJS HTTP API + Operations Console E2E tests (isolated omnibus_test DB, 2 tests)
pnpm test:api

# 6. Scale benchmark: 1,000,000 CAP-84 W... addresses on 1 vault contract
pnpm benchmark
```

## Repository Map

- `contracts/omnibus-vault/` — Soroban Rust contract (`soroban-sdk 30.1.0`): `initialize`, `configure_asset`, `set_roles`, `pause`, `unpause`, `payout` (per-tx limit, per-window velocity cap, `Temporary` storage + `valid_until_ledger` replay protection, circuit breaker).
- `packages/shared/` — CAP-84 `W...` codec (`muxed.ts`), CAP-67/CAP-84 SAC event parser (`event-parser.ts`), double-entry PostgreSQL ledger (`ledger.service.ts`), virtual accounts, ingestion, withdrawal state machine, reconciliation + automatic guardian pause.
- `apps/api/` — NestJS REST API (`/v1/*`) + Operations Console Web UI (`apps/api/public/`, served at `/`).
- `apps/worker/` — Standalone ingestion, pending-withdrawal recovery, and reconciliation worker.
- `apps/cli/` — Operations CLI (`demo`, `benchmark`, `vault status`, `balances`, `beneficiary create`, `withdraw`, `reconcile`, `pause`, `unpause`).
- `scripts/spike/` — Original Protocol 30 CAP-84 spike and captured real Testnet event fixtures.
- `docs/` — `PRD.md`, `SPEC.md`, `BACKLOG.md`, `protocol-spike.md`, `demo-evidence.json`.

## Browser Support Policy (Operations Console)

Modern baseline HTML/CSS/JS (native `<dialog>`, `@container` responsive tables, `color-scheme: light dark` with `light-dark()` and `@media` / light-dismiss progressive fallbacks; zero frontend build step or external CDN dependencies).

