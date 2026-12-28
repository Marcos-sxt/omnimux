# Stellar Muxed Accounts & Programmable Omnibus Infrastructure

> Consolidado técnico das discussões de 13 de julho e 18 de dezembro de 2026.
> Atualização: 27 de dezembro de 2026.
> Contexto: Stellar Hacks — Full Orbit | Status: proposta de arquitetura; validação prática pendente.

## 1. Resumo

A multiplexação de endereços na Stellar permite representar múltiplos destinatários lógicos por meio de uma única conta ou contrato subjacente. Cada destinatário recebe um identificador próprio, sem que seja necessário criar uma nova conta on-chain ou implantar um novo contrato.

O projeto **Programmable Omnibus Infrastructure** explora essa primitiva para fornecer infraestrutura financeira reutilizável a fintechs, exchanges, plataformas de pagamento e custodiantes. O objetivo é combinar endereços de depósito virtualizados, ativos agrupados em um vault Soroban, contabilidade individualizada, conciliação e políticas programáveis de movimentação.

A inovação pretendida não está simplesmente na geração dos endereços multiplexados, mas na camada operacional construída sobre eles.

## 2. Tipos de endereço

| Prefixo | Tipo | Composição | Saldo autônomo? |
| --- | --- | --- | --- |
| `G...` | Conta Stellar clássica | Chave pública Ed25519 | Sim, conforme os ativos mantidos pela conta |
| `M...` | Muxed account | Conta G + identificador uint64 | Não |
| `C...` | Contrato Soroban | Identificador do contrato | Pode manter ativos associados ao contrato |
| `W...` | Muxed contract address | Contrato C + identificador uint64 | Não |

Um identificador uint64 suporta valores entre 0 e 2⁶⁴ − 1. Existem, portanto, 2⁶⁴ combinações possíveis de identificadores por endereço base, embora a capacidade operacional real dependa da infraestrutura que os administra.

Endereços M e W não constituem entidades independentes de custódia. O identificador não é uma chave privada e não confere autoridade própria para movimentar ativos.

### 2.1 Muxed accounts clássicas

O modelo clássico permite que um custodiante atribua um endereço M distinto a cada beneficiário, mantendo os ativos na mesma conta G.

Exemplo conceitual:

```text
M(account_G, 1001) → cliente Alice
M(account_G, 1002) → cliente Bruno
M(account_G, 1003) → cliente Carla
```

Os fundos permanecem na conta G. O sistema do custodiante utiliza o identificador recebido para atribuir o crédito ao cliente. A autoridade de assinatura continua associada à conta subjacente, não ao identificador.

Esse foi o modelo discutido anteriormente no projeto OpenCustody em julho de 2026: conta omnibus, multisig nativo, ledger interno, indexação e conciliação.

### 2.2 Muxed contract addresses — CAP-84

A CAP-84 estende a multiplexação aos contratos Soroban no Protocol 30, introduzindo a representação de endereços W.

Conceitualmente:

```text
W = StrKey(contract_id, muxed_id)
```

Na função de transferência de um Stellar Asset Contract (SAC), o endereço W pode ser utilizado como destino. A transferência credita o contrato C subjacente, enquanto o identificador de multiplexação é propagado no evento de movimentação por meio de `to_muxed_id`.

A aplicação pode, então, identificar o beneficiário e atualizar sua contabilidade. A criação de um endereço W é uma operação de codificação off-chain; não exige implantação de contrato ou transação individual.

Não se deve assumir que um endereço W:

- Possui saldo de token independente.
- Assina transações ou autentica o beneficiário por si só.
- Pode ser utilizado indistintamente em qualquer parâmetro do tipo Address.
- Dispara automaticamente um callback no contrato receptor.
- É aceito por todos os tokens, SDKs, carteiras ou provedores.

Referência primária: [CAP-84 — Muxed Contract Addresses](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0084.md).

## 3. Modelo financeiro omnibus

