import chatwootClient, { MAX_LABEL_LENGTH } from '../clients/chatwoot.client.js';
import rdStationClient from '../clients/rdstation.client.js';
import aiAnalysisService from './ai-analysis.service.js';
import multimediaProcessorService from './multimedia/multimedia-processor.service.js';
import {
    extractContactInfoFromMessages,
    determineLabels,
    analyzeSentiment,
    generateConversationSummary,
    validateExtractedInfo
} from '../utils/message-parser.utils.js';
import { mapContactChatwootToRD } from '../mappers/contact.mapper.js';
import { generateEmailFromPhone, isValidEmail, isFakeEmail } from '../utils/email.utils.js';
import { resolveContactEmail } from './contact-identity.service.js';
import { normalizePhone } from '../utils/phone.utils.js';
import { RD_CONVERSIONS } from '../constants/rdstation.constants.js';
import { EXCLUDED_CONTACT_IDS } from '../constants/agent.constants.js';
import { logResumen } from '../utils/file-logger.utils.js';
import { refreshStageLabelsForConversation } from '../utils/stage-labels.utils.js';
import { getStageLevel } from './shared/field-protection.service.js';
import contactWriteGuard from './shared/contact-write-guard.service.js';
import { getInboxChannel } from '../constants/inbox.constants.js';

/**
 * Service para analizar conversaciones cerradas y actualizar información de contactos
 */
class ConversationAnalysisService {
    constructor() {
        // Cache para evitar procesamiento duplicado
        this.processingCache = new Map();
        this.cacheTimeout = 60000; // 60 segundos
    }

    /**
     * Procesa una conversación cerrada: analiza mensajes, actualiza contacto y sincroniza con RD Station
     * 
     * @param {number} conversationId - ID de la conversación en Chatwoot
     * @returns {Promise<Object>} - Resultado del procesamiento
     */
    async processClosedConversation(conversationId) {
        // Verificar si ya se está procesando esta conversación
        if (this.processingCache.has(conversationId)) {
            console.log(`⚠️ Conversación ${conversationId} ya está siendo procesada, omitiendo duplicado`);
            return {
                success: false,
                reason: 'already_processing'
            };
        }

        // Marcar como en proceso
        this.processingCache.set(conversationId, Date.now());
        
        // Limpiar cache después del timeout
        setTimeout(() => {
            this.processingCache.delete(conversationId);
        }, this.cacheTimeout);

        console.log(`📊 Iniciando análisis de conversación cerrada: ${conversationId}`);
        logResumen(`📊 Iniciando análisis de conversación cerrada: ${conversationId}`);

        try {
            // 1. Obtener la conversación completa
            const conversation = await chatwootClient.getConversation(conversationId);
            
            if (!conversation) {
                throw new Error(`Conversación ${conversationId} no encontrada`);
            }

            // 2. Obtener mensajes de la conversación
            const messages = await chatwootClient.getConversationMessages(conversationId);
            
            if (!messages || messages.length === 0) {
                console.log(`⚠️  Conversación ${conversationId} no tiene mensajes, omitiendo análisis`);
                return {
                    success: false,
                    reason: 'no_messages'
                };
            }

            // DEBUG: Ver estructura real de mensajes
            if (messages.length > 0) {
                console.log('🔍 DEBUG - Muestra de mensaje:', JSON.stringify({
                    message_type: messages[0].message_type,
                    sender: messages[0].sender,
                    content: messages[0].content?.substring(0, 50),
                    private: messages[0].private,
                    incoming: messages[0].incoming,
                    outgoing: messages[0].outgoing
                }, null, 2));
            }

            // 2.1. Procesar multimedia de los mensajes (solo incoming)
            let multimediaProcessed = null;
            const hasAttachments = messages.some(msg => msg.attachments && msg.attachments.length > 0);
            
            if (hasAttachments) {
                console.log('🖼️  Detectados attachments en la conversación - procesando multimedia...');
                try {
                    multimediaProcessed = {
                        totalAudios: 0,
                        totalImages: 0,
                        extractedInfo: {},
                        transcriptions: [],
                        imageAnalysis: [],
                        fieldsUpdated: []
                    };

                    for (const msg of messages) {
                        // Solo procesar attachments de mensajes incoming (del cliente)
                        const isIncoming = 
                            msg.message_type === 0 || 
                            msg.message_type === '0' || 
                            msg.message_type === 'incoming' || 
                            msg.incoming === true;

                        if (isIncoming && msg.attachments && msg.attachments.length > 0) {
                            const result = await multimediaProcessorService.processMessageAttachments(msg);

                            if (result.hasMultimedia) {
                                // Contar multimedia procesada
                                multimediaProcessed.totalAudios += result.transcriptions.length;
                                multimediaProcessed.totalImages += result.imageAnalysis.length;

                                // Consolidar transcripciones y análisis
                                multimediaProcessed.transcriptions.push(...result.transcriptions);
                                multimediaProcessed.imageAnalysis.push(...result.imageAnalysis);

                                // Consolidar información extraída
                                Object.assign(multimediaProcessed.extractedInfo, result.extractedInfo);
                            }
                        }
                    }

                    console.log(`✅ Multimedia procesada: ${multimediaProcessed.totalAudios} audios, ${multimediaProcessed.totalImages} imágenes`);
                } catch (multimediaError) {
                    console.error('❌ Error procesando multimedia:', multimediaError.message);
                    multimediaProcessed = null; // Continuar sin multimedia
                }
            }

            // 3. Obtener contacto actual
            // En canales email (1, 12, 33), meta.sender puede apuntar al agente en vez del contacto real
            const isEmailChannel = [1, 12, 33].includes(conversation.inbox_id);
            const contactId = isEmailChannel
                ? (conversation.contact_id || conversation.meta?.sender?.id)
                : (conversation.meta?.sender?.id || conversation.contact_id);
            
            if (!contactId) {
                throw new Error('No se pudo identificar el contacto de la conversación');
            }

            // 3.1. Verificar si el contacto está excluido (conversaciones internas)
            if (EXCLUDED_CONTACT_IDS.includes(contactId)) {
                console.log(`🚫 Contacto ${contactId} está en lista de exclusión (conversación interna) - omitiendo análisis`);
                return {
                    success: false,
                    reason: 'excluded_contact'
                };
            }

            const currentContact = await this._getContactById(contactId);
            
            if (!currentContact) {
                throw new Error(`Contacto ${contactId} no encontrado`);
            }

            console.log(`👤 Contacto encontrado: ${currentContact.name} (${currentContact.email || 'sin email'})`);
            
            // Guardar email original (antes de actualizaciones) para detectar cambios en RD Station
            const originalEmail = currentContact.email;

            // 3.2. Obtener conversaciones previas del contacto (para contexto)
            let previousConversations = [];
            try {
                const allConversations = await chatwootClient.getConversationsByContact(contactId);
                
                // Filtrar conversaciones previas (excluir la actual)
                previousConversations = allConversations
                    .filter(conv => conv.id !== conversationId)
                    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at)); // Más recientes primero
                
                if (previousConversations.length > 0) {
                    console.log(`📚 Encontradas ${previousConversations.length} conversaciones previas del contacto`);
                }
            } catch (prevError) {
                console.warn('⚠️  No se pudieron obtener conversaciones previas:', prevError.message);
                // Continuar sin contexto previo
            }

