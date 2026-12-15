/**
 * Búsqueda y creación de contactos en Chatwoot sin generar duplicados.
 *
 * Problemas que resuelve (caso María Noel Almada, 30/11/2026):
 * - El teléfono venía de RD en formatos locales ("098…", "+098…", "+598 098…")
 *   y se buscaba tal cual: Chatwoot guarda +598…, así que no lo encontraba.
 * - Un lead con email ficticio (598XXXXXXXX@email.com) y sin teléfono se creaba
 *   de nuevo aunque el teléfono estuviera dentro del email.
 * - Si el email apuntaba a un contacto y el teléfono a otro, se elegía uno sin avisar.
 *
 * Regla: si email real y teléfono apuntan a contactos distintos, se usa el del
 * teléfono (es el que tiene el canal de WhatsApp) y se deja en el log
 * "DUPLICADO CHATWOOT" para unirlos a mano.
 */

import chatwootClient from '../clients/chatwoot.client.js';
import { isFakeEmail, normalizeEmail } from '../utils/email.utils.js';
import { normalizePhone } from '../utils/phone.utils.js';
import { logResumen } from '../utils/file-logger.utils.js';

const log = (message) => {
    console.log(message);
    logResumen(message);
};

/**
 * Teléfono E164 contenido en un email ficticio (598XXXXXXXX@email.com o 09XXXXXXX@email.com).
 */
export function phoneFromFakeEmail(email) {
    const match = /^(\d{8,15})@email\.com$/i.exec((email || '').trim());
    if (!match) return null;
    const digits = match[1];
    return digits.startsWith('0') ? normalizePhone(digits, 'UY') : normalizePhone(`+${digits}`);
}

/**
 * Email y teléfono normalizados de un lead/contacto.
 * @returns {{ email: string|null, realEmail: string|null, fakeEmail: string|null, phone: string|null }}
 */
export function normalizeIdentity({ email, phone, country = 'UY' } = {}) {
    const cleanEmail = email && email.includes('@') ? normalizeEmail(email) : null;
    const fake = cleanEmail && isFakeEmail(cleanEmail) ? cleanEmail : null;
    const real = cleanEmail && !fake ? cleanEmail : null;
    const e164 = (phone ? normalizePhone(String(phone), country) : null) || phoneFromFakeEmail(fake);
    return { email: cleanEmail, realEmail: real, fakeEmail: fake, phone: e164 };
}

async function filterContacts(attributeKey, value) {
    const resp = await chatwootClient.client.post('/contacts/filter', {
        payload: [{ attribute_key: attributeKey, filter_operator: 'equal_to', values: [value], query_operator: null }]
    });
    return resp.data?.payload || [];
}

async function findByEmail(email) {
    if (!email) return null;
    const matches = await filterContacts('email', email);
    return matches[0] || null;
}

async function findByPhone(e164) {
    if (!e164) return null;
    const matches = await filterContacts('phone_number', e164);
    if (matches.length > 0) return matches[0];
    // Respaldo: búsqueda de texto por dígitos (teléfonos guardados con otro formato)
    const digits = e164.replace(/\D/g, '');
    const found = await chatwootClient.searchContacts(digits);
    return found.find((c) => (c.phone_number || '').replace(/\D/g, '') === digits) || null;
}

/**
 * Busca el contacto de Chatwoot que corresponde a un email/teléfono.
 *
 * @param {Object} params
 * @param {string} [params.email]
 * @param {string} [params.phone] - En cualquier formato; se normaliza
 * @param {string} [params.country] - ISO del país para normalizar (default UY)
 * @param {string|number} [params.legacyId] - custom_attributes.id (id de RD), último recurso
 * @param {string} [params.context] - Texto para el log
 * @returns {Promise<{ contact: Object|null, matchedBy: string|null, identity: Object }>}
 */
