import axios from 'axios';
import dotenv from 'dotenv';

dotenv.config();

/**
 * Cliente HTTP único para RD Station.
 *
 * - `marketing`: API de RD Marketing (api.rd.services) con token OAuth2.
 *   El token se comparte en todo el proceso, se renueva antes de vencer
 *   y una sola vez aunque lleguen varios pedidos a la vez. Ante un 401 se
 *   renueva y se reintenta una vez.
 * - `crm`: API v1 del CRM (crm.rdstation.com/api/v1) con el token de usuario.
 *
 * No crear otros clientes axios para RD: usar estos.
 */
/**
 * Origen de las conversiones que manda el HUB (BUG-06). Sin estos datos RD
 * muestra la conversión con "Fuente: Desconhecido". Con ellos queda como
 * "Referência | hub-ichef" y traffic_campaign dice qué flujo la mandó.
 * No pisa un traffic_source que ya venga en el evento.
 */
export function withTrafficSource(payload, conversionIdentifier) {
    if (payload.traffic_source) return payload;
    return {
        ...payload,
        traffic_source: process.env.RD_TRAFFIC_SOURCE || 'hub-ichef',
        traffic_medium: process.env.RD_TRAFFIC_MEDIUM || 'referral',
        traffic_campaign: payload.traffic_campaign || conversionIdentifier || payload.conversion_identifier || '',
    };
}