            // 4. Extraer información de los mensajes (primero con IA, fallback a regex)
            let extractedInfo;
            let analysisMethod = 'regex';
            let sentimentAnalysis;

            // Intentar análisis con IA si está habilitado
            if (aiAnalysisService.isEnabled()) {
                try {
                    console.log('🤖 Intentando análisis con IA...');
                    const aiResult = await aiAnalysisService.analyzeConversation(
                        messages, 
                        currentContact,
                        previousConversations, // Pasar conversaciones previas para contexto
                        multimediaProcessed   // Pasar multimedia procesada
                    );
                    
                    extractedInfo = aiResult;
                    sentimentAnalysis = aiResult.sentiment;
                    analysisMethod = 'ai';
                    
                    console.log('✅ Análisis con IA exitoso');
                } catch (aiError) {
                    console.warn('⚠️  Análisis con IA falló, usando método de fallback (regex):', aiError.message);
                    // Continuar con método tradicional
                    extractedInfo = extractContactInfoFromMessages(messages, currentContact);
                    sentimentAnalysis = analyzeSentiment(messages);
                }
            } else {
                // Método tradicional (regex)
                console.log('📝 Usando análisis por regex (IA no habilitada)');
                extractedInfo = extractContactInfoFromMessages(messages, currentContact);
                sentimentAnalysis = analyzeSentiment(messages);
            }
            
            console.log(`🔍 Información extraída (método: ${analysisMethod}):`, {
                email: extractedInfo.email,
                tiene_ichef: extractedInfo.tiene_ichef,
                es_cliente: extractedInfo.es_cliente,
                confidence: extractedInfo.metadata?.confidence || 'unknown'
            });

            // 4.1. Consolidar información extraída de multimedia
            if (multimediaProcessed && Object.keys(multimediaProcessed.extractedInfo).length > 0) {
                console.log('🖼️  Consolidando información de multimedia:', multimediaProcessed.extractedInfo);
                
                // Priorizar información de multimedia (más específica)
                const beforeConsolidation = { ...extractedInfo };
                
                Object.entries(multimediaProcessed.extractedInfo).forEach(([key, value]) => {
                    if (value && value !== null && value !== '') {
                        const oldValue = extractedInfo[key];
                        extractedInfo[key] = value;
                        
                        // Registrar qué campos vinieron de multimedia
                        if (oldValue !== value) {
                            multimediaProcessed.fieldsUpdated.push({
                                field: key,
                                oldValue: oldValue || null,
                                newValue: value,
                                source: 'multimedia'
                            });
                        }
                    }
                });

                console.log(`✅ ${multimediaProcessed.fieldsUpdated.length} campos actualizados desde multimedia`);
            }

            // 5. Validar calidad de la información extraída
            const validation = validateExtractedInfo(extractedInfo);
            
            if (!validation.isValid) {
                console.warn(`⚠️  Información extraída con baja calidad (score: ${validation.score}):`, validation.issues);
                
                // Si la calidad es muy baja, no actualizar
                if (validation.score < 30) {
                    return {
                        success: false,
                        reason: 'low_quality_extraction',
                        validation
                    };
                }
            }

            // 6. Determinar etiquetas apropiadas
            const currentLabels = conversation.labels || [];
            const newLabels = determineLabels(extractedInfo, currentLabels);
            
            console.log(`🏷️  Etiquetas actualizadas: ${newLabels.join(', ')}`);

            // 7. Usar sentimiento (ya calculado arriba según el método)
            const sentiment = sentimentAnalysis || { sentiment: 'neutral', reason: 'No analizado' };
            console.log(`😊 Sentimiento: ${sentiment.sentiment} - ${sentiment.reason}`);

            // 8. Generar resumen (usar el de IA si existe, sino generar con regex)
            const summary = extractedInfo.summary || generateConversationSummary(messages, extractedInfo);

            // 9. Actualizar contacto en Chatwoot
            // Endurecido: si falla la actualización del contacto, NO abortar el pipeline
            // (la nota y la sincronización con RD Station deben continuar)
            let chatwootUpdateResult;
            try {
                chatwootUpdateResult = await this._updateContactInChatwoot(
                    contactId,
                    currentContact,
                    extractedInfo,
                    summary,
                    conversationId
                );
            } catch (updateError) {
                console.error('❌ Error actualizando contacto en Chatwoot (se continúa el pipeline):', updateError.message);
                logResumen(`❌ Error actualizando contacto ${contactId} en Chatwoot (continúa): ${updateError.message}`);
                chatwootUpdateResult = { success: false, error: updateError.message, changes: [] };
            }

            // Combinar el contacto original con las actualizaciones
            let updatedContact = {
                ...currentContact,
                ...(chatwootUpdateResult.contact || {}),
                custom_attributes: {
                    ...currentContact.custom_attributes,
                    ...(chatwootUpdateResult.contact?.custom_attributes || {})
                }
            };
            
