# Backend ZapERP — Documentação

> Atualizado: **2026-09-01** · branch `master` · fonte normativa = código + migrations.

---

## Começo rápido para IAs

**Leia primeiro:** [`AI_HANDOFF.md`](AI_HANDOFF.md) — contexto completo em uma página.  
**Análise técnica profunda:** [`ai-handoff/00-LEIA-PRIMEIRO.md`](ai-handoff/00-LEIA-PRIMEIRO.md) — inclusive a tabela **Estado das modularizações** (docs 19–24).

---

## Estrutura desta pasta

```
docs/
├── AI_HANDOFF.md               ← começa aqui: stack, módulos, fluxos, regras, riscos
├── README.md                   ← este arquivo (índice)
├── DOCUMENTATION_AUDIT.md     ← o que vale / o que foi apagado / o que não procurar
├── CHAT_ARQUITETURA_MODULAR.md ← estado **atual** do chat (arquivo/função)
│
├── ai-handoff/                 ← referência técnica completa
│   ├── 00-LEIA-PRIMEIRO.md    estado, limitações, ordem de leitura
│   ├── 01-ARQUITETURA.md      diagrama, camadas, HTTP, async
│   ├── 02-ESTRUTURA-DO-BACKEND.md  pastas, responsabilidades
│   ├── 03-BANCO-DE-DADOS.md   tabelas, migrations, multi-tenant, índices
│   ├── 04-MODULOS-E-REGRAS-DE-NEGOCIO.md  todos os módulos, regras, riscos
│   ├── 05-API-ENDPOINTS.md    inventário completo de rotas
│   ├── 06-WHATSAPP-ULTRAMSG-E-WEBHOOKS.md  fluxo de webhook, ACK, mídia
│   ├── 07-SOCKET-IO-E-TEMPO-REAL.md  salas, eventos, contrato
│   ├── 08-AUTENTICACAO-SEGURANCA-E-MULTITENANCY.md
│   ├── 09-JOBS-CRON-E-PROCESSAMENTOS.md  schedulers, worker disparo, fila
│   ├── 10-CONFIGURACAO-E-AMBIENTES.md  manifesto completo de env vars
│   ├── 11-TESTES-E-VALIDACAO.md
│   ├── 12-DEPLOY-E-OPERACAO.md  PM2, health, rollback, checklist
│   ├── 13-PROBLEMAS-CONHECIDOS-E-DIVIDA-TECNICA.md
│   ├── 14-DECISOES-TECNICAS.md  ADRs
│   ├── 15-GLOSSARIO.md
│   ├── 16-MAPA-DE-ARQUIVOS-CRITICOS.md  qual arquivo ler para cada tarefa
│   ├── 17-CHECKLIST-PARA-PROXIMA-IA.md
│   ├── 18-ANTI-PADROES-E-ARMADILHAS.md  armadilhas específicas desta codebase
│   ├── 19-ATENDIMENTO-SEM-RESPOSTA-MODULARIZACAO.md  plano/mapa do alerta sem resposta
│   ├── 20-DASHBOARD-MODULARIZACAO.md  quebra do dashboardController
│   ├── 21-ULTRAMSG-PROVIDER-MODULARIZACAO.md  adapter UltraMSG (pasta + shim)
│   ├── 22-AI-DASHBOARD-MODULARIZACAO.md  assistente IA `/ai/ask` (Sessão A feita; B pendente)
│   ├── 23-CHAT-CONTROLLER-MODULARIZACAO.md  chat HTTP (shim; lista/texto/PIX em controllers/chat)
│   ├── 24-WEBHOOK-INBOUND-MODULARIZACAO.md  inbound/ACK — fases 1–4 feitas; fase 5 em andamento (miolo do `receberZapi` no arquivo)
│   ├── 25-AUDITORIA-PROXIMOS-ALVOS.md      ranking (webhook P0 já tem o 24; disparo mapa = 27)
│   ├── 26-AUDITORIA-LEGIBILIDADE-CODIGO.md  o que é difícil p/ IA entender (JSDoc/headers); cluster DISPARO, ai×ia
│   ├── 26-WHAPI-TRIAGEM-INTERATIVA.md       triagem interativa Whapi (menu nativo; coexiste com chatbot texto)
│   ├── 27-DISPARO-MAPA.md                   mapa de código do DISPARO: fluxo worker→fila→send→hook, gates, tabelas, Etapas
│   └── 28-MULTIPLOS-NUMEROS-WHAPI.md        vários números WHAPI por empresa, feed unificado: estado atual, limitações, plano por etapas
│
└── reference/                  ← referência suplementar por domínio
    ├── PROJECT_RULES.md        regras do projeto (multi-tenant, segurança, padrões)
    ├── ADR-LEGACY-NAMING.md   nomenclatura legada zapi_* vs UltraMSG atual
    ├── PROTECAO-ENVIO.md      módulo de rate limit + opt-in (ATUALMENTE DESATIVADO)
    ├── SCRIPTS-CATALOG.md     catálogo de todos os scripts de manutenção em scripts/
    ├── chatbot-config-example.json  exemplo completo de config do chatbot de triagem
    ├── API-CHATS-QUERY.md     parâmetros de query de /chats
    ├── API-ENCAMINHAMENTO-MENSAGENS.md
    ├── API-HELPDESK-ICTHUS.md integração help desk externa
    ├── API-MESSAGES-ULTRAMSG.md  tipos de mensagem UltraMSG
    ├── API-SUPERVISAO-RELATORIO-DIARIO.md
    ├── CHATBOT-SETUP-GUIDE.md configuração do chatbot
    ├── FEATURE-FLAGS.md       flags e configuração operacional
    ├── HELPDESK-NOTIFICACOES.md
    └── TABELA-CONFIGS-OPERACIONAIS.md
```