Uma conta omnibus concentra os ativos de diversos beneficiários em uma única estrutura de custódia. Os direitos de cada beneficiário são registrados separadamente.

| Beneficiário | Identificador | Saldo contábil ilustrativo |
| --- | ---: | ---: |
| Alice | 1001 | 100 USDC |
| Bruno | 1002 | 250 USDC |
| Carla | 1003 | 650 USDC |
| Total | | 1.000 USDC |

O vault controla 1.000 USDC; o ledger atribui a cada beneficiário seu respectivo saldo. Nesse exemplo simplificado, não há depósitos não atribuídos, taxas ou saques pendentes.

```mermaid
flowchart LR
    A["Alice — W / 1001"] --> V["Omnibus Vault — C"]
    B["Bruno — W / 1002"] --> V
    C["Carla — W / 1003"] --> V
    V --> E["Eventos do token"]
    E --> I["Ingestão e atribuição"]
    I --> L["Ledger PostgreSQL"]
    L --> R["Conciliação e API"]
    P["Políticas de saque"] --> V
```

A multiplexação é uma solução de identificação operacional, não uma prova de segregação patrimonial, privacidade ou solvência individual.

## 4. Arquitetura proposta

A arquitetura selecionada é um monólito modular com worker separado, evitando complexidade de microsserviços no MVP.

| Componente | Tecnologia | Responsabilidade |
| --- | --- | --- |
| Omnibus Vault | Rust, Soroban | Controle dos ativos compartilhados e políticas de payout |
| Virtual Account Manager | TypeScript, Stellar SDK | Provisionar identificadores e codificar endereços W |
| Reconciliation Engine | TypeScript, PostgreSQL | Consumir eventos, registrar movimentações, comparar saldos |
| API | Node.js, NestJS | Expor operações de beneficiários, depósitos e saques |
| Operations Console | React/Next.js ou CLI | Inspecionar contas, transações, divergências e políticas |
| SDK | TypeScript | Facilitar integração por aplicações externas, após o núcleo funcionar |

### 4.1 Provisionamento

1. Criar um beneficiário no sistema.
2. Alocar um muxed ID único no contexto do vault, de forma transacional.
3. Codificar a combinação do contrato base e do identificador.
4. Persistir a relação entre rede, vault, ID e beneficiário.
5. Retornar o endereço W ao cliente.

Identificadores desativados não devem ser reutilizados. Em TypeScript, use bigint internamente e strings decimais na fronteira JSON; JavaScript Number não representa toda a faixa de uint64 com precisão.

### 4.2 Depósitos

1. O cliente recebe um endereço W e envia um ativo suportado.
2. O SAC credita o saldo do vault base.
3. O worker consome o evento da Stellar RPC.
4. O evento é validado por rede, contrato do ativo, destinatário, valor e identificador.
5. O ledger registra o crédito do beneficiário de maneira idempotente.
6. O checkpoint de ingestão avança somente quando a cobertura correspondente está persistida.

Transferências ao endereço C sem um identificador, ou com identificador desconhecido, devem ser classificadas como não atribuídas. Não se deve adivinhar o beneficiário.

### 4.3 Ledger de dupla entrada

O ledger é append-only. Valores são armazenados em unidades inteiras do ativo, sem uso de ponto flutuante.

Exemplo: Alice deposita 100 unidades e solicita saque de 30.

| Evento | Débito | Crédito | Valor |
| --- | --- | --- | ---: |
| Depósito confirmado | Ativo do vault | Passivo disponível de Alice | 100 |
| Reserva para saque | Passivo disponível de Alice | Passivo reservado de Alice | 30 |
| Saque confirmado | Passivo reservado de Alice | Ativo do vault | 30 |
| Se o saque falhar definitivamente, em vez de confirmar | Passivo reservado de Alice | Passivo disponível de Alice | 30 |

