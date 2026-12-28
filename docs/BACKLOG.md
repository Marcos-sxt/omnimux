# Backlog — Épicos e Tasks (OmniMux — Programmable Omnibus Infrastructure)

> **Status de Execução (28/12/2026):** **EP-0 a EP-6 (100% do MVP P0) concluídos e verificados na Stellar Testnet**, além dos entregáveis P1 de maior impacto (**Aprovação Tier-2 ML-DSA-44 Post-Quantum**, **Console Web Operacional**, **Multi-Asset XLM + tUSDC**, **Allowlisted Cold Sweep** e **Dual Scale Benchmarks**). Os itens restantes de P1 (CAP-71, SDK publicável) seguem no roadmap futuro documentado no [README.md](../README.md).  
> **Referências:** [PRD.md](./PRD.md) | [SPEC.md](./SPEC.md) | [demo-evidence.json](./demo-evidence.json)  
> **Organização:** Épicos ordenados por caminho crítico (`EP-0` → `EP-6` para MVP P0; `EP-7` para extensões P1).  
> **Convenção:** Cada task tem entregável concreto, dependência explícita e *Definition of Done* (DoD) verificável.

---

## Mapa de Dependências entre Épicos

```mermaid
flowchart LR
    EP0["EP-0: Protocol Spike\n(Go/No-Go CAP-84)"] --> EP1["EP-1: Bootstrap & Infra\n(Monorepo + Postgres)"]
    EP0 --> EP2["EP-2: Contrato Soroban\n(omnibus-vault)"]
    EP1 --> EP3["EP-3: Virtual Accounts\n& Double-Entry Ledger"]
    EP2 --> EP4["EP-4: Worker de Ingestão\n(Eventos CAP-67/84)"]
    EP3 --> EP4
    EP2 --> EP5["EP-5: Saques, Reconciliação\n& Circuit Breaker"]
    EP3 --> EP5
    EP4 --> EP5
    EP5 --> EP6["EP-6: CLI, Demo E2E\n& Evidências Testnet"]
    EP6 -.-> EP7["EP-7: Extensões P1\n(CAP-71, SDK, Console Web)"]
```

> **Paralelismo possível após `EP-0`:** `EP-2` (Rust/Soroban) pode rodar em paralelo com `EP-1` + `EP-3` (TypeScript/PostgreSQL).

---

## Resumo dos Épicos

| ID | Épico | Prioridade | Tasks | Requisitos cobertos |
| --- | --- | :---: | :---: | --- |
| **EP-0** | Protocol Spike — Validação CAP-84 em Testnet | P0 (Gate) | 5 | Fase 0 (Go/No-Go) |
| **EP-1** | Bootstrap do Monorepo e Infraestrutura Local | P0 | 4 | Base técnica |
| **EP-2** | Smart Contract `omnibus-vault` (Soroban) | P0 | 6 | RF-05, RF-06, RF-09 |
| **EP-3** | Virtual Account Manager (`W...`) & Ledger de Dupla Entrada | P0 | 6 | RF-01, RF-07 |
| **EP-4** | Worker de Ingestão Idempotente (Stellar RPC) | P0 | 5 | RF-02, RF-03, RF-04 |
| **EP-5** | Saques Seguros, Reconciliação & Circuit Breaker | P0 | 6 | RF-05, RF-07, RF-08, RF-09 |
| **EP-6** | API REST Completa, CLI Operacional, Demo & Evidências | P0 | 5 | RF-01..RF-10 |
| **EP-7** | Extensões Pós-MVP (CAP-71, SDK, Console Web, Benchmarks) | P1 | 4 | P1 do PRD |

---

## EP-0 — Protocol Spike (Validação Empírica CAP-84 na Testnet)

**Objetivo:** Eliminar risco de protocolo/SDK antes de construir a plataforma completa, provando com transações reais na testnet que endereços `W...` creditam o contrato base `C...` e emitem `to_muxed_id` parseável pela RPC.

