import axios from 'axios';
import dotenv from 'dotenv';
import { INBOXES, INBOX_ENV_VARS } from '../config/inboxes.js';
import { AGENTS, TEAMS, AGENT_ENV_VARS, TEAM_ENV_VARS } from '../config/chatwoot.js';

dotenv.config();

/**
 * Valida al arrancar que los inboxes configurados en src/config/inboxes.js
 * existan en Chatwoot. No frena el arranque: solo deja avisos en el log.
 *
 * Motivo: si Chatwoot recrea un inbox, el ID cambia y los flujos que crean
 * conversaciones (oportunidad abierta, demo, onboarding) fallan en background
 * sin que nadie lo note desde RD Station.
 *
 * @returns {Promise<{ok: boolean, missing: Array, skipped?: string}>}
 */
export async function validateConfiguredInboxes() {
    const baseUrl = process.env.CHATWOOT_URL;
    const token = process.env.API_ACCESS_TOKEN;
    const accountId = process.env.CHATWOOT_ACCOUNT_ID || '2';

    if (!baseUrl || !token) {
        console.warn('[inboxes] Validación omitida: falta CHATWOOT_URL o API_ACCESS_TOKEN');
        return { ok: false, missing: [], skipped: 'missing_credentials' };
    }

    try {
        const resp = await axios.get(`${baseUrl}/api/v1/accounts/${accountId}/inboxes`, {
            headers: { api_access_token: token },
            timeout: 15000
        });
        const inboxes = resp.data?.payload || [];
        const byId = new Map(inboxes.map((inbox) => [Number(inbox.id), inbox]));

        const missing = [];
        for (const [key, id] of Object.entries(INBOXES)) {
            const inbox = byId.get(id);
            if (inbox) {
                console.log(`[inboxes] ✓ ${key}=${id} → "${inbox.name}" (${inbox.channel_type})`);
            } else {
                missing.push({ key, id, envVar: INBOX_ENV_VARS[key] });
                console.error(
                    `[inboxes] ✗ ${key}=${id} NO existe en Chatwoot (cuenta ${accountId}). ` +
                    `Revisar la variable ${INBOX_ENV_VARS[key]}.`
                );
            }
        }

        if (missing.length === 0) {
            console.log('[inboxes] Todos los inboxes configurados existen en Chatwoot');
        }

        // Agentes y equipos de src/config/chatwoot.js (MEJ-04)
        const headers = { api_access_token: token };
        const [agentsResp, teamsResp] = await Promise.all([
            axios.get(`${baseUrl}/api/v1/accounts/${accountId}/agents`, { headers, timeout: 15000 }),
            axios.get(`${baseUrl}/api/v1/accounts/${accountId}/teams`, { headers, timeout: 15000 })
        ]);
        const checks = [
            ['agente', AGENTS, AGENT_ENV_VARS, agentsResp.data || []],
            ['equipo', TEAMS, TEAM_ENV_VARS, teamsResp.data || []]
        ];
        for (const [kind, config, envVars, list] of checks) {
            const byIdItem = new Map(list.map((item) => [Number(item.id), item]));
            for (const [key, id] of Object.entries(config)) {
                const item = byIdItem.get(id);
                if (item) {
                    console.log(`[chatwoot] ✓ ${kind} ${key}=${id} → "${item.name}"`);
                } else {
                    missing.push({ key, id, envVar: envVars[key] });
                    console.error(`[chatwoot] ✗ ${kind} ${key}=${id} NO existe en Chatwoot (cuenta ${accountId}). Revisar la variable ${envVars[key]}.`);
                }
            }
        }
        return { ok: missing.length === 0, missing };
    } catch (err) {
        console.warn(
            `[inboxes] No se pudo validar inboxes contra Chatwoot (HTTP ${err.response?.status ?? 'N/A'}): ${err.message}`
        );
        return { ok: false, missing: [], skipped: 'request_failed' };
    }
}

export default validateConfiguredInboxes;
