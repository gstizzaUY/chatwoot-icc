import chatwootClient from '../clients/chatwoot.client.js';
import rdStationClient from '../clients/rdstation.client.js';
import { INBOXES } from '../config/inboxes.js';
import {
    createCrmDealNote,
    createCrmDealForContact,
    findCrmContactByEmail,
    findCrmContactByPhone,
    findOpenCrmDealForContact,
    getAffiliateResources,
    mapDealCustomFields,
    sendMarketingConversionEvent,
    updateCrmDeal,
} from './rd-affiliate.service.js';
import {
    ensureCenterChatwootContact,
    leadEmail,
    leadName,
    leadPhone,
    syncLeadCreatedEvent,
} from './affiliate-program.service.js';
import { STAGE_LABELS } from '../utils/stage-labels.utils.js';
import { isFakeEmail, isValidEmail } from '../utils/email.utils.js';
import { processOportunidadLead } from '../controllers/oportunidad.controller.js';
import {
    notifyPreviousSellerConversation,
    syncSellerConversation,
} from './seller-chatwoot.service.js';

/**
 * Fase 4 — Oportunidad de referidos.
 *
 * Con AFFILIATE_CREATE_DEAL_ENABLED=true el hub crea la oportunidad (la
 * automatización de RD ya no debe crearla para los referidos):
 *
 *   - lead.created con Seller por defecto (ichefcenter): crea la oportunidad
 *     y abre la conversación de ventas en el inbox 76 (Melany).
 *   - lead.created con otro Seller: no crea nada; espera al administrador.
 *   - lead.seller_confirmed / lead.seller_reassigned sin oportunidad abierta:
 *     la crea.
 *   - lead.seller_assigned: nunca crea. Si hay oportunidad, actualiza los
 *     datos del Seller y deja nota del cambio.
 *   - Con oportunidad abierta: actualiza los campos del Seller/Lover y deja
 *     nota (de qué Seller a qué Seller pasó, si cambió).
 *
 * Conversaciones en Chatwoot:
 *   - Seller por defecto: conversación de ventas del inbox 76 (Melany).
 *   - Otro Seller: conversación de su Chatwoot + supervisión en el inbox 68.
 *
 * Con el flag apagado se mantiene la estrategia anterior: solo reutiliza el
 * deal que creó la automatización de RD y usa siempre la supervisión del 68.
 */

const OPPORTUNITY_PIPELINE = 'Agendamiento demo';
const SUPERVISION_INBOX_ID = INBOXES.SELLER_OPPORTUNITIES;

// Embudo "Agendamiento demo" → etapa "Iniciar Agendamiento"
const DEAL_STAGE_ID = process.env.AFFILIATE_DEAL_STAGE_ID || '68d14bbd5a3017001e7e3a0e';
const DEAL_STAGE_NAME = 'Iniciar Agendamiento';
// Responsable de las oportunidades de referidos (Branca)
const DEAL_OWNER_ID = process.env.AFFILIATE_DEAL_OWNER_ID || '6931d6bd67977600185d6382';
const DEAL_NAME_PREFIX = 'OP. Seller ';

/**
 * Nombre de la oportunidad: "OP. Seller <nombre o usuario del Seller> - <referido>".
 */
function buildDealName(event) {
    const seller = event?.seller || {};
    const sellerName = asString(seller.name) || asString(seller.username) || 'sin Seller';
    return `${DEAL_NAME_PREFIX}${sellerName} - ${leadName(event?.lead || {})}`;
}

function asString(value) {
    return value === null || value === undefined ? '' : String(value).trim();
}

function asNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
}

export function isCreateDealEnabled() {
    return asString(process.env.AFFILIATE_CREATE_DEAL_ENABLED).toLowerCase() === 'true';
}

function defaultSellerUsername() {
    return (asString(process.env.AFFILIATE_DEFAULT_SELLER_USERNAME) || 'ichefcenter').toLowerCase();
}