- [ ] **T-0.1 — Verificar versões de protocolo, CLI e SDKs (Protocol 30 / CAP-84)**
  - **Depende de:** —
  - **Entregável:** Checagem da versão de protocolo ativa na Stellar Testnet RPC, `stellar` CLI, `rs-soroban-sdk` (v30+) e `@stellar/stellar-sdk` (suporte `encodeMuxedContract`/`decodeMuxedContract`).
  - **DoD:** Versões exatas registradas e compatibilidade com `W...` confirmada via script local.

- [ ] **T-0.2 — Implantar contrato mínimo de teste na Testnet**
  - **Depende de:** T-0.1
  - **Entregável:** Contrato Soroban mínimo em `scripts/spike/` com método simples de `payout` autorizado por `operator` implantado na testnet.
  - **DoD:** `contract_id` (`C...`) ativo na testnet e contas de teste financiadas via Friendbot (com SAC nativo XLM ou USDC de teste).

- [ ] **T-0.3 — Validar codificação/decodificação de endereços `W...`**
  - **Depende de:** T-0.2
  - **Entregável:** Script TS que gera dois endereços `W...` (`muxed_id = 1001` e `1002`) para o mesmo `C...` e decodifica de volta validando integridade `bigint` (incluindo valor > `Number.MAX_SAFE_INTEGER`).
  - **DoD:** Round-trip `encode -> decode` passa para `1001`, `1002` e `2^64 - 1`.

- [ ] **T-0.4 — Executar transferências SAC reais para 2 endereços `W...` e inspecionar eventos RPC**
  - **Depende de:** T-0.3
  - **Entregável:** Duas transferências reais na testnet (para `W(C, 1001)` e `W(C, 1002)`) + consulta `getEvents` + consulta `sac.balance(C)`.
  - **DoD:** Confirmado que (a) o saldo agregado em `C` soma ambas as transferências, (b) `W` não tem saldo independente, e (c) o JSON real retornado por `getEvents` contém `topics` + `data.amount` + `data.to_muxed_id`.

- [ ] **T-0.5 — Validar payout autorizado vs. não autorizado e gerar `docs/protocol-spike.md`**
  - **Depende de:** T-0.4
  - **Entregável:** Execução de 1 payout autorizado (sucesso) e 1 não autorizado (rejeição) + relatório final em `docs/protocol-spike.md`.
  - **DoD:** `docs/protocol-spike.md` contém versões, `contract_id`, `sac_contract_id`, tx hashes, JSON bruto dos eventos e parecer **Go/No-Go**.

---

## EP-1 — Bootstrap do Monorepo e Infraestrutura Local

**Objetivo:** Estruturar o repositório pnpm + Cargo + PostgreSQL 18 + configurações de ambiente para desenvolvimento rápido e reproduzível.

