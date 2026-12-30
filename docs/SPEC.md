# SPEC — OmniMux: Programmable Omnibus Infrastructure (Especificação Técnica)

> **Status:** Implementado & verificado na Stellar Testnet (Protocol 30.0.1 / `soroban-sdk 30.1.0`)  
> **Documento de produto:** [PRD.md](./PRD.md) · **Evidências:** [demo-evidence.json](./demo-evidence.json)  
> **Stack:** Rust (`soroban-sdk 30.1.0`, zero `unsafe`), TypeScript (Node 24, pnpm, NestJS, `@noble/post-quantum`), PostgreSQL 18, `@stellar/stellar-sdk` (CAP-84)  
> **Atualização:** 28 de dezembro de 2026  
> **Evoluções implementadas sobre o rascunho inicial:** deploy atômico via `pub fn __constructor(...)` (substituindo `initialize`), governança híbrida com verificação nativa FIPS 204 ML-DSA-44 (`payout_pq_approved` e `unpause_pq` com separação de domínio `env.ledger().network_id()` e suporte a assinatura offline `pqSignatureHex`), `sweep_to_cold` para carteira fria allowlisted, sequência lock-free no PostgreSQL (`002_hardening_sequence_and_regulated_events.sql`), classificação `COLD_REPLENISHMENT` (`003_cold_replenishment_classification.sql`), detecção de eventos regulados `clawback`/`burn`, reconciliação simétrica resistente a DoS e Console Web Operacional em `apps/api/public/`.

---

## 1. Visão Geral da Arquitetura

O sistema segue uma arquitetura de **monólito modular com worker separado**, compartilhando um banco PostgreSQL e um pacote de domínio/protocolo (`packages/shared`).

```mermaid
flowchart TB
    subgraph OnChain["Stellar Testnet (Protocol 30)"]
        SAC["Stellar Asset Contract (SAC)"]
        VAULT["Omnibus Vault Contract (C...)"]
        RPC["Stellar RPC"]
        SAC -->|"transfer(from, W..., amount)"| VAULT
        VAULT -->|"payout -> SAC.transfer"| SAC
        SAC -.->|"CAP-67/84 events"| RPC
        VAULT -.->|"Vault events"| RPC
    end

    subgraph OffChain["Programmable Omnibus Platform"]
        API["API HTTP (NestJS)"]
        CLI["Operations CLI"]
        WORKER["Ingestion & Reconciliation Worker"]
        DB[("PostgreSQL 18\nLedger + Estado + Checkpoints")]
    end

    CLI --> API
    API --> DB
    API -->|"simulate + submit payout"| RPC
    WORKER -->|"getEvents + balance"| RPC
    WORKER -->|"idempotent credit / reconcile"| DB
    WORKER -->|"guardian pause() on divergence"| RPC
```

### Princípios técnicos inegociáveis

1. **Inteiros em todo o caminho de dinheiro e IDs:**
   - Soroban: `i128` para valores, `u64` para `muxed_id`.
   - PostgreSQL: `NUMERIC(38,0)` para valores (`i128` seguro), `NUMERIC(20,0)` para `muxed_id` (`uint64` completo `0..18446744073709551615`).
   - TypeScript: `bigint` internamente; **strings decimais** na fronteira JSON/HTTP.
2. **Idempotência ponta a ponta:**
   - Ingestão chaveada pelo identificador único do evento na RPC (`rpc_event_id`) + `(network, ledger, tx_hash, event_index)`.
   - Saques chaveados por `Idempotency-Key` (API) e `request_id: BytesN<32>` (Soroban).
3. **Nenhuma suposição cega de falha ou atribuição:**
   - Depósito sem `to_muxed_id` ou com ID não registrado vai para quarentena (`unassigned_deposits`).
   - Saque com erro ambíguo entra em `UNCERTAIN_RECONCILING` e só liquida ou estorna após consulta on-chain.

---

## 2. Estrutura do Repositório

```text
muxed-accounts-stellar/
├── docs/
│   ├── PRD.md
│   ├── SPEC.md
│   └── protocol-spike.md          # Evidências reais da Fase 0 (gerado no spike)
├── contracts/
│   └── omnibus-vault/
│       ├── Cargo.toml
│       └── src/
│           ├── lib.rs             # Interface pública do contrato
│           ├── storage.rs         # DataKeys, structs e gestão de TTL
│           ├── policy.rs          # Validação de limites e velocity cap
│           ├── events.rs          # Eventos estruturados do vault
│           ├── error.rs           # Enum VaultError
│           └── test.rs            # Testes unitários Soroban
├── packages/
│   └── shared/
│       └── src/
│           ├── muxed.ts           # Encode/decode W... (CAP-84) + validação
│           ├── money.ts           # Helpers bigint / validação uint64 / i128
│           └── types.ts           # DTOs e constantes compartilhadas
├── apps/
│   ├── api/                       # NestJS HTTP API + serviço de saques/ledger
│   ├── worker/                    # Loop de ingestão de eventos + reconciliador
│   └── cli/                       # CLI operacional para setup, inspeção e demo
├── prisma/ (ou db/migrations/)    # Migrações SQL explícitas do PostgreSQL
├── scripts/
│   └── spike/                     # Scripts reproduzíveis do Protocol Spike
├── docker-compose.yml             # PostgreSQL 18 local
└── package.json                   # Workspaces pnpm
```

