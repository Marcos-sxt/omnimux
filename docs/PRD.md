# PRD — OmniMux: Programmable Omnibus Infrastructure (Stellar Protocol 30)

> **Status:** Implementado & verificado na Stellar Testnet (P0 completo + P1 entregues: Multi-Asset SAC, ML-DSA-44 Post-Quantum Dual-Control, Console Web Operacional e Benchmarks)  
> **Contexto:** Stellar Hacks: Full Orbit (2026)  
> **Documento técnico companheiro:** [SPEC.md](./SPEC.md) · **Evidências Testnet:** [protocol-spike.md](./protocol-spike.md) | [demo-evidence.json](./demo-evidence.json)  
> **Atualização:** 28 de dezembro de 2026

---

## 1. Visão do Produto

A **Programmable Omnibus Infrastructure** é uma infraestrutura financeira de referência construída sobre **Muxed Contract Addresses (`W...`, CAP-84 / Protocol 30)** na rede Stellar.

Ela permite que fintechs, exchanges, PSPs e custodiantes operem **um único Smart Contract Vault compartilhado (`C...`)** enquanto oferecem **endereços de depósito dedicados (`W...`)** para milhares ou milhões de beneficiários — sem implantar um contrato por usuário — somando a isso:

1. **Contabilidade individualizada auditável** via ledger de dupla entrada (*append-only*);
2. **Conciliação contínua** entre o saldo on-chain do vault e os saldos contábeis internos;
3. **Políticas programáveis de saída on-chain** em Soroban (limite por operação, limite por janela de tempo / *velocity cap*, proteção anti-replay e *circuit breaker* de pausa emergencial).

### Por que Soroban (`W...`) em vez de conta clássica (`M...`)?

Contas multiplexadas clássicas (`M...`) já resolviam o roteamento de depósitos para uma conta omnibus (`G...`). O diferencial desta infraestrutura é estender esse modelo para um **smart contract vault** onde **regras de tesouraria e contenção de risco são impostas pelo protocolo**, mesmo se a chave operacional quente (*operator key*) do backend for comprometida:

- Uma chave operacional comprometida **não consegue drenar o vault acima do teto por transação nem do teto por janela de tempo (*velocity cap*)**;
- Um papel separado de **guardião (*guardian*)** — ou o próprio motor de reconciliação ao detectar divergência — pode **pausar saques on-chain imediatamente (*circuit breaker*)**;
- A remoção da pausa e alterações de política exigem o papel de **administrador (*admin*)**.

---

## 2. Personas e Casos de Uso

| Persona | Objetivo principal | Dores atuais |
| --- | --- | --- |
| **Desenvolvedor de Fintech / PSP** | Gerar endereços de depósito únicos por cliente e creditar saldos automaticamente via API. | Implantar 1 contrato por usuário encarece e fragmenta liquidez; controlar memos manualmente gera erros de atribuição. |
| **Operador de Tesouraria / Risco** | Garantir que saldos internos batam com os fundos on-chain e limitar risco de drenagem em saques automatizados. | Dificuldade em conciliar depósitos sem identificação, risco de double-spend interno sob concorrência e chaves quentes com poder ilimitado. |
| **Beneficiário (Cliente Final)** | Depositar USDC/XLM em um endereço exclusivo e solicitar saques de forma confiável. | Depósitos demorados ou extraviados por falta de memo; falhas de saque que prendem saldo indevidamente. |

---

## 3. Escopo do Produto

### 3.1 Fase 0 — Protocol Spike (Pré-requisito Go/No-Go)

Antes de construir a API e o banco completo, validar empiricamente na Stellar Testnet:
- Compatibilidade do Protocol 30, `stellar` CLI, `rs-soroban-sdk` e `@stellar/stellar-sdk`;
- Codificação/decodificação de endereços `W...` apontando para o mesmo contrato `C...`;
- Transferência real em SAC (USDC de teste ou XLM SAC) para dois endereços `W...` distintos;
- Inspeção do evento real retornado pela Stellar RPC (`transfer` com `to_muxed_id`);
- Execução de payout autorizado e rejeição de payout não autorizado no contrato mínimo;
- Registro das evidências (versões, hashes, JSON de eventos, limitações) em `docs/protocol-spike.md`.

### 3.2 P0 — MVP Obrigatório

1. **Vault Soroban Programável (`omnibus-vault`)**
   - Mantém ativos suportados (SACs) em um único endereço `C...`.
   - Impõe on-chain: ativo permitido, autorização de `operator`, limite máximo por saque (`max_payout_per_tx`), limite acumulado por janela de tempo (`max_payout_per_window`), proteção anti-replay (`request_id` + `valid_until_ledger`) e pausa emergencial (`paused`).