---

## Guia de leitura por tarefa

| Tarefa | Leia |
|--------|------|
| Inventário de docs obsoletos / o que não procurar | `DOCUMENTATION_AUDIT.md` |
| Adicionar/alterar uma rota | `ai-handoff/05-API-ENDPOINTS.md` → controller relevante |
| Alterar banco (migration) | `ai-handoff/03-BANCO-DE-DADOS.md` |
| Trabalhar com webhooks UltraMSG | `ai-handoff/06-WHATSAPP-ULTRAMSG-E-WEBHOOKS.md` |
| Modularizar o adapter UltraMSG (`services/providers/ultramsg.js`) | `ai-handoff/21-ULTRAMSG-PROVIDER-MODULARIZACAO.md` |
| Eventos Socket.IO | `ai-handoff/07-SOCKET-IO-E-TEMPO-REAL.md` |
| Schedulers / jobs / worker | `ai-handoff/09-JOBS-CRON-E-PROCESSAMENTOS.md` |
| Variáveis de ambiente | `ai-handoff/10-CONFIGURACAO-E-AMBIENTES.md` |
| Deploy / operação | `ai-handoff/12-DEPLOY-E-OPERACAO.md` |
| Riscos e dívida técnica | `ai-handoff/13-PROBLEMAS-CONHECIDOS-E-DIVIDA-TECNICA.md` |
| **Encerrar conversa (manual, ausência, timeout do chatbot) — por que "não finalizava"** | `ai-handoff/32-ENCERRAMENTO-CONVERSA-GARANTIAS.md` |
| **Apagar conversa nos dois sentidos (ZapERP ↔ WhatsApp), anti-loop, varredura UltraMSG** | `ai-handoff/34-SINCRONIZACAO-EXCLUSAO-CONVERSA.md` |
| **Salvar/baixar mídia ("Salvar como…"), Content-Type por bytes, Content-Disposition** | `ai-handoff/35-AUDITORIA-MIDIA-SALVAR-COMO.md` |
| **Orçamento manual no ERP via API WM (plano de registro, decisões fechadas, o que não tocar)** | `ai-handoff/36-ORCAMENTO-WM-INTEGRACAO.md` |
| **Ranking gamificado de atendentes (regra de contagem = Supervisão, ciclos, anúncio único)** | `ai-handoff/42-RANKING-GAMIFICADO.md` |
| **Smart Status — disponibilidade/almoço/ausências dos atendentes, resposta automática, agendador** | `ai-handoff/44-SMART-STATUS-DISPONIBILIDADE.md` |
| **Follow-up Inteligente — acompanhamento automático dos orçamentos enviados, transparência em "última mensagem"** | `ai-handoff/45-FOLLOWUP-INTELIGENTE.md` |
| **Auditoria de limpeza do banco (tabelas/colunas sem uso, retenção, GRANTs quebrados)** | `ai-handoff/43-AUDITORIA-LIMPEZA-BANCO.md` + `scripts/diagnostico_limpeza_banco.sql` |
| **"Mostra enviada mas não foi" — `55` colado em número estrangeiro, `pending` eterno, tique que mente** | `ai-handoff/38-AUDITORIA-ENDERECO-DESTINO-CORROMPIDO.md` |
| **Contato aparece na busca ("Sem conversa") e dá erro ao abrir — tronco "0" antes do DDD** | `ai-handoff/39-AUDITORIA-CONTATO-NAO-ABRE-CONVERSA.md` |
| **Gargalos de escala: status que regride, áudio duplicado, ACK na conversa errada, cache/concorrência do inbound e mídia** | `ai-handoff/40-AUDITORIA-ESCALA-GARGALOS-2026-11-09.md` |
| **"Fica lento quando há fluxo de mensagens" — refetch de detalhe por mensagem recebida, badge que sumia, modo leve `?lista=1`** | `ai-handoff/41-REFETCH-POR-MENSAGEM-MODO-LEVE-2026-11-10.md` |
| **Contrato da API WM como recebido (openapi.yaml + 5 documentos, não editar)** | `wm/README.md` |
| Nomes "zapi" no código | `reference/ADR-LEGACY-NAMING.md` |
| Regras obrigatórias do projeto | `reference/PROJECT_RULES.md` |
| Módulo de Disparo (campanhas) — regras | `ai-handoff/04-MODULOS-E-REGRAS-DE-NEGOCIO.md` |
| Módulo de Disparo — **mapa de código** (worker/fila/send/gates/tabelas) | `ai-handoff/27-DISPARO-MAPA.md` |
| Autenticação / permissões | `ai-handoff/08-AUTENTICACAO-SEGURANCA-E-MULTITENANCY.md` |
| Qualquer mudança nova | `ai-handoff/17-CHECKLIST-PARA-PROXIMA-IA.md` |
| Evitar erros comuns de IAs | `ai-handoff/18-ANTI-PADROES-E-ARMADILHAS.md` |
| Modularizar alerta sem resposta | `ai-handoff/19-ATENDIMENTO-SEM-RESPOSTA-MODULARIZACAO.md` |
| Modularizar dashboard HTTP (`dashboardController`) | `ai-handoff/20-DASHBOARD-MODULARIZACAO.md` |
| Modularizar assistente IA (`aiDashboardService.js`) | `ai-handoff/22-AI-DASHBOARD-MODULARIZACAO.md` |
| Modularizar / editar chat HTTP (`chatController`) | `ai-handoff/23-CHAT-CONTROLLER-MODULARIZACAO.md` (entrada) + **`CHAT_ARQUITETURA_MODULAR.md`**. Fachada **já é shim** — não reextrair lista/texto/PIX |
| Modularizar webhook inbound/ACK (`webhookZapiController`) | `ai-handoff/24-WEBHOOK-INBOUND-MODULARIZACAO.md`. Helpers já em `controllers/webhookInbound/`. **Não** mover `receberZapi`/`statusZapi` sem ler. Não renomear o arquivo |
| Ranking de próximos alvos | `ai-handoff/25-AUDITORIA-PROXIMOS-ALVOS.md` |
| 2ª integração WhatsApp (Whapi Cloud) | `ai-handoff/25-WHAPI-SEGUNDA-INTEGRACAO.md` |
| **Vários números WHAPI por empresa (feed unificado)** | `ai-handoff/28-MULTIPLOS-NUMEROS-WHAPI.md` (estado atual, limitações, riscos, plano por etapas) |
| O que é difícil de a IA entender (JSDoc/headers, nomes) | `ai-handoff/26-AUDITORIA-LEGIBILIDADE-CODIGO.md` |
| Proteção de envio / rate limit / opt-in | `reference/PROTECAO-ENVIO.md` |
| Scripts de manutenção / diagnóstico / R2 | `reference/SCRIPTS-CATALOG.md` |

---

## Regra de manutenção

Ao alterar arquitetura, API, banco, integrações, sockets ou regras de negócio:  
**atualizar o documento correspondente no mesmo trabalho.**  
Marcar o que não puder confirmar como `NÃO CONFIRMADO` ou `PENDENTE DE VALIDAÇÃO`.