---

## 3. Especificação do Contrato Soroban (`omnibus-vault`)

### 3.1 Papéis e Governança

| Papel | Endereço | Permissões |
| --- | --- | --- |
| `admin` | `Address` (`G...` ou `C...`) | Inicializar vault, habilitar/configurar ativos e políticas, rotacionar `operator` e `guardian`, executar `pause` e `unpause`. |
| `operator` | `Address` (`G...` ou `C...`) | Executar `payout` respeitando todas as políticas ativas e estado não pausado. |
| `guardian` | `Address` (`G...` ou `C...`) | Executar `pause` imediatamente (circuit breaker). **Não** pode executar `unpause` nem alterar políticas ou sacar fundos. |

> **Regra CAP-84:** Nenhum papel (`admin`, `operator`, `guardian`) e nenhum destino de autorização pode ser um endereço `W...`. O próprio contrato `C...` é o titular dos saldos nos SACs; endereços `W...` apontam para este `C...` apenas na entrada de transferências.

### 3.2 Tipos de Storage e Estratégia de TTL

```rust
#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    // Instance storage (configuração global do vault, TTL renovado em toda mutação)
    Config,
    // Persistent storage (configuração por ativo SAC)
    AssetPolicy(Address),
    // Temporary storage (acumulador de velocity cap por ativo e bucket de janela)
    WindowSpent(Address, u64),
    // Temporary storage (proteção anti-replay com validade limitada)
    UsedRequest(BytesN<32>),
}

#[contracttype]
#[derive(Clone)]
pub struct VaultConfig {
    pub admin: Address,
    pub operator: Address,
    pub guardian: Address,
    pub paused: bool,
    pub max_request_ttl_ledgers: u32, // <= MAX_REQUEST_TTL_CAP (17_280 ledgers)
    pub cold_wallet: Option<Address>,
    pub has_pq_treasury_key: bool,
}

#[contracttype]
#[derive(Clone)]
pub struct AssetPolicy {
    pub enabled: bool,
    pub max_payout_per_tx: i128,       // Tier-1 hot cap
    pub max_tier2_payout_per_tx: i128, // Tier-2 ML-DSA-44 dual-control cap
    pub max_payout_per_window: i128,   // Fixed tumbling window velocity cap
    pub max_sweep_per_window: i128,    // Fixed tumbling window cold-sweep cap (0 = sweep disabled)
    pub window_seconds: u64,           // ex.: 3600 (1h) ou 86400 (24h)
}
```

#### Proteção anti-replay sem crescimento infinito de estado

Para evitar o problema de arquivamento em `Persistent` storage e crescimento ilimitado de aluguel:
1. Toda chamada `payout` / `payout_pq_approved` / `sweep_to_cold` exige `request_id: BytesN<32>` e `valid_until_ledger: u32`.
2. O contrato valida:
   - `current_ledger <= valid_until_ledger` (senão retorna `RequestExpired`);
   - `valid_until_ledger <= current_ledger + config.max_request_ttl_ledgers` (senão retorna `RequestTtlTooLong`).
3. O contrato checa `env.storage().temporary().has(&DataKey::UsedRequest(request_id))`. Se existir, retorna `DuplicateRequest`.
4. Ao registrar o uso, grava `UsedRequest(request_id) = true` em **Temporary storage** e estende seu TTL para:
   ```rust
   let min_ttl = (valid_until_ledger - current_ledger).saturating_add(100);
   env.storage().temporary().extend_ttl(&key, min_ttl, min_ttl);
   ```
5. Resultado: enquanto a requisição ainda for válida (`current_ledger <= valid_until_ledger`), a chave permanece viva em `Temporary` storage; depois que expirar, mesmo que a entrada suma, a checagem de `valid_until_ledger` impede replay permanentemente.

#### Velocity Cap por Janela de Tempo

- Bucket fixo (*tumbling window*) calculado por `bucket = env.ledger().timestamp() / policy.window_seconds`.
- Chave `DataKey::WindowSpent(asset, bucket)` em **Temporary storage** com TTL conservador para ledgers rápidos do Protocol 28/30 (`ceil(window_seconds / 2) + 240` ledgers).
- Antes de transferir: `new_spent = current_spent.checked_add(amount)` e valida `new_spent <= policy.max_payout_per_window`.

### 3.3 Interface Pública do Contrato (Protocol 30)