- [ ] **T-1.1 — Inicializar monorepo pnpm e workspace Cargo**
  - **Depende de:** T-0.5
  - **Entregável:** `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `Cargo.toml` (workspace), `.gitignore`, `.env.example`.
  - **DoD:** `pnpm install` e `cargo check` executam sem erro.

- [ ] **T-1.2 — Configurar PostgreSQL 18 local e sistema de migrações SQL**
  - **Depende de:** T-1.1
  - **Entregável:** `docker-compose.yml` com Postgres 18 + ferramenta de migrations (SQL explícito em `db/migrations/`) + script `pnpm db:migrate` e `pnpm db:reset`.
  - **DoD:** Banco sobe limpo e migrations aplicam e revertem sem erro.

- [ ] **T-1.3 — Criar pacote `packages/shared` (dinheiro `bigint`, `uint64`, tipos e config)**
  - **Depende de:** T-1.1
  - **Entregável:** Helpers de validação/serialização de `bigint` (decimal string ↔ `bigint`), validação de `uint64` e `i128`, logger estruturado JSON e validação de env vars.
  - **DoD:** Testes unitários cobrindo limites `0`, `Number.MAX_SAFE_INTEGER + 1`, `2^64 - 1`, negativos e overflow.

- [ ] **T-1.4 — Estruturar skeletons de `apps/api` (NestJS), `apps/worker` e `apps/cli`**
  - **Depende de:** T-1.2, T-1.3
  - **Entregável:** Projetos compiláveis com `/v1/health` básico na API, loop gracioso (`SIGINT`/`SIGTERM`) no worker e entrypoint na CLI.
  - **DoD:** `pnpm build` compila todos os pacotes e `GET /v1/health` responde `200 OK` conectado ao Postgres.

---

## EP-2 — Smart Contract `omnibus-vault` (Soroban)

**Objetivo:** Implementar e testar o contrato programável descrito na `SPEC §3` com governança de papéis, limites por transação e janela de tempo, anti-replay sem estado infinito e circuit breaker.

- [ ] **T-2.1 — Definir storage, structs (`VaultConfig`, `AssetPolicy`), erros (`VaultError`) e eventos**
  - **Depende de:** T-0.5
  - **Entregável:** `contracts/omnibus-vault/src/{storage.rs,error.rs,events.rs}` seguindo exatamente `SPEC §3.2`, `§3.5` e `§3.6`.
  - **DoD:** Compila para `wasm32v1-none` (ou target Soroban vigente validado no spike).

- [ ] **T-2.2 — Implementar `initialize`, `configure_asset`, `set_roles` e métodos de leitura**
  - **Depende de:** T-2.1
  - **Entregável:** Inicialização única, gestão de políticas por ativo SAC, rotação de `operator`/`guardian`, getters (`get_config`, `get_asset_policy`, `get_window_spent`, `is_request_used`) e renovação de TTL de `Instance`/`Persistent`.
  - **DoD:** Testes validando reinicialização bloqueada, auth de `admin` e validação de políticas inválidas (`max_payout_per_tx <= 0`, `window_seconds == 0`).

- [ ] **T-2.3 — Implementar Circuit Breaker (`pause` e `unpause`)**
  - **Depende de:** T-2.2
  - **Entregável:** `pause(caller, reason_code)` aceitando `admin` ou `guardian` e emitindo `vault_paused`; `unpause()` exclusivo do `admin` emitindo `vault_unpaused`.
  - **DoD:** Testes provando que `guardian` pausa, `guardian` **não** despausa, usuário arbitrário não pausa, e `admin` despausa.

- [ ] **T-2.4 — Implementar `payout` com políticas, velocity cap e replay protection (`Temporary` + `valid_until_ledger`)**
  - **Depende de:** T-2.3
  - **Entregável:** Fluxo completo CEI descrito em `SPEC §3.4`: auth `operator`, checagem `paused`, `valid_until_ledger`, `UsedRequest(request_id)` em Temporary storage com `extend_ttl`, `max_payout_per_tx`, `WindowSpent(asset, bucket)` em Temporary storage, transferência SAC e evento `payout_executed`.
  - **DoD:** Compilação limpa sem warnings críticos.

- [ ] **T-2.5 — Suíte completa de testes unitários Rust (`cargo test`)**
  - **Depende de:** T-2.4
  - **Entregável:** `contracts/omnibus-vault/src/test.rs` usando SAC mock do `soroban-sdk` cobrindo todos os cenários de `SPEC §12.1`.
  - **DoD:** 100% dos testes passando: payout feliz, `Unauthorized`, `VaultPaused`, `AssetNotEnabled`, `ExceedsPerTxLimit`, `ExceedsWindowLimit` + reset ao avançar timestamp, `DuplicateRequest`, `RequestExpired`, `RequestTtlTooLong`.

- [ ] **T-2.6 — Script de build, deploy e inicialização na Stellar Testnet**
  - **Depende de:** T-2.5
  - **Entregável:** `scripts/deploy-vault.sh` (ou TS) que compila o WASM, faz deploy na testnet, chama `initialize` e `configure_asset` para o SAC escolhido e grava o endereço/configuração no `.env` ou seed do banco.
  - **DoD:** Contrato `omnibus-vault` implantado e verificado na testnet com `get_config` e `get_asset_policy` retornando os valores configurados.

---

## EP-3 — Virtual Account Manager (`W...`) & Ledger de Dupla Entrada

**Objetivo:** Construir o núcleo contábil ACID no PostgreSQL e o serviço de provisionamento de endereços multiplexados `W...`.

- [ ] **T-3.1 — Criar migrations SQL completas do schema (`SPEC §5.1`)**
  - **Depende de:** T-1.2
  - **Entregável:** Migration criando `vaults`, `assets`, `beneficiaries`, `virtual_accounts`, `ledger_accounts`, `journal_entries`, `journal_lines`, `chain_events`, `unassigned_deposits`, `ingestion_checkpoints`, `withdrawal_requests`, `reconciliation_runs`, `reconciliation_alerts`, índices únicos e constraints `CHECK (balance >= 0)`.
  - **DoD:** Migration roda em banco limpo e rejeita via DB saldo negativo ou duplicidade de `(vault_id, muxed_id)`.

- [ ] **T-3.2 — Implementar wrapper CAP-84 `W...` em `packages/shared/src/muxed.ts`**
  - **Depende de:** T-0.3, T-1.3
  - **Entregável:** `encodeMuxedContractAddress`, `decodeMuxedContractAddress`, `isValidMuxedContractAddress` com validação estrita de `uint64` (`bigint`).
  - **DoD:** Testes unitários cobrindo casos válidos, prefixos errados (`G`/`M`/`C`), checksum corrompido e `muxedId` fora da faixa `0..2^64-1`.

- [ ] **T-3.3 — Implementar serviço de Beneficiários e Provisionamento de Contas Virtuais**
  - **Depende de:** T-3.1, T-3.2
  - **Entregável:** Criação transacional de beneficiário + alocação com `SELECT ... FOR UPDATE` em `vaults.next_muxed_id` + geração do endereço `W...` + criação preguiçosa/inicial das contas `BENEFICIARY_AVAILABLE` e `BENEFICIARY_RESERVED` + método de desativação sem reuso de ID.
  - **DoD:** Provisionar 3+ beneficiários concorrentemente gera `muxed_id`s únicos e sequenciais sem colisão; desativar um endereço impede reuso do ID.

- [ ] **T-3.4 — Implementar motor de Ledger de Dupla Entrada (*append-only*)**
  - **Depende de:** T-3.1, T-1.3
  - **Entregável:** Serviço `LedgerService.postEntry(...)` com:
    - validação de equilíbrio (`sum(DEBIT) == sum(CREDIT)` por lançamento);
    - idempotência por `idempotency_key`;
    - lock determinístico `ORDER BY id ASC FOR UPDATE` em `ledger_accounts`;
    - atualização atômica do saldo materializado + inserção em `journal_entries` e `journal_lines`.
  - **DoD:** Todos os 6 tipos de lançamento (`SPEC §5.2`) implementados e verificados por testes unitários/integração.

- [ ] **T-3.5 — Implementar consultas de saldo, extrato e reclassificação de não atribuídos**
  - **Depende de:** T-3.4
  - **Entregável:** Consultas para saldos por beneficiário (`available`, `reserved`), extrato de `journal_lines`, resumo consolidado do vault e operação `assignUnassignedDeposit` (lançamento `UNASSIGNED_ASSIGNED`).
  - **DoD:** Soma de passivos (`available + reserved + unassigned`) bate com `VAULT_ASSET` antes e depois de uma reclassificação manual.

- [ ] **T-3.6 — Testes de integração de invariantes contábeis e concorrência**
  - **Depende de:** T-3.3, T-3.4, T-3.5
  - **Entregável:** Suíte rodando contra PostgreSQL real testando: (a) 5 reservas concorrentes de `40` para saldo `100` → exatamente 2 passam, 3 falham; (b) dupla tentativa com mesma `idempotency_key` → 1 lançamento; (c) invariante `VAULT_ASSET == soma(passivos)` após bateria mista.
  - **DoD:** Todos os testes passando de forma determinística (`pnpm test:integration`).

---

## EP-4 — Worker de Ingestão Idempotente (Stellar RPC)

**Objetivo:** Consumir eventos de transferência SAC da Stellar RPC, decodificar `to_muxed_id`, creditar beneficiários de forma idempotente e isolar depósitos não atribuídos.

- [ ] **T-4.1 — Implementar cliente Stellar RPC (`getEvents`, `getLatestLedger`, `getTransaction`)**
  - **Depende de:** T-0.4, T-1.4
  - **Entregável:** Camada adaptadora com retry exponencial, paginação por cursor, tratamento de retenção de ledger e leitura de `sac.balance(vault.contract_id)`.
  - **DoD:** Teste contra testnet buscando eventos recentes de um SAC configurado sem falhas de paginação.

- [ ] **T-4.2 — Implementar parser estrito de eventos CAP-67 / CAP-84**
  - **Depende de:** T-0.4, T-1.3
  - **Entregável:** Parser puro (`parseSacEvent(rawEvent)`) que distingue:
    - `data = i128` puro (`toMuxedId = null`);
    - `data = Map { amount: i128, to_muxed_id: u64 }`;
    - `data = Map` com `to_muxed_id` não-`u64` (ex.: memo string/bytes → `NON_UINT64_MUXED_ID`);
    - direção `INFLOW` (`to == vault`), `OUTFLOW` (`from == vault`) ou `IGNORED`.
  - **DoD:** Testes unitários usando os **fixtures reais capturados no `EP-0`**, mais casos de borda (sem `muxed_id`, `muxed_id` grande `uint64`, evento `mint`, evento irrelevante).

- [ ] **T-4.3 — Implementar processador transacional de eventos e quarentena de não atribuídos**
  - **Depende de:** T-3.4, T-4.2
  - **Entregável:** Processamento em transação SQL única: `INSERT chain_events ON CONFLICT (rpc_event_id) DO NOTHING` → lookup de `virtual_accounts` → lançamento `DEPOSIT` (se ativo) ou `unassigned_deposits` + `UNASSIGNED_DEPOSIT` (se ausente, desconhecido ou desativado).
  - **DoD:** Depósito identificado credita o beneficiário correto; depósito sem ID ou com ID desconhecido entra em `unassigned_deposits` sem creditar nenhum beneficiário.

- [ ] **T-4.4 — Implementar gerenciador de checkpoint e replay seguro**
  - **Depende de:** T-4.1, T-4.3
  - **Entregável:** Loop do worker em `apps/worker` que só avança `ingestion_checkpoints` após persistir todos os eventos do ledger fechado, com comando/flag para reprocessar um intervalo histórico (`--from-ledger`).
  - **DoD:** Reexecutar o worker sobre ledgers já processados gera 0 créditos duplicados (`RF-03`).

- [ ] **T-4.5 — Teste E2E de ingestão na Testnet**
  - **Depende de:** T-2.6, T-4.4
  - **Entregável:** Teste enviando 3 depósitos reais para `W(C, 1001..1003)` + 1 depósito direto para `C...`, rodando o worker duas vezes seguidas e verificando saldos finais.
  - **DoD:** `RF-02`, `RF-03` e `RF-04` validados com tx hashes reais na testnet.

---

## EP-5 — Saques Seguros, Reconciliação & Circuit Breaker

**Objetivo:** Fechar o ciclo financeiro com saques protegidos por reserva e políticas on-chain, recuperação de falhas incertas e reconciliação ligada ao circuit breaker do contrato.

- [ ] **T-5.1 — Implementar criação de saque e reserva ACID (`POST /v1/withdrawals`)**
  - **Depende de:** T-3.4
  - **Entregável:** Validação de `Idempotency-Key`, derivação determinística `request_id = sha256(vault_id + ":" + idempotency_key)`, criação de `withdrawal_requests` (`RESERVED`) + lançamento `WITHDRAWAL_RESERVE` na mesma transação.
  - **DoD:** Reenvio com a mesma `Idempotency-Key` retorna o saque existente; concorrência acima do saldo falha sem saldo negativo (`RF-07`).

- [ ] **T-5.2 — Implementar executor Soroban de `payout` (simulação, assinatura `operator`, submissão)**
  - **Depende de:** T-2.6, T-5.1
  - **Entregável:** Serviço que calcula `valid_until_ledger`, simula `vault.payout(...)`, traduz `VaultError` em erros claros de domínio (liberando reserva em falha definitiva pré-envio), assina com `operator` e submete ao RPC (`SUBMITTED` → `CONFIRMED` | `FAILED_RELEASED` | `UNCERTAIN_RECONCILING`).
  - **DoD:** Saque válido confirma on-chain e liquida `WITHDRAWAL_CONFIRM`; saque acima de `max_payout_per_tx`, acima do `velocity cap` ou com vault pausado é rejeitado e tem a reserva liberada (`RF-05`, `RF-06`).

- [ ] **T-5.3 — Implementar reconciliador de saques incertos (`UNCERTAIN_RECONCILING`)**
  - **Depende de:** T-5.2
  - **Entregável:** Job no worker que inspeciona saques em `SUBMITTED`/`UNCERTAIN_RECONCILING`, verifica `getTransaction` e `vault.is_request_used(request_id)`, confirma se executado ou libera somente após falha definitiva ou `latest_ledger > valid_until_ledger` com `is_request_used == false`.
  - **DoD:** Teste simulando timeout após submissão (tanto quando a tx entrou na chain quanto quando expirou sem entrar) resolve o saldo corretamente nos dois casos (`RF-08`).

- [ ] **T-5.4 — Implementar motor de reconciliação On-Chain vs. Ledger**
  - **Depende de:** T-4.1, T-3.5
  - **Entregável:** `ReconciliationService.run(vaultId, assetId)` comparando `sac.balance(C)` no checkpoint com `VAULT_ASSET` e validando `VAULT_ASSET == soma(passivos)`, gravando `reconciliation_runs` e `reconciliation_alerts`.
  - **DoD:** Em estado saudável retorna `divergence = "0"` e `accounting_balanced = true`; sob divergência controlada abre alerta `CRITICAL` sem alterar o ledger (`RF-09`).

- [ ] **T-5.5 — Integrar Circuit Breaker automático (`guardian` → `vault.pause()`)**
  - **Depende de:** T-2.6, T-5.4
  - **Entregável:** Quando `AUTO_PAUSE_ON_DIVERGENCE=true` e `divergence != 0`, o worker assina e submete `vault.pause(guardian, "RECON_DIV")`, atualiza `vaults.is_paused = true` e registra `action_taken = 'VAULT_PAUSED'`.
  - **DoD:** Teste E2E em testnet: divergência controlada → reconciliação dispara `pause()` on-chain → tentativa de payout subsequente falha com `VaultPaused` → `admin` executa `unpause()` e saques voltam (`RF-09`).

- [ ] **T-5.6 — Agendamento contínuo no worker + controles manuais de `pause`/`unpause`**
  - **Depende de:** T-5.3, T-5.5
  - **Entregável:** Loop unificado no `apps/worker` (ingestão + reconciliação de saques + reconciliação de saldos) e serviço para `POST /v1/vault/pause` e `POST /v1/vault/unpause`.
  - **DoD:** Worker roda de forma contínua, tolerante a falhas transitórias de RPC, sem bloquear a API.

---

## EP-6 — API REST Completa, CLI Operacional, Demo & Evidências

**Objetivo:** Expor toda a plataforma via HTTP e CLI, entregar o script de demonstração ponta a ponta do hackathon e documentar evidências verificáveis.

- [ ] **T-6.1 — Expor todos os endpoints REST P0 (`SPEC §9`) com validação de DTOs**
  - **Depende de:** T-3.5, T-5.1, T-5.6
  - **Entregável:** Controllers NestJS para `/v1/health`, `/v1/vault` (`GET`, `pause`, `unpause`), `/v1/beneficiaries` (`POST`, `GET`, `:id/ledger`), `/v1/deposits/unassigned` (`GET`, `:id/assign`), `/v1/withdrawals` (`POST`, `GET`), `/v1/reconciliation` (`run`, `alerts`).
  - **DoD:** Todos os endpoints retornam strings decimais para montantes/`muxed_id`, códigos HTTP adequados (`201`, `400`, `409`, `422`) e passam em testes E2E HTTP.

- [ ] **T-6.2 — Construir CLI operacional (`apps/cli`, `SPEC §10`)**
  - **Depende de:** T-6.1
  - **Entregável:** Comandos `vault status`, `beneficiary create`, `balances`, `withdraw`, `reconcile` e `demo` consumindo a API e imprimindo tabelas legíveis no terminal.
  - **DoD:** Um operador consegue executar todo o ciclo de vida pelo terminal sem precisar montar `curl` manual.

- [ ] **T-6.3 — Implementar roteiro automatizado `omnibus demo` (Roteiro do PRD §6)**
  - **Depende de:** T-6.2
  - **Entregável:** Script reproduzível que demonstra em testnet: provisionar Alice/Bruno/Carla → depositar nos 3 `W...` + 1 depósito direto em `C...` → ingerir (e provar replay idempotente) → saque válido → bloqueios por política (`max_per_tx` e `velocity cap`) → concorrência → divergência controlada → circuit breaker `pause()`.
  - **DoD:** Execução ponta a ponta concluída sem intervenção manual e com saída limpa para gravação/apresentação.

- [ ] **T-6.4 — Coletar evidências reais de Testnet e validar checklist P0 (`RF-01`..`RF-10`)**
  - **Depende de:** T-6.3
  - **Entregável:** Registro no repositório com `contract_id`, `sac_contract_id`, endereços `W...` usados, tx hashes de depósitos, payouts, rejeições e pause/unpause, além de logs de reconciliação.
  - **DoD:** 100% dos critérios de aceite P0 do [PRD.md](./PRD.md) verificados e marcados.

- [ ] **T-6.5 — Escrever `README.md` de arquitetura, setup e reprodução**
  - **Depende de:** T-6.4
  - **Entregável:** `README.md` claro com diagrama, pré-requisitos, passos de setup (`docker compose`, `cargo test`, `pnpm test`, `deploy`, `demo`), limitações explícitas (modelo custodial, SACs, retenção RPC) e links para `docs/`.
  - **DoD:** Outra pessoa consegue clonar, subir e rodar os testes seguindo apenas o `README.md`.

---

## EP-7 — Extensões Pós-MVP (P1 — Backlog Futuro)

**Objetivo:** Evoluções a atacar somente após `EP-0`..`EP-6` concluídos e estáveis.

- [ ] **T-7.1 — Avaliar e prototipar CAP-71 (autorização delegada / assinaturas customizadas)**
  - **Depende de:** EP-6
  - **DoD:** PoC documentada com benefício concreto comparado à autorização padrão do Soroban.

- [ ] **T-7.2 — Empacotar SDK TypeScript tipado para integradores externos**
  - **Depende de:** EP-6
  - **DoD:** Pacote `@omnibus/sdk` com métodos tipados para beneficiários, saldos, saques e validação local de `W...`.

- [ ] **T-7.3 — Operations Console Web (Next.js/React)**
  - **Depende de:** EP-6
  - **DoD:** Painel exibindo saldo do vault, tabela de beneficiários/`W...`, depósitos não atribuídos, histórico de saques, alertas de reconciliação e botão de pause/unpause.

- [ ] **T-7.4 — Benchmarks de provisionamento, ingestão e replay**
  - **Depende de:** EP-6
  - **DoD:** Relatório quantitativo comparando custo/tempo de provisionar N contas virtuais `W...` vs. N deploys de contrato e throughput de ingestão/replay do worker.

