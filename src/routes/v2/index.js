import express from 'express';
import webhookRoutes from './webhook.routes.js';
import debugRoutes from './debug.routes.js';
import hsmRoutes from './hsm.routes.js';
import comunidadLoversRoutes from './comunidadLovers.routes.js';
import exportContactsRoutes from './exportContacts.routes.js';
import firmwareRoutes from './firmware.routes.js';
import oportunidadRoutes from './oportunidad.routes.js';
import triggersRoutes from './triggers.routes.js';
import affiliateRoutes from './affiliate.routes.js';
import sellerChatwootRoutes from './seller-chatwoot.routes.js';
// import contactRoutes from './contact.routes.js';
// import conversationRoutes from './conversation.routes.js';
// import dealRoutes from './deal.routes.js';
// import campaignRoutes from './campaign.routes.js';
// import exportRoutes from './export.routes.js';

const router = express.Router();

/**
 * Router principal para API v2
 * 
 * Estructura:
 * /api/v2/webhooks      - Webhooks de plataformas externas
 * /api/v2/contacts      - Gestión de contactos (TODO)
 * /api/v2/conversations - Gestión de conversaciones (TODO)
 * /api/v2/deals         - Gestión de oportunidades (TODO)
 * /api/v2/campaigns     - Campañas y onboarding (TODO)
 * /api/v2/export        - Exportación de datos (TODO)
 */

// Webhooks (sin autenticación de API Key, usan tokens específicos)
router.use('/webhooks', webhookRoutes);

// Debug endpoints (solo para desarrollo/testing). Sin autenticación: simulan mensajes
// (disparan los agentes de IA) y leen conversaciones. Apagados salvo ENABLE_DEBUG_ROUTES=true;
// no activarlo en producción (SEG-05).
if (process.env.ENABLE_DEBUG_ROUTES === 'true') {
    router.use('/debug', debugRoutes);
}

// HSM - Envío genérico de campañas de WhatsApp (Sailbot o Evolution) y confirmación de pedidos web
router.use('/hsm', hsmRoutes);

// Comunidad iChef Lovers - Solicitudes desde el Portal de Recetas
router.use('/comunidad-lovers', comunidadLoversRoutes);

// Exportación de contactos a Excel
router.use('/export/contacts', exportContactsRoutes);

// Firmware - Actualización de firmware (validador CNS/Nube)
router.use('/firmware', firmwareRoutes);

// Oportunidades - Leads desde RD Station con oportunidad creada
router.use('/oportunidad', oportunidadRoutes);

// Triggers - Eventos de actividad del portal de recetas / robot iChef
router.use('/triggers', triggersRoutes);

// Afiliados - Eventos de Sellers, leads y asignaciones desde WordPress
router.use('/affiliates', affiliateRoutes);

// Contacto aislado de Sellers (fase 3; deshabilitado por flags por defecto)
router.use('/seller-chatwoot', sellerChatwootRoutes);

// Rutas de recursos (requieren autenticación de API Key)
// TODO: Descomentar cuando estén implementados
// router.use('/contacts', contactRoutes);
// router.use('/conversations', conversationRoutes);
// router.use('/deals', dealRoutes);
// router.use('/campaigns', campaignRoutes);
// router.use('/export', exportRoutes);

// Health check específico de v2
router.get('/health', (req, res) => {
    res.json({
        success: true,
        version: 'v2',
        status: 'healthy',
        timestamp: new Date().toISOString(),
        features: {
            webhooks: true,
            conversationAnalysis: true,
            contacts: false, // TODO
            conversations: false, // TODO
            deals: false, // TODO
            campaigns: false, // TODO
            export: false // TODO
        }
    });
});

export default router;
