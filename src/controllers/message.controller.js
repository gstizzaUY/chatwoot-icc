import agentOrchestratorService from '../services/agent-orchestrator.service.js';
import { INBOXES } from '../config/inboxes.js';

/**
 * Controlador para webhooks de mensajes
 * Maneja eventos message_created para agentes en tiempo real
 */

/**
 * Webhook: message_created
 * Ejecuta agentes de pre-venta o post-venta según el canal
 */
export const messageCreated = async (req, res) => {
    try {
        const payload = req.body;

        console.log('📨 Webhook recibido: message_created');
        console.log(`   Conversación ID: ${payload.conversation?.id}`);
        console.log(`   Inbox ID: ${payload.conversation?.inbox_id}`);
        console.log(`   Tipo mensaje: ${payload.message_type}`);
        console.log(`   Incoming: ${payload.incoming}`);

        // Determinar si es mensaje del cliente
        const isIncoming = 
            payload.message_type === 0 || 
            payload.message_type === '0' || 
            payload.message_type === 'incoming' ||
            payload.incoming === true;

        const inboxId = payload.conversation?.inbox_id;

        // EXCEPCIÓN: canal iChef Marty Wpp (INBOXES.MARTY_WPP) - verificar si es el mensaje trigger del Nutridor
        const isChannel23 = inboxId === INBOXES.MARTY_WPP;
        
        // Si es canal Marty Wpp y mensaje saliente, verificar si contiene el trigger
        if (!isIncoming && isChannel23) {
            const messageContent = (payload.content || '').toLowerCase();
            const hasTrigger = messageContent.includes('como no ingresaste ninguna opción');
            
            if (!hasTrigger) {
                console.log('⏭️  Mensaje saliente en canal Marty Wpp sin trigger - ignorado');
                return res.status(200).json({
                    success: true,
                    message: 'Mensaje saliente sin trigger ignorado'
                });
            }
            
            console.log('📤 Mensaje trigger detectado en canal Marty Wpp - procesando...');
        }

        // Ignorar mensajes salientes (del agente humano) en otros canales
        if (!isIncoming && !isChannel23) {
            console.log('⏭️  Mensaje saliente (del agente) - ignorado');
            return res.status(200).json({
                success: true,
                message: 'Mensaje saliente ignorado'
            });
        }

        if (isIncoming) {
            console.log('✅ Mensaje del cliente - procesando...');
        }

        // Ejecutar orquestador
        const result = await agentOrchestratorService.processWebhookEvent(
            'message_created',
            payload
        );

        res.status(200).json({
            success: true,
            result
        });
    } catch (error) {
        console.error('❌ Error en messageCreated:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
};
