/**
 * Adaptador HTTP del motor genérico de campañas de WhatsApp (MEJ-02).
 * La lógica está en src/services/hsm-campaign.service.js y la forma del
 * body está documentada en src/routes/v2/hsm.routes.js.
 */
import crypto from 'node:crypto';
import {
    validateCampaign,
    previewCampaign,
    startCampaign,
    checkProviderConfig,
    getJob,
} from '../services/hsm-campaign.service.js';

/**
 * Exige la cabecera x-api-key igual a HSM_API_KEY. Sin HSM_API_KEY
 * configurada el envío genérico queda apagado (503).
 */
export function requireHsmApiKey(req, res, next) {
    const expected = process.env.HSM_API_KEY;
    if (!expected) {
        return res.status(503).json({ success: false, error: 'Envío genérico deshabilitado: falta HSM_API_KEY en el servidor' });
    }
    const given = req.headers['x-api-key'];
    if (!given) return res.status(401).json({ success: false, error: 'Falta la cabecera x-api-key' });
    const a = Buffer.from(String(given));
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return res.status(403).json({ success: false, error: 'x-api-key inválida' });
    }
    next();
}

// POST /api/v2/hsm/send
export function sendCampaign(req, res) {
    const { campaign, errors } = validateCampaign(req.body);
    if (errors) return res.status(400).json({ success: false, errors });

    if (campaign.dryRun) {
        return res.status(200).json({ success: true, dryRun: true, ...previewCampaign(campaign) });
    }

    const missing = checkProviderConfig(campaign.provider);
    if (missing) return res.status(500).json({ success: false, error: missing });

    const job = startCampaign(campaign);
    return res.status(202).json({
        success: true,
        jobId: job.id,
        campaign: job.campaign,
        provider: job.provider,
        total: job.total,
        toSend: job.toSend,
        skipped: job.skipped,
        statusUrl: `/api/v2/hsm/send/${job.id}`,
    });
}

// GET /api/v2/hsm/send/:jobId
export function getCampaignStatus(req, res) {
    const job = getJob(req.params.jobId);
    if (!job) return res.status(404).json({ success: false, error: 'Envío no encontrado (los estados se pierden al reiniciar el HUB)' });
    return res.status(200).json({ success: true, ...job });
}
