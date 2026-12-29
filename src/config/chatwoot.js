/**
 * Cuenta, agentes y equipos de Chatwoot usados por el HUB (MEJ-04).
 *
 * Única fuente de verdad junto con src/config/inboxes.js: NO escribir IDs de
 * cuenta, agente o equipo fijos en otros archivos. Los agentes se nombran por
 * su rol en los flujos, no por la persona: si cambia quien atiende, se cambia
 * la variable de entorno en Easypanel sin tocar código.
 *
 * Valores verificados el 2026-12-29 (GET /api/v1/accounts/2/agents y /teams):
 *   Agente 14 Melany Fulco    → ventas: demos, oportunidad abierta, referidos
 *   Agente 30 Dayana Da Silva → cierre comercial del onboarding (D+7)
 *   Agente 19 Neiff Cardozo   → onboarding, Comunidad Lovers, eventos del Portal
 *   Equipo 2 ventas · Equipo 4 satisfacción del cliente
 *
 * Al arrancar, src/services/inbox-validation.service.js comprueba que existan
 * (solo deja avisos en el log).
 */
import dotenv from 'dotenv';

dotenv.config();

const toId = (value, fallback) => {
    const parsed = Number.parseInt(value, 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

/** Cuenta principal de Chatwoot (iChef). */
export const CHATWOOT_ACCOUNT_ID = toId(process.env.CHATWOOT_ACCOUNT_ID, 2);

export const AGENTS = Object.freeze({
    VENTAS: toId(process.env.CHATWOOT_AGENT_VENTAS_ID, 14),
    CIERRE_COMERCIAL: toId(process.env.CHATWOOT_AGENT_CIERRE_COMERCIAL_ID, 30),
    ONBOARDING: toId(process.env.CHATWOOT_AGENT_ONBOARDING_ID, 19),
});

export const TEAMS = Object.freeze({
    VENTAS: toId(process.env.CHATWOOT_TEAM_VENTAS_ID, 2),
    SATISFACCION: toId(process.env.CHATWOOT_TEAM_SATISFACCION_ID, 4),
});

/** Nombre de la variable de entorno de cada valor (para los logs de validación). */
export const AGENT_ENV_VARS = Object.freeze({
    VENTAS: 'CHATWOOT_AGENT_VENTAS_ID',
    CIERRE_COMERCIAL: 'CHATWOOT_AGENT_CIERRE_COMERCIAL_ID',
    ONBOARDING: 'CHATWOOT_AGENT_ONBOARDING_ID',
});

export const TEAM_ENV_VARS = Object.freeze({
    VENTAS: 'CHATWOOT_TEAM_VENTAS_ID',
    SATISFACCION: 'CHATWOOT_TEAM_SATISFACCION_ID',
});