```rust
pub trait OmnibusVaultTrait {
    /// Construtor atômico Protocol 30 (elimina front-running de inicialização).
    fn __constructor(
        env: Env,
        admin: Address,
        operator: Address,
        guardian: Address,
        max_request_ttl_ledgers: u32,
        cold_wallet: Option<Address>,
        pq_treasury_pubkey: Option<BytesN<1312>>,
    ) -> Result<(), VaultError>;

    /// Habilita ou atualiza política de um ativo SAC (Tier-1, Tier-2 ML-DSA-44 e janela). Requer auth de admin.
    fn configure_asset(
        env: Env,
        asset: Address,
        enabled: bool,
        max_payout_per_tx: i128,
        max_tier2_payout_per_tx: i128,
        max_payout_per_window: i128,
        window_seconds: u64,
    ) -> Result<(), VaultError>;

    /// Atualiza operator ou guardian. Requer auth de admin.
    fn set_roles(env: Env, operator: Address, guardian: Address) -> Result<(), VaultError>;

    /// Atualiza carteira fria allowlisted. Requer auth de admin.
    fn set_cold_wallet(env: Env, cold_wallet: Option<Address>) -> Result<(), VaultError>;

    /// Registra/rotaciona chave pública FIPS 204 ML-DSA-44 (1.312 bytes). Requer auth de admin.
    fn set_pq_treasury_key(env: Env, pq_pubkey: BytesN<1312>) -> Result<(), VaultError>;

    /// Ativa circuit breaker. Aceita auth de admin OU guardian.
    fn pause(env: Env, caller: Address, reason_code: Symbol) -> Result<(), VaultError>;

    /// Remove circuit breaker. Requer auth exclusiva de admin.
    fn unpause(env: Env) -> Result<(), VaultError>;

    /// Recuperação pós-quântica com assinatura ML-DSA-44 vinculada a network_id() + nonce + valid_until_ledger.
    fn unpause_pq(
        env: Env,
        nonce: BytesN<32>,
        valid_until_ledger: u32,
        pq_signature: BytesN<2420>,
    ) -> Result<(), VaultError>;

    /// Executa saque Tier-1 do vault para `to`. Requer auth de operator.
    fn payout(
        env: Env,
        request_id: BytesN<32>,
        asset: Address,
        to: Address,
        amount: i128,
        valid_until_ledger: u32,
    ) -> Result<(), VaultError>;

    /// Executa saque Tier-2 acima do teto hot com dupla aprovação: auth de operator + ML-DSA-44 (com network_id()).
    fn payout_pq_approved(
        env: Env,
        request_id: BytesN<32>,
        asset: Address,
        to: Address,
        amount: i128,
        valid_until_ledger: u32,
        pq_signature: BytesN<2420>,
    ) -> Result<(), VaultError>;

    /// Transfere liquidez excedente exclusivamente para a cold_wallet allowlisted. Requer auth de operator.
    fn sweep_to_cold(
        env: Env,
        request_id: BytesN<32>,
        asset: Address,
        amount: i128,
        valid_until_ledger: u32,
    ) -> Result<(), VaultError>;

    // --- Leitura ---
    fn get_config(env: Env) -> Result<VaultConfig, VaultError>;
    fn get_asset_policy(env: Env, asset: Address) -> Result<AssetPolicy, VaultError>;
    fn get_window_spent(env: Env, asset: Address, timestamp: u64) -> i128;
    fn is_request_used(env: Env, request_id: BytesN<32>) -> bool;
}
```

### 3.4 Ordem de Validação em `payout`

1. Carregar `VaultConfig`; falhar com `NotInitialized` se ausente.
2. Verificar `!config.paused`; falhar com `VaultPaused` se pausado.
3. Exigir `config.operator.require_auth()`.
4. Validar `amount > 0` (`InvalidAmount`).
5. Validar `valid_until_ledger` contra `env.ledger().sequence()` (`RequestExpired` / `RequestTtlTooLong`).
6. Verificar ausência de `UsedRequest(request_id)` (`DuplicateRequest`).
7. Carregar `AssetPolicy(asset)` e validar `policy.enabled` (`AssetNotEnabled`).
8. Validar `amount <= policy.max_payout_per_tx` (`ExceedsPerTxLimit`).
9. Validar `window_spent + amount <= policy.max_payout_per_window` (`ExceedsWindowLimit`).
10. **Persistir estado antes da chamada externa** (CEI): marcar `UsedRequest(request_id)` e incrementar `WindowSpent(asset, bucket)` com `extend_ttl`.
11. Executar `token::Client::new(&env, &asset).transfer(&env.current_contract_address(), &to, &amount)`.
12. Emitir evento `payout_executed`.

### 3.5 Códigos de Erro (`VaultError`)

```rust
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum VaultError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    Unauthorized = 3,
    VaultPaused = 4,
    AssetNotEnabled = 5,
    InvalidAmount = 6,
    InvalidPolicy = 7,
    ExceedsPerTxLimit = 8,
    ExceedsWindowLimit = 9,
    RequestExpired = 10,
    RequestTtlTooLong = 11,
    DuplicateRequest = 12,
    ArithmeticOverflow = 13,
}
```

### 3.6 Eventos Emitidos pelo Contrato

- `("payout_executed", asset: Address, to: Address)` → `{ request_id: BytesN<32>, amount: i128, ledger: u32 }`
- `("vault_paused", caller: Address)` → `{ reason_code: Symbol, ledger: u32 }`
- `("vault_unpaused", admin: Address)` → `{ ledger: u32 }`
- `("policy_updated", asset: Address)` → `AssetPolicy`

---

## 4. Virtual Account Manager & Codificação CAP-84 (`packages/shared/src/muxed.ts`)

### 4.1 Formato Binário `W...` (CAP-84 / SEP-23)

- Total: 40 bytes de payload antes de CRC16 + Base32 (`StrKey`).
  - Bytes `0..31`: hash raw de 32 bytes do contrato `C...` (`StrKey.decodeContract(contractId)`).
  - Bytes `32..39`: `muxed_id` como inteiro `uint64` **big-endian** (8 bytes).