function defaultSellerId() {
    return asNumber(process.env.AFFILIATE_DEFAULT_SELLER_ID || 1786);
}

/**
 * ¿Es el Seller por defecto (ichefcenter)? Compara el usuario y, como
 * respaldo, el affiliate_id configurado.
 */
export function isDefaultSeller(seller, lead = null) {
    const username = asString(seller?.username).toLowerCase();
    if (username) {
        return username === defaultSellerUsername();
    }

    const id = asNumber(seller?.affiliate_id) || asNumber(lead?.partner_affiliate_id);
    return Boolean(id) && id === defaultSellerId();
}

function eventContext(event) {
    return asString(event?.assignment?.context)
        || asString(event?.event_name).split('.').pop()
        || 'assigned';
}

function sellerLabel(seller) {
    return asString(seller?.name)
        || asString(seller?.username)
        || asString(seller?.email)
        || 'Seller';
}

function loverLabel(lover) {
    return asString(lover?.name)
        || asString(lover?.username)
        || asString(lover?.email)
        || 'Lover';
}

function realLeadEmail(lead) {
    const email = asString(lead?.email).toLowerCase();
    return email && isValidEmail(email) && !isFakeEmail(email) ? email : '';
}

/**
 * Busca el contacto C y su deal abierto en RD CRM.
 */
export async function findExistingDealForEvent(event) {
    const lead = event?.lead || {};
    const email = leadEmail(lead) || asString(lead.email);
    const phone = leadPhone(lead) || asString(lead.phone);

    let contact = null;
    if (email) {
        contact = await findCrmContactByEmail(email);
    }
    if (!contact && phone) {
        contact = await findCrmContactByPhone(phone);
    }
    if (!contact) {
        return { contact: null, deal: null };
    }

    let deal = await findOpenCrmDealForContact(contact, OPPORTUNITY_PIPELINE);
    if (!deal) {
        // Reutilizar cualquier oportunidad abierta del contacto antes que
        // crear otra.
        deal = await findOpenCrmDealForContact(contact, '');
    }

    return { contact, deal };
}

/**
 * Valores de los custom fields del deal.
 */
export function buildDealFieldValues(event) {
    const lead = event?.lead || {};
    const seller = event?.seller || {};
    const lover = event?.lover || {};
    const context = eventContext(event);

    return {
        seller_affiliate_id: asString(seller.affiliate_id),
        seller_username: asString(seller.username),
        seller_name: asString(seller.name),
        seller_email: asString(seller.email),
        seller_status: asString(seller.status),
        seller_phone: asString(seller.phone),
        seller_referral_url: asString(seller.referral_url),
        lover_affiliate_id: asString(lover.affiliate_id),
        lover_username: asString(lover.username),
        lover_email: asString(lover.email),
        lover_name: asString(lover.name),
        lead_id: asString(lead.id),
        referral_status: context,
    };
}

/**
 * Lee un custom field del deal (antes de actualizarlo) por su clave de
 * data/rd-affiliate-resources.json.
 */
function dealFieldValue(deal, resources, key) {
    const fieldId = resources?.rd_crm?.deal_custom_fields?.[key]?.id;
    if (!fieldId) {
        return '';
    }

    const fields = Array.isArray(deal?.deal_custom_fields) ? deal.deal_custom_fields : [];
    const match = fields.find((field) => (
        asString(field?.custom_field_id) === fieldId
        || asString(field?.custom_field?._id) === fieldId
        || asString(field?.custom_field?.id) === fieldId
    ));

    return asString(match?.value);
}

/**
 * Seller que tenía la oportunidad antes del evento: el que figura en el deal
 * o, si no, el previous_seller_affiliate_id que manda WordPress.
 */
