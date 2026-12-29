# AGENTS.md - Backend API (iChef ICC App)

## Quick Start
```bash
npm run dev   # Start with nodemon (PORT env or default 4001)
npm start     # Production start
```

## Project Structure
- **Entry**: `app.js` (ES modules)
- **Legacy v1**: `routes/`, `controllers/`
- **v2 (current)**: `src/routes/v2/`, `src/controllers/`, `src/services/`, `src/clients/`, `src/middleware/`
- **AI Agents**: `src/agents/` — multi-agent orchestration system
- **Documentation**: `docs/` — unified technical docs

## Key Commands
- `npm run dev` - Dev server with nodemon on port 4001 (or PORT from .env)
- No test framework configured (`npm test` does nothing)
- No lint/typecheck scripts defined

## Environment
- Copy `.env.example` to `.env` before running
- Required vars: `CHATWOOT_URL`, `CHATWOOT_ACCOUNT_ID`, `API_ACCESS_TOKEN`
- **Critical for agents**: `OPENAI_API_KEY` (model: `gpt-4o-mini` via `OPENAI_MODEL`)
- Optional: `RDSTATION_*` credentials, `EVOLUTION_API_*`
- Rate limiting enabled by default; set `SKIP_RATE_LIMIT=true` in development
- `/api/v2/debug/*` (simulate messages, read conversations; no auth) is mounted only with `ENABLE_DEBUG_ROUTES=true`. Local only, never in production

## Integrations
- **Chatwoot**: Contact/conversation management + webhooks (message_created, conversation_status_changed)
- **RD Station**: CRM integration with OAuth2 auto-refresh
- **Evolution API**: WhatsApp (HSM campaigns)
- **OpenAI**: Multi-agent AI system (GPT-4o-mini) + Whisper-1 (audio transcription) + GPT-4o Vision (image analysis)

## AI Agents System (4 agents)
The multi-agent system intervenes in Chatwoot conversations in real-time and at close.
See `docs/AI_AGENTS_SYSTEM.md` for full technical documentation.

| Agent | Trigger | Output | Channels |
|-------|---------|--------|----------|
| **Nutridor** | Bot trigger message ("Como no ingresaste ninguna opción...") | Public messages to client (chat + info capture) | 78 |
| **Pre-Venta** | Client msg #1, then every 5 | Internal note (labels) with captured data + CRM changes (sales suggestions disabled) | 78,33,1,20,76,46,12,77,54 |
| **Post-Venta** | Client msg #1, then every 5 | Internal note (labels) with support diagnosis | 41,38 |
| **Resumen** | Conversation → resolved | Full analysis + CRM sync (note with 7 sections) | All |

Key files:
- `src/services/agent-orchestrator.service.js` — Central orchestrator
- `src/agents/base/BaseAgent.js` — Abstract base class (OpenAI + CRM sync)
- `src/agents/nutridor/NutridorAgent.js` — Only agent that sends public messages
- `src/constants/agent.constants.js` — Channel mapping, triggers, rate limits
- `src/config/inboxes.js` — **Single source of Chatwoot inbox IDs** (env: `CHATWOOT_INBOX_CENTER_WPP`=76, `CHATWOOT_INBOX_MARTY_WPP`=78, `CHATWOOT_INBOX_COMERCIAL_WPP`=77, `CHATWOOT_SELLER_OPPORTUNITIES_INBOX_ID`=68). Never hardcode inbox IDs elsewhere; validated against Chatwoot at startup (log only, `src/services/inbox-validation.service.js`). Also `EXPERIENCIAS_WPP`=38 and `MANUAL_WPP`=14
- `src/config/chatwoot.js` — **Single source of account, agent and team IDs** (`CHATWOOT_ACCOUNT_ID`=2; agents by role: `CHATWOOT_AGENT_VENTAS_ID`=14 Melany, `CHATWOOT_AGENT_CIERRE_COMERCIAL_ID`=30 Dayana, `CHATWOOT_AGENT_ONBOARDING_ID`=19 Neiff; teams `CHATWOOT_TEAM_VENTAS_ID`=2, `CHATWOOT_TEAM_SATISFACCION_ID`=4). Never hardcode them elsewhere; validated at startup like inboxes
- `scripts/reprocess-oportunidades.js` — Re-runs `/api/v2/oportunidad/abierta` logic for given emails/RD uuids (`--dry-run` supported; reuses open conversations)
- `src/services/shared/field-protection.service.js` — Business rules (never-downgrade, forward-only)
- `src/services/chatwoot-contact-lookup.service.js` — `findChatwootContact` / `createChatwootContact`: busca por email real + teléfono normalizado (también el teléfono dentro de un email ficticio `598…@email.com`); si email y teléfono apuntan a contactos distintos usa el del teléfono y loguea `DUPLICADO CHATWOOT` (unir a mano). Al crear, guarda el teléfono normalizado y si Chatwoot dice que ya existe, usa ese. Usado en `/api/v2/oportunidad/abierta` y `/api/rd-station/onboarding/:etapa`
- `src/services/contact-identity.service.js` — `resolveContactEmail`: email con el que se identifica un contacto en RD. Orden: email real de Chatwoot → email real de un contacto de RD (CRM v1 + Marketing) con el mismo teléfono, solo si hay uno (se guarda en Chatwoot) → ficticio existente → `598XXXXXXXX@email.com`. Evita duplicados en RD. Usado en eventos `conversation-opened` (webhook.controller) y `conversation-closed` (conversation-analysis). Logs en `logs/resumen` (teléfono con varios emails reales, email que no se pudo guardar en Chatwoot por duplicado)