- Codificação via `@stellar/stellar-sdk` (v17.3+ / versão validada no Protocol Spike):
  - `StrKey.encodeMuxedContract(payload40Bytes)` → string `W...` (69 chars).
  - `StrKey.decodeMuxedContract(wAddress)` → `Buffer` de 40 bytes.
  - `StrKey.isValidMuxedContract(wAddress)` → `boolean`.

```ts
export function encodeMuxedContractAddress(contractId: string, muxedId: bigint): string {
  if (muxedId < 0n || muxedId > 18446744073709551615n) {
    throw new RangeError('muxedId out of uint64 range');
  }
  const contractBytes = StrKey.decodeContract(contractId); // 32 bytes
  const idBytes = Buffer.alloc(8);
  idBytes.writeBigUInt64BE(muxedId, 0);
  return StrKey.encodeMuxedContract(Buffer.concat([contractBytes, idBytes]));
}

export function decodeMuxedContractAddress(wAddress: string): {
  contractId: string;
  muxedId: bigint;
} {
  const raw = StrKey.decodeMuxedContract(wAddress);
  if (raw.length !== 40) {
    throw new Error('Invalid muxed contract payload length');
  }
  const contractId = StrKey.encodeContract(raw.subarray(0, 32));
  const muxedId = raw.readBigUInt64BE(32);
  return { contractId, muxedId };
}
```

> **Nota para o Spike:** Verificar se a versão instalada de `@stellar/stellar-sdk` já expõe `Address.muxedContract(...)` ou `StrKey.encodeMuxedContract(...)` diretamente e ajustar o wrapper em `packages/shared/src/muxed.ts` sem vazar detalhes do SDK para o resto da aplicação.

### 4.2 Alocação de `muxed_id`

- Cada `vault` mantém uma coluna `next_muxed_id NUMERIC(20,0) NOT NULL DEFAULT 1001`.
- Provisionamento executa em transação PostgreSQL:
  1. `SELECT next_muxed_id FROM vaults WHERE id = $1 FOR UPDATE`;
  2. Incrementa `next_muxed_id = next_muxed_id + 1`;
  3. Insere em `virtual_accounts (vault_id, beneficiary_id, muxed_id, w_address, status='ACTIVE')` com constraint `UNIQUE (vault_id, muxed_id)`.
- Desativação muda apenas `status = 'DISABLED'`; o `muxed_id` **nunca** é deletado ou reutilizado.

---

## 5. Modelagem PostgreSQL & Ledger de Dupla Entrada

### 5.1 Esquema Relacional (DDL Conceitual)