As duas últimas linhas são desfechos alternativos para a mesma reserva. O saldo disponível final é 70 se houver pagamento confirmado, ou 100 se houver falha definitiva e liberação da reserva.

Invariantes:

- Débitos e créditos se equilibram por lançamento, vault e ativo.
- Um evento de depósito não gera dois créditos iniciais.
- Nenhum beneficiário gasta mais que o saldo disponível.
- Ações concorrentes não criam reservas acima do saldo.
- Uma reserva só é finalizada ou liberada uma vez.
- Correções são realizadas com lançamentos compensatórios auditáveis.

### 4.4 Saques programáveis

O off-chain reserva o valor antes de solicitar o payout. O contrato Soroban valida a autorização do operador e aplica as regras de movimentação.

Políticas mínimas propostas:

- Ativo e valor válidos.
- Limite máximo por payout.
- Autorização explícita.
- Identificador estável de solicitação e proteção de replay.
- Registro de eventos de payout para finalização contábil.

Em caso de resultado incerto, o sistema deve reconciliar a tentativa com a blockchain antes de liberar o valor reservado ou iniciar nova tentativa. A proteção de replay também precisa considerar TTL e arquivamento de estado no Soroban.

A CAP-71 (autenticação delegada) permanece como extensão P1, condicionada à validação da infraestrutura e da compatibilidade do SDK. O uso de autorização convencional do Soroban não comprova implementação da CAP-71.

### 4.5 Conciliação

A reconciliação compara, para cada ativo e vault, o saldo on-chain observado com o ativo registrado no ledger no mesmo checkpoint.

```text
divergência = saldo on-chain observado − saldo contábil do ativo
```

O ledger também precisa demonstrar a correspondência entre seus ativos e passivos, incluindo valores disponíveis, reservas e depósitos não atribuídos, considerados os demais fluxos que o modelo suporta.

Uma divergência deve gerar um registro operacional e uma investigação, não um lançamento automático para ocultá-la. A identidade de eventos deve ser mais específica que o hash da transação, pois uma única transação pode emitir múltiplos eventos.

## 5. Por que a CAP-84 importa?

- Permite atribuir depósitos a destinatários lógicos sem implantar um contrato por beneficiário.
- Integra a identificação de destinatários à semântica de transferências compatíveis com muxed contracts.
- Viabiliza a combinação de um vault compartilhado com regras de payout implementadas em Soroban.
- Reduz o número de instâncias de vault, em comparação com um modelo de um vault por cliente.
- Pode facilitar a integração de fintechs, custodiantes, exchanges e PSPs que já utilizam ledgers internos.

O modelo omnibus já existia antes da CAP-84; o diferencial é sua extensão aos contratos Soroban e a infraestrutura financeira integrada. A redução de custos de transação, a escalabilidade efetiva e o ganho operacional precisam ser demonstrados por benchmarks.

## 6. Escopo do MVP e critérios de aceite

### P0 — Obrigatório

- [ ] Validar uma transferência SAC real para endereço W em testnet.
- [ ] Implantar um único vault Soroban e provisionar pelo menos três beneficiários.
- [ ] Demonstrar depósitos reais identificados por muxed IDs distintos.
- [ ] Confirmar saldo agregado do vault e saldos contábeis individuais.
- [ ] Reexecutar a ingestão sem duplicar créditos.
- [ ] Demonstrar depósito não atribuído e seu tratamento explícito.
- [ ] Demonstrar reserva e payout autorizado.
- [ ] Demonstrar rejeição de payout sem autorização e acima do limite.
- [ ] Testar saques simultâneos e recuperação após falha de processamento.
- [ ] Reconciliar os saldos e detectar uma divergência controlada.
- [ ] Entregar instruções reproduzíveis, testes e evidências de execução.

### P1 — Extensões

- SDK tipado e console aprimorado.
- CAP-71 para autorização delegada, se houver benefício concreto.
- Benchmarks de provisionamento, ingestão e replay.
- Políticas adicionais e métricas operacionais.