function previousSellerFromDeal(event, deal, resources) {
    const fromEvent = asNumber(event?.assignment?.previous_seller_affiliate_id);
    const dealId = asNumber(dealFieldValue(deal, resources, 'seller_affiliate_id'));
    const dealName = dealFieldValue(deal, resources, 'seller_name')
        || dealFieldValue(deal, resources, 'seller_username');

    if (dealId && (!fromEvent || dealId === fromEvent)) {
        return { affiliateId: dealId, label: dealName || `Seller ${dealId}` };
    }
    if (fromEvent) {
        return { affiliateId: fromEvent, label: `Seller ${fromEvent}` };
    }
    if (dealName) {
        return { affiliateId: 0, label: dealName };
    }

    return null;
}

function noteFooter(event, deal) {
    const lead = event?.lead || {};
    const lover = event?.lover || {};

    return [
        `Lead: ${asNumber(lead.id)} — ${leadName(lead)}`,
        `Lover: ${loverLabel(lover)} (${asNumber(lover.affiliate_id)})`,
        `Deal: ${deal?.id || ''}`,
        `Fecha: ${new Date().toISOString()}`,
    ];
}

function buildCreatedNoteText(event, deal) {
    const seller = event?.seller || {};

    return [
        'Oportunidad de referido creada',
        `Seller: ${sellerLabel(seller)} (${asNumber(seller.affiliate_id)})`,
        ...noteFooter(event, deal),
        `Etapa: ${DEAL_STAGE_NAME}`,
        `Contexto: ${eventContext(event)}`,
    ].join('\n');
}

function buildNoteText(event, deal, previous = null) {
    const seller = event?.seller || {};
    const context = eventContext(event);
    const newId = asNumber(seller.affiliate_id);
    const changed = previous && previous.affiliateId !== newId;

    if (context === 'reassigned' || changed) {
        return [
            'Cambio de Seller',
            `La oportunidad pasó de ${previous?.label || 'sin Seller'} a ${sellerLabel(seller)} (${newId})`,
            ...noteFooter(event, deal),
            `Contexto: ${context} desde WordPress`,
        ].join('\n');
    }

    return [
        'Oportunidad asignada a Seller',
        `Seller: ${sellerLabel(seller)} (${newId})`,
        ...noteFooter(event, deal),
        `Contexto: ${context}`,
    ].join('\n');
}

async function updateDealFields(event, deal) {
    const resources = await getAffiliateResources();
    const fields = mapDealCustomFields(resources, buildDealFieldValues(event));

    if (fields.length === 0) {
        throw new Error('No hay custom fields configurados para actualizar el deal');
    }

    // Las oportunidades que creó el hub llevan el Seller en el nombre: si
    // cambia el Seller, se actualiza. Las demás conservan su nombre.
    const name = asString(deal?.name).startsWith(DEAL_NAME_PREFIX) ? buildDealName(event) : '';

    await updateCrmDeal(deal.id, {
        deal: {
            ...(name && name !== deal.name ? { name } : {}),
            deal_custom_fields: fields,
        },
    });

    return fields;
}

async function addRdNote(deal, text) {
    const userId = asString(process.env.RD_CRM_NOTE_USER_ID)
        || asString(deal?.user?.id);
    if (!userId) {
        console.warn('[affiliate-opportunity] Sin usuario para nota RD; se omite nota');
        return false;
    }

    await createCrmDealNote({
        dealId: deal.id,
        userId,
        text,
    });

    return true;
}

async function sendAssignmentEvents(event) {
    const lead = event?.lead || {};
    const seller = event?.seller || {};
    const lover = event?.lover || {};
    const email = leadEmail(lead) || asString(lead.email);
    const sellerEmail = asString(seller.email);
    const context = eventContext(event);

    const payload = {
        lead_id: String(asNumber(lead.id) || ''),
        lead_name: leadName(lead),
        lead_email: email,
        lead_phone: leadPhone(lead),
        seller_affiliate_id: String(asNumber(seller.affiliate_id) || ''),
        seller_name: sellerLabel(seller),
        lover_affiliate_id: String(asNumber(lover.affiliate_id) || ''),
        lover_name: loverLabel(lover),
        referral_status: context,
    };

    if (email) {
        await sendMarketingConversionEvent(email, 'seller-asignado', payload);
    }

    if (sellerEmail) {
        await sendMarketingConversionEvent(sellerEmail, 'referido-asignado', payload);
    }
}