```sql
-- 1. Infraestrutura do Vault e Ativos
CREATE TABLE vaults (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  network TEXT NOT NULL,                 -- 'testnet'
  name TEXT NOT NULL,
  contract_id TEXT NOT NULL UNIQUE,      -- C...
  admin_address TEXT NOT NULL,
  operator_address TEXT NOT NULL,
  guardian_address TEXT NOT NULL,
  next_muxed_id NUMERIC(20,0) NOT NULL DEFAULT 1001,
  is_paused BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vault_id UUID NOT NULL REFERENCES vaults(id),
  code TEXT NOT NULL,                    -- 'USDC', 'XLM'
  sac_contract_id TEXT NOT NULL,         -- C... do SAC
  decimals INT NOT NULL DEFAULT 7,
  max_payout_per_tx NUMERIC(38,0) NOT NULL,
  max_payout_per_window NUMERIC(38,0) NOT NULL,
  window_seconds BIGINT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (vault_id, sac_contract_id)
);

-- 2. Beneficiários e Contas Virtuais
CREATE TABLE beneficiaries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vault_id UUID NOT NULL REFERENCES vaults(id),
  external_ref TEXT NOT NULL,            -- ex.: 'alice', UUID do cliente
  display_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE', -- ACTIVE | SUSPENDED
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (vault_id, external_ref)
);

CREATE TABLE virtual_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vault_id UUID NOT NULL REFERENCES vaults(id),
  beneficiary_id UUID NOT NULL REFERENCES beneficiaries(id),
  muxed_id NUMERIC(20,0) NOT NULL,       -- uint64
  w_address TEXT NOT NULL UNIQUE,        -- W...
  status TEXT NOT NULL DEFAULT 'ACTIVE', -- ACTIVE | DISABLED
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (vault_id, muxed_id)
);

-- 3. Ledger de Dupla Entrada (Append-Only)
-- account_type:
--   'VAULT_ASSET'          (Ativo — saldo normal = DEBIT - CREDIT)
--   'BENEFICIARY_AVAILABLE'(Passivo — saldo normal = CREDIT - DEBIT)
--   'BENEFICIARY_RESERVED' (Passivo — saldo normal = CREDIT - DEBIT)
--   'UNASSIGNED_LIABILITY' (Passivo — saldo normal = CREDIT - DEBIT)
CREATE TABLE ledger_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vault_id UUID NOT NULL REFERENCES vaults(id),
  asset_id UUID NOT NULL REFERENCES assets(id),
  account_type TEXT NOT NULL,
  beneficiary_id UUID REFERENCES beneficiaries(id), -- NULL para VAULT_ASSET e UNASSIGNED_LIABILITY
  balance NUMERIC(38,0) NOT NULL DEFAULT 0,         -- Cache materializado atualizado atomicamente com journal_lines
  CHECK (balance >= 0)
);

CREATE UNIQUE INDEX uq_ledger_account_scoped
  ON ledger_accounts (vault_id, asset_id, account_type, COALESCE(beneficiary_id, '00000000-0000-0000-0000-000000000000'::uuid));

CREATE TABLE journal_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vault_id UUID NOT NULL REFERENCES vaults(id),
  asset_id UUID NOT NULL REFERENCES assets(id),
  entry_type TEXT NOT NULL,              -- DEPOSIT | UNASSIGNED_DEPOSIT | UNASSIGNED_ASSIGNED | WITHDRAWAL_RESERVE | WITHDRAWAL_CONFIRM | WITHDRAWAL_RELEASE | ADJUSTMENT
  idempotency_key TEXT NOT NULL UNIQUE,  -- ex.: 'deposit:<rpc_event_id>' ou 'wd_reserve:<withdrawal_id>'
  reference_type TEXT NOT NULL,          -- 'CHAIN_EVENT' | 'WITHDRAWAL' | 'UNASSIGNED_DEPOSIT'
  reference_id TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE journal_lines (
  id BIGSERIAL PRIMARY KEY,
  entry_id UUID NOT NULL REFERENCES journal_entries(id),
  account_id UUID NOT NULL REFERENCES ledger_accounts(id),
  direction TEXT NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
  amount NUMERIC(38,0) NOT NULL CHECK (amount > 0)
);

-- 4. Ingestão de Eventos On-Chain e Depósitos Não Atribuídos
CREATE TABLE chain_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  network TEXT NOT NULL,
  vault_id UUID NOT NULL REFERENCES vaults(id),
  asset_id UUID NOT NULL REFERENCES assets(id),
  rpc_event_id TEXT NOT NULL UNIQUE,     -- ID único retornado pelo getEvents
  ledger_sequence BIGINT NOT NULL,
  tx_hash TEXT NOT NULL,
  event_type TEXT NOT NULL,              -- 'transfer' | 'mint' | 'payout_executed'
  from_address TEXT,
  to_address TEXT NOT NULL,
  to_muxed_id NUMERIC(20,0),             -- NULL se não multiplexado
  amount NUMERIC(38,0) NOT NULL,
  classification TEXT NOT NULL,          -- 'CREDITED' | 'UNASSIGNED' | 'OUTFLOW' | 'IGNORED'
  raw_event JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE unassigned_deposits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vault_id UUID NOT NULL REFERENCES vaults(id),
  asset_id UUID NOT NULL REFERENCES assets(id),
  chain_event_id UUID NOT NULL UNIQUE REFERENCES chain_events(id),
  received_muxed_id NUMERIC(20,0),       -- NULL (enviado direto para C...) ou ID desconhecido/inativo
  reason TEXT NOT NULL,                  -- 'MISSING_MUXED_ID' | 'UNKNOWN_MUXED_ID' | 'DISABLED_VIRTUAL_ACCOUNT'
  amount NUMERIC(38,0) NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN',   -- OPEN | ASSIGNED | REFUNDED
  resolved_beneficiary_id UUID REFERENCES beneficiaries(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);

CREATE TABLE ingestion_checkpoints (
  vault_id UUID PRIMARY KEY REFERENCES vaults(id),
  last_processed_ledger BIGINT NOT NULL,
  last_cursor TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 5. Saques (Withdrawals)
CREATE TABLE withdrawal_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vault_id UUID NOT NULL REFERENCES vaults(id),
  asset_id UUID NOT NULL REFERENCES assets(id),
  beneficiary_id UUID NOT NULL REFERENCES beneficiaries(id),
  idempotency_key TEXT NOT NULL UNIQUE,
  request_id_hex TEXT NOT NULL UNIQUE,   -- 64 hex chars (32 bytes = sha256(vault_id || ':' || idempotency_key))
  destination_address TEXT NOT NULL,     -- G... ou C...
  amount NUMERIC(38,0) NOT NULL CHECK (amount > 0),
  valid_until_ledger BIGINT,
  status TEXT NOT NULL,                  -- RESERVED | SUBMITTED | CONFIRMED | FAILED_RELEASED | UNCERTAIN_RECONCILING
  tx_hash TEXT,
  failure_code TEXT,
  failure_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 6. Reconciliação e Alertas
CREATE TABLE reconciliation_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vault_id UUID NOT NULL REFERENCES vaults(id),
  asset_id UUID NOT NULL REFERENCES assets(id),
  checked_at_ledger BIGINT NOT NULL,
  on_chain_balance NUMERIC(38,0) NOT NULL,
  ledger_asset_balance NUMERIC(38,0) NOT NULL,
  ledger_liabilities_total NUMERIC(38,0) NOT NULL,
  divergence NUMERIC(38,0) NOT NULL,     -- on_chain_balance - ledger_asset_balance
  accounting_balanced BOOLEAN NOT NULL,  -- ledger_asset_balance == ledger_liabilities_total
  status TEXT NOT NULL,                  -- OK | DIVERGENCE_DETECTED
  action_taken TEXT,                     -- 'NONE' | 'ALERT_OPENED' | 'VAULT_PAUSED'
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE reconciliation_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reconciliation_run_id UUID NOT NULL REFERENCES reconciliation_runs(id),
  vault_id UUID NOT NULL REFERENCES vaults(id),
  asset_id UUID NOT NULL REFERENCES assets(id),
  severity TEXT NOT NULL,                -- 'CRITICAL' | 'WARNING'
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN',   -- OPEN | ACKNOWLEDGED | RESOLVED
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);
```