            // Si la IA detectó un email válido, asegurarse de que esté en updatedContact
            if (extractedInfo.email && isValidEmail(extractedInfo.email)) {
                updatedContact.email = extractedInfo.email;
                if (!updatedContact.custom_attributes) {
                    updatedContact.custom_attributes = {};
                }
                updatedContact.custom_attributes.email = extractedInfo.email;
                console.log(`✅ Email detectado por IA asignado al contacto: ${extractedInfo.email}`);
            }
            
            // 9.1. Si no tiene email real, resolverlo ANTES de sincronizar RD Station:
            // primero busca en RD un contacto con el mismo teléfono (evita duplicados);
            // si no hay, reutiliza el ficticio existente o genera 598XXXXXXXX@email.com.
            // IMPORTANTE: Solo si NO se detectó un email real en la conversación
            const hasValidEmail = (updatedContact.email && !isFakeEmail(updatedContact.email)) ||
                                  (extractedInfo.email && isValidEmail(extractedInfo.email));
            
            if (!hasValidEmail && updatedContact.phone_number) {
                const previousEmail = updatedContact.email || null;
                const resolved = await resolveContactEmail({
                    email: updatedContact.email,
                    phone: updatedContact.phone_number,
                    chatwootContactId: contactId,
                    context: `close conv ${conversationId}`
                });

                if (resolved.email && resolved.email !== previousEmail) {
                    console.log(`📧 Email resuelto (${resolved.origin}): ${resolved.email}`);
                    updatedContact.email = resolved.email;
                    if (!updatedContact.custom_attributes) {
                        updatedContact.custom_attributes = {};
                    }
                    updatedContact.custom_attributes.email = resolved.email;
                    chatwootUpdateResult.changes.push({
                        field: 'Email',
                        old: previousEmail || 'No definido',
                        new: resolved.email
                    });
                }
            }

            // 10. Actualizar etiquetas en la conversación
            if (newLabels.length > 0) {
                await chatwootClient.setLabels(conversationId, newLabels);
            }

                // 11. Sincronizar con RD Station
                let rdStationUpdateResult = null;

                try {
                    console.log('📤 Preparando sincronización con RD Station:', {
                        emailAnterior: originalEmail,
                        emailNuevo: updatedContact.email,
                        tiene_ichef: extractedInfo.tiene_ichef,
                        es_cliente: extractedInfo.es_cliente,
                        stage: extractedInfo.stage
                    });

                    const inboxConfig = getInboxChannel(conversation.inbox_id);
                    const agentName = conversation.meta?.assignee?.name || conversation.meta?.sender?.name || 'desconocido';

                    rdStationUpdateResult = await this._syncToRDStation(
                        updatedContact,
                        extractedInfo,
                        originalEmail,  // Pasar email original para detectar cambios
                        {
                            conversationId,
                            inboxId: conversation.inbox_id,
                            inboxSlug: inboxConfig.slug,
                            channel: inboxConfig.channel,
                            agent: agentName,
                            sentiment: sentiment.sentiment || 'neutral'
                        }
                    );
                } catch (rdError) {
                console.error('❌ Error sincronizando con RD Station:', rdError.message);
                // No fallar todo el proceso si RD Station falla
                rdStationUpdateResult = {
                    success: false,
                    error: rdError.message
                };
            }

            // 11.1. Si RD Station generó email y Chatwoot aún no lo tiene, actualizarlo
            // (esto es un fallback, normalmente se hace en paso 9.1)
            if (rdStationUpdateResult?.generatedEmail && !currentContact.email && !updatedContact.email) {
                try {
                    console.log(`📧 Actualizando email desde RD Station en Chatwoot: ${rdStationUpdateResult.generatedEmail}`);
                    
                    await chatwootClient.updateContact(contactId, {
                        email: rdStationUpdateResult.generatedEmail,
                        custom_attributes: {
                            ...updatedContact.custom_attributes,
                            email: rdStationUpdateResult.generatedEmail
                        }
                    });
                    
                    // Agregar cambio al reporte
                    chatwootUpdateResult.changes.push({
                        field: 'Email',
                        old: 'No definido',
                        new: rdStationUpdateResult.generatedEmail
                    });
                    
                    console.log('✅ Email desde RD Station actualizado en Chatwoot');
                } catch (emailUpdateError) {
                    console.warn('⚠️  No se pudo actualizar email desde RD Station en Chatwoot:', emailUpdateError.message);
                }
            }

            // 12. Agregar nota interna en la conversación con el resumen
            await this._addInternalNote(conversationId, {
                summary,
                sentiment,
                extractedInfo,
                validation,
                rdStationSynced: rdStationUpdateResult?.success || false,
                chatwootChanges: chatwootUpdateResult?.changes || [],
                rdStationUpdate: rdStationUpdateResult,
                analysisMethod,
                multimediaProcessed  // Agregar información de multimedia
            });

            // 13. Repintar etiquetas de etapa desde el funnel de RD (solo lifecycle)
            try {
                const contactEmail = updatedContact?.email || originalEmail || currentContact?.email || null;
                const contactPhone = updatedContact?.phone_number || currentContact?.phone_number || null;
                const repaint = await refreshStageLabelsForConversation({
                    conversationId,
                    email: contactEmail,
                    phone: contactPhone
                });
                if (repaint?.changed) {
                    console.log(`🏷️ Etiquetas de etapa actualizadas al cierre (funnel RD): ${JSON.stringify(repaint.labels)}`);
                }
            } catch (error) {
                console.warn(`⚠️ No se pudo refrescar etiquetas de etapa al cierre:`, error.message);
            }

            console.log(`✅ Conversación ${conversationId} procesada exitosamente`);