### Fora de escopo

Fundos reais em mainnet, KYC/KYB, fiat on/off-ramps, custódia de produção, cross-chain, yield, token próprio e provas ZK sem necessidade demonstrada.

## 7. Primeira ação: protocol spike

Antes de desenvolver a infraestrutura completa:

1. Confirmar a versão de protocolo da rede e as versões compatíveis do Stellar CLI e SDKs.
2. Implantar um contrato mínimo de teste.
3. Selecionar um SAC financiável na testnet (USDC de teste ou XLM SAC como fallback).
4. Codificar e decodificar dois endereços W que apontem ao mesmo C.
5. Executar transferências reais para ambos.
6. Inspecionar a resposta RPC e confirmar o identificador, valor, emissor do evento, destino base, ledger e sucesso da transação.
7. Consultar o saldo agregado e confirmar que os endereços W não correspondem a saldos independentes.
8. Executar um payout autorizado e verificar a rejeição de um payout não autorizado.
9. Registrar versões, hashes de transação, IDs de contrato, amostras de eventos e limitações em `docs/protocol-spike.md`.

**Go/no-go:** não tratar o fluxo CAP-84 como validado até existir evidência de transferências reais e identificação correta dos destinatários. Testes locais e mocks devem permanecer separados das evidências de testnet.

## 8. Modelo de confiança e limitações

A proposta é uma referência de infraestrutura para um operador financeiro. Não é uma solução de custódia trustless ou não custodial por definição.

O operador controla a associação entre beneficiários e IDs, mantém o ledger e autoriza os payouts conforme as políticas do contrato. A verificação agregada de saldo não basta para comprovar atribuição individual correta. Um vault compartilhado também não oferece segregação patrimonial automática.

A implementação de produção exigiria trabalho adicional com segurança, governança de chaves, recuperação, auditoria, políticas operacionais e eventuais requisitos regulatórios aplicáveis.

## 9. Histórico e decisão

- **13/07/2026:** estudo de muxed accounts clássicas e ledger omnibus no OpenCustody; multisig nativo e custódia centralizada como abordagem inicial.
- **18/12/2026:** no Stellar Hacks: Full Orbit, seleção da Programmable Omnibus Infrastructure baseada na CAP-84.
- **Decisão registrada:** validar CAP-84 na testnet primeiro; implementar o vault, ingestão, journal e conciliação em seguida; CAP-71 como extensão posterior.

A direção estratégica é construir uma camada reutilizável de operações financeiras sobre smart accounts compartilhadas, e não apenas demonstrar que endereços W podem ser gerados.

## 10. Referências

### Documentos anteriores

- [programmable-omnibus-research.md](https://chatgpt.com/library?file_id=libfile_6acb3f5848948191aed822a60998c170&account_id=personal) — contexto de mercado, pesquisa de alternativas e justificativa estratégica.
- [programmable-omnibus-master-prompt.md](https://chatgpt.com/library?file_id=libfile_cc3bf03e2d588191a7968f1aee75037c&account_id=personal) — escopo, arquitetura e instruções para o agente de implementação.

### Documentação técnica

- [CAP-84 — Muxed Contract Addresses](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0084.md)
- [CAP-67 — Unified asset events](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0067.md)
- [CAP-71 — Soroban authentication](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0071.md)
- [Protocol 30 — Bell upgrade guide](https://stellar.org/blog/developers/bell-protocol-30-upgrade-guide)
- [Soroban Rust SDK v30 releases](https://github.com/stellar/rs-soroban-sdk/releases)
- [JavaScript SDK — CAP-84 support](https://github.com/stellar/js-stellar-sdk/issues/1558)

---

Este documento consolida a proposta anterior e acrescenta exemplos contábeis e critérios de verificabilidade. Não representa uma implementação executada, auditoria ou comprovação de funcionamento em testnet.