### 5.2 Tabela de Lançamentos Contábeis

| Evento | Conta Debitada | Conta Creditada | Efeito no `balance` materializado |
| --- | --- | --- | --- |
| **Depósito identificado** | `VAULT_ASSET` (+X) | `BENEFICIARY_AVAILABLE` (+X) | Ativo sobe X; passivo disponível de Alice sobe X |
| **Depósito não atribuído** | `VAULT_ASSET` (+X) | `UNASSIGNED_LIABILITY` (+X) | Ativo sobe X; passivo não atribuído sobe X |
| **Atribuição manual de não atribuído** | `UNASSIGNED_LIABILITY` (-X) | `BENEFICIARY_AVAILABLE` (+X) | Reclassificação auditável entre passivos |
| **Reserva de saque** | `BENEFICIARY_AVAILABLE` (-X) | `BENEFICIARY_RESERVED` (+X) | Move X de disponível para reservado |
| **Confirmação de saque** | `BENEFICIARY_RESERVED` (-X) | `VAULT_ASSET` (-X) | Baixa passivo reservado e ativo do vault |
| **Liberação de reserva (falha definitiva)** | `BENEFICIARY_RESERVED` (-X) | `BENEFICIARY_AVAILABLE` (+X) | Restaura saldo disponível de Alice |

### 5.3 Controle de Concorrência no Ledger

- Toda escrita em `journal_entries` + `journal_lines` atualiza `ledger_accounts.balance` na mesma transação SQL.
- Para evitar *deadlocks*, sempre travar (`SELECT ... FROM ledger_accounts WHERE id IN (...) ORDER BY id ASC FOR UPDATE`) em ordem determinística de `id`.
- A constraint `CHECK (balance >= 0)` no PostgreSQL serve como última linha de defesa contra saldo negativo sob concorrência.

---

## 6. Worker de Ingestão de Eventos (Stellar RPC)

### 6.1 Consulta de Eventos (`getEvents`)

O worker consulta periodicamente o endpoint `getEvents` do Stellar RPC filtrando:
- `type: "contract"`
- `contractIds`: lista dos `sac_contract_id` habilitados no vault (e o próprio `vault.contract_id` para eventos do vault).
- `startLedger`: `checkpoint.last_processed_ledger + 1` (ou `cursor` quando disponível dentro da mesma janela).

### 6.2 Regras de Parsing CAP-67 / CAP-84

Para cada evento de um SAC habilitado:
1. Verificar `topics[0] == Symbol("transfer")` (ou `Symbol("mint")`, se aplicável).
2. Extrair endereços:
   - Se `transfer`: `from = topics[1]`, `to = topics[2]`.
   - Se `mint`: `from = null`, `to = topics[1]`.
3. Filtrar relevância:
   - Se `to == vault.contract_id` → **fluxo de entrada (depósito)**;
   - Se `from == vault.contract_id` → **fluxo de saída** (usado para auditoria/reconciliação de saques; não gera crédito);
   - Caso contrário → ignorar.
4. Decodificar `value` (data) conforme CAP-67/CAP-84:
   - Se `ScVal` for `i128` direto → `amount = BigInt(val)`, `toMuxedId = null`.
   - Se `ScVal` for `Map`:
     - Ler chave `"amount"` → `i128` (`bigint`);
     - Ler chave `"to_muxed_id"` (se presente) → validar tipo `u64` (`bigint`). Se tipo não for `u64` (ex.: memo string/bytes de transação clássica), tratar como `UNASSIGNED` com razão específica (`NON_UINT64_MUXED_ID`).
5. Classificação e persistência em uma única transação SQL:
   - Tentar inserir em `chain_events` com `ON CONFLICT (rpc_event_id) DO NOTHING`. Se não inseriu, o evento já foi processado → pular (idempotente).
   - Se `toMuxedId == null`: registrar em `unassigned_deposits` (`MISSING_MUXED_ID`) + lançamento `UNASSIGNED_DEPOSIT`.
   - Se `toMuxedId != null`: buscar `virtual_accounts` por `(vault_id, muxed_id)`.
     - Se não existe → `unassigned_deposits` (`UNKNOWN_MUXED_ID`) + lançamento `UNASSIGNED_DEPOSIT`.
     - Se existe com `status = 'DISABLED'` → `unassigned_deposits` (`DISABLED_VIRTUAL_ACCOUNT`) + lançamento `UNASSIGNED_DEPOSIT`.
     - Se existe com `status = 'ACTIVE'` → lançamento `DEPOSIT` creditando `BENEFICIARY_AVAILABLE` do beneficiário.
6. Avançar `ingestion_checkpoints.last_processed_ledger` **somente** após concluir todos os eventos daquele ledger (ou até `latestLedger - confirmationLag`, usando `confirmationLag = 0` ou `1` na testnet, já que a finalidade na Stellar é determinística por ledger fechado).

---

## 7. Máquina de Estados de Saques (Withdrawals)

