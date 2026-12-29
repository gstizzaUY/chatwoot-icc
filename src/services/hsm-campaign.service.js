/**
 * Motor genérico de campañas salientes de WhatsApp (MEJ-02).
 *
 * Reemplaza a los controladores que se copiaban para cada campaña. Una
 * campaña se describe con un objeto (ver `validateCampaign` y la
 * documentación de la ruta en src/routes/v2/hsm.routes.js) y se envía por
 * uno de dos proveedores:
 *
 *  - "sailbot":   API oficial de WhatsApp (Meta) a través de Sailbot. Solo
 *                 plantillas aprobadas por Meta (`template`), con variables y
 *                 cabecera opcional (imagen, documento o video).
 *  - "evolution": Evolution API (WhatsApp no oficial, instancia propia).
 *                 Texto libre (`text`), con imagen/documento/video opcional.
 *
 * En los textos y variables se puede usar {{campo}}: se reemplaza por el
 * valor del destinatario (name, first_name, last_name, email, phone o
 * cualquier otra propiedad que venga en el destinatario o en sus `variables`).
 *
 * Variables de entorno:
 *  - SAILBOT_HSM_AUTH      Credencial de Sailbot para plantillas ("Basic xxx"
 *                          o solo el base64). Obligatoria para provider sailbot.
 *  - SAILBOT_HSM_URL       Default: https://app.sailbot.biz/Bot-Server/api/messages/whatsapp-template
 *  - SAILBOT_HSM_FROM      Id del número emisor en Sailbot. Default: 587863384414365 (iChef)
 *  - EVOLUTION_APIKEY      Obligatoria para provider evolution.
 *  - EVOLUTION_API_URL     Default: https://evolution-evolution.5vsa59.easypanel.host
 *  - EVOLUTION_INSTANCE    Default: "iChef Center Wpp"
 *  - HSM_DEDUPE_TTL_MS     Ventana para no repetir campaña+teléfono. Default 24 h.
 *
 * Límites: la deduplicación y el estado de los envíos viven en memoria: se
 * pierden al reiniciar el HUB (BUG-08).
 */
import axios from 'axios';
import crypto from 'node:crypto';
import { normalizeUruguayanPhone } from '../utils/phone.utils.js';
import logger, { serializeError } from '../utils/logger.js';

const log = logger.child({ module: 'hsm-campaign' });

export const PROVIDERS = ['sailbot', 'evolution'];
export const MEDIA_TYPES = ['image', 'document', 'video'];
export const MAX_RECIPIENTS = 2000;
const DEFAULT_DELAY_MS = 1500;
const MIN_DELAY_MS = 300;
const MAX_JOBS_KEPT = 50;
const DEDUPE_TTL_MS = Number(process.env.HSM_DEDUPE_TTL_MS || 24 * 60 * 60 * 1000);

const sentRegistry = new Map(); // "campaña:teléfono" -> timestamp
const jobs = new Map(); // jobId -> estado del envío

// ------------------------------------------------------------------
// Destinatarios
// ------------------------------------------------------------------

/**
 * Pasa un destinatario (formato propio o lead de RD Station) a un formato
 * común: { phone, rawPhone, fields }.
 */
function normalizeRecipient(input) {
    const r = input && typeof input === 'object' ? input : { phone: input };
    const rawPhone = r.phone || r.mobile_phone || r.personal_phone || r.tele_movil || r.whatsapp || null;
    const name = r.name || [r.first_name, r.last_name].filter(Boolean).join(' ') || '';
    const firstName = r.first_name || String(name).trim().split(/\s+/)[0] || '';
    const fields = {
        ...r,
        ...(r.variables && typeof r.variables === 'object' ? r.variables : {}),
        name,
        first_name: firstName,
        email: r.email || '',
    };
    delete fields.variables;
    const phone = rawPhone ? normalizeUruguayanPhone(String(rawPhone)) : null;
    fields.phone = phone || rawPhone || '';
    return { phone, rawPhone, fields };
}

/** Reemplaza {{campo}} por el valor del destinatario (vacío si no existe). */
export function renderTemplate(value, fields) {
    if (typeof value !== 'string') return value;
    return value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key) => {
        const v = fields[key];
        return v === undefined || v === null ? '' : String(v);
    });
}

// ------------------------------------------------------------------
// Validación
// ------------------------------------------------------------------

/**
 * Valida y completa la configuración de una campaña.
 * Devuelve { campaign } o { errors: [...] }.
 */
