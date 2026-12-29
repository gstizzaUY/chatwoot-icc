import express from 'express';
import confirmacionPedidoWeb from '../../controllers/confirmacionPedidoWeb.controller.js';
import { requireHsmApiKey, sendCampaign, getCampaignStatus } from '../../controllers/hsmCampaign.controller.js';

const router = express.Router();

/**
 * POST /api/v2/hsm/send
 *
 * Envío genérico de una campaña saliente de WhatsApp (por ejemplo desde
 * Postman). Lo que se manda en el body define cómo se envía. Motor:
 * src/services/hsm-campaign.service.js.
 *
 * Cabecera obligatoria: x-api-key: <HSM_API_KEY del servidor>
 *
 * Propiedades del body:
 *   campaign    (obligatorio) Nombre corto de la campaña, ej. "promo-verano-2027".
 *               No se repite el envío al mismo teléfono en la misma campaña
 *               durante 24 h (HSM_DEDUPE_TTL_MS).
 *   provider    (obligatorio) "sailbot"  = API oficial de WhatsApp (Meta) vía Sailbot:
 *                                          solo plantillas aprobadas.
 *                             "evolution" = Evolution API: texto libre.
 *   template    (sailbot, obligatorio) Nombre de la plantilla aprobada en Meta.
 *   variables   (sailbot, opcional) Variables de la plantilla, con el nombre
 *               que tienen en Meta. Objeto { "nombre": "{{name}}", "total": "1290" }
 *               o lista [{ "nombre": "..." }, ...] si importa el orden.
 *   language    (sailbot, opcional) Idioma de la plantilla, si Sailbot lo pide.
 *   text        (evolution, obligatorio salvo que haya media) Texto del mensaje.
 *               Con media, va como pie (caption).
 *   instance    (evolution, opcional) Instancia de Evolution. Default:
 *               EVOLUTION_INSTANCE o "iChef Center Wpp".
 *   linkPreview (evolution, opcional) false para no mostrar la vista previa
 *               de los links. Default true.
 *   media       (opcional) { "type": "image" | "document" | "video",
 *                            "url": "https://...", "fileName": "promo.pdf" }
 *               En sailbot es la cabecera de la plantilla (header_image,
 *               header_document o header_video): la plantilla tiene que
 *               tener ese tipo de cabecera. fileName es solo para evolution.
 *   recipients  (obligatorio) Lista de destinatarios:
 *               [{ "phone": "099123456", "name": "Ana", "email": "...", "cualquier_campo": "..." }]
 *               También acepta "leads" con el formato de RD Station
 *               (mobile_phone, personal_phone, name, email, ...). Máximo 2000.
 *               Cada destinatario puede traer "variables" propias, que se
 *               suman a sus campos para los {{...}}.
 *               Teléfonos de Uruguay en cualquier formato (099…, 99…, +598…);
 *               de otros países, con el código de país.
 *   delayMs     (opcional) Pausa entre mensajes en ms. Default 1500, mínimo 300.
 *   dedupe      (opcional) false para permitir reenviar a quien ya recibió esta
 *               campaña en las últimas 24 h.
 *   dryRun      (opcional) true = no envía: responde qué se mandaría a cada uno
 *               (teléfono normalizado y pedido al proveedor), inválidos y repetidos.
 *
 * {{campo}} en text, variables y media.url se reemplaza por el dato del
 * destinatario: name, first_name, last_name, email, phone o cualquier otra
 * propiedad suya. Si no existe queda vacío.
 *
 * Ejemplo Sailbot con imagen:
 * {
 *   "campaign": "promo-verano-2027",
 *   "provider": "sailbot",
 *   "template": "promo_verano",
 *   "media": { "type": "image", "url": "https://ichef.com.uy/promo.png" },
 *   "variables": { "nombre": "{{first_name}}" },
 *   "recipients": [{ "phone": "099123456", "name": "Ana Pérez" }],
 *   "dryRun": true
 * }
 *
 * Ejemplo Evolution solo texto:
 * {
 *   "campaign": "aviso-taller",
 *   "provider": "evolution",
 *   "text": "Hola {{first_name}}! Te esperamos el jueves en el taller.",
 *   "recipients": [{ "phone": "099123456", "name": "Ana" }]
 * }
 *
 * Respuestas: 200 con la vista previa (dryRun), 202 con { jobId, statusUrl }
 * (el envío sigue en segundo plano), 400 con la lista de errores del body,
 * 401/403 sin x-api-key o con una inválida, 500 si faltan las credenciales
 * del proveedor, 503 si el servidor no tiene HSM_API_KEY.
 *
 * Credenciales (variables de entorno del servidor): SAILBOT_HSM_AUTH,
 * SAILBOT_HSM_FROM, SAILBOT_HSM_URL, EVOLUTION_APIKEY, EVOLUTION_API_URL,
 * EVOLUTION_INSTANCE. Detalle en el servicio.
 */
router.post('/send', requireHsmApiKey, sendCampaign);

/**
 * GET /api/v2/hsm/send/:jobId
 *
 * Estado de un envío: enviados, fallidos, salteados y el detalle por
 * teléfono. Cabecera x-api-key. Se guardan los últimos 50 envíos en
 * data/hsm_state.json (HSM_STATE_FILE), así que sobreviven a un reinicio.
 *
 * status: "running", "finished" o "interrupted" (el HUB se reinició durante
 * el envío: repetir la misma petición manda solo a los que faltaban).
 * Motivos de salteo en details[].reason: invalid_phone, duplicate_in_request,
 * already_sent (misma campaña y teléfono dentro de HSM_DEDUPE_TTL_MS) e
 * in_progress (otro envío de la misma campaña lo está mandando ahora).
 */
router.get('/send/:jobId', requireHsmApiKey, getCampaignStatus);

/**
 * POST /api/v2/hsm/confirmacion-pedido-web
 *
 * Recibe notificación de nuevo pedido pagado desde el plugin
 * WooCommerce WhatsApp Events y envía un WhatsApp de confirmación
 * al cliente usando la plantilla HSM de utilidad "confirmacion_pedido_web"
 * a través de Sailbot (API oficial de WhatsApp).
 *
 * Variables del template (plantilla de utilidad con nombres explícitos):
 *   order_number, name, total, product
 *
 * Body esperado (viene del plugin WordPress):
 * {
 *   "event": "order_paid",
 *   "store": { "name", "url" },
 *   "order": { "id", "number", "status", "currency", "total" },
 *   "customer": { "name", "email", "phone" },
 *   "items": [ { "product_id", "name", "quantity", "total" } ],
 *   "created_at": "..."
 * }
 *
 * Responde con HTTP 202 inmediatamente y procesa en background
 * para evitar timeouts del plugin WordPress.
 */
router.post('/confirmacion-pedido-web', confirmacionPedidoWeb);

export default router;