async function ensureSupervisionConversation(event, noteText) {
    const lead = event?.lead || {};
    const email = leadEmail(lead) || asString(lead.email);
    const phone = leadPhone(lead) || asString(lead.phone);

    const contact = await ensureCenterChatwootContact({
        name: leadName(lead),
        email,
        phone,
    });

    if (!contact?.id) {
        throw new Error('No se pudo obtener el contacto C en Chatwoot');
    }

    const conversations = await chatwootClient.getConversationsByContact(contact.id);
    let conversation = conversations.find(
        (item) => Number(item.inbox_id) === SUPERVISION_INBOX_ID,
    );

    if (!conversation) {
        conversation = await chatwootClient.createConversation({
            inbox_id: SUPERVISION_INBOX_ID,
            contact_id: contact.id,
            status: 'open',
        });
    }

    const conversationId = conversation?.id || conversation?.payload?.id;
    if (!conversationId) {
        throw new Error('No se pudo crear/reutilizar la conversación de supervisión');
    }

    // La supervisión debe permanecer visible en la bandeja: si la conversación
    // estaba resuelta, se reabre antes de agregar la nota.
    let reopened = false;
    if (conversation?.status && conversation.status !== 'open') {
        await chatwootClient.changeConversationStatus(conversationId, 'open');
        reopened = true;
    }

    await chatwootClient.sendMessage(conversationId, {
        content: noteText,
        message_type: 'outgoing',
        private: true,
    });

    const current = await chatwootClient.getConversation(conversationId);
    const labels = (current?.labels || []).filter((label) => !STAGE_LABELS.includes(label));
    labels.push('oportunidad');
    await chatwootClient.setLabels(conversationId, [...new Set(labels)]);

    return {
        contactId: contact.id,
        conversationId,
        reopened,
    };
}

/**
 * Conversación de ventas del inbox 76 (Melany, equipo ventas), con la misma
 * lógica que /api/v2/oportunidad/abierta: reutiliza la abierta o crea una.
 */
async function ensureSalesConversation(event, noteText) {
    const lead = event?.lead || {};
    const result = await processOportunidadLead({
        name: leadName(lead),
        email: realLeadEmail(lead),
        personal_phone: leadPhone(lead) || asString(lead.phone),
    }, { noteText });

    return {
        contactId: result.contactId,
        conversationId: result.conversationId,
        reopened: false,
    };
}

async function syncSellerConversationSafe({ sellerId, lead, note }) {
    try {
        return await syncSellerConversation({ sellerId, lead, note });
    } catch (error) {
        console.warn(`[affiliate-opportunity] Error en Chatwoot Seller ${sellerId}: ${error.message}`);
        return {
            ok: false,
            skipped: 'seller_chatwoot_error',
            error: error.message,
        };
    }
}

async function notifyPreviousSellerSafe({ sellerId, lead, note }) {
    try {
        return await notifyPreviousSellerConversation({ sellerId, lead, note });
    } catch (error) {
        console.warn(`[affiliate-opportunity] Error en Chatwoot Seller anterior ${sellerId}: ${error.message}`);
        return {
            ok: false,
            skipped: 'previous_seller_chatwoot_error',
            error: error.message,
        };
    }
}

/**
 * Conversaciones en Chatwoot para el evento:
 *   - Seller por defecto (con el flag): inbox 76 (Melany).
 *   - Otro Seller (o flag apagado): supervisión 68 + Chatwoot del Seller.
 *   - Reasignación: además avisa al Seller anterior.
 */