export function validateCampaign(body = {}) {
    const errors = [];
    const c = {
        campaign: typeof body.campaign === 'string' ? body.campaign.trim() : '',
        provider: typeof body.provider === 'string' ? body.provider.trim().toLowerCase() : '',
        template: body.template,
        language: body.language,
        text: body.text,
        variables: body.variables,
        media: body.media || null,
        instance: body.instance,
        linkPreview: body.linkPreview !== false,
        delayMs: Math.max(MIN_DELAY_MS, Number(body.delayMs) || DEFAULT_DELAY_MS),
        dedupe: body.dedupe !== false,
        dryRun: body.dryRun === true,
    };
    const list = Array.isArray(body.recipients) ? body.recipients
        : Array.isArray(body.leads) ? body.leads : null;

    if (!c.campaign) errors.push('campaign: obligatorio (nombre corto de la campaña, se usa para no repetir envíos y en los logs)');
    if (!PROVIDERS.includes(c.provider)) errors.push(`provider: debe ser uno de ${PROVIDERS.join(', ')}`);
    if (!list || list.length === 0) errors.push('recipients (o leads): lista obligatoria con al menos un destinatario');
    else if (list.length > MAX_RECIPIENTS) errors.push(`recipients: máximo ${MAX_RECIPIENTS} por envío`);

    if (c.provider === 'sailbot') {
        if (!c.template || typeof c.template !== 'string') errors.push('template: obligatorio con provider sailbot (nombre de la plantilla aprobada en Meta)');
        if (c.text) errors.push('text: no se usa con sailbot; el texto lo define la plantilla');
        if (c.variables !== undefined && !Array.isArray(c.variables) && typeof c.variables !== 'object') {
            errors.push('variables: debe ser un objeto { nombre: valor } o una lista [{ nombre: valor }]');
        }
    }
    if (c.provider === 'evolution') {
        if (c.template) errors.push('template: no se usa con evolution; mandá el mensaje en text');
        if (!c.text && !c.media) errors.push('text: obligatorio con provider evolution (o al menos media)');
    }
    if (c.media) {
        if (typeof c.media !== 'object' || !c.media.url) errors.push('media.url: obligatorio si se manda media');
        else if (!MEDIA_TYPES.includes(c.media.type || 'image')) errors.push(`media.type: debe ser uno de ${MEDIA_TYPES.join(', ')}`);
    }

    if (errors.length) return { errors };
    c.recipients = list;
    return { campaign: c };
}

// ------------------------------------------------------------------
// Payloads por proveedor
// ------------------------------------------------------------------

/** Variables de Sailbot: lista de objetos de una sola clave, en orden. */
function buildSailbotVariables(c, fields) {
    const vars = [];
    if (c.media) {
        vars.push({ [`header_${c.media.type || 'image'}`]: renderTemplate(c.media.url, fields) });
    }
    if (Array.isArray(c.variables)) {
        for (const item of c.variables) {
            for (const [k, v] of Object.entries(item || {})) vars.push({ [k]: renderTemplate(v, fields) });
        }
    } else if (c.variables && typeof c.variables === 'object') {
        for (const [k, v] of Object.entries(c.variables)) vars.push({ [k]: renderTemplate(v, fields) });
    }
    return vars;
}

/** Lo que se enviaría a cada proveedor para un destinatario. */
export function buildRequest(c, recipient) {
    const { phone, fields } = recipient;
    if (c.provider === 'sailbot') {
        const body = {
            from: process.env.SAILBOT_HSM_FROM || '587863384414365',
            templateName: c.template,
            to: [{ contactPhone: phone, variables: buildSailbotVariables(c, fields) }],
        };
        if (c.language) body.language = c.language;
        return {
            url: process.env.SAILBOT_HSM_URL || 'https://app.sailbot.biz/Bot-Server/api/messages/whatsapp-template',
            body,
        };
    }
    const base = (process.env.EVOLUTION_API_URL || 'https://evolution-evolution.5vsa59.easypanel.host').replace(/\/+$/, '');
    const instance = encodeURIComponent(c.instance || process.env.EVOLUTION_INSTANCE || 'iChef Center Wpp');
    const text = renderTemplate(c.text || '', fields);
    if (c.media) {
        const body = {
            number: phone,
            mediatype: c.media.type || 'image',
            media: renderTemplate(c.media.url, fields),
            caption: text,
        };
        if (c.media.fileName) body.fileName = renderTemplate(c.media.fileName, fields);
        return { url: `${base}/message/sendMedia/${instance}`, body };
    }
    return { url: `${base}/message/sendText/${instance}`, body: { number: phone, text, linkPreview: c.linkPreview } };
}

function providerHeaders(provider) {
    if (provider === 'sailbot') {
        const auth = process.env.SAILBOT_HSM_AUTH;
        if (!auth) throw new Error('Falta la variable de entorno SAILBOT_HSM_AUTH');
        return { 'Content-Type': 'application/json', Authorization: auth.startsWith('Basic ') ? auth : `Basic ${auth}` };
    }
    const apikey = process.env.EVOLUTION_APIKEY;
    if (!apikey) throw new Error('Falta la variable de entorno EVOLUTION_APIKEY');
    return { 'Content-Type': 'application/json', apikey };
}