2. **Provisionamento de Contas Virtuais (`W...`)**
   - Criação de beneficiários e alocação transacional de `muxed_id` (`uint64`) único por vault, sem reuso de IDs desativados.
   - Codificação off-chain para endereço `W...` via CAP-84/SEP-23.
3. **Ingestão Idempotente de Depósitos**
   - Worker dedicado consumindo eventos de transferência SAC via Stellar RPC.
   - Atribuição automática de depósitos com `to_muxed_id` válido e ativo.
   - Quarentena explícita de depósitos sem `to_muxed_id` ou com `muxed_id` desconhecido/inativo como **depósitos não atribuídos** (nunca adivinhar destinatário).
   - Reexecução de ingestão sobre o mesmo intervalo sem duplicar créditos.
4. **Ledger de Dupla Entrada (*Append-Only*)**
   - Contabilidade inteira (sem ponto flutuante) separando: ativo do vault, passivo disponível por beneficiário, passivo reservado para saque e passivo de depósitos não atribuídos.
   - Proteção contra gasto duplo e condições de corrida em saques simultâneos.
5. **Fluxo de Saque Seguro com Reserva e Recuperação**
   - Reserva de saldo antes de submeter transação on-chain.
   - Finalização do lançamento contábil na confirmação on-chain ou estorno da reserva apenas após confirmação definitiva de falha.
   - Reconciliação de tentativas com resultado incerto antes de liberar saldo ou tentar novamente.
6. **Reconciliação e Circuit Breaker**
   - Comparação periódica e sob demanda entre saldo on-chain do vault e ativo contábil no ledger no mesmo checkpoint, além da verificação de equilíbrio contábil interno.
   - Registro operacional de divergências (nunca auto-ajustar silenciosamente).
   - Acionamento opcional/automático de `pause()` no vault pelo papel `guardian` quando divergência for detectada.
7. **API REST + CLI Operacional**
   - Endpoints para beneficiários, contas virtuais, saldos, extrato, depósitos não atribuídos, saques, reconciliação e status/pausa do vault.
   - CLI enxuta e reproduzível para executar a demonstração completa e inspecionar estado.

### 3.3 P1 — Extensões Pós-MVP

- **CAP-71** para autorização delegada/assinaturas customizadas, se validada vantagem operacional concreta.
- **SDK TypeScript publicável** para integradores externos.
- **Console Web** (React/Next.js) para visualização de contas, alertas e políticas.
- **Aprovação em dois níveis** (hot key abaixo de X, treasury multisig acima de X).
- **Benchmarks** de provisionamento em massa, throughput de ingestão e replay.

### 3.4 Fora de Escopo

- Operação em mainnet com fundos reais;
- KYC/KYB, compliance regulatório, fiat on/off-ramps;
- Custódia de produção (HSM/KMS corporativo, gestão de chaves de produção);
- Cross-chain, estratégias de yield, emissão de token próprio, provas ZK;
- Suporte garantido a tokens SEP-41 customizados que não implementem `MuxedAddress` na assinatura de `transfer`.

---

## 4. Requisitos Funcionais e Critérios de Aceite

| ID | Requisito | Critério de Aceite (Verificável) |
| --- | --- | --- |
| **RF-01** | Provisionar beneficiário e endereço `W...` | Criar 3 beneficiários (Alice, Bruno, Carla) no mesmo vault gera 3 endereços `W...` distintos que decodificam para o mesmo `C...` e `muxed_id`s únicos (`uint64` em string decimal). IDs desativados nunca são reutilizados. |
| **RF-02** | Ingestão de depósitos identificados | Enviar ativos reais na testnet para os endereços `W...` de Alice, Bruno e Carla credita exatamente cada beneficiário no ledger e soma o total no ativo contábil do vault. |
| **RF-03** | Idempotência na ingestão | Reprocessar os mesmos ledgers/eventos pelo worker gera 0 créditos duplicados e mantém saldos inalterados. |
| **RF-04** | Depósito não atribuído | Enviar ativo diretamente para `C...` (sem `muxed_id`) ou para um `W...` com `muxed_id` não cadastrado registra o valor em `unassigned_deposits` e na conta contábil de passivo não atribuído, mantendo a conciliação equilibrada sem creditar nenhum beneficiário. |
| **RF-05** | Saque autorizado com reserva | Solicitar saque de 30 (com saldo 100) cria reserva (disponível = 70, reservado = 30), executa `payout` no contrato Soroban e, após confirmação, finaliza o débito (disponível = 70, reservado = 0, ativo do vault reduzido em 30). |
| **RF-06** | Enforcement de políticas on-chain | O contrato rejeita on-chain: (a) chamada sem assinatura do `operator`; (b) valor acima de `max_payout_per_tx`; (c) soma de saques na janela acima de `max_payout_per_window`; (d) `request_id` já utilizado; (e) requisição expirada (`ledger > valid_until_ledger`); (f) qualquer payout quando `paused == true`. |
| **RF-07** | Concorrência em saques | Disparar 2+ requisições simultâneas de saque cuja soma excede o saldo disponível resulta em no máximo os saques cobertos pelo saldo sendo reservados; os demais falham com erro de saldo insuficiente sem gerar saldo negativo. |
| **RF-08** | Recuperação de falha incerta | Simular falha de rede/timeout após submissão (ou falha definitiva de execução) não perde nem duplica saldo: o reconciliador de saques consulta o estado on-chain (`is_request_used` / tx status) e só confirma ou libera a reserva com base na evidência on-chain. |
| **RF-09** | Reconciliação e detecção de divergência | Executar reconciliação em estado saudável retorna `divergence = "0"`. Introduzir divergência controlada (ex.: depósito direto fora da ingestão ou alteração simulada em teste) faz a reconciliação reportar `divergence != "0"`, abrir um alerta persistido e (se habilitado) acionar `pause()` no vault via `guardian`. |
| **RF-10** | Reprodutibilidade e evidências | Repositório contém instruções claras de setup, suíte de testes automatizados (Rust + TypeScript) e evidências reais de execução em testnet (contract ID, tx hashes, capturas de eventos). |