            return {
                success: true,
                conversationId,
                contactId,
                extractedInfo,
                labels: newLabels,
                sentiment,
                validation,
                chatwootUpdate: chatwootUpdateResult,
                rdStationUpdate: rdStationUpdateResult
            };

        } catch (error) {
            console.error(`❌ Error procesando conversación ${conversationId}:`, error.message);
            logResumen(`❌ Error procesando conversación ${conversationId}: ${error.message}`);
            throw error;
        }
    }

    /**
     * Obtiene un contacto por ID de Chatwoot
     * @private
     */
    async _getContactById(contactId) {
        try {
            // Usar el método directo por ID (más confiable que el filtro)
            const contact = await chatwootClient.getContactById(contactId);
            return contact;
        } catch (error) {
            console.error('Error obteniendo contacto:', error.message);
            return null;
        }
    }

    /**
     * Actualiza el contacto en Chatwoot con la información extraída
     * @private
     */
    async _updateContactInChatwoot(contactId, currentContact, extractedInfo, summary, conversationId = null) {
        // Guard: normaliza teléfonos, detecta duplicados, aplica fill-only y emite notas privadas.
        // Devuelve la info permitida (los conflictos ya se reportaron por nota).
        let writeInfo = extractedInfo;
        let guardResult = { allowed: extractedInfo, conflicts: [], duplicates: [] };
        try {
            guardResult = await contactWriteGuard.run({ conversationId, extractedInfo, currentContact });
            writeInfo = { ...extractedInfo, ...guardResult.allowed };

            // Los campos en conflicto (ya tenían valor) NO se escriben
            for (const conflict of guardResult.conflicts) {
                delete writeInfo[conflict.field];
            }

            // Campos derivados: si no se permite el campo base, no derivar el compuesto.
            const firstnameAllowed = 'firstname' in guardResult.allowed;
            const lastnameAllowed = 'lastname' in guardResult.allowed;
            if (!firstnameAllowed && !lastnameAllowed) {
                delete writeInfo.firstname;
                delete writeInfo.lastname;
            }
            if (!('mobile_phone' in guardResult.allowed) && !('phone' in guardResult.allowed)) {
                delete writeInfo.mobile_phone;
                delete writeInfo.phone;
            }
            if (!('email' in guardResult.allowed)) {
                delete writeInfo.email;
            }
        } catch (guardError) {
            console.warn('⚠️ Guard de contacto falló (se continúa con la lógica previa):', guardError.message);
        }

        // A partir de acá se usa la información validada por el guard
        extractedInfo = writeInfo;

        const updateData = {
            custom_attributes: {
                ...currentContact.custom_attributes
            }
        };

        // Rastrear cambios para el reporte
        const changes = [];
        
        // Helper para actualizar campo si cambió
        const updateField = (location, field, newValue, displayName = null) => {
            // NO actualizar si el nuevo valor es undefined o null
            if (newValue === undefined || newValue === null) return;
            
            const fieldName = displayName || field;
            let oldValue;
            
            if (location === 'root') {
                oldValue = currentContact[field];
            } else {
                oldValue = currentContact.custom_attributes?.[field];
            }
            
            // Si ya tiene valor y el nuevo es null/undefined, NO actualizar
            if (oldValue && !newValue) return;
            
            // PROTECCIÓN: Evitar retroceso en stage (journey comercial)
            if (field === 'stage' && oldValue && newValue) {
                const stageHierarchy = {
                    'lead': 0,
                    'prospect': 0,
                    'marketingQualifiedLead': 1,
                    'mql': 1,
                    'salesQualifiedLead': 2,
                    'sql': 2,
                    'opportunity': 3,
                    'oportunidad': 3,
                    'customer': 4,
                    'cliente': 4
                };
                
                const oldLevel = stageHierarchy[oldValue] || 0;
                const newLevel = stageHierarchy[newValue] || 0;
                
                // Solo actualizar si avanza o se mantiene, NUNCA retroceder
                if (newLevel < oldLevel) {
                    console.log(`⚠️  Evitando retroceso de stage: ${oldValue} (nivel ${oldLevel}) → ${newValue} (nivel ${newLevel}) - Stage se mantiene`);
                    return; // NO actualizar
                }
            }
            
            // PROTECCIÓN: tiene_ichef y es_cliente NO pueden retroceder de "Sí" a "No"
            // Una vez que un contacto tiene iChef o es cliente, SIEMPRE lo es
            if ((field === 'tiene_ichef' || field === 'es_cliente') && oldValue === 'Sí') {
                if (newValue === 'No' || newValue === null || newValue === '') {
                    console.log(`⚠️  Evitando retroceso de ${fieldName || field}: "Sí" → "${newValue}" - Se mantiene "Sí"`);
                    return; // NO actualizar
                }
            }
            
            const oldValueDisplay = oldValue || 'No definido';
            
            // Comparar con null-safe
            const oldValueStr = String(oldValue || '');
            const newValueStr = String(newValue);
            
            if (oldValueStr !== newValueStr) {
                if (location === 'root') {
                    updateData[field] = newValue;
                } else {
                    updateData.custom_attributes[field] = newValue;
                }
                changes.push({ field: fieldName, old: oldValueDisplay, new: newValue });
            }
        };

        // SIEMPRE actualizar campos críticos (independiente de confianza)
        // Estos campos son fundamentales para el CRM
        updateField('custom', 'tiene_ichef', extractedInfo.tiene_ichef, 'Tiene iChef');
        updateField('custom', 'es_cliente', extractedInfo.es_cliente, 'Es Cliente');
        updateField('custom', 'id_equipo', extractedInfo.id_equipo, 'ID Equipo');
        updateField('custom', 'stage', extractedInfo.stage, 'Etapa');
        updateField('custom', 'language', extractedInfo.language, 'Idioma');
        updateField('custom', 'comments', extractedInfo.comments, 'Comentarios');
        
        // Actualizar campos solo si se extrajeron con suficiente confianza
        if (extractedInfo.metadata.confidence !== 'low') {
            
            // Campos raíz del contacto
            // El nombre completo solo se escribe si sus componentes no entraron en conflicto
            const namePartsConflict = guardResult.conflicts.some(c =>
                ['firstname', 'lastname', 'name'].includes(c.field));
            updateField('root', 'name', namePartsConflict ? null : (extractedInfo.firstname ?
                `${extractedInfo.firstname}${extractedInfo.lastname ? ' ' + extractedInfo.lastname : ''}` :
                null), 'Nombre completo');
            updateField('root', 'email', extractedInfo.email && isValidEmail(extractedInfo.email) ? extractedInfo.email : null, 'Email');
            updateField('root', 'phone_number', normalizePhone(extractedInfo.mobile_phone || extractedInfo.phone), 'Teléfono');
            
            // Información básica
            updateField('custom', 'title', extractedInfo.title, 'Título');
            updateField('custom', 'email', extractedInfo.email && isValidEmail(extractedInfo.email) ? extractedInfo.email : null, 'Correo Electrónico');
            updateField('custom', 'firstname', extractedInfo.firstname, 'Nombre');
            updateField('custom', 'lastname', extractedInfo.lastname, 'Apellido');
            updateField('custom', 'company', extractedInfo.company, 'Empresa');
            updateField('custom', 'position', extractedInfo.position, 'Cargo');
            updateField('custom', 'mobile_phone', extractedInfo.mobile_phone, 'Celular');
            updateField('custom', 'phone', extractedInfo.phone, 'Teléfono');
            updateField('custom', 'website', extractedInfo.website, 'Página Web');
            
            // Ubicación
            updateField('custom', 'address', extractedInfo.address, 'Dirección');
            updateField('custom', 'city', extractedInfo.city, 'Ciudad');
            updateField('custom', 'state', extractedInfo.state, 'Departamento');
            updateField('custom', 'country', extractedInfo.country, 'País');
            updateField('custom', 'zip', extractedInfo.zip, 'Código Postal');
            
            // Redes sociales
            updateField('custom', 'facebook', extractedInfo.facebook, 'Facebook');
            updateField('custom', 'twitter', extractedInfo.twitter, 'Twitter');
            updateField('custom', 'linkedin', extractedInfo.linkedin, 'LinkedIn');
            updateField('custom', 'instagram', extractedInfo.instagram, 'Instagram');
            updateField('custom', 'skype', extractedInfo.skype, 'Skype');
            
            // Otros
            updateField('custom', 'status_contacto', extractedInfo.status_contacto, 'Estado Contacto');
            updateField('custom', 'client_comments', extractedInfo.client_comments, 'Comentarios Cliente');
            updateField('custom', 'cedula', extractedInfo.cedula, 'Cédula');
            updateField('custom', 'rut', extractedInfo.rut, 'RUT');
            
            // Encuesta/Preferencias
            updateField('custom', 'enc_experiencia', extractedInfo.enc_experiencia, 'Experiencia Cocina');
            updateField('custom', 'enc_gusta_cocinar', extractedInfo.enc_gusta_cocinar, 'Gusta Cocinar');
            updateField('custom', 'enc_frecuencia_cocina', extractedInfo.enc_frecuencia_cocina, 'Frecuencia Cocina');
            updateField('custom', 'enc_cantidad_personas_cocina', extractedInfo.enc_cantidad_personas_cocina, 'Personas Cocina');
            updateField('custom', 'enc_condicion_alimenticia', extractedInfo.enc_condicion_alimenticia, 'Condición Alimenticia');
            updateField('custom', 'enc_quien_cocina_casa', extractedInfo.enc_quien_cocina_casa, 'Quién Cocina');
            updateField('custom', 'enc_via_se_entero_ichef', extractedInfo.enc_via_se_entero_ichef, 'Cómo Conoció iChef');
        }
        
        // LÓGICA CRÍTICA: Si es_cliente = Sí → SIEMPRE es customer con iChef
        // Esta lógica se ejecuta ANTES de actualizar stage, para corregir si la IA se equivocó
        if (extractedInfo.es_cliente === 'Sí') {
            const currentStage = currentContact.custom_attributes?.stage;
            
            console.log('🎯 Detectado es_cliente=Sí → Forzando stage=customer y tiene_ichef=Sí');
            
            // Forzar stage = customer (incluso si la IA devolvió otro stage incorrecto)
            if (currentStage !== 'customer' && currentStage !== 'cliente') {
                // Sobrescribir el stage que la IA pudo haber devuelto
                extractedInfo.stage = 'customer';
                updateField('custom', 'stage', 'customer', 'Etapa');
            }
            
            // Forzar tiene_ichef = Sí (si compró, tiene el equipo)
            if (extractedInfo.tiene_ichef !== 'Sí') {
                extractedInfo.tiene_ichef = 'Sí';
                updateField('custom', 'tiene_ichef', 'Sí', 'Tiene iChef');
                console.log('✅ Auto-asignando tiene_ichef=Sí (detectado es_cliente=Sí)');
            }
        }


        // SINCRONIZAR campos de root a custom_attributes si existen
        // Esto asegura que campos visibles en la UI de Chatwoot se llenen con datos existentes
        if (currentContact.email && !updateData.custom_attributes.email && !currentContact.custom_attributes?.email) {
            updateData.custom_attributes.email = currentContact.email;
            console.log(`📧 Sincronizando email de root a custom_attributes: ${currentContact.email}`);
        }
        
        if (currentContact.name && !updateData.custom_attributes.name && !currentContact.custom_attributes?.name) {
            updateData.custom_attributes.name = currentContact.name;
        }
        
        if (currentContact.phone_number && !updateData.custom_attributes.phone && !currentContact.custom_attributes?.phone) {
            updateData.custom_attributes.phone = currentContact.phone_number;
        }

        // Agregar resumen de la conversación cerrada (siempre)
        updateData.custom_attributes.last_conversation_summary = summary;
        updateData.custom_attributes.last_conversation_analyzed_at = new Date().toISOString();

        try {
            const updatedContact = await chatwootClient.updateContact(contactId, updateData);
            
            console.log(`✅ Contacto ${contactId} actualizado en Chatwoot`);
            
            return {
                success: true,
                contact: updatedContact,
                changes: changes,
                conflicts: guardResult.conflicts,
                duplicates: guardResult.duplicates
            };

        } catch (error) {
            console.error('Error actualizando contacto en Chatwoot:', error.message);

            // Red de seguridad ante 422 (valor inválido/duplicado): reintentar sin los
            // campos volátiles de identidad para no perder el resto de la actualización
            // (resumen, custom_attributes, etc.).
            if (error.response?.status === 422) {
                console.warn(`⚠️ PUT contacto ${contactId} devolvió 422 - reintentando sin teléfono/email`);
                const retryData = {
                    custom_attributes: { ...updateData.custom_attributes }
                };
                delete retryData.phone_number;
                delete retryData.email;
                delete retryData.custom_attributes.mobile_phone;
                delete retryData.custom_attributes.phone;

                try {
                    const updatedContact = await chatwootClient.updateContact(contactId, retryData);
                    console.log(`✅ Contacto ${contactId} actualizado (sin teléfono/email) tras 422`);
                    return {
                        success: true,
                        contact: updatedContact,
                        changes: changes.filter(c => !['Teléfono', 'Celular', 'Email', 'Correo Electrónico'].includes(c.field)),
                        conflicts: guardResult.conflicts,
                        duplicates: guardResult.duplicates
                    };
                } catch (retryError) {
                    console.error('❌ Reintento sin teléfono/email también falló:', retryError.message);
                    throw retryError;
                }
            }

            throw error;
        }
    }

    /**
     * Sincroniza el contacto actualizado con RD Station
     * @private
     * @param {Object} chatwootContact - Contacto actualizado de Chatwoot
     * @param {Object} extractedInfo - Información extraída de la conversación
     * @param {String} originalEmail - Email original del contacto (antes de actualizaciones)
     * @param {Object} context - Contexto de la conversación: { conversationId, inboxId, inboxSlug, channel, agent, sentiment }
     */
    async _syncToRDStation(chatwootContact, extractedInfo, originalEmail = null, context = {}) {
        try {
            console.log(`🔄 Sincronizando con RD Station - Contacto: ${chatwootContact.name}, Email: ${chatwootContact.email}`);
            
            // Mapear contacto de Chatwoot a formato RD Station
            const rdData = mapContactChatwootToRD(chatwootContact);

            console.log(`🔄 Email mapeado para RD: ${rdData.email}`);

            // Variable para guardar email generado (para actualizar en Chatwoot después)
            let generatedEmail = null;

            // Asegurar que tiene email (obligatorio en RD Station)
            // IMPORTANTE: Solo generar si NO hay email válido detectado en la conversación
            const hasValidEmailFromConversation = extractedInfo.email && isValidEmail(extractedInfo.email);
            
            if (!rdData.email || rdData.email === 'null' || !isValidEmail(rdData.email)) {
                console.log(`⚠️ Email no válido en mapeo: '${rdData.email}'`);
                
                // Verificar si la IA detectó un email válido en la conversación
                if (hasValidEmailFromConversation) {
                    rdData.email = extractedInfo.email;
                    console.log(`✅ Usando email detectado en conversación: ${rdData.email}`);
                } else if (chatwootContact.phone_number) {
                    const resolved = await resolveContactEmail({
                        phone: chatwootContact.phone_number,
                        writeBack: false, // se guarda en Chatwoot después (rdStationUpdateResult.generatedEmail)
                        context: `sync RD contacto ${chatwootContact.id}`
                    });
                    generatedEmail = resolved.email;
                    rdData.email = generatedEmail;
                    console.log(`⚠️ Email para RD Station resuelto desde teléfono (${resolved.origin}): ${rdData.email}`);
                } else {
                    const instagramSourceId = _getInstagramSourceId(chatwootContact);
                    if (instagramSourceId) {
                        generatedEmail = `${instagramSourceId}@email.com`;
                        rdData.email = generatedEmail;
                        console.log(`📱 Email falso generado desde Instagram source_id: ${rdData.email}`);
                    } else {
                        console.error('❌ No hay email ni teléfono disponible para RD Station');
                        throw new Error('No se puede sincronizar con RD Station: sin email válido');
                    }
                }
            }

            // Actualizar campos específicos de la extracción
            if (extractedInfo.tiene_ichef) {
                rdData.cf_tiene_ichef = extractedInfo.tiene_ichef;
                console.log(`✅ Añadiendo tiene_ichef a RD Station: ${extractedInfo.tiene_ichef}`);
            }

            if (extractedInfo.id_equipo) {
                rdData.cf_id_equipo = extractedInfo.id_equipo;
                console.log(`✅ Añadiendo id_equipo a RD Station: ${extractedInfo.id_equipo}`);
            }

            // NO enviar lifecycle_stage - causa error 400 si no existe en RD Station
            // if (extractedInfo.es_cliente === 'Sí') {
            //     rdData.lifecycle_stage = 'Customer';
            // }

            console.log('📋 Payload inicial para RD Station:', JSON.stringify(rdData, null, 2));

            // DETECTAR CAMBIO DE EMAIL: ficticio → real
            const emailCambio = originalEmail && originalEmail !== rdData.email;
            const emailAntiguoEsFicticio = originalEmail && originalEmail.includes('@email.com');
            const emailNuevoEsReal = rdData.email && !rdData.email.includes('@email.com');
            
            const emailActualizado = emailCambio && emailAntiguoEsFicticio && emailNuevoEsReal;
            
            if (emailActualizado) {
                console.log(`🔄 Detectado cambio de email ficticio → real: ${originalEmail} → ${rdData.email}`);
            }
            
            // CONSULTAR contacto existente en RD Station para comparar cambios
            let rdContactBefore = null;
            const rdChanges = [];
            
            try {
                // Si el email cambió, buscar con el email ANTIGUO
                const emailParaBuscar = emailActualizado ? originalEmail : rdData.email;
                
                console.log(`🔍 Buscando contacto en RD Station con: ${emailParaBuscar}`);
                rdContactBefore = await rdStationClient.getContact(emailParaBuscar);
                
                if (rdContactBefore) {
                    console.log('📊 Contacto existente encontrado en RD Station, comparando cambios...');
                    
                    // PROTECCIÓN: tiene_ichef y es_cliente NO pueden retroceder de "Sí" a "No"
                    // Verificar ANTES de enviar a RD Station
                    if (rdContactBefore.cf_tiene_ichef === 'Sí') {
                        if (rdData.cf_tiene_ichef === 'No' || !rdData.cf_tiene_ichef) {
                            console.log(`⚠️  [RD Station] Evitando retroceso de tiene_ichef: "Sí" → "${rdData.cf_tiene_ichef}" - Se mantiene "Sí"`);
                            delete rdData.cf_tiene_ichef; // No enviar este campo a RD Station
                        }
                    }

                    // PROTECCIÓN: stage no puede retroceder en el funnel
                    // Ej: si el contacto ya está en customer, una nueva conversación no lo baja a lead
                    const existingStage = rdContactBefore.cf_stage;
                    const newStage = rdData.cf_stage;
                    if (existingStage && newStage) {
                        const existingLevel = getStageLevel(existingStage);
                        const newLevel = getStageLevel(newStage);
                        if (existingLevel >= 0 && (newLevel < 0 || newLevel < existingLevel)) {
                            console.log(`⚠️  [RD Station] Evitando retroceso de stage: "${existingStage}" → "${newStage}" - Se mantiene "${existingStage}"`);
                            delete rdData.cf_stage; // No enviar este campo a RD Station
                        }
                    }
                    
                    // Comparar valores anteriores vs nuevos (después de protecciones)
                    Object.keys(rdData).forEach(field => {
                        // Excluir email y name de comparación
                        if (field === 'email' || field === 'name') return;
                        
                        const oldValue = rdContactBefore[field];
                        const newValue = rdData[field];
                        
                        // Solo registrar si el valor cambió
                        if (oldValue !== newValue) {
                            rdChanges.push({
                                field: field,
                                old: oldValue || 'No definido',
                                new: newValue
                            });
                        }
                    });
                    
                    // Si el email cambió, agregarlo a los cambios
                    if (emailActualizado) {
                        rdChanges.push({
                            field: 'email',
                            old: originalEmail,
                            new: rdData.email
                        });
                    }
                    
                    console.log(`🔄 Cambios detectados en RD Station: ${rdChanges.length}`);
                }
            } catch (rdFetchError) {
                console.log('ℹ️ No se pudo obtener contacto previo de RD Station (será creado):', rdFetchError.message);
            }

            // Rastrear qué campos se envían a RD Station (DESPUÉS de protecciones)
            const rdFields = Object.keys(rdData).filter(key => 
                !['email', 'name'].includes(key) && rdData[key] !== undefined
            );
            
            console.log('📋 Payload final para RD Station (después de protecciones):', JSON.stringify(rdData, null, 2));

            // Upsert en RD Station - pasar email anterior si cambió
            const previousEmail = emailActualizado ? originalEmail : null;
            const result = await rdStationClient.upsertContact(rdData, previousEmail);

            console.log(`✅ Contacto sincronizado con RD Station: ${rdData.email}`);

            // Registrar evento de conversación cerrada (con canal en el identificador)
            let conversionEventSent = false;
            try {
                const inboxSlug = context.inboxSlug || 'inbox';
                const conversionIdentifier = `${RD_CONVERSIONS.CONVERSATION_CLOSED}-${inboxSlug}`;

                await rdStationClient.sendConversionEvent(
                    rdData.email,
                    conversionIdentifier,
                    {
                        conversation_id: context.conversationId || chatwootContact.id,
                        inbox_id: context.inboxId || null,
                        inbox: inboxSlug,
                        channel: context.channel || null,
                        agent: context.agent || null,
                        sentiment: context.sentiment || 'neutral',
                        tiene_ichef: extractedInfo.tiene_ichef || 'No',
                        es_cliente: extractedInfo.es_cliente || 'No'
                    }
                );
                conversionEventSent = true;
                logResumen(`📤 Evento ${conversionIdentifier} enviado a RD para conv ${context.conversationId || chatwootContact.id}`);
            } catch (eventError) {
                console.error('⚠️  Error en evento RD Station:', {
                    message: eventError.message,
                    status: eventError.response?.status,
                    data: eventError.response?.data
                });
                logResumen(`⚠️ Error en evento RD Station para conv ${context.conversationId || chatwootContact.id}: ${eventError.message}`);
            }

            return {
                success: true,
                created: result.created,
                email: rdData.email,
                emailUpdated: result.emailUpdated || false,
                updatedFields: rdFields,
                conversionEventSent: conversionEventSent,
                changes: rdChanges,
                generatedEmail: generatedEmail // Para actualizar en Chatwoot si se generó
            };

        } catch (error) {
            console.error('Error sincronizando con RD Station:', error.message);
            throw error;
        }
    }

    /**
     * Agrega una nota interna en la conversación con el análisis
     * @private
     */
    async _addInternalNote(conversationId, analysisData) {
        try {
            const info = analysisData.extractedInfo;
            const chatwootChanges = analysisData.chatwootChanges || [];
            
            // ============ SECCIÓN 1: RESUMEN ============
            const resumenSection = `**Resumen:** ${analysisData.summary || 'No se pudo generar resumen'}`;
            
            // ============ SECCIÓN 2: SENTIMIENTO ============
            const sentimentEmoji = analysisData.sentiment.sentiment === 'positive' ? 'Positivo' : 
                                  analysisData.sentiment.sentiment === 'negative' ? 'Negativo' : 'Neutral';
            const sentimentSection = `\n**Sentimiento:** ${sentimentEmoji} - ${analysisData.sentiment.reason}`;
            
            // ============ SECCIÓN 3: INFORMACIÓN DETECTADA ============
            // Mostrar solo información que fue actualizada o es relevante
            const detectedFields = [];
            const updatedFieldNames = chatwootChanges.map(c => {
                const fieldMap = {
                    'Email': 'email', 'Nombre': 'firstname', 'Apellido': 'lastname',
                    'Celular': 'mobile_phone', 'Telefono': 'phone',
                    'Tiene iChef': 'tiene_ichef', 'Es Cliente': 'es_cliente',
                    'ID Equipo': 'id_equipo', 'Etapa': 'stage',
                    'Ciudad': 'city', 'Departamento': 'state', 'Pais': 'country',
                    'Direccion': 'address', 'Empresa': 'company', 'Cargo': 'position'
                };
                return fieldMap[c.field] || c.field.toLowerCase();
            });
            
            if (info.email && info.metadata?.confidence !== 'low') detectedFields.push(`**Email:** ${info.email}`);
            if (info.firstname) detectedFields.push(`**Nombre:** ${info.firstname}`);
            if (info.lastname) detectedFields.push(`**Apellido:** ${info.lastname}`);
            if (info.mobile_phone) detectedFields.push(`**Celular:** ${info.mobile_phone}`);
            if (info.phone) detectedFields.push(`**Telefono:** ${info.phone}`);
            if (info.tiene_ichef) detectedFields.push(`**Tiene iChef:** ${info.tiene_ichef}`);
            if (info.es_cliente) detectedFields.push(`**Es Cliente:** ${info.es_cliente}`);
            if (info.id_equipo) detectedFields.push(`**ID Equipo:** ${info.id_equipo}`);
            if (info.stage) detectedFields.push(`**Etapa:** ${info.stage}`);
            if (info.city) detectedFields.push(`**Ciudad:** ${info.city}`);
            if (info.state) detectedFields.push(`**Departamento:** ${info.state}`);
            if (info.country) detectedFields.push(`**Pais:** ${info.country}`);

            const infoSection = detectedFields.length > 0 
                ? `\n${detectedFields.join('\n')}`
                : '';
            
            // ============ CAMBIOS EN CHATWOOT ============
            let chatwootSection = '';

            if (chatwootChanges.length > 0) {
                const changesList = chatwootChanges.map(change => 
                    `  ${change.field}: ${change.old} -> ${change.new}`
                ).join('\n');
                chatwootSection = `\n**Chatwoot (${chatwootChanges.length}):**\n${changesList}`;
            }
            
            // ============ SECCIÓN 5: SINCRONIZACIÓN CON RD STATION ============
            let rdSection = '';
            const rdUpdate = analysisData.rdStationUpdate;
            
            if (rdUpdate?.success) {
                const action = rdUpdate.created ? '(creado)' : '(actualizado)';
                const eventText = rdUpdate.conversionEventSent ? ' + evento' : '';
                rdSection = `\n**RD Station:** ${action} ${rdUpdate.email}${eventText}`;
            } else if (rdUpdate?.error) {
                rdSection = `\n**RD Station:** ERROR - ${rdUpdate.error}`;
            } else {
                rdSection = '';
            }
            
            // ============ SECCIÓN 5A: MULTIMEDIA ============
            let multimediaSection = '';
            const multimedia = analysisData.multimediaProcessed;

            if (multimedia && (multimedia.totalAudios > 0 || multimedia.totalImages > 0)) {
                multimediaSection = '\n**Multimedia:**';
                if (multimedia.totalAudios > 0) multimediaSection += ` ${multimedia.totalAudios} audio(s)`;
                if (multimedia.totalImages > 0) multimediaSection += ` ${multimedia.totalImages} imagen(es)`;
                const extractedFromMedia = multimedia.extractedInfo;
                if (extractedFromMedia && Object.keys(extractedFromMedia).length > 0) {
                    const fields = Object.entries(extractedFromMedia).map(([k, v]) => `${k}=${v}`).join(', ');
                    multimediaSection += ` | ${fields}`;
                }
            }
            
            // ============ RECOMENDACIONES ============
            const recommendations = info.recommendations || [];
            let recSection = '';

            if (recommendations.length > 0) {
                recSection = `\n**Recomendaciones:** ${recommendations.join(' | ')}`;
            } else {
                const autoRecs = [];
                if (info.tiene_ichef === 'Sí' && !info.id_equipo) autoRecs.push('Solicitar serial del equipo');
                if (info.metadata?.requires_followup) autoRecs.push('Requiere seguimiento');
                if (info.metadata?.customer_intent === 'compra') autoRecs.push('Intencion de compra - priorizar');
                if (analysisData.sentiment.sentiment === 'negative') autoRecs.push('Cliente insatisfecho - contactar');
                if (!info.email || info.email.includes('@email.com')) autoRecs.push('Solicitar email valido');
                if (autoRecs.length > 0) recSection = `\n**Recomendaciones:** ${autoRecs.join(' | ')}`;
            }

            // ============ CONSTRUIR NOTA COMPLETA ============
            const noteContent = `[Agente IA] ${resumenSection}${sentimentSection}${infoSection}${chatwootSection}${rdSection}${multimediaSection}${recSection}`;

            // Convertir a formato label y agregar a la conversacion
            const ts = new Date().toISOString().replace('T', ' ').substring(0, 19);
            const cleanContent = `[Agente IA] ${ts} | ${noteContent}`
                .replace(/,/g, ' -')
                .replace(/\*/g, '')
                .replace(/#/g, '')
                .replace(/[\u{1F300}-\u{1F9FF}]/gu, '')
                .replace(/\n/g, ' | ')
                // Chatwoot rechaza etiquetas de más de 255 caracteres (422 Tag must exist)
                .substring(0, MAX_LABEL_LENGTH);

            const conv = await chatwootClient.getConversation(conversationId);
            const currentLabels = conv?.labels || [];
            await chatwootClient.setLabels(conversationId, [...currentLabels, cleanContent]);

            console.log(`📝 Nota interna agregada a conversación ${conversationId}`);

            await chatwootClient.markAsUnread(conversationId);
            console.log(`   ✅ Conversación ${conversationId} marcada como no leída`);

        } catch (error) {
            console.warn('⚠️  No se pudo agregar nota interna:', error.message);
            // No lanzar error, es opcional
        }
    }

    /**
     * Procesa múltiples conversaciones en lote
     * 
     * @param {Array<number>} conversationIds - Array de IDs de conversaciones
     * @returns {Promise<Object>} - Resultados del procesamiento
     */
    async processBulkConversations(conversationIds) {
        const results = {
            total: conversationIds.length,
            success: 0,
            failed: 0,
            details: []
        };

        for (const conversationId of conversationIds) {
            try {
                const result = await this.processClosedConversation(conversationId);
                
                if (result.success) {
                    results.success++;
                } else {
                    results.failed++;
                }

                results.details.push({
                    conversationId,
                    success: result.success,
                    reason: result.reason || null
                });

                // Pequeño delay entre conversaciones
                await new Promise(resolve => setTimeout(resolve, 500));

            } catch (error) {
                results.failed++;
                results.details.push({
                    conversationId,
                    success: false,
                    error: error.message
                });
            }
        }

        return results;
    }
}

function _getInstagramSourceId(contact) {
    const inboxes = contact.contact_inboxes || [];
    const instagram = inboxes.find(ci => {
        const channelType = ci.inbox?.channel_type || ci.channel_type || '';
        return channelType === 'Channel::Instagram';
    });
    return instagram?.source_id || null;
}

export default new ConversationAnalysisService();