/** Verifica que estén las credenciales del proveedor (para fallar antes de empezar). */
export function checkProviderConfig(provider) {
    try {
        providerHeaders(provider);
        return null;
    } catch (err) {
        return err.message;
    }
}

// ------------------------------------------------------------------
// Preparación y envío
// ------------------------------------------------------------------

function dedupeKey(campaign, phone) {
    return `${campaign}:${phone}`;
}

function sentRecently(campaign, phone) {
    const ts = sentRegistry.get(dedupeKey(campaign, phone));
    return ts && Date.now() - ts <= DEDUPE_TTL_MS ? ts : null;
}

function cleanupRegistry() {
    const now = Date.now();
    for (const [k, ts] of sentRegistry) if (now - ts > DEDUPE_TTL_MS) sentRegistry.delete(k);
}
setInterval(cleanupRegistry, 60 * 60 * 1000).unref();

/**
 * Clasifica los destinatarios: a enviar, inválidos, repetidos en la lista y
 * ya enviados en esta campaña dentro de la ventana de deduplicación.
 */
export function prepareCampaign(c) {
    cleanupRegistry();
    const toSend = [];
    const skipped = [];
    const seen = new Set();
    for (const input of c.recipients) {
        const r = normalizeRecipient(input);
        if (!r.phone) {
            skipped.push({ rawPhone: r.rawPhone, email: r.fields.email || undefined, reason: 'invalid_phone' });
            continue;
        }
        if (seen.has(r.phone)) {
            skipped.push({ phone: r.phone, reason: 'duplicate_in_request' });
            continue;
        }
        seen.add(r.phone);
        const ts = c.dedupe ? sentRecently(c.campaign, r.phone) : null;
        if (ts) {
            skipped.push({ phone: r.phone, reason: 'already_sent', sentAt: new Date(ts).toISOString() });
            continue;
        }
        toSend.push(r);
    }
    return { toSend, skipped };
}

/** Vista previa (dryRun): no envía nada. */
export function previewCampaign(c) {
    const { toSend, skipped } = prepareCampaign(c);
    return {
        campaign: c.campaign,
        provider: c.provider,
        total: c.recipients.length,
        toSend: toSend.length,
        skipped: skipped.length,
        estimatedSeconds: Math.round((toSend.length * c.delayMs) / 1000),
        missingConfig: checkProviderConfig(c.provider),
        messages: toSend.map((r) => ({ phone: r.phone, request: buildRequest(c, r) })),
        skippedDetails: skipped,
    };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Arranca el envío en segundo plano y devuelve el estado inicial. */
export function startCampaign(c) {
    const { toSend, skipped } = prepareCampaign(c);
    const job = {
        id: crypto.randomUUID(),
        campaign: c.campaign,
        provider: c.provider,
        status: 'running',
        startedAt: new Date().toISOString(),
        finishedAt: null,
        total: c.recipients.length,
        toSend: toSend.length,
        sent: 0,
        failed: 0,
        skipped: skipped.length,
        details: [...skipped],
    };
    jobs.set(job.id, job);
    while (jobs.size > MAX_JOBS_KEPT) jobs.delete(jobs.keys().next().value);

    log.info({ jobId: job.id, campaign: c.campaign, provider: c.provider, total: job.total, toSend: job.toSend, skipped: job.skipped }, 'Campaña WhatsApp iniciada');

    const headers = providerHeaders(c.provider); // el controlador ya verificó que existan
    setImmediate(async () => {
        for (let i = 0; i < toSend.length; i++) {
            const r = toSend[i];
            const { url, body } = buildRequest(c, r);
            try {
                await axios.post(url, body, { headers, timeout: 30000 });
                sentRegistry.set(dedupeKey(c.campaign, r.phone), Date.now());
                job.sent += 1;
                job.details.push({ phone: r.phone, status: 'sent' });
            } catch (err) {
                job.failed += 1;
                const status = err.response?.status;
                job.details.push({ phone: r.phone, status: 'failed', httpStatus: status, error: err.response?.data?.message || err.message });
                log.warn({ jobId: job.id, campaign: c.campaign, phone: r.phone, httpStatus: status, err: serializeError(err) }, 'Falló un envío de la campaña');
            }
            if (i < toSend.length - 1) await sleep(c.delayMs);
        }
        job.status = 'finished';
        job.finishedAt = new Date().toISOString();
        log.info({ jobId: job.id, campaign: c.campaign, sent: job.sent, failed: job.failed, skipped: job.skipped }, 'Campaña WhatsApp terminada');
    });

    return job;
}

export function getJob(id) {
    return jobs.get(id) || null;
}