async function syncChatwootForEvent(event, noteText, previous = null) {
    const lead = event?.lead;
    const useSales = isCreateDealEnabled() && isDefaultSeller(event?.seller, lead);

    let conversation;
    let sellerConversation;
    if (useSales) {
        conversation = await ensureSalesConversation(event, noteText);
        sellerConversation = { ok: true, skipped: 'default_seller' };
    } else {
        conversation = await ensureSupervisionConversation(event, noteText);
        sellerConversation = await syncSellerConversationSafe({
            sellerId: event?.seller?.affiliate_id,
            lead,
            note: noteText,
        });
    }

    const previousSellerId = asNumber(event?.assignment?.previous_seller_affiliate_id)
        || asNumber(previous?.affiliateId);
    const sellerChanged = previousSellerId && previousSellerId !== asNumber(event?.seller?.affiliate_id);
    const previousSellerConversation = sellerChanged
        ? await notifyPreviousSellerSafe({
            sellerId: previousSellerId,
            lead,
            note: noteText,
        })
        : { ok: true, skipped: 'not_reassignment' };

    return {
        chatwoot_inbox_id: useSales ? INBOXES.CENTER_WPP : SUPERVISION_INBOX_ID,
        chatwoot_center_contact_id: asNumber(conversation.contactId),
        chatwoot_center_conversation_id: asNumber(conversation.conversationId),
        chatwoot_center_reopened: Boolean(conversation.reopened),
        chatwoot_seller_conversation_id: asNumber(sellerConversation.conversationId),
        chatwoot_previous_seller_conversation_id: asNumber(previousSellerConversation.conversationId),
        seller_chatwoot_skipped: sellerConversation.skipped || '',
        previous_seller_chatwoot_skipped: previousSellerConversation.skipped || '',
    };
}

/**
 * Marca al contacto como oportunidad en RD Marketing, conservando su etapa
 * del ciclo de vida (RD exige enviar lifecycle_stage junto con opportunity).
 */
async function markMarketingOpportunity(email) {
    if (!email) {
        return false;
    }

    const funnel = await rdStationClient.getFunnel('email', email);
    if (!funnel?.lifecycle_stage) {
        return false;
    }
    if (funnel.opportunity === true) {
        return true;
    }

    await rdStationClient.updateFunnel('email', email, {
        lifecycle_stage: funnel.lifecycle_stage,
        opportunity: true,
    });

    return true;
}

/**
 * Ejecuta un paso posterior a la creación del deal sin relanzar el error:
 * si el evento quedara "failed", un reintento crearía otro deal.
 */
async function afterCreateStep(label, fn, fallback) {
    try {
        return await fn();
    } catch (error) {
        console.error(`[affiliate-opportunity] Paso "${label}" falló tras crear el deal: ${error.message}`);
        return fallback;
    }
}

/**
 * Crea la oportunidad del referido con todos los campos del Seller/Lover,
 * y luego nota en RD, oportunidad en Marketing y conversaciones en Chatwoot.
 */
async function createOpportunityForEvent(event, contact) {
    const lead = event?.lead || {};
    const context = eventContext(event);
    const resources = await getAffiliateResources();
    const customFields = mapDealCustomFields(resources, buildDealFieldValues(event));

    const created = await createCrmDealForContact({
        name: buildDealName(event),
        stageId: DEAL_STAGE_ID,
        userId: DEAL_OWNER_ID,
        campaignId: resources?.rd_crm?.campaign?.id || '',
        customFields,
        contactId: contact?.id ? String(contact.id) : '',
        newContact: contact?.id ? null : {
            name: leadName(lead),
            email: leadEmail(lead),
            phone: leadPhone(lead).replace(/\D/g, ''),
        },
    });

    console.log(`[affiliate-opportunity] Deal ${created.dealId} creado para lead ${asNumber(lead.id)} (${context}, vinculado: ${created.linked})`);

    const deal = { id: created.dealId, user: { id: DEAL_OWNER_ID } };
    const noteText = buildCreatedNoteText(event, deal);
    const email = leadEmail(lead) || asString(lead.email);

    const marketingMarked = await afterCreateStep('oportunidad en Marketing', () => markMarketingOpportunity(email), false);
    if (context !== 'created') {
        await afterCreateStep('eventos de asignación', () => sendAssignmentEvents(event), null);
    }
    const noteCreated = await afterCreateStep('nota RD', () => addRdNote(deal, noteText), false);
    const chatwoot = await afterCreateStep('Chatwoot', () => syncChatwootForEvent(event, noteText), {});

    return {
        ok: true,
        patch: {
            rd_contact_uuid: asString(contact?.id),
            rd_deal_id: created.dealId,
            rd_deal_created: true,
            rd_deal_linked: created.linked,
            rd_marketing_opportunity: marketingMarked,
            seller_affiliate_id: asNumber(event?.seller?.affiliate_id) || asNumber(lead.partner_affiliate_id),
            rd_note_created: noteCreated,
            referral_status: context,
            ...chatwoot,
        },
    };
}