## Webhook Endpoints
| Method | Endpoint | Purpose |
|--------|----------|---------|
| `POST` | `/api/v2/webhooks/chatwoot/message-created` | Triggers Nutridor/PreVenta/PostVenta agents |
| `POST` | `/api/v2/webhooks/chatwoot/conversation-status-changed` | Triggers Resumen agent (post-close analysis) |
| `POST` | `/api/v2/webhooks/chatwoot/analyze-conversation` | Manual analysis (testing) |
| `POST` | `/api/v2/webhooks/chatwoot/bulk-analyze` | Batch analysis |
| `POST` | `/api/v2/webhooks/rdstation/conversion` | RD Station conversion events |
| `POST` | `/api/v2/triggers/events` | Evento del Portal de Recetas (body con `eventName`; header `x-webhook-secret`) |
| `GET` | `/api/v2/health` | Health check |

## Trigger Engine (eventos del Portal de Recetas)
Motor configurable que detecta eventos (por `eventName` en el body de un único endpoint), acumula estado por email y dispara conversaciones según reglas.

- **Manual completo**: `docs/TRIGGERS.md` (configuración de reglas, plantillas, y cómo agregar eventos/campañas nuevos)
- **Config (editar acá combinaciones, eventos y mensajes)**: `src/services/triggers/trigger-rules.config.js`
  - `triggerConfig.enabled` — ON/OFF general leído de la env var `TRIGGERS_ENABLED` (`.env`, default `false` = no crea nada; endpoints responden 202)
  - `triggerEvents` — catálogo de eventNames conocidos (agregar eventos nuevos acá + regla; sin tocar rutas/controladores)
  - `triggerRules` — cada regla define `requiredEvents` (combinación), `repeatWindowMs` (0 = repite siempre; >0 = ventana), `action` (inbox/agente/team/reuseMode: `reopen` reutiliza abierta o reabre cerrada; `open` solo abierta; `new` crea siempre) y `note` (plantilla `{{campo}}` o función)
- **Endpoint único**: `POST /api/v2/triggers/events` con `eventName` en el body
- **Estado**: `src/services/triggers/trigger-store.js` — por email, persistido en `data/triggers_state.json`
- **Orquestador**: `src/services/triggers/trigger-engine.js` — registra evento, evalúa TODAS las reglas (independientes, pueden correr a la vez), dispara las cumplidas; eventos del mismo email se serializan (cola) para evitar carreras
- **Acciones**: `src/services/triggers/trigger-actions.js` — `createConversation` (busca/crea contacto en Chatwoot + RD Station, completa `tiene_ichef`/`id_robot`/`version_del_firmware`, reutiliza/reabre/crea conversación según `reuseMode`, nota privada, marca no leída)
- **Entrada**: `src/controllers/triggersEventos.controller.js` — adaptador HTTP (valida eventName+email → 202 → engine)

## Campañas de WhatsApp (envío genérico)
`POST /api/v2/hsm/send` (cabecera `x-api-key` = `HSM_API_KEY`) envía una campaña saliente definida en el body: `provider` `sailbot` (API oficial de Meta, plantilla aprobada + variables) o `evolution` (texto libre), `media` opcional (imagen/documento/video), `recipients` o `leads` de RD, `{{campo}}` por destinatario, `dryRun` para ver qué se enviaría. Responde 202 con `jobId`; estado en `GET /api/v2/hsm/send/:jobId`. No se crean controladores por campaña.
- **Propiedades y ejemplos:** `src/routes/v2/hsm.routes.js`. **Motor:** `src/services/hsm-campaign.service.js`.
- **Variables:** `HSM_API_KEY`, `SAILBOT_HSM_AUTH`, `SAILBOT_HSM_FROM`, `EVOLUTION_APIKEY`, `EVOLUTION_INSTANCE`.
- Dedupe campaña+teléfono 24 h y estado de los últimos 50 envíos en `data/hsm_state.json` (`HSM_STATE_FILE`): sobreviven a reinicios; a redeploys solo si `/app/data` es un volumen en Easypanel. Un envío cortado por un reinicio queda `interrupted`; repetir la petición manda solo a los que faltaban. Teléfonos de un envío en curso se saltan como `in_progress`.
- Aparte siguen `/api/v2/hsm/confirmacion-pedido-web` (WooCommerce) y `/api/rd-station/onboarding/hsm/starter-pack`.

