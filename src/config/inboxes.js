/**
 * IDs de inboxes de Chatwoot (cuenta principal) usados por el HUB.
 *
 * Única fuente de verdad: NO escribir IDs de inbox fijos en otros archivos.
 * Cada valor se puede sobreescribir por variable de entorno (Easypanel) sin
 * tocar código si Chatwoot vuelve a recrear un inbox.
 *
 * Inboxes verificados el 2026-12-14 (GET /api/v1/accounts/2/inboxes):
 *   76 iChef Center Wpp     (Channel::Api)      — antes 34
 *   77 iChef Comercial Wpp  (Channel::Api)      — antes 48 (y 45)
 *   78 iChef Marty Wpp      (Channel::Whatsapp) — antes 23
 *   68 Sellers Oportunidades (Channel::Api)
 *   38 Experiencias iChef Wpp (Channel::Api) — onboarding, Comunidad Lovers, eventos del Portal
 *   14 Manual Wpp            (Channel::Api) — onboarding si el lead no trae inbox
 */
import dotenv from 'dotenv';

dotenv.config();

const toInboxId = (value, fallback) => {
    const parsed = Number.parseInt(value, 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

export const INBOXES = Object.freeze({
    CENTER_WPP: toInboxId(process.env.CHATWOOT_INBOX_CENTER_WPP, 76),
    MARTY_WPP: toInboxId(process.env.CHATWOOT_INBOX_MARTY_WPP, 78),
    COMERCIAL_WPP: toInboxId(process.env.CHATWOOT_INBOX_COMERCIAL_WPP, 77),
    SELLER_OPPORTUNITIES: toInboxId(process.env.CHATWOOT_SELLER_OPPORTUNITIES_INBOX_ID, 68),
    EXPERIENCIAS_WPP: toInboxId(process.env.CHATWOOT_INBOX_EXPERIENCIAS_WPP, 38),
    MANUAL_WPP: toInboxId(process.env.CHATWOOT_INBOX_MANUAL_WPP, 14)
});

/** Nombre de la variable de entorno de cada inbox (para logs de validación). */
export const INBOX_ENV_VARS = Object.freeze({
    CENTER_WPP: 'CHATWOOT_INBOX_CENTER_WPP',
    MARTY_WPP: 'CHATWOOT_INBOX_MARTY_WPP',
    COMERCIAL_WPP: 'CHATWOOT_INBOX_COMERCIAL_WPP',
    SELLER_OPPORTUNITIES: 'CHATWOOT_SELLER_OPPORTUNITIES_INBOX_ID',
    EXPERIENCIAS_WPP: 'CHATWOOT_INBOX_EXPERIENCIAS_WPP',
    MANUAL_WPP: 'CHATWOOT_INBOX_MANUAL_WPP'
});

export default INBOXES;