export async function findChatwootContact({ email, phone, country = 'UY', legacyId = null, context = '' } = {}) {
    const identity = normalizeIdentity({ email, phone, country });
    const tag = context ? `[${context}] ` : '';

    const [byEmail, byPhone] = await Promise.all([
        findByEmail(identity.realEmail),
        findByPhone(identity.phone)
    ]);

    if (byEmail && byPhone && byEmail.id !== byPhone.id) {
        log(`🔁 DUPLICADO CHATWOOT ${tag}email ${identity.realEmail} → #${byEmail.id} / teléfono ${identity.phone} → #${byPhone.id}. Se usa #${byPhone.id} (teléfono); unir a mano.`);
        return { contact: byPhone, matchedBy: 'phone', identity, duplicateOf: byEmail };
    }
    if (byPhone) return { contact: byPhone, matchedBy: 'phone', identity };
    if (byEmail) return { contact: byEmail, matchedBy: 'email', identity };

    const byFake = await findByEmail(identity.fakeEmail);
    if (byFake) return { contact: byFake, matchedBy: 'fake-email', identity };

    if (legacyId) {
        try {
            const matches = await filterContacts('id', String(legacyId));
            if (matches[0]) return { contact: matches[0], matchedBy: 'legacy-id', identity };
        } catch (error) {
            console.warn(`${tag}No se pudo buscar por id ${legacyId}: ${error.message}`);
        }
    }

    return { contact: null, matchedBy: null, identity };
}

/**
 * Crea un contacto en Chatwoot con el teléfono normalizado. Si Chatwoot
 * responde que el teléfono o el email ya existen, devuelve ese contacto.
 *
 * @param {Object} params
 * @param {string} [params.name]
 * @param {Object} params.identity - Resultado de normalizeIdentity / findChatwootContact
 * @param {Object} [params.customAttributes]
 * @param {boolean} [params.generateFakeEmail=false] - Sin email, usar 598XXXXXXXX@email.com
 * @param {string} [params.context]
 * @returns {Promise<{ contact: Object, created: boolean }>}
 */
export async function createChatwootContact({ name, identity, customAttributes = null, generateFakeEmail = false, context = '' }) {
    const tag = context ? `[${context}] ` : '';
    let email = identity.email;
    if (!email && generateFakeEmail && identity.phone) {
        email = `${identity.phone.replace(/\D/g, '')}@email.com`;
    }
    if (!email && !identity.phone) {
        throw new Error(`${tag}Sin email ni teléfono: no se puede crear el contacto en Chatwoot (${name || 'sin nombre'})`);
    }

    const payload = { name: name || email || identity.phone || 'Sin nombre' };
    if (email) payload.email = email;
    if (identity.phone) payload.phone_number = identity.phone;
    if (customAttributes && Object.keys(customAttributes).length > 0) payload.custom_attributes = customAttributes;

    try {
        const resp = await chatwootClient.client.post('/contacts', payload);
        const contact = resp.data?.payload?.contact || resp.data?.payload || resp.data;
        if (!contact?.id) throw new Error(`Chatwoot no devolvió un contacto válido: ${JSON.stringify(resp.data)}`);
        log(`➕ ${tag}Contacto Chatwoot creado #${contact.id} | email=${email || '-'} | tel=${identity.phone || '-'}`);
        return { contact, created: true };
    } catch (error) {
        const message = JSON.stringify(error.response?.data || '');
        if (error.response?.status === 422) {
            const existing = (/phone/i.test(message) && await findByPhone(identity.phone)) ||
                             (/email/i.test(message) && await findByEmail(email));
            if (existing) {
                log(`🔁 ${tag}Al crear: ya existía #${existing.id} con ese ${/phone/i.test(message) ? 'teléfono' : 'email'}; se usa ese`);
                return { contact: existing, created: false };
            }
        }
        throw error;
    }
}

export default { findChatwootContact, createChatwootContact, normalizeIdentity, phoneFromFakeEmail };