```mermaid
stateDiagram-v2
    [*] --> RESERVED : API reserva saldo (ACID)
    RESERVED --> SUBMITTED : Tx assinada e enviada ao RPC
    RESERVED --> FAILED_RELEASED : Erro definitivo pré-envio (ex. simulação rejeitada pelo contrato)
    SUBMITTED --> CONFIRMED : Tx SUCCESS confirmada no ledger
    SUBMITTED --> FAILED_RELEASED : Tx FAILED definitiva (ex. erro de contrato/ledger)
    SUBMITTED --> UNCERTAIN_RECONCILING : Timeout / erro de rede / status pendente
    UNCERTAIN_RECONCILING --> CONFIRMED : Reconciliador encontra is_request_used == true ou tx SUCCESS
    UNCERTAIN_RECONCILING --> FAILED_RELEASED : current_ledger > valid_until_ledger AND is_request_used == false
```

### Regras críticas da máquina de estados

1. **Derivação determinística do `request_id`:**
   - `request_id = sha256(utf8(vault_id + ":" + idempotency_key))` (32 bytes = `BytesN<32>`).
   - Se o cliente reenviar a mesma `Idempotency-Key`, a API retorna o registro existente sem criar nova reserva.
2. **Simulação prévia:**
   - Antes de submeter, o serviço chama `simulateTransaction` para `vault.payout(...)`.
   - Se a simulação falhar por regra do contrato (`VaultPaused`, `ExceedsPerTxLimit`, `ExceedsWindowLimit`, `Unauthorized`, etc.), a transação nem é enviada; a reserva é liberada imediatamente (`FAILED_RELEASED`) e o código de erro do contrato é devolvido ao chamador.
3. **Resolução de estado `UNCERTAIN_RECONCILING`:**
   - Um job do worker varre periodicamente saques em `SUBMITTED` ou `UNCERTAIN_RECONCILING`:
     1. Consulta `getTransaction(tx_hash)` na RPC. Se `SUCCESS` → `CONFIRMED` + lançamento `WITHDRAWAL_CONFIRM`.
     2. Consulta `vault.is_request_used(request_id)` via simulação read-only. Se `true` → `CONFIRMED` + lançamento `WITHDRAWAL_CONFIRM`.
     3. Somente se `is_request_used == false` **E** (`tx_status == FAILED` definitivo **OU** `latest_ledger > valid_until_ledger`), marca `FAILED_RELEASED` e executa `WITHDRAWAL_RELEASE`.
   - Isso garante **zero liberação prematura de saldo** enquanto uma transação ainda pode ser incluída em um ledger.

---

## 8. Motor de Reconciliação e Circuit Breaker

Executado periodicamente pelo worker (ex.: a cada 30s) e sob demanda via `POST /v1/reconciliation/run`:

1. Aguarda ou sincroniza o checkpoint de ingestão até o `latest_ledger` fechado.
2. Consulta o saldo on-chain do vault no SAC: `sac.balance(vault.contract_id)` via simulação RPC (registrando o `checked_at_ledger`).
3. Em transação `REPEATABLE READ` no PostgreSQL, lê:
   - `ledger_asset_balance`: saldo da conta `VAULT_ASSET`;
   - `ledger_liabilities_total`: soma de todas as contas `BENEFICIARY_AVAILABLE`, `BENEFICIARY_RESERVED` e `UNASSIGNED_LIABILITY` para aquele `(vault_id, asset_id)`.
4. Calcula:
   - `divergence = on_chain_balance - ledger_asset_balance`
   - `accounting_balanced = (ledger_asset_balance === ledger_liabilities_total)`
5. Persiste `reconciliation_runs`.
6. Se `divergence !== 0n` ou `!accounting_balanced`:
   - Cria registro em `reconciliation_alerts` com `severity = 'CRITICAL'` e `status = 'OPEN'`;
   - **Nunca** cria lançamento contábil automático para zerar a divergência;
   - Se `AUTO_PAUSE_ON_DIVERGENCE=true` e o vault ainda não estiver pausado, o worker assina e submete `vault.pause(guardian_address, Symbol("RECON_DIV"))` usando a chave do `guardian`, atualizando `action_taken = 'VAULT_PAUSED'`.

---

## 9. Contrato da API REST (`apps/api`)

Todas as quantias (`amount`, `balance`, `divergence`) e identificadores `uint64` (`muxed_id`) são serializados como **strings decimais**.

### Endpoints P0

| Método | Rota | Descrição |
| --- | --- | --- |
| `GET` | `/v1/health` | Status da API, DB, checkpoint do worker e último ledger observado |
| `GET` | `/v1/vault` | Metadados do vault, status `paused`, ativos e políticas on-chain/off-chain |
| `POST` | `/v1/vault/pause` | Aciona `pause()` on-chain (guardian/admin) |
| `POST` | `/v1/vault/unpause` | Aciona `unpause()` on-chain (admin) |
| `POST` | `/v1/beneficiaries` | Cria beneficiário e provisiona conta virtual `W...` |
| `GET` | `/v1/beneficiaries` | Lista beneficiários, endereços `W...` e saldos (`available`, `reserved`) |
| `GET` | `/v1/beneficiaries/:id/ledger` | Extrato contábil auditável (linhas de `journal_lines`) do beneficiário |
| `GET` | `/v1/deposits/unassigned` | Lista depósitos em quarentena (`OPEN`, `ASSIGNED`) |
| `POST` | `/v1/deposits/unassigned/:id/assign` | Reclassifica depósito não atribuído para um beneficiário com lançamento compensatório auditável |
| `POST` | `/v1/withdrawals` | Solicita saque (exige header `Idempotency-Key`) |
| `GET` | `/v1/withdrawals/:id` | Consulta estado do saque (`RESERVED`, `CONFIRMED`, `FAILED_RELEASED`, `UNCERTAIN_RECONCILING`, `tx_hash`, erro) |
| `POST` | `/v1/reconciliation/run` | Executa reconciliação imediata e retorna o snapshot |
| `GET` | `/v1/reconciliation/alerts` | Lista alertas de divergência |