---

## 5. Requisitos Não Funcionais

- **Precisão monetária:** Todos os montantes armazenados em unidades base inteiras (`bigint` em TS, `NUMERIC(38,0)` ou `BIGINT` no Postgres, `i128` em Soroban). Zero uso de `float`/`Number` para quantias ou `uint64` IDs.
- **Imutabilidade contábil:** Lançamentos em `journal_entries` / `journal_lines` são *append-only*. Correções ocorrem apenas por lançamentos compensatórios auditáveis.
- **Consistência transacional:** Operações que alteram saldo ou alocam `muxed_id` executam em transações ACID no PostgreSQL com travas explícitas para eliminar *race conditions*.
- **Modelo de confiança explícito:** Documentação e API deixam explícito que o operador é custodial e que endereços `W...` não representam segregação patrimonial legal nem controle privado on-chain por usuário.
- **Observabilidade:** Logs estruturados (JSON) com `vault_id`, `request_id`, `tx_hash`, `ledger`, `event_id` e `muxed_id`.

---

## 6. Roteiro de Demonstração (Stellar Hacks — Full Orbit)

Fluxo de demonstração de ~5 minutos usando testnet real:

1. **Setup:** Mostrar um único contrato `OmnibusVault` (`C...`) implantado na testnet com política configurada (ex.: limite por tx = `50`, limite por janela = `80`).
2. **Onboarding sem deploy:** Provisionar Alice (`1001`), Bruno (`1002`) e Carla (`1003`) → gerar 3 endereços `W...` instantaneamente (zero transações on-chain).
3. **Depósitos reais:** Enviar ativos da testnet para os 3 endereços `W...` + 1 depósito direto para `C...` (sem muxed ID).
4. **Ingestão e contabilidade:** Mostrar o worker indexando `to_muxed_id`, creditando Alice/Bruno/Carla individualmente, isolando o depósito sem ID em *unassigned*, e provando que re-executar o worker não duplica nenhum crédito.
5. **Saques e políticas on-chain:**
   - Executar saque válido de Alice (`30`) → confirmado on-chain e liquidado no ledger;
   - Tentar saque acima do limite (`60`) → bloqueado pelo contrato Soroban;
   - Tentar saque que estoura o *velocity cap* da janela → bloqueado pelo contrato Soroban;
   - Disparar dois saques concorrentes acima do saldo de Bruno → apenas um passa.
6. **Reconciliação + Circuit Breaker:** Simular uma divergência controlada → rodar reconciliação → alerta aberto + vault entra em `paused` on-chain → novo saque é recusado pelo contrato até o `admin` resolver e despausar.

---

## 7. Riscos, Premissas e Mitigações

| Risco | Impacto | Mitigação |
| --- | --- | --- |
| Divergência no formato real do evento CAP-84 ou bug em versão do SDK | Alto | Executar **Protocol Spike (Fase 0)** no dia 1 antes de estruturar API/worker. |
| Carteiras externas ainda não validam prefixo `W...` | Médio | Posicionar MVP para transferências programáticas / SDKs atualizados (Protocol 30); documentar limitação de UX em carteiras legadas. |
| Retenção curta de eventos em Stellar RPC público | Médio | Persistir checkpoint contínuo; documentar retenção do RPC público como premissa do MVP e necessidade de nó próprio/backfill em produção. |
| Arquivamento de chaves de replay no Soroban | Alto | Combinar `valid_until_ledger` com `Temporary` storage cujo TTL cobre além da expiração da requisição. |
| Escopo excessivo para prazo de hackathon | Alto | Priorizar CLI operacional + API REST sólida + testes reais antes de qualquer UI web. |

