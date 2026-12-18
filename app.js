import './src/bootstrap/logging.js';
import express from 'express';
import { requestLogger } from './src/utils/logger.js';
import cors from 'cors';
import dotenv from 'dotenv';
import { File } from 'node:buffer';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Polyfill de File para Node.js < 20 (requerido por OpenAI SDK)
if (!globalThis.File) {
    globalThis.File = File;
}
import contactsRoutes from './routes/contactsRoutes.js';
import customAtributesRoutes from './routes/customAtributesRoutes.js';
import dealsRoutes from './routes/dealsRoutes.js';
import conversationsRoutes from './routes/conversationsRoutes.js';
import CNS_ConversationsRoutes from './routes/CNS_ConversationsRoutes.js';
import inconcertRoutes from './routes/inconcertRoutes.js';
import rdStationRoutes from './routes/rdStationRoutes.js';
import rdStationToInconcertRoutes from './routes/rdStationToInconcertRoutes.js';
import exportConversationsRoutes from './routes/exportConversationsRoutes.js';
// V2 Routes
import v2Routes from './src/routes/v2/index.js';

dotenv.config();

const app = express();
const port = process.env.PORT || 4001;

// Configurar trust proxy para que express-rate-limit funcione correctamente
// con reverse proxies (Nginx, Cloudflare, etc.)
app.set('trust proxy', true);

app.use(express.json());
// Después de express.json: reqId en cada log de la petición (MEJ-09)
app.use(requestLogger);
app.use(cors());

// Servir assets estáticos (imágenes de campañas HSM, etc.)
app.use('/assets', express.static(path.join(__dirname, 'src/assets')));


app.get('/', (req, res) => {
    res.send('API funcionando');
});




// Routes V1 (legacy)
app.use('/api/contacts', contactsRoutes); // Importación masiva de contactos desde inConcert a Chatwoot, Crea Contactos Nuevos desde ICC, Actualiza y Borra Contactos en Chatwoot desde inConcert
app.use('/api/custom_atributes', customAtributesRoutes); // Crea los Atributos Personalizados y los Lista y Borra en Chatwoot
app.use('/api/deals', dealsRoutes); // Desde inConcert a Chatwoot: Importa masivamente las oportunidades, Crea Nuevas Oportunidades, Actualiza Oportunidades en Chatwoot
app.use('/api/conversations', conversationsRoutes);
app.use('/api/cns-conversations', CNS_ConversationsRoutes);
app.use('/api/inconcert', inconcertRoutes); // Rutas de InConcert


app.use('/api/rd-station', rdStationRoutes); // Importación masiva desde InConcert a RD Station, Actualiza Contactos en RD Station, Registra Demos en RD Station
app.use('/api/rd-to-inconcert', rdStationToInconcertRoutes); // Crea los Contactos en inConcert desde RD Station

app.use('/api/export', exportConversationsRoutes); // Exportación de conversaciones a Excel

// Routes V2 (nueva arquitectura)
app.use('/api/v2', v2Routes);

// Dashboard scheduler — genera reportes automáticamente los lunes 8:00 AM (UY)
import { startDashboardScheduler } from './src/scheduler/dashboard-scheduler.js';
startDashboardScheduler();

// Validación (solo log) de que los inboxes configurados existen en Chatwoot
import { validateConfiguredInboxes } from './src/services/inbox-validation.service.js';

app.listen(port, () => {
    console.log(`Servidor corriendo en puerto ${port}`);
    console.log('✅ Aplicación iniciada correctamente');
    validateConfiguredInboxes().catch((err) => {
        console.warn('[inboxes] Error inesperado validando inboxes:', err.message);
    });
});
