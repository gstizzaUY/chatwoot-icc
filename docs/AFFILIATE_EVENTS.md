# Eventos de Afiliados — Hub

**Fase:** 1 (ingesta) + 3 (Sellers y leads).  
**Estado:** endpoint, store, handlers de Seller y `lead.created` implementados en local; asignación/reasignación queda para Fase 4.

## Endpoint

```http
POST /api/v2/affiliates/events
```

Headers:

```http
Content-Type: application/json
x-webhook-secret: <AFFILIATE_EVENTS_SECRET>
```

La autenticación usa `authenticateSharedSecret` con la variable
`AFFILIATE_EVENTS_SECRET`.

## Feature flag

```env
AFFILIATE_EVENTS_ENABLED=false
```

- `false`: responde `202` con `disabled: true` y no persiste ni procesa.
- `true`: registra el evento y lo procesa en background.

## Eventos internos aceptados

```text
seller.created
seller.updated
seller.lover_linked
lead.created
lead.seller_assigned
lead.seller_confirmed
lead.seller_reassigned
```

El evento debe incluir como mínimo:

```json
{
  "event_id": "lead:123:assigned:1800:2026-11-02T12:00:00Z",
  "event_name": "lead.seller_assigned",
  "source": "wordpress_admin",
  "occurred_at": "2026-11-02T12:00:00Z",
  "lead": {},
  "lover": {},
  "seller": {},
  "assignment": {}
}
```

`event_id` es obligatorio y es la clave de idempotencia.

## Respuestas

| Caso | HTTP | Resultado |
|---|---:|---|
| Evento aceptado | `202` | `accepted: true` |
| Evento duplicado en proceso/procesado | `202` | `duplicate: true` |
| Flag desactivado | `202` | `disabled: true` |
| Falta `event_id`, `event_name` o nombre inválido | `400` | Error de contrato |
| Secreto inválido | `401` | Error de autenticación |
| Error persistente | `500` | WordPress debe reintentar |

## Estado

```http
GET /api/v2/affiliates/events/:eventId
```

Mismo secreto. Devuelve el registro persistido para soporte e idempotencia.

## Persistencia

Por defecto:

```text
backend/data/affiliate-events.json
```

Configurable:

```env
AFFILIATE_EVENT_STORE_PATH=./data/affiliate-events.json
```

Estados:

```text
received
processing
pending_handler
processed
failed
```

En Fase 1 los handlers de negocio todavía no están implementados. Los eventos
quedan en `pending_handler` para poder reintentarlos en las fases siguientes.

## Handlers Fase 3

```text
seller.created
seller.updated
seller.lover_linked
  → upsert del Seller en RD Marketing
  → guarda datos del Lover asociado
  → NO modifica el contacto del Lover
  → NO crea deal

lead.created
  → upsert de C en RD Marketing
  → upsert de C en Chatwoot cuenta 2, sin conversación
  → actualiza cf_referido_por en C
  → actualiza cf_referidos en el Lover
  → envía el evento de conversión referido-portal
  → con AFFILIATE_CREATE_DEAL_ENABLED=true y Seller = ichefcenter:
    crea la oportunidad (ver "Oportunidad del referido")
  → con otro Seller: NO crea deal ni abre conversación
```

## Oportunidad del referido (AFFILIATE_CREATE_DEAL_ENABLED=true)

La automatización de RD Marketing **no debe crear oportunidades para los
referidos**: las crea el hub, con todos los campos del Seller y del Lover.

| Evento | Sin oportunidad abierta | Con oportunidad abierta |
|---|---|---|
| `lead.created` con ichefcenter | La crea | Completa sus campos |
| `lead.created` con otro Seller | Nada (espera al admin) | Nada |
| `lead.seller_confirmed` | La crea | Actualiza campos + nota |
| `lead.seller_reassigned` | La crea | Actualiza campos + nota "pasó de X a Y" + aviso al Seller anterior |
| `lead.seller_assigned` | Nada (nunca crea) | Actualiza campos + nota "pasó de X a Y" |

La oportunidad nace así:

- nombre `OP. Seller <nombre o usuario del Seller> - <nombre del referido>`
  (si después cambia el Seller, el nombre se actualiza; las oportunidades que
  no creó el hub conservan su nombre);
- embudo Agendamiento demo, etapa Iniciar Agendamiento
  (`AFFILIATE_DEAL_STAGE_ID`), responsable Branca (`AFFILIATE_DEAL_OWNER_ID`);
- campaña `referidos-sellers` y los 13 campos de `data/rd-affiliate-resources.json`;
- vinculada al contacto del CRM (buscado por email y por teléfono) o, si no
  existe, con un contacto nuevo creado en la misma llamada;
- nota en el CRM y contacto marcado como oportunidad en RD Marketing
  (conserva su etapa del ciclo de vida).

Conversaciones en Chatwoot:

- Seller ichefcenter: conversación de ventas del inbox 76 (Melany, equipo
  ventas, etiqueta `oportunidad`), con la misma lógica que
  `/api/v2/oportunidad/abierta`.
- Otro Seller: conversación en el Chatwoot del Seller + supervisión en el
  inbox 68.

Después de crear el deal, los pasos siguientes (nota, Marketing, Chatwoot) no
marcan el evento como fallido: un reintento crearía otra oportunidad. Si la
creación falla en `lead.created`, el evento queda procesado con
`rd_deal_error` y la oportunidad se crea al confirmar el Seller.

Con el flag en `false` se mantiene la estrategia anterior: se reutiliza el deal
que creó RD y, si no existe, el evento queda en `pending_handler`
(`existing_deal_not_found`).

## Archivos

```text
src/routes/v2/affiliate.routes.js
src/controllers/affiliateEvents.controller.js
src/services/affiliate-events.service.js
src/services/affiliate-event-store.service.js
src/services/affiliate-program.service.js
src/services/rd-affiliate.service.js
src/constants/affiliate.constants.js
```