## Demo Agendada (registro-demo)
`POST /api/rd-station/registro-demo` (V1, `controllers/rdStationControllers.js`) registra contacto + evento de conversión en RD Station y, además, abre/reutiliza una conversación de seguimiento en Chatwoot:
- **Canal:** inbox 76 (iChef Center Wpp, `INBOXES.CENTER_WPP`), assignee 14 (Melany Fulco), team 2 (ventas), etiqueta `demo`.
- **Política:** reutiliza la conversación abierta; si no, reabre la cerrada más reciente; si nunca existió, crea una nueva (`reopen`).
- **Nota privada** con detalles de la demo (nombre, email, teléfono, fecha/hora, local, dirección, origen) y conversación marcada como no leída.
- **Email:** si el contacto existente tiene email vacío o ficticio (`@email.com`), se actualiza con el email real de la demo (nunca sobreescribe un email real distinto).
- **Servicio:** `src/services/demo-conversation.service.js` (`openDemoConversation`).
- Un fallo de Chatwoot no rompe el registro del demo (responde 200 con `conversationId: null`).

## Oportunidad de referidos (programa de afiliados)
`POST /api/v2/affiliates/events` recibe los eventos del plugin WordPress `ichef-lover-leads`. Con `AFFILIATE_CREATE_DEAL_ENABLED=true` el hub crea la oportunidad del referido en RD CRM (`OP. Seller <Seller> - <referido>`, Iniciar Agendamiento, Branca, campaña `referidos-sellers`, 13 campos de Seller/Lover):
- **Alta con Seller `ichefcenter`** (por defecto): la crea y abre la conversación de ventas del inbox 76 (Melany).
- **Alta con otro Seller:** no crea; se crea al **confirmar** o **reasignar** el Seller desde wp-admin (Chatwoot del Seller + supervisión inbox 68).
- **`lead.seller_assigned` nunca crea**; con oportunidad abierta actualiza el Seller y deja nota "pasó de X a Y".
- La automatización de RD **no debe crear** oportunidades para referidos. Doc: `docs/AFFILIATE_EVENTS.md`. Servicio: `src/services/affiliate-opportunity.service.js`.

## Registro del Portal (register-contact)
`POST /api/conversations/register-contact` (V1, `controllers/registerContactController.js`): cuando un usuario se registra en el Portal de Recetas:
- **RD Station:** busca/crea/actualiza el contacto (por email o email ficticio del teléfono) + evento de conversión `registro-portal`. Protección anti-downgrade de `cf_tiene_ichef` (nunca pisa un "Sí" existente).
- **Chatwoot:** registra el contacto (sin conversaciones) con `tiene_ichef = "Sí"` (+ `id_robot`/`nickname` si vienen). Email ficticio → real si aplica. Servicio: `src/services/portal-contact.service.js`.
- **WordPress (Afiliado Lover):** alta idempotente vía API AffiliateWP (grupo 1 = Lovers; primero `GET ?search=<email>`, si no existe `POST /affwp/v1/affiliates`). Servicio: `src/services/affiliate.service.js` (doc: `docs/CONECTOR-PORTAL-AFILIADOS.md`).
- Chatwoot y WordPress corren en paralelo; sus fallos no rompen el registro.
- La respuesta se mantiene `200 "Event received"`; el estado va en headers `x-chatwoot-status` / `x-affiliate-status` y en `logs/portal.log` (fallos que requieren acción manual, ej. `existing_user_email`).

## Important Notes
- **RD Station:** usar solo `src/clients/rdstation.client.js` (`rdStationClient.marketing` para api.rd.services con token compartido y auto-refresh; `rdStationClient.crm` para la API v1 del CRM, base `/api/v1`). No crear otros clientes axios ni renovar el token por fuera.
- **Logs:** `src/utils/logger.js` (pino). `console.*` se redirige al logger desde `src/bootstrap/logging.js` (primer import de app.js) y cada log de una petición lleva `reqId` (cabecera `x-request-id`). Código nuevo: `logger.info({ datos }, 'mensaje')`. Variables `LOG_LEVEL` y `LOG_FORMAT` (json/pretty). No loguear configs ni errores crudos de axios (llevan tokens): usar `serializeError`.
- **Teléfonos:** usar solo `src/utils/phone.utils.js` (`normalizePhone` → `+598…`, `normalizeUruguayanPhone` → `598…`, `phoneToDoubleZeroFormats`, `isValidPhone`).
- Webhook auth tokens are deprecated; use rate limiting instead
- v2 endpoints use `/api/v2/` prefix (health at `/api/v2/health`)
- Processing is async — webhooks return 202 immediately; agents run via `setImmediate`
- Agents require `OPENAI_API_KEY` — without it, agents won't start (BaseAgent throws)
- Multimedia (audio/images) is processed via Whisper-1 and GPT-4o Vision; only client messages are processed
- Channel 78 (iChef Marty Wpp) has special Nutridor priority logic that blocks PreVenta when active
- Business rules are enforced in 3 layers: AI prompts → field-protection.service.js → CRM sync validation
- Check `docs/AI_AGENTS_SYSTEM.md` for complete architecture, flows, and debugging