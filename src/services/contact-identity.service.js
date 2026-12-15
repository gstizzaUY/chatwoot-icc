/**
 * Resolución del email con el que se identifica un contacto en RD Station.
 *
 * RD Marketing identifica a cada contacto por su email. Cuando un contacto de
 * Chatwoot no tiene email (típico de WhatsApp), antes se armaba un email
 * ficticio con el teléfono (598XXXXXXXX@email.com) y RD creaba un contacto
 * nuevo aunque la persona ya existiera con su email real. Así nacían los
 * duplicados.
 *
 * Orden de resolución:
 *   1. Email real del contacto de Chatwoot.
 *   2. Email real de un contacto de RD (CRM + Marketing) con el mismo teléfono,
 *      solo si hay exactamente uno. Se guarda en Chatwoot para no volver a buscar.
 *   3. Email ficticio que ya tenga el contacto (Chatwoot o RD), para no crear otro.
 *   4. Email ficticio nuevo con el teléfono normalizado: 598XXXXXXXX@email.com.
 */

import rdStationClient from '../clients/rdstation.client.js';
import chatwootClient from '../clients/chatwoot.client.js';
import { generateEmailFromPhone, isFakeEmail, isValidEmail, normalizeEmail } from '../utils/email.utils.js';
import { normalizePhone } from '../utils/phone.utils.js';
import { logResumen } from '../utils/file-logger.utils.js';

const CACHE_TTL_MS = 10 * 60 * 1000;
const phoneCache = new Map(); // e164 -> { at, emails }

const isRealEmail = (email) => isValidEmail(email) && !isFakeEmail(normalizeEmail(email));

/**
 * Formatos en que el mismo teléfono puede estar guardado en el CRM
 * (el CRM busca por texto exacto).
 */
export function phoneVariants(e164) {
    const digits = e164.replace(/\D/g, '');
    const variants = new Set([`+${digits}`, digits]);
    if (digits.startsWith('598') && digits.length === 11) {
        const national = digits.slice(3); // 9XXXXXXX
        variants.add(`0${national}`);
        variants.add(national);
        variants.add(`+0${national}`);
        variants.add(`+5980${national}`);
    }
    return [...variants];
}

/**
 * Emails (en minúsculas, sin repetir) de los contactos de RD con ese teléfono.
 */
export async function findRdEmailsByPhone(e164) {
    const cached = phoneCache.get(e164);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.emails;

    const emails = new Set();
    const lookups = phoneVariants(e164).map(async (variant) => {
        const contacts = await rdStationClient.findCrmContactsByPhone(variant);
        for (const contact of contacts) {
            for (const { email } of contact.emails || []) {
                if (email) emails.add(normalizeEmail(email));
            }
        }
    });
    lookups.push((async () => {
        const contact = await rdStationClient.getContactByPhone(e164);
        if (contact?.email) emails.add(normalizeEmail(contact.email));
    })());

    const results = await Promise.allSettled(lookups);
    const failures = results.filter((r) => r.status === 'rejected');
    if (failures.length === results.length) {
        throw failures[0].reason;
    }

    const list = [...emails];
    phoneCache.set(e164, { at: Date.now(), emails: list });
    return list;
}

/**
 * Escribe en Chatwoot el email encontrado. Si otro contacto de Chatwoot ya
 * tiene ese email, Chatwoot lo rechaza: se deja en el log para unirlos a mano.
 */
async function writeEmailToChatwoot(contactId, email) {
    if (!contactId) return false;
    try {
        // Leer el contacto actual: Chatwoot reemplaza custom_attributes completo
        const contact = await chatwootClient.getContactById(contactId);
        if (!contact) return false;
        const current = contact.email ? normalizeEmail(contact.email) : null;
        if (current === email) return true;
        if (current && isRealEmail(current)) return false; // nunca pisar un email real
        await chatwootClient.updateContact(contactId, {
            email,
            custom_attributes: { ...(contact.custom_attributes || {}), email }
        });
        logResumen(`📧 Contacto Chatwoot ${contactId}: email actualizado a ${email} (encontrado en RD por teléfono)`);
        return true;
    } catch (error) {
        const detail = JSON.stringify(error.response?.data || error.message);
        logResumen(`⚠️ Contacto Chatwoot ${contactId}: no se pudo guardar ${email} (¿otro contacto de Chatwoot ya lo tiene? revisar duplicado): ${detail}`);
        return false;
    }
}

/**
 * Devuelve el email con el que hay que identificar al contacto en RD Station.
 *
 * @param {Object} params
 * @param {string} [params.email] - Email actual del contacto en Chatwoot
 * @param {string} [params.phone] - Teléfono del contacto en Chatwoot
 * @param {number} [params.chatwootContactId] - Para guardar el email encontrado
 * @param {boolean} [params.writeBack=true] - Guardar en Chatwoot el email encontrado/generado
 * @param {string} [params.context] - Texto para el log (ej. "open conv 123")
 * @returns {Promise<{email: string|null, origin: string, phone: string|null}>}
 *   origin: chatwoot | rd-phone | existing-fake | rd-fake | generated | none
 */
export async function resolveContactEmail({
    email,
    phone,
    chatwootContactId = null,
    writeBack = true,
    context = ''
} = {}) {
    const currentEmail = email && email !== 'null' ? normalizeEmail(email) : null;
    if (currentEmail && isRealEmail(currentEmail)) {
        return { email: currentEmail, origin: 'chatwoot', phone: normalizePhone(phone || '') };
    }

    const e164 = normalizePhone(phone || '');
    if (!e164) {
        // Teléfono que no se puede normalizar: comportamiento anterior (solo dígitos)
        const legacy = currentEmail || generateEmailFromPhone(phone || '');
        return { email: legacy, origin: currentEmail ? 'existing-fake' : (legacy ? 'generated' : 'none'), phone: null };
    }

    const digits = e164.replace(/\D/g, '');
    const standardFake = `${digits}@email.com`;
    const tag = context ? ` [${context}]` : '';

    let rdEmails = [];
    try {
        rdEmails = await findRdEmailsByPhone(e164);
    } catch (error) {
        logResumen(`⚠️ No se pudo buscar en RD por teléfono ${e164}${tag}: ${error.message}`);
    }

    const realEmails = rdEmails.filter(isRealEmail);
    if (realEmails.length === 1) {
        const found = realEmails[0];
        logResumen(`🔗 Teléfono ${e164} → ${found} (contacto existente en RD)${tag}`);
        if (writeBack) await writeEmailToChatwoot(chatwootContactId, found);
        return { email: found, origin: 'rd-phone', phone: e164 };
    }
    if (realEmails.length > 1) {
        logResumen(`⚠️ Teléfono ${e164} tiene varios emails reales en RD (${realEmails.join(', ')}); no se elige ninguno${tag}`);
    }

    if (currentEmail) {
        return { email: currentEmail, origin: 'existing-fake', phone: e164 };
    }

    const rdFakes = rdEmails.filter((e) => isFakeEmail(e));
    const reuse = rdFakes.includes(standardFake) ? standardFake : rdFakes[0];
    const chosen = reuse || standardFake;
    if (writeBack) await writeEmailToChatwoot(chatwootContactId, chosen);
    return { email: chosen, origin: reuse ? 'rd-fake' : 'generated', phone: e164 };
}

export default { resolveContactEmail, findRdEmailsByPhone, phoneVariants };