class RDStationClient {
    constructor() {
        this.baseURL = process.env.RDSTATION_URL || 'https://api.rd.services';
        this.crmURL = process.env.RDSTATION_CRM_URL || 'https://crm.rdstation.com';
        
        this.credentials = {
            clientId: process.env.RDSTATION_CLIENT_ID,
            clientSecret: process.env.RDSTATION_CLIENT_SECRET,
            refreshToken: process.env.RDSTATION_REFRESH_TOKEN,
            userToken: process.env.RDSTATION_USER_TOKEN
        };

        this.accessToken = null;
        this.accessTokenExpiresAt = 0;
        this.refreshing = null;

        this.client = axios.create({
            baseURL: this.baseURL,
            headers: {
                'Content-Type': 'application/json'
            },
            timeout: 30000
        });

        // Interceptor para agregar token
        this.client.interceptors.request.use(async (config) => {
            config.headers['Authorization'] = `Bearer ${await this.getAccessToken()}`;
            return config;
        });

        // Interceptor para auto-refresh de token
        this.client.interceptors.response.use(
            response => response,
            async (error) => {
                const originalRequest = error.config;

                // Si es error 401 y no es un retry
                if (error.response?.status === 401 && !originalRequest._retry) {
                    originalRequest._retry = true;
                    await this.refreshAccessToken();
                    return this.client(originalRequest);
                }

                throw error;
            }
        );

        this.crm = axios.create({
            baseURL: `${this.crmURL.replace(/\/+$/, '')}/api/v1`,
            params: { token: this.credentials.userToken },
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json'
            },
            timeout: 30000
        });
    }

    /** Instancia axios de RD Marketing (con token y reintento ante 401). */
    get marketing() {
        return this.client;
    }

    /**
     * Token de acceso vigente; lo renueva si falta o vence en menos de 5 minutos.
     */
    async getAccessToken() {
        if (!this.accessToken || Date.now() > this.accessTokenExpiresAt - 5 * 60 * 1000) {
            await this.refreshAccessToken();
        }
        return this.accessToken;
    }

    /**
     * Refresca el access token usando el refresh token
     */
    async refreshAccessToken() {
        // Un solo pedido de renovación aunque lo pidan varios a la vez
        if (this.refreshing) return this.refreshing;
        this.refreshing = (async () => {
            try {
                const response = await axios.post(`${this.baseURL}/auth/token`, {
                    client_id: this.credentials.clientId,
                    client_secret: this.credentials.clientSecret,
                    refresh_token: this.credentials.refreshToken
                }, { timeout: 15000 });

                const { access_token, refresh_token, expires_in } = response.data || {};
                if (!access_token) throw new Error('RD Station no devolvió access_token');
                this.accessToken = access_token;
                // RD da 24 h; si no informa, se asume 1 h
                this.accessTokenExpiresAt = Date.now() + (Number(expires_in) || 3600) * 1000;
                if (refresh_token) this.credentials.refreshToken = refresh_token;
                console.log('✅ RD Station token refrescado');

                return this.accessToken;
            } catch (error) {
                this.accessToken = null;
                this.accessTokenExpiresAt = 0;
                console.error('❌ Error refrescando token de RD Station:', error.message);
                throw error;
            } finally {
                this.refreshing = null;
            }
        })();
        return this.refreshing;
    }

    // ==================== CONTACTOS ====================

    /**
     * Busca un contacto por email
     */
    async getContact(email) {
        try {
            const response = await this.client.get(
                `/platform/contacts/email:${encodeURIComponent(email)}`
            );
            return response.data;
        } catch (error) {
            if (error.response?.status === 404) {
                return null;
            }
            throw error;
        }
    }

    /**
     * Busca un contacto de RD Marketing por teléfono (formato E164).
     * Si hay varios contactos con ese teléfono, RD devuelve solo uno.
     */
    async getContactByPhone(phone) {
        try {
            const response = await this.client.get(
                `/platform/contacts/phone:${encodeURIComponent(phone)}`
            );
            return response.data;
        } catch (error) {
            if (error.response?.status === 404) {
                return null;
            }
            throw error;
        }
    }

    /**
     * Busca contactos del CRM (API v1) cuyo teléfono sea exactamente `phone`.
     * El CRM compara el texto tal cual está guardado, así que quien llama
     * debe probar las variantes de formato (+598…, 598…, 09…).
     */
    async findCrmContactsByPhone(phone) {
        if (!this.credentials.userToken) return [];
        const response = await this.crm.get('/contacts', {
            params: { phone },
            timeout: 15000
        });
        return response.data?.contacts || [];
    }

    /**
     * Crea un nuevo contacto
     */
    async createContact(contactData) {
        try {
            console.log('📤 Creando contacto en RD Station:', JSON.stringify(contactData, null, 2));
            const response = await this.client.post('/platform/contacts', contactData);
            console.log('✅ Contacto creado en RD Station');
            return response.data;
        } catch (error) {
            console.error('❌ Error creando contacto en RD Station:', error.message);
            if (error.response?.data) {
                console.error('🚨 Respuesta de error de RD Station:', JSON.stringify(error.response.data, null, 2));
            }
            throw error;
        }
    }

    /**
     * Actualiza un contacto existente
     */
    async updateContact(email, updateData) {
        try {
            console.log(`📤 Actualizando contacto en RD Station (${email}):`, JSON.stringify(updateData, null, 2));
            const response = await this.client.patch(
                `/platform/contacts/email:${encodeURIComponent(email)}`,
                updateData
            );
            console.log('✅ Contacto actualizado en RD Station');
            return response.data;
        } catch (error) {
            console.error('Error actualizando contacto en RD Station:', error.message);
            if (error.response?.data) {
                console.error('🚨 Respuesta de error de RD Station:', JSON.stringify(error.response.data, null, 2));
            }
            throw error;
        }
    }

    /**
     * Crea o actualiza un contacto (upsert)
     * @param {Object} contactData - Datos del contacto
     * @param {String} previousEmail - Email anterior para buscar (si cambió)
     */
    async upsertContact(contactData, previousEmail = null) {
        const newEmail = contactData.email;
        
        // Si hay email anterior diferente, buscar con ese email
        let emailParaBuscar = previousEmail || newEmail;
        let existing = await this.getContact(emailParaBuscar);

        // El email anterior ya no existe en RD: buscar con el nuevo antes de crear
        if (!existing && previousEmail && previousEmail !== newEmail) {
            previousEmail = null;
            emailParaBuscar = newEmail;
            existing = await this.getContact(newEmail);
        }

        if (existing) {
            console.log(`ℹ️ Contacto existente encontrado con: ${emailParaBuscar}`);
            
            // Si el email cambió, incluirlo en el update para actualizarlo
            if (previousEmail && previousEmail !== newEmail) {
                // Si ya existe otro contacto con el email nuevo, RD no permite
                // renombrar: se actualiza ese contacto y el anterior queda como duplicado.
                const target = await this.getContact(newEmail);
                if (target) {
                    console.warn(`⚠️ Ya existe un contacto con ${newEmail}; se actualiza ese y ${previousEmail} queda como duplicado`);
                    const { email: _, ...updateData } = contactData;
                    const updated = await this.updateContact(newEmail, updateData);
                    return { contact: updated, created: false, emailUpdated: false, duplicateEmail: previousEmail };
                }

                console.log(`📧 Actualizando email: ${previousEmail} → ${newEmail}`);
                const updated = await this.updateContact(previousEmail, contactData);
                return { contact: updated, created: false, emailUpdated: true };
            } else {
                // Email no cambió, excluir del payload (no es necesario)
                const { email: _, ...updateData } = contactData;
                const updated = await this.updateContact(newEmail, updateData);
                return { contact: updated, created: false, emailUpdated: false };
            }
        } else {
            console.log('ℹ️ Contacto nuevo, creando');
            const created = await this.createContact(contactData);
            return { contact: created, created: true };
        }
    }

    // ==================== EVENTOS ====================

    /**
     * Envía un evento de conversión
     */
    async sendConversionEvent(email, conversionIdentifier, additionalFields = {}) {
        try {
            const payload = {
                event_type: 'CONVERSION',
                event_family: 'CDP',
                payload: withTrafficSource({
                    conversion_identifier: conversionIdentifier,
                    email,
                    ...additionalFields
                }, conversionIdentifier)
            };

            const response = await this.client.post(
                '/platform/events?event_type=conversion',
                payload
            );
            
            return response.data;
        } catch (error) {
            console.error('Error enviando evento de conversión:', error.message);
            throw error;
        }
    }

    // ==================== FUNNEL (PLATFORM) ====================

    /**
     * Obtiene el funnel (lifecycle) de un contacto
     * @param {String} identifierType - 'email' | 'uuid'
     * @param {String} value - Valor del identificador
     */
    async getFunnel(identifierType, value) {
        const response = await this.client.get(
            `/platform/contacts/${identifierType}:${encodeURIComponent(value)}/funnels/default`
        );
        return response.data;
    }

    /**
     * Actualiza el funnel (lifecycle_stage) de un contacto
     * Valores válidos de lifecycle_stage: 'Lead', 'Qualified Lead', 'Client'
     * @param {String} identifierType - 'email' | 'uuid'
     * @param {String} value - Valor del identificador
     * @param {Object} body - { lifecycle_stage, opportunity?, contact_owner_email? }
     */
    async updateFunnel(identifierType, value, body) {
        const response = await this.client.put(
            `/platform/contacts/${identifierType}:${encodeURIComponent(value)}/funnels/default`,
            body
        );
        return response.data;
    }

    // ==================== EVENTOS (PLATFORM) ====================

    /**
     * Obtiene los eventos de conversión de un contacto por uuid
     */
    async getConversionEventsByUuid(uuid) {
        const response = await this.client.get(
            `/platform/contacts/${encodeURIComponent(uuid)}/events?event_type=CONVERSION`
        );
        return response.data || [];
    }

    /**
     * Obtiene un contacto por uuid
     */
    async getContactByUuid(uuid) {
        const response = await this.client.get(
            `/platform/contacts/${encodeURIComponent(uuid)}`
        );
        return response.data;
    }
}

// Export singleton
const rdStationClient = new RDStationClient();
export default rdStationClient;