### Exemplo de Payload — `POST /v1/beneficiaries`

**Request:**
```json
{
  "externalRef": "alice",
  "displayName": "Alice Silva"
}
```

**Response (`201 Created`):**
```json
{
  "beneficiaryId": "8f2b...",
  "externalRef": "alice",
  "displayName": "Alice Silva",
  "virtualAccount": {
    "muxedId": "1001",
    "wAddress": "W...",
    "baseContractId": "C...",
    "status": "ACTIVE"
  }
}
```

### Exemplo de Payload — `POST /v1/withdrawals`

**Headers:** `Idempotency-Key: wd-alice-001`

**Request:**
```json
{
  "beneficiaryId": "8f2b...",
  "assetCode": "XLM",
  "destinationAddress": "G...",
  "amount": "300000000"
}
```

---

## 10. CLI Operacional (`apps/cli`)

Comandos mínimos para operar e gravar/executar a demonstração:

- `omnibus spike` — executa validação CAP-84 na testnet.
- `omnibus vault status` — exibe saldo on-chain, estado `paused`, políticas e `window_spent`.
- `omnibus beneficiary create --ref alice --name "Alice"` — cria beneficiário e imprime o endereço `W...`.
- `omnibus balances` — tabela com saldo on-chain do vault vs. disponíveis, reservados e não atribuídos no ledger.
- `omnibus withdraw --beneficiary alice --to G... --amount 300000000 --key wd-001` — dispara saque.
- `omnibus reconcile` — roda reconciliação e exibe divergência/alertas.
- `omnibus demo` — executa o roteiro ponta a ponta da seção 6 do PRD.

---

## 11. Plano de Execução em Fases

| Fase | Entregável | Critério de Saída |
| --- | --- | --- |
| **Fase 0 — Protocol Spike** | `scripts/spike` + `docs/protocol-spike.md` | 2 transferências reais em testnet para 2 endereços `W...` do mesmo `C...`, JSON real do evento `to_muxed_id` capturado, payout autorizado + rejeição não autorizada comprovados. |
| **Fase 1 — Contrato `omnibus-vault`** | `contracts/omnibus-vault` + testes Rust | Todas as regras de política (auth, max/tx, velocity cap, pause, replay + TTL) testadas via `cargo test` e implantadas na testnet. |
| **Fase 2 — Base Off-Chain & Ledger** | `packages/shared`, migrations PostgreSQL, módulo ledger | Provisionamento de `W...`, lançamentos de dupla entrada e testes de concorrência (`Promise.all` em saques simultâneos) passando. |
| **Fase 3 — Worker de Ingestão** | `apps/worker` (poller + parser CAP-84) | Depósitos reais na testnet creditados automaticamente; replay sem duplicação; depósito sem ID isolado em `unassigned_deposits`. |
| **Fase 4 — Saques, Reconciliação & Circuit Breaker** | `apps/api` + reconciliador no worker | Saque E2E confirmado; simulação de falha incerta recuperada; divergência controlada detectada e `pause()` disparado via `guardian`. |
| **Fase 5 — CLI, Demo & Documentação** | `apps/cli`, `README.md`, evidências | Todos os itens P0 do PRD marcados com hashes de transação e testes reproduzíveis. |

---

## 12. Matriz de Testes Obrigatórios

1. **Testes Unitários do Contrato (`cargo test`):**
   - Inicialização única (impedir reinicialização).
   - Payout autorizado transfere SAC e emite `payout_executed`.
   - Rejeição sem assinatura de `operator` (`Unauthorized`).
   - Rejeição acima de `max_payout_per_tx` (`ExceedsPerTxLimit`).
   - Rejeição ao estourar `max_payout_per_window`, e liberação ao avançar `timestamp` para o próximo bucket (`WindowSpent`).
   - Rejeição de `request_id` repetido (`DuplicateRequest`) e de `valid_until_ledger` expirado (`RequestExpired`).
   - `guardian` consegue executar `pause()`, mas **não** consegue `unpause()`; enquanto pausado, `payout()` retorna `VaultPaused`; `admin` executa `unpause()` e payouts voltam a funcionar.
2. **Testes de Integração PostgreSQL / Ledger:**
   - Equilíbrio contábil após sequência de depósitos, reservas, confirmações e estornos.
   - Concorrência: 5 saques simultâneos de `40` para saldo `100` → exatamente 2 reservam (`80`) e 3 falham com saldo insuficiente.
   - Reprocessamento do mesmo evento `rpc_event_id` 3 vezes → 1 único lançamento contábil.
   - Reclassificação de depósito não atribuído mantém `VAULT_ASSET == soma(passivos)`.
3. **Testes E2E em Testnet:**
   - Execução completa dos critérios **RF-01 a RF-10** do [PRD.md](./PRD.md), salvando contract ID e tx hashes em `docs/protocol-spike.md` e `README.md`.