/**
 * lead.created: sincroniza contactos/Marketing como siempre y, si el Seller
 * es el por defecto (ichefcenter), crea la oportunidad.
 */
export async function syncLeadCreatedWithOpportunity(event) {
    const result = await syncLeadCreatedEvent(event);

    if (!result?.ok || !isCreateDealEnabled() || !isDefaultSeller(event?.seller, event?.lead)) {
        return result;
    }

    try {
        const { contact, deal } = await findExistingDealForEvent(event);

        if (deal) {
            // Ya tiene una oportunidad abierta: no crear otra, completar sus campos.
            await updateDealFields(event, deal);
            return {
                ok: true,
                patch: { ...result.patch, rd_deal_id: asString(deal.id), rd_deal_created: false },
            };
        }

        const created = await createOpportunityForEvent(event, contact);
        return {
            ok: true,
            patch: { ...result.patch, ...created.patch },
        };
    } catch (error) {
        // Los contactos ya se sincronizaron: no se marca el evento como
        // fallido (reenviaría referido-portal). La confirmación del Seller
        // crea la oportunidad si sigue sin existir.
        console.error(`[affiliate-opportunity] No se pudo crear la oportunidad del lead ${asNumber(event?.lead?.id)}: ${error.message}`);
        return {
            ok: true,
            patch: { ...result.patch, rd_deal_error: error.message },
        };
    }
}

/**
 * Procesa lead.seller_assigned, lead.seller_confirmed y
 * lead.seller_reassigned.
 */
export async function syncAssignmentEvent(event) {
    const context = eventContext(event);
    const { contact, deal } = await findExistingDealForEvent(event);

    if (!deal) {
        if (!isCreateDealEnabled()) {
            return {
                ok: false,
                reason: contact ? 'existing_deal_not_found' : 'crm_contact_not_found',
            };
        }

        if (context === 'assigned') {
            // La asignación nunca crea la oportunidad.
            return {
                ok: true,
                patch: {
                    seller_affiliate_id: asNumber(event?.seller?.affiliate_id),
                    rd_deal_skipped: 'assignment_without_deal',
                    referral_status: context,
                },
            };
        }

        return createOpportunityForEvent(event, contact);
    }

    const resources = await getAffiliateResources();
    const previous = previousSellerFromDeal(event, deal, resources);

    await updateDealFields(event, deal);
    await sendAssignmentEvents(event);
    const noteText = buildNoteText(event, deal, previous);
    const noteCreated = await addRdNote(deal, noteText);
    const chatwoot = await syncChatwootForEvent(event, noteText, previous);

    return {
        ok: true,
        patch: {
            rd_contact_uuid: asString(contact?.id),
            rd_deal_id: asString(deal.id),
            rd_deal_created: false,
            seller_affiliate_id: asNumber(event?.seller?.affiliate_id),
            previous_seller_affiliate_id: asNumber(previous?.affiliateId),
            rd_note_created: noteCreated,
            referral_status: context,
            ...chatwoot,
        },
    };
}

export default {
    findExistingDealForEvent,
    buildDealFieldValues,
    isDefaultSeller,
    syncLeadCreatedWithOpportunity,
    syncAssignmentEvent,
};
