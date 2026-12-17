# PRD — Vivaz Agentes WhatsApp sobre OpenBSP

Dec 17, 2026 · @diego

## Contexto e objetivo

A Vivaz vai vender agentes de IA no WhatsApp como serviço recorrente. Cada cliente ganha um número que responde perguntas sobre os dados dele (CRM, planilhas, ERP) e dispara relatórios agendados, sem nenhuma interface além do WhatsApp.

A base técnica é um fork do [OpenBSP API](https://github.com/matiasbattocchia/open-bsp-api): Supabase + Deno, multi-tenant por organização, API oficial da Meta, licença Unlicense. A Vivaz constrói por cima a camada que vende: tools por cliente, relatórios, controle de acesso e onboarding.

**Objetivo:** colocar um cliente novo no ar em até 1 dia útil, sem escrever código novo quando as integrações dele já existem no catálogo.

**Métricas de sucesso**

- Tempo de onboarding técnico por cliente (meta: menos de 1 hora de trabalho)
- Percentual de respostas sem erro de tool (meta: acima de 95%)
- Relatórios entregues no horário (meta: 100% em 5 dias úteis seguidos)

**Quem usa**

- **Operador Vivaz:** cadastra clientes, conecta tools, configura relatórios.
- **Usuários do cliente:** gestores e vendedores que perguntam e recebem relatórios no WhatsApp.

## Escopo do MVP

O MVP entrega um agente por cliente, só com leitura de dados, mais relatórios agendados, operado pela Vivaz via scripts.

**Dentro**

- Fork do OpenBSP com deploy no Supabase pela integração com o GitHub (push na `main` = deploy).
- WhatsApp Cloud API oficial, um número por cliente, registrado na WABA do próprio cliente.
- Um agente por cliente rodando Claude com tool use (o caminho técnico é decidido na Fase 0, ver Arquitetura).
- Catálogo de tools reutilizáveis: Google Sheets, webhook genérico do Make, HTTP genérico e um CRM (escolhido pelo cliente piloto: Bling, DataCrazy, HubSpot ou Odoo).
- Lista de números autorizados por cliente: só quem está nela aciona tools.
- Relatórios agendados e sob demanda, com envio por template fora da janela de 24h.
- Onboarding por script idempotente a partir de um arquivo `clients/<slug>.yaml`.
- Visualização de conversas pelo open-bsp-ui.

**Fora**

- Painel próprio de configuração (no MVP: scripts + Supabase Studio).
- Embedded Signup self-service e cobrança automática.
- Tools que escrevem em sistemas do cliente (entram na Fase 3, com confirmação no chat).
- Instagram, Slack e o canal não oficial de WhatsApp Web que o OpenBSP também suporta.

## Arquitetura

Tudo roda num único projeto Supabase: o OpenBSP cuida do canal (webhook, mensagens, envio) e a Vivaz pluga três peças novas ao lado, sem alterar o código original.

*Diagram: A Vivaz só adiciona código novo; o OpenBSP fica intacto (arquitetura · OpenBSP + camada Vivaz)*

Uma mensagem entra pelo `whatsapp-webhook`, é gravada em `messages`, e o trigger aciona o `agent-client`. O agente consulta o Claude e as tools da Vivaz, grava a resposta, e o trigger de saída manda o `dispatcher` enviar à Meta. O `report-runner` faz o mesmo caminho a partir de um agendamento, sem mensagem de entrada.

**Decisão da Fase 0: como o Claude roda o agente**

- **Opção A, agente nativo do OpenBSP:** usar o protocolo `chat-completions` ou `responses` do OpenBSP com a chave da Anthropic (`AgentExtra.api_key`) e o cliente MCP nativo apontando para `vivaz-tools-mcp`. Menos código; depende de o agente nativo suportar bem várias rodadas de tools com Claude.
- **Opção B, endpoint próprio:** uma Edge Function `vivaz-agent` que fala o mesmo protocolo que o `agent-client` espera e roda o loop de tool use com o SDK da Anthropic. Mais controle sobre prompt, memória e logs.

Critério: fica a A se ela passar no teste de 3 perguntas que exigem 2 ou mais tools seguidas; senão, B.

## Modelo de dados

As tabelas do OpenBSP ficam intocadas. Tudo que é da Vivaz entra em tabelas com prefixo `vivaz_`, ligadas a `organizations.id` e protegidas por RLS, para o fork continuar recebendo atualizações do projeto original.

**Do OpenBSP (usar, não alterar):** `organizations` (= cliente), `organizations_addresses` (= número de WhatsApp), `conversations`, `messages`, `agents`, `conversations_agents`, `api_keys`, `webhooks`, `logs`.

| Tabela | Para que serve | Campos principais |
| --- | --- | --- |
| `vivaz_clients` | Dados comerciais do cliente | `organization_id`, `slug`, `plano`, `status`, `contato`, `inicio` |
| `vivaz_authorized_users` | Quem pode acionar o agente | `organization_id`, `phone`, `nome`, `papel`, `escopos` |
| `vivaz_tool_connections` | Tools ligadas em cada cliente | `organization_id`, `tool_type`, `config` (jsonb, sem segredos), `secret_ref` (Vault), `enabled` |
| `vivaz_reports` | Relatórios agendados | `organization_id`, `nome`, `cron`, `timezone`, `prompt`, `tools`, `destinatarios`, `template_name`, `enabled` |
| `vivaz_report_runs` | Histórico de execuções | `report_id`, `started_at`, `status`, `output`, `error` |
| `vivaz_tool_runs` | Log de cada chamada de tool | `organization_id`, `conversation_id`, `tool`, `input`, `output_resumo`, `latencia_ms`, `status` |
| `vivaz_usage` | Consumo de tokens e mensagens por mês | `organization_id`, `mes`, `tokens_in`, `tokens_out`, `templates_enviados` |

Segredos (tokens de CRM, credenciais Google, token da WABA) ficam só no Supabase Vault. O `config` em jsonb guarda apenas IDs, URLs e opções.

## Requisitos funcionais

| ID | Requisito | Fase |
| --- | --- | --- |
| RF-01 | Mensagem de número autorizado é respondida pelo agente do cliente, usando as tools ligadas para aquele cliente. | 0–1 |
| RF-02 | Mensagem de número não autorizado recebe resposta padrão, não aciona tools e fica registrada. | 1 |
| RF-03 | Cada tool lê só as credenciais e os dados do próprio cliente; nenhuma consulta cruza organizações. | 1 |
| RF-04 | Relatório agendado roda no horário do `cron` (fuso America/Sao\_Paulo por padrão), consulta as tools e envia aos destinatários: template aprovado fora da janela de 24h, texto livre dentro dela. | 2 |
| RF-05 | Usuário pede um relatório cadastrado pelo chat (ex.: “manda o de vendas de ontem”) e recebe na hora. | 2 |
| RF-06 | “Falar com humano” pausa o agente naquela conversa e dispara um webhook para a Vivaz e para o contato do cliente. | 3 |
| RF-07 | Áudio, imagem e PDF recebidos são entendidos pelo agente (o OpenBSP já processa esses formatos). | 1 |
| RF-08 | Tool genérica do Make: chama o webhook do cenário com os parâmetros e devolve o JSON da resposta ao agente. | 1 |
| RF-09 | Script de onboarding cria ou atualiza cliente, número, agente, tools, usuários e relatórios a partir do YAML, sem duplicar nada se rodar duas vezes. | 1 |
| RF-10 | Toda chamada de tool fica em `vivaz_tool_runs`, consultável por cliente e por conversa. | 1 |
| RF-11 | Escopo por usuário: um vendedor vê só os próprios negócios; um gestor vê todos. | 3 |
| RF-12 | Tools de escrita (mover negócio, criar tarefa) só executam depois de o usuário confirmar no chat. | 3 |

## Onboarding de um cliente novo

No MVP o onboarding é manual do lado da Meta e automatizado do lado da Vivaz. O passo a passo da Meta segue o README do OpenBSP.

1. **Meta:** o cliente cria ou usa o Business Manager e a WABA dele e adiciona a Vivaz como parceira. Geramos um token de system user com as permissões `business_management`, `whatsapp_business_messaging` e `whatsapp_business_management`.
2. **Webhook:** o app da Vivaz assina a WABA do cliente, com callback em `/functions/v1/whatsapp-webhook` e os campos `messages`, `history`, `account_update` e `smb_message_echoes`.
3. **Segredos:** o token da WABA e as credenciais das tools (CRM, Google, URLs do Make) entram no Supabase Vault pelo script `npm run secrets -- <slug>`. Nunca vão para o YAML.
4. **Config:** criar `clients/<slug>.yaml` com número, `phone_number_id`, `waba_id`, prompt do agente, tools ligadas, usuários autorizados e relatórios.
5. **Aplicar:** `npm run onboard -- clients/<slug>.yaml` cria ou atualiza a organização, o endereço em `organizations_addresses`, o agente e as tabelas `vivaz_*`.
6. **Templates:** submeter os templates dos relatórios na Meta e esperar a aprovação, que pode levar horas ou dias.
7. **Teste:** `npm run smoke -- <slug>` simula uma pergunta, chama cada tool e roda cada relatório em modo dry-run.
8. **Go-live:** ativar os relatórios (`enabled = true`) e mandar ao cliente a mensagem de boas-vindas com exemplos de perguntas.

## Requisitos não funcionais e segurança

O agente expõe dados internos do cliente por WhatsApp, então isolamento e controle de acesso valem mais que qualquer funcionalidade.

- **Isolamento:** RLS em todas as tabelas `vivaz_*`; tools recebem só o `organization_id` da conversa e resolvem as credenciais a partir dele.
- **Segredos:** só no Vault. Nada de token em YAML, `.env` commitado ou log.
- **Idempotência:** deduplicar pelo ID da mensagem do WhatsApp; a Meta reenvia webhooks.
- **Latência:** resposta em até 15 s para perguntas com 1 ou 2 tools. Acima de 8 s, enviar um aviso curto de “consultando”.
- **Política da Meta:** desde 15/01/2026 a API proíbe chatbots de propósito geral. O prompt base restringe o agente ao negócio do cliente e recusa temas fora disso.
- **LGPD:** logs guardam resumo da saída das tools, não o dado bruto; retenção de mensagens configurável por cliente; termo de tratamento de dados no contrato.
- **Custo:** teto mensal de tokens por cliente em `vivaz_usage`, com alerta para a Vivaz em 80%.
- **Fork mergeable:** código da Vivaz só em `supabase/functions/vivaz-*`, `supabase/migrations/*_vivaz_*`, `scripts/` e `clients/`. Mudança em arquivo do OpenBSP só com justificativa no PR.
- **Observabilidade:** cada execução de agente, tool e relatório tem log com `organization_id`, duração e status.

## Fases e critérios de aceite

Quatro fases, cada uma só fecha quando o critério de aceite passa. As durações são estimativas.

1. **Fase 0, Fundação (cerca de 1 semana):** fork, deploy no Supabase, número de teste respondendo com Claude e decisão A ou B registrada em `docs/decisions/0001-agent-runtime.md`.
   - Aceite: uma mensagem enviada ao número de teste volta respondida em produção, com log visível.
2. **Fase 1, Tools e cliente piloto (cerca de 2 semanas):** tabelas `vivaz_*`, allowlist, tools de Sheets, Make, HTTP e um CRM, scripts `onboard`, `secrets` e `smoke`.
   - Aceite: o piloto responde certo a 10 perguntas de teste com dados reais, e um segundo cliente fictício sobe em menos de 1 hora só com YAML.
3. **Fase 2, Relatórios (cerca de 1 semana):** `vivaz_reports`, runner via pg\_cron, envio por template e pedido sob demanda.
   - Aceite: 5 dias úteis seguidos de relatório entregue no horário, com execuções em `vivaz_report_runs`.
4. **Fase 3, Operação:** handoff para humano, teto de custo, escopo por usuário e tools de escrita com confirmação.
   - Aceite: segundo e terceiro clientes pagantes no ar.

## Riscos e questões em aberto

**Riscos**

- **Projeto comunitário:** o OpenBSP pode desacelerar. Mitigação: fork próprio e código da Vivaz isolado em `vivaz-*`.
- **Agente nativo limitado:** o agente do OpenBSP pode não rodar bem Claude com várias rodadas de tools. Mitigação: opção B, um endpoint próprio.
- **Templates reprovados:** atrasam o go-live dos relatórios. Mitigação: modelos de template padronizados e já aprovados uma vez.
- **Custo de template por cliente:** a Meta cobra por template enviado. Repassar no preço do plano.
- **Instância hospedada:** o web.openbsp.dev tem cotas e guardaria dados de clientes fora da Vivaz. Usar só para testes.

**Questões em aberto**

- Qual é o cliente piloto e qual CRM ou ERP ele usa?
- O app da Meta fica em nome da Vivaz (rumo a Tech Provider) ou cada cliente cria o seu?
- Hospedar o open-bsp-ui no Vercel ou integrar a visão de conversas no HuB Vivaz?
- Preço: setup + mensalidade por número, com franquia de tokens e templates?

**Fontes:** [OpenBSP API no GitHub](https://github.com/matiasbattocchia/open-bsp-api)
