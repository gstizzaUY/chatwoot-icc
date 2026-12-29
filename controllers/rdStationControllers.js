import axios from 'axios';
import dotenv from 'dotenv';
import { openDemoConversation } from '../src/services/demo-conversation.service.js';
import { generateEmailFromPhone as generateFakeEmail } from '../src/utils/email.utils.js';
import { resolveContactEmail } from '../src/services/contact-identity.service.js';
import rdStationClient, { withTrafficSource } from '../src/clients/rdstation.client.js';
import { isValidPhone, normalizeUruguayanPhone } from '../src/utils/phone.utils.js';


dotenv.config();

const RD_STATION_CONFIG = {
    API_BASE_URL: process.env.RDSTATION_URL
};

const CHATWOOT_CONFIG = {
    BASE_URL: process.env.CHATWOOT_URL,
    API_TOKEN: process.env.API_ACCESS_TOKEN,
    ACCOUNT_ID: 2
};

/**
 * Circuit breaker para evitar reintentos cuando RD Station está caído
 */
const circuitBreaker = {
    isOpen: false,
    failureCount: 0,
    lastFailureTime: null,
    failureThreshold: 5, // Después de 5 fallos consecutivos del servidor
    resetTimeout: 300000, // 5 minutos en milisegundos

    /**
     * Verifica si el circuit breaker permite hacer la petición
     */
    canMakeRequest() {
        if (!this.isOpen) {
            return true;
        }

        // Si han pasado más de resetTimeout minutos, reiniciar el circuit breaker
        const now = Date.now();
        if (this.lastFailureTime && (now - this.lastFailureTime) > this.resetTimeout) {
            console.log('🔄 Circuit breaker reseteado después de período de espera');
            this.reset();
            return true;
        }

        return false;
    },

    /**
     * Registra un fallo del servidor (5xx)
     */
    recordServerFailure() {
        this.failureCount++;
        this.lastFailureTime = Date.now();

        if (this.failureCount >= this.failureThreshold) {
            this.isOpen = true;
            console.log(`🚨 Circuit breaker ABIERTO después de ${this.failureCount} fallos del servidor. Esperando ${this.resetTimeout / 1000 / 60} minutos antes de reintentar.`);
        }
    },

    /**
     * Registra un éxito y resetea el contador si es necesario
     */
    recordSuccess() {
        if (this.failureCount > 0) {
            console.log('✅ Circuit breaker: Operación exitosa, reseteando contador de fallos');
        }
        this.reset();
    },

    /**
     * Resetea el circuit breaker
     */
    reset() {
        this.isOpen = false;
        this.failureCount = 0;
        this.lastFailureTime = null;
    }
};

/**
 * Credenciales para autenticación con RD Station API
 */
let credenciales = {
    "client_id": process.env.RDSTATION_CLIENT_ID,
    "client_secret": process.env.RDSTATION_CLIENT_SECRET,
    "access_token": "",
    "refresh_token": process.env.RDSTATION_REFRESH_TOKEN
}

/**
 * Función para validar e inicializar las credenciales de RD Station
 * @returns {boolean} - True si las credenciales están configuradas correctamente
 */
const initializeCredentials = () => {
    const missing = [];
    const present = [];

    // Verificar cada credencial
    if (!process.env.RDSTATION_CLIENT_ID) {
        missing.push('RDSTATION_CLIENT_ID');
    } else {
        present.push('RDSTATION_CLIENT_ID');
        credenciales.client_id = process.env.RDSTATION_CLIENT_ID;
    }

    if (!process.env.RDSTATION_CLIENT_SECRET) {
        missing.push('RDSTATION_CLIENT_SECRET');
    } else {
        present.push('RDSTATION_CLIENT_SECRET');
        credenciales.client_secret = process.env.RDSTATION_CLIENT_SECRET;
    }

    if (!process.env.RDSTATION_REFRESH_TOKEN) {
        missing.push('RDSTATION_REFRESH_TOKEN');
    } else {
        present.push('RDSTATION_REFRESH_TOKEN');
        credenciales.refresh_token = process.env.RDSTATION_REFRESH_TOKEN;
    }

    if (!process.env.RDSTATION_URL) {
        missing.push('RDSTATION_URL');
    } else {
        present.push('RDSTATION_URL');
    }

    // Log del estado de las credenciales
    if (missing.length > 0) {
        console.error('🚨 CONFIGURACIÓN INCOMPLETA DE RD STATION:');
        console.error(`❌ Variables faltantes: ${missing.join(', ')}`);
        if (present.length > 0) {
            console.error(`✅ Variables presentes: ${present.join(', ')}`);
        }
        console.error('💡 Acción requerida: Verificar archivo .env o variables de entorno del sistema');
        return false;
    } else {
        // console.log('✅ Credenciales de RD Station configuradas correctamente');
        // console.log(`🔗 API URL: ${process.env.RDSTATION_URL}`);
        // Solo mostrar los primeros y últimos caracteres por seguridad
        const maskCredential = (str) => {
            if (!str || str.length < 8) return '[MASKED]';
            return str.substring(0, 4) + '...' + str.substring(str.length - 4);
        };
        // console.log(`🔑 Client ID: ${maskCredential(credenciales.client_id)}`);
        // console.log(`🔑 Refresh Token: ${maskCredential(credenciales.refresh_token)}`);
        return true;
    }
};

/**
 * Función para obtener el estado actual de las credenciales
 * @returns {Object} - Estado de las credenciales
 */
const getCredentialsStatus = () => {
    return {
        hasClientId: !!credenciales.client_id,
        hasClientSecret: !!credenciales.client_secret,
        hasRefreshToken: !!credenciales.refresh_token,
        hasAccessToken: !!credenciales.access_token,
        apiUrl: process.env.RDSTATION_URL || 'NOT_SET'
    };
};

// Inicializar credenciales al cargar el módulo
const credentialsValid = initializeCredentials();

/**
 * Valida si un email tiene un formato válido
 * @param {string} email - Email a validar
 * @returns {boolean} - True si el email es válido, false en caso contrario
 */
const isValidEmail = (email) => {
    return email && email.includes('@') && email.trim() !== '';
};

/**
 * Genera un email ficticio basado en el número de teléfono
 * @param {string} phone - Número de teléfono
 * @returns {string} - Email generado en formato <numero>@email.com
 */
const generateEmailFromPhone = (phone) => generateFakeEmail(phone);

/**
 * Limpia un email removiendo espacios al final y otros caracteres problemáticos
 * @param {string} email - Email a limpiar
 * @returns {string} - Email limpio
 */
const cleanEmail = (email) => {
    if (!email || typeof email !== 'string') return email;
    return email.trim();
};

/**
 * Valida si un valor está dentro de las opciones permitidas para un campo específico de RD Station
 * @param {string} fieldName - Nombre del campo
 * @param {any} value - Valor a validar
 * @returns {boolean} - True si el valor es válido, false si debe omitirse
 */
const validateFieldOptions = (fieldName, value) => {
    if (!value || value === null || value === undefined || value === '' || value === 'N/A') {
        return false;
    }

    // Definir opciones válidas para cada campo problemático según los logs
    const fieldOptions = {
        'cf_enc_gustos_alimenticios': ["dulce", "salado", "ensaladas", "pastas"],
        'cf_enc_quien_cocina_casa': ["padre", "madre", "hijo/a", "abuela", "abuelo", "empleada", "otros"],
        'cf_uso': ["familiar", "restaurante", "hotel", "otros"],
        'cf_enc_condicion_alimenticia': ["ninguna", "diabético", "celiaco", "vegano", "keto", "otro"],
        'cf_enc_contenido_preferido': ["Recetas rápidas y fáciles", "Consejos culinarios", "Historias de iChef Lovers", "Otros"],
        'cf_enc_gusta_cocinar': ["si", "no"],
        'cf_enc_mayor_desafio': ["Creatividad a la hora de pensar una receta", "No tengo muchas habilidades en la cocina", "Tengo muy poco tiempo para cocinar y limpiar después", "Tengo restricciones alimentarias", "Tengo habilidades motoras reducidas"],
        'cf_enc_via_se_entero_ichef': ["amigo", "google", "facebook", "instagram", "youtube", "cine", "prensa", "publicacion"],
        'cf_enc_cantidad_personas_cocina': ["Cocino sólo para 1 persona", "Cocino para 2 personas", "Cocino para más de 3 personas por vez"],
        'cf_enc_acesso_ichef': ["si", "no"],
        'cf_enc_experiencia': ["principiante", "intermedio", "avanzado"],
        'cf_enc_frecuencia_cocina': ["diariamente", "varias veces por semana", "una vez por semana", "ocasionalmente"],
        'cf_enc_profesional': ["si", "no"],
        'cf_enc_forma_pago': ["efectivo", "tarjeta", "transferencia", "otro"],
        'cf_categoria_contacto': ["lead", "cliente", "prospecto", "otro"],
        'cf_enc_sugerencia_contenido': null // Campo de texto libre, no validar opciones
    };

    const validOptions = fieldOptions[fieldName];

    // Si el campo no está en la lista o es texto libre, permitir cualquier valor no vacío
    if (!validOptions) {
        return true;
    }

    // Verificar si el valor está en las opciones válidas
    return validOptions.includes(value);
};

/**
 * Función helper para hacer delay/pausa
 * @param {number} ms - Milisegundos a esperar
 * @returns {Promise} - Promise que se resuelve después del delay
 */
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Busca un contacto en Chatwoot por ID, email o teléfono
 * @param {Object} searchData - Datos para buscar (id, email, phone)
 * @returns {Promise<Object|null>} - Contacto encontrado o null
 */
const findChatwootContact = async (searchData) => {
    try {
        // Usar el endpoint GET /contacts/search que es más confiable que el filter
        let query = searchData.email || searchData.phone || "";
        if (!query) return null;

        const url = `${CHATWOOT_CONFIG.BASE_URL}/api/v1/accounts/${CHATWOOT_CONFIG.ACCOUNT_ID}/contacts/search?q=${encodeURIComponent(query)}`;

        console.log(`🔍 Buscando contacto en Chatwoot: q=${query}`);

        const response = await axios.get(url, {
            headers: {
                'Content-Type': 'application/json',
                'api_access_token': CHATWOOT_CONFIG.API_TOKEN,
            },
        });

        const contacts = response.data?.payload || [];
        console.log(`   Resultados: ${contacts.length} contacto(s)`);

        if (contacts.length === 0) return null;

        // Si hay múltiples, buscar coincidencia exacta por email
        if (searchData.email && contacts.length > 1) {
            const exact = contacts.find(c => c.email?.toLowerCase() === searchData.email.toLowerCase());
            if (exact) return exact;
        }

        return contacts[0];
    } catch (error) {
        console.error('Error al buscar contacto en Chatwoot:', error.message);
        return null;
    }
};

/**
 * Crea un nuevo contacto en Chatwoot
 * @param {Object} contactData - Datos del contacto a crear
 * @returns {Promise<Object|null>} - Contacto creado o null si falla
 */
const createChatwootContact = async (contactData) => {
    try {
        const phoneToUse = contactData.phone || contactData.mobile;
        const fullName = `${contactData.firstname || ''} ${contactData.lastname || ''}`.trim();

        // Validar datos mínimos requeridos
        if (!fullName || fullName === '') {
            console.error(`❌ Error: nombre es requerido para crear contacto en Chatwoot`);
            return null;
        }

        // Construir payload básico
        const chatwootPayload = {
            name: fullName
        };

        // Agregar email solo si es válido
        if (contactData.email && isValidEmail(contactData.email)) {
            chatwootPayload.email = contactData.email;
        }

        // Agregar teléfono solo si es válido y en formato E.164
        if (phoneToUse && isValidPhone(phoneToUse)) {
            const normalizedPhone = normalizeUruguayanPhone(phoneToUse);
            if (normalizedPhone) {
                // Chatwoot requiere formato E.164 con el signo +
                chatwootPayload.phone_number = `+${normalizedPhone}`;
            }
        }

        // Construir custom_attributes solo con valores válidos
        const customAttrs = {};
        if (contactData.id) customAttrs.id = contactData.id;
        if (contactData.cedula) customAttrs.cedula = contactData.cedula;
        if (contactData.rut) customAttrs.rut = contactData.rut;
        if (contactData.city) customAttrs.city = contactData.city;
        if (contactData.country) customAttrs.country = contactData.country;
        if (contactData.state) customAttrs.state = contactData.state;
        if (contactData.address1) customAttrs.address1 = contactData.address1;
        if (contactData.stage) customAttrs.stage = contactData.stage;
        if (contactData.ownerName) customAttrs.owner_name = contactData.ownerName;
        if (contactData.local_demo) customAttrs.local_demo = contactData.local_demo;
        if (contactData.Demo_Fecha_Hora) customAttrs.demo_fecha_hora = contactData.Demo_Fecha_Hora;

        if (Object.keys(customAttrs).length > 0) {
            chatwootPayload.custom_attributes = customAttrs;
        }

        const response = await axios.post(
            `${CHATWOOT_CONFIG.BASE_URL}/api/v1/accounts/${CHATWOOT_CONFIG.ACCOUNT_ID}/contacts`,
            chatwootPayload,
            {
                headers: {
                    'Content-Type': 'application/json',
                    'api_access_token': CHATWOOT_CONFIG.API_TOKEN,
                },
            }
        );

        const identifier = contactData.id || contactData.email || phoneToUse;
        console.log(`✅ Contacto creado en Chatwoot | Identificador=${identifier}`);
        return response.data.payload;
    } catch (error) {
        const identifier = contactData.id || contactData.email || contactData.phone;
        console.error(`❌ Error al crear contacto en Chatwoot | Identificador=${identifier}:`, error.message);
        if (error.response?.data) {
            console.error(`   Detalles del error:`, JSON.stringify(error.response.data));
        }
        return null;
    }
};

/**
 * Actualiza un contacto existente en Chatwoot
 * @param {string} chatwootContactId - ID del contacto en Chatwoot
 * @param {Object} contactData - Datos del contacto a actualizar
 * @returns {Promise<boolean>} - True si se actualizó exitosamente
 */
const updateChatwootContact = async (chatwootContactId, contactData) => {
    try {
        const phoneToUse = contactData.phone || contactData.mobile;
        const fullName = `${contactData.firstname || ''} ${contactData.lastname || ''}`.trim();

        // Construir payload
        const chatwootPayload = {};

        if (fullName) chatwootPayload.name = fullName;
        if (contactData.email && isValidEmail(contactData.email)) {
            chatwootPayload.email = contactData.email;
        }
        if (phoneToUse && isValidPhone(phoneToUse)) {
            const normalizedPhone = normalizeUruguayanPhone(phoneToUse);
            if (normalizedPhone) {
                // Chatwoot requiere formato E.164 con el signo +
                chatwootPayload.phone_number = `+${normalizedPhone}`;
            }
        }

        // Construir custom_attributes solo con valores válidos
        const customAttrs = {};
        if (contactData.id) customAttrs.id = contactData.id;
        if (contactData.cedula) customAttrs.cedula = contactData.cedula;
        if (contactData.rut) customAttrs.rut = contactData.rut;
        if (contactData.city) customAttrs.city = contactData.city;
        if (contactData.country) customAttrs.country = contactData.country;
        if (contactData.state) customAttrs.state = contactData.state;
        if (contactData.address1) customAttrs.address1 = contactData.address1;
        if (contactData.stage) customAttrs.stage = contactData.stage;
        if (contactData.ownerName) customAttrs.owner_name = contactData.ownerName;
        if (contactData.local_demo) customAttrs.local_demo = contactData.local_demo;
        if (contactData.Demo_Fecha_Hora) customAttrs.demo_fecha_hora = contactData.Demo_Fecha_Hora;

        if (Object.keys(customAttrs).length > 0) {
            chatwootPayload.custom_attributes = customAttrs;
        }

        await axios.put(
            `${CHATWOOT_CONFIG.BASE_URL}/api/v1/accounts/${CHATWOOT_CONFIG.ACCOUNT_ID}/contacts/${chatwootContactId}`,
            chatwootPayload,
            {
                headers: {
                    'Content-Type': 'application/json',
                    'api_access_token': CHATWOOT_CONFIG.API_TOKEN,
                },
            }
        );

        const identifier = contactData.id || contactData.email || phoneToUse;
        console.log(`✅ Contacto actualizado en Chatwoot | Identificador=${identifier} | Chatwoot ID=${chatwootContactId}`);
        return true;
    } catch (error) {
        const identifier = contactData.id || contactData.email || contactData.phone;
        console.error(`❌ Error al actualizar contacto en Chatwoot | Identificador=${identifier}:`, error.message);
        if (error.response?.data) {
            console.error(`   Detalles del error:`, JSON.stringify(error.response.data));
        }
        return false;
    }
};

/**
 * Sincroniza un contacto con Chatwoot (crear o actualizar)
 * @param {Object} contactData - Datos del contacto
 * @returns {Promise<void>}
 */
const syncContactToChatwoot = async (contactData) => {
    try {
        // Buscar si el contacto existe en Chatwoot
        const existingContact = await findChatwootContact({
            id: contactData.id,
            email: contactData.email,
            phone: contactData.phone || contactData.mobile
        });

        if (existingContact) {
            // Actualizar contacto existente
            await updateChatwootContact(existingContact.id, contactData);
        } else {
            // Crear nuevo contacto
            await createChatwootContact(contactData);
        }
    } catch (error) {
        console.error(`Error al sincronizar contacto con Chatwoot | ID=${contactData.id}:`, error.message);
    }
};

/**
 * Control de concurrencia para refresh token
 */
let refreshTokenPromise = null;

/**
 * Wrapper que maneja automáticamente el refresh del token cuando es necesario
 * @param {Function} apiCall - Función que hace la llamada a la API
 * @param {string} operationName - Nombre de la operación para logging
 * @param {Object} contactData - Datos del contacto para logging
 * @returns {Promise<any>} - Resultado de la operación
 */
const executeWithAutoRefresh = async (apiCall, operationName, contactData = {}) => {
    try {
        // Intentar la operación original
        const result = await apiCall();
        return result;
    } catch (error) {
        const isTokenExpired = error.response?.status === 401;

        if (!isTokenExpired) {
            // Si no es error de token, propagar el error
            throw error;
        }

        // console.log(`🔄 Token expirado detectado en ${operationName} | ID=${contactData.id} | Intentando refresh automático...`);

        // Manejar concurrencia: si ya hay un refresh en progreso, esperar a que termine
        if (refreshTokenPromise) {
            console.log(`⏳ Refresh ya en progreso, esperando... | ID=${contactData.id}`);
            try {
                await refreshTokenPromise;
            } catch (refreshError) {
                console.log(`❌ Refresh concurrente falló | ID=${contactData.id}`);
                throw error; // Throw el error original
            }
        } else {
            // Iniciar nuevo refresh
            refreshTokenPromise = refreshAccessToken();

            try {
                const refreshSuccess = await refreshTokenPromise;

                if (!refreshSuccess) {
                    console.log(`❌ No se pudo refrescar token para ${operationName} | ID=${contactData.id}`);
                    throw error; // Throw el error original
                }

                console.log(`✅ Token refrescado exitosamente para ${operationName} | ID=${contactData.id}`);
            } catch (refreshError) {
                console.log(`❌ Error durante refresh para ${operationName} | ID=${contactData.id}`);
                throw error; // Throw el error original
            } finally {
                // Limpiar la promesa de refresh
                refreshTokenPromise = null;
            }
        }

        // Reintentar la operación original con el token actualizado
        // console.log(`🔄 Reintentando ${operationName} con token actualizado | ID=${contactData.id}`);

        try {
            const result = await apiCall();
            console.log(`✅ ${operationName} exitoso después de refresh de token | ID=${contactData.id}`);
            return result;
        } catch (retryError) {
            console.log(`❌ ${operationName} falló después de refresh de token | ID=${contactData.id} | ${retryError.response?.status}`);
            throw retryError;
        }
    }
};

/**
 * Configuración para manejo de rate limiting y reintentos
 */
const RETRY_CONFIG = {
    MAX_RETRIES: 5,
    INITIAL_DELAY: 1000, // 1 segundo inicial
    MAX_DELAY: 30000,    // 30 segundos máximo
    BACKOFF_MULTIPLIER: 2,
    RATE_LIMIT_DELAY: 5000 // 5 segundos adicionales para rate limit
};

/**
 * Ejecuta una función con reintentos automáticos, auto-refresh de token y manejo de rate limiting
 * @param {Function} apiCall - Función que hace la llamada a la API
 * @param {string} operationName - Nombre de la operación para logging
 * @param {Object} contactData - Datos del contacto para logging de errores
 * @param {number} retryCount - Contador de reintentos actual
 * @returns {Promise<any>} - Resultado de la operación o throw error si falla completamente
 */
const executeWithRetry = async (apiCall, operationName, contactData = {}, retryCount = 0) => {
    try {
        // Usar executeWithAutoRefresh para manejar automáticamente el refresh del token
        const result = await executeWithAutoRefresh(apiCall, operationName, contactData);

        // Si llegamos aquí, la operación fue exitosa
        if (retryCount > 0) {
            console.log(`✅ ${operationName} exitoso después de ${retryCount} reintentos | ID=${contactData.id}`);
        }

        return result;

    } catch (error) {
        const isRateLimit = error.response?.status === 429;
        const isServerError = error.response?.status >= 500;
        const isClientError = error.response?.status >= 400 && error.response?.status < 500;

        // No reintentar para errores de cliente (400-499) excepto 429
        // El 401 ya se maneja en executeWithAutoRefresh
        if (isClientError && !isRateLimit) {
            console.log(`❌ ${operationName} ERROR CLIENTE: ${error.response?.status} | ID=${contactData.id} | No se reintentará`);
            throw error;
        }

        const shouldRetry = (isRateLimit || isServerError) && retryCount < RETRY_CONFIG.MAX_RETRIES;

        if (!shouldRetry) {
            // Log detallado del fallo final
            if (isServerError) {
                console.log(`❌ ${operationName} FALLO FINAL: Error del servidor (${error.response?.status}) después de ${retryCount} reintentos | ID=${contactData.id}`);
            } else if (retryCount >= RETRY_CONFIG.MAX_RETRIES) {
                console.log(`❌ ${operationName} FALLO FINAL: Máximo de reintentos alcanzado (${retryCount}/${RETRY_CONFIG.MAX_RETRIES}) | ID=${contactData.id}`);
            }
            throw error;
        }

        // Calcular delay para el siguiente intento
        let delayMs = Math.min(
            RETRY_CONFIG.INITIAL_DELAY * Math.pow(RETRY_CONFIG.BACKOFF_MULTIPLIER, retryCount),
            RETRY_CONFIG.MAX_DELAY
        );

        // Si es rate limit, agregar delay adicional
        if (isRateLimit) {
            delayMs += RETRY_CONFIG.RATE_LIMIT_DELAY;
            console.log(`⏳ Rate limit detectado, esperando ${delayMs}ms antes del reintento ${retryCount + 1}/${RETRY_CONFIG.MAX_RETRIES} | ID=${contactData.id}`);
        } else {
            console.log(`🔄 Error ${error.response?.status}, esperando ${delayMs}ms antes del reintento ${retryCount + 1}/${RETRY_CONFIG.MAX_RETRIES} | ID=${contactData.id}`);
        }

        await delay(delayMs);

        // Reintento recursivo
        return executeWithRetry(apiCall, operationName, contactData, retryCount + 1);
    }
};

/**
 * Refresca el token de acceso cuando ha expirado
 * Implementa exactamente el flujo descrito en: https://developers.rdstation.com/reference/atualizar-access-token
 * @returns {Promise<boolean>} - True si el token se refrescó exitosamente, false en caso contrario
 */
const refreshAccessToken = async () => {
    try {
        // Verificar circuit breaker antes de intentar
        if (!circuitBreaker.canMakeRequest()) {
            const timeToWait = Math.ceil((circuitBreaker.resetTimeout - (Date.now() - circuitBreaker.lastFailureTime)) / 1000 / 60);
            console.error(`🚨 REFRESH TOKEN BLOQUEADO: Circuit breaker abierto. Intenta en ${timeToWait} minutos.`);
            return false;
        }

        // Validar que tenemos las credenciales necesarias
        const credStatus = getCredentialsStatus();
        if (!credStatus.hasClientId || !credStatus.hasClientSecret || !credStatus.hasRefreshToken) {
            console.error('❌ REFRESH TOKEN ERROR: Credenciales incompletas', credStatus);
            console.error('🔧 Verificar variables de entorno: RDSTATION_CLIENT_ID, RDSTATION_CLIENT_SECRET, RDSTATION_REFRESH_TOKEN');

            // Re-intentar cargar credenciales por si acaso
            const reloadSuccess = initializeCredentials();
            if (!reloadSuccess) {
                console.error('💥 No se pueden cargar las credenciales después de reintento');
                return false;
            }

            // Verificar nuevamente después del reload
            const newCredStatus = getCredentialsStatus();
            if (!newCredStatus.hasClientId || !newCredStatus.hasClientSecret || !newCredStatus.hasRefreshToken) {
                console.error('❌ REFRESH TOKEN ERROR: Credenciales siguen incompletas después de reload', newCredStatus);
                return false;
            }
        }

        console.log('🔄 Intentando refrescar token de acceso...');

        console.log('🔗 Renovando token de RD Station...');

        // El token lo renueva y comparte el cliente único (src/clients/rdstation.client.js)
        const access_token = await rdStationClient.refreshAccessToken();

        if (!access_token) {
            console.error('❌ REFRESH TOKEN ERROR: No se recibió access_token');
            return false;
        }

        // Actualizar las credenciales
        credenciales.access_token = access_token;

        // Registrar éxito en circuit breaker
        circuitBreaker.recordSuccess();
        console.log('✅ TOKEN REFRESHED SUCCESSFULLY');
        return true;

    } catch (error) {
        const status = error.response?.status;
        const errorData = error.response?.data;
        const errorMessage = error.message;

        // Registrar fallos del servidor en el circuit breaker
        if (status >= 500 && status < 600) {
            circuitBreaker.recordServerFailure();
        }

        // Logging detallado según el tipo de error
        if (status >= 500 && status < 600) {
            console.error(`❌ REFRESH TOKEN ERROR: Error del servidor de RD Station (${status})`, {
                status,
                message: errorMessage,
                data: errorData,
                circuitBreakerFailures: circuitBreaker.failureCount
            });
            console.error('🚨 El servidor de RD Station está experimentando problemas. Intenta más tarde.');
        } else if (status === 401) {
            console.error('❌ REFRESH TOKEN ERROR: Credenciales inválidas (401)', {
                message: errorMessage,
                data: errorData
            });
            console.error('🔑 El refresh_token puede haber expirado o las credenciales son incorrectas.');
            console.error('💡 Acción requerida: Verificar refresh_token, client_id y client_secret en variables de entorno.');
        } else if (status === 400) {
            console.error('❌ REFRESH TOKEN ERROR: Request inválido (400)', {
                message: errorMessage,
                data: errorData
            });
            console.error('📝 Verificar que el formato del request sea correcto según la documentación.');
        } else if (error.code === 'ECONNABORTED') {
            console.error('❌ REFRESH TOKEN ERROR: Timeout al conectar con RD Station', {
                message: errorMessage
            });
        } else if (error.code === 'ENOTFOUND' || error.code === 'ECONNREFUSED') {
            console.error('❌ REFRESH TOKEN ERROR: No se puede conectar con RD Station', {
                code: error.code,
                message: errorMessage
            });
        } else {
            console.error('❌ REFRESH TOKEN ERROR: Error desconocido', {
                status,
                code: error.code,
                message: errorMessage,
                data: errorData
            });
        }

        return false;
    }
};

/**
 * Busca un contacto en RD Station por email con reintentos automáticos
 * @param {string} email - Email del contacto a buscar
 * @param {Object} contactData - Datos del contacto para logging (opcional)
 * @returns {Promise<Object|null>} - Datos del contacto si existe, null si no existe
 */
const findContactByEmail = async (email, contactData = {}) => {
    const apiCall = async () => {
        const response = await axios.get(`${RD_STATION_CONFIG.API_BASE_URL}/platform/contacts/email:${encodeURIComponent(email)}`, {
            headers: {
                'Authorization': `Bearer ${credenciales.access_token}`,
                'Content-Type': 'application/json'
            }
        });
        return response.data.uuid ? response.data : null;
    };

    try {
        return await executeWithRetry(apiCall, 'SEARCH', contactData);
    } catch (error) {
        // Si es 404, significa que el contacto no existe
        if (error.response && error.response.status === 404) {
            return null;
        }

        // Si es error 401, el token probablemente expiró
        if (error.response && error.response.status === 401) {
            throw new Error('TOKEN_EXPIRED');
        }

        console.error('Error en findContactByEmail:', {
            status: error.response?.status,
            message: error.message
        });

        throw error;
    }
};

/**
 * Crea un nuevo contacto en RD Station con reintentos automáticos
 * @param {Object} contactData - Datos del contacto a crear
 * @returns {Promise<boolean>} - True si el contacto se creó exitosamente, false en caso contrario
 */
const createContact = async (contactData) => {
    // Función auxiliar para convertir strings booleanos específicos
    const parseBoolean = (value) => {
        if (typeof value === 'boolean') return value;
        if (typeof value === 'string') {
            return value.toLowerCase() === 'true';
        }
        return false;
    };

    // Función auxiliar para convertir strings a números
    const parseNumber = (value) => {
        if (typeof value === 'number') return value;
        if (typeof value === 'string') {
            const num = parseInt(value, 10);
            return isNaN(num) ? 0 : num;
        }
        return 0;
    };

    // Determinar qué teléfono usar (phone o mobile)
    const phoneToUse = contactData.phone || contactData.mobile;

    const apiCall = async () => {
        // Crear payload base
        const payload = {
            "name": contactData.firstname + ' ' + contactData.lastname,
            "cf_lastname": contactData.lastname,
            "email": cleanEmail(contactData.email),
            "personal_phone": phoneToUse,
            "cf_nickname": contactData.nickname,
            "cf_cedula": contactData.cedula,
            "mobile_phone": phoneToUse,
            "cf_language": contactData.language,
            "cf_position": contactData.position,
            "cf_rut": contactData.rut,
            "cf_address1": contactData.address1,
            "cf_address2": contactData.address2,
            "cf_numero_puerta": contactData.numero_puerta,
            "city": contactData.city,
            "state": contactData.state,
            "cf_zip": contactData.zip,
            "country": contactData.country,
            "cf_demo_fecha_hora": contactData.Demo_Fecha_Hora,
            "cf_direccion_demo": contactData.direccion_demo,
            "facebook": contactData.facebook,
            "cf_instagram": contactData.instagram,
            "linkedin": contactData.linkedin,
            "twitter": contactData.twitter,
            "website": contactData.website,
            "cf_stage": contactData.stage,
            "cf_owner": contactData.owner,
            "cf_owner_name": contactData.ownerName,
            "cf_id_equipo": contactData.id_equipo,
            "cf_importado_px": parseBoolean(contactData.importado_px),
            "cf_cupon_url": contactData.cupon_url,
            "cf_envia_cupon_despues": parseBoolean(contactData.envia_cupon_despues),
            "cf_estado_sdr": contactData.estado_sdr,
            "cf_foreign_document": parseBoolean(contactData.foreignDocument),
            "cf_participo_sdr": contactData.participo_SDR,
            "cf_referente": parseBoolean(contactData.referente),
            "cf_token_invitado": contactData.token_invitado,
            "cf_fuente_contacto": contactData.fuente_contacto,
            "cf_status_contacto": contactData.status_contacto,
            "cf_client_comments": contactData.clientComments,
            "cf_comments": contactData.comments,
            "cf_custom_data": contactData.customData,
            "cf_membership": contactData.membership,
            "cf_referredatcampaignid": contactData.referredAtCampaignId,
            "cf_referredatinteractionid": contactData.referredAtInteractionId,
            "cf_referredbycontactid": contactData.referredByContactId,
            "cf_referreddate": contactData.referredDate,
            "cf_createdbycampaignid": contactData.createdByCampaignId,
            "cf_createdbyuserid": contactData.createdByUserId,
            "cf_createddate": contactData.createdDate,
            "cf_local_demo": contactData.local_demo,
            "cf_demo_fecha_hora_utc": contactData.demo_fecha_hora_utc
        };

        // Validar y agregar campos problemáticos solo si son válidos
        if (validateFieldOptions('cf_enc_gustos_alimenticios', contactData.gustos_alimenticios)) {
            payload["cf_enc_gustos_alimenticios"] = contactData.gustos_alimenticios;
        }

        if (validateFieldOptions('cf_enc_quien_cocina_casa', contactData.quien_cocina_casa)) {
            payload["cf_enc_quien_cocina_casa"] = contactData.quien_cocina_casa;
        }

        if (validateFieldOptions('cf_uso', contactData.uso)) {
            payload["cf_uso"] = contactData.uso;
        }

        if (validateFieldOptions('cf_enc_condicion_alimenticia', contactData.condicion_alimenticia)) {
            payload["cf_enc_condicion_alimenticia"] = contactData.condicion_alimenticia;
        }

        if (validateFieldOptions('cf_enc_contenido_preferido', contactData.contenido_preferido)) {
            payload["cf_enc_contenido_preferido"] = contactData.contenido_preferido;
        }

        if (validateFieldOptions('cf_enc_gusta_cocinar', contactData.gusta_cocinar)) {
            payload["cf_enc_gusta_cocinar"] = contactData.gusta_cocinar;
        }

        if (validateFieldOptions('cf_enc_mayor_desafio', contactData.mayor_desafio)) {
            payload["cf_enc_mayor_desafio"] = contactData.mayor_desafio;
        }

        if (validateFieldOptions('cf_enc_via_se_entero_ichef', contactData.via_se_entero_ichef)) {
            payload["cf_enc_via_se_entero_ichef"] = contactData.via_se_entero_ichef;
        }

        // Validar tiene_ichef con valor por defecto
        const tieneIchef = contactData.tiene_ichef;
        if (!tieneIchef || tieneIchef === null || tieneIchef === undefined || tieneIchef === '' || tieneIchef === 'N/A') {
            payload["cf_tiene_ichef"] = 'No';
        } else if (tieneIchef === 'Sí' || tieneIchef === 'No') {
            payload["cf_tiene_ichef"] = tieneIchef;
        } else {
            payload["cf_tiene_ichef"] = 'No';
        }

        if (validateFieldOptions('cf_enc_cantidad_personas_cocina', contactData.cantidad_personas_Cocina)) {
            payload["cf_enc_cantidad_personas_cocina"] = contactData.cantidad_personas_Cocina;
        }

        if (validateFieldOptions('cf_enc_acesso_ichef', contactData.acesso_ichef)) {
            payload["cf_enc_acesso_ichef"] = contactData.acesso_ichef;
        }

        if (validateFieldOptions('cf_enc_experiencia', contactData.experiencia)) {
            payload["cf_enc_experiencia"] = contactData.experiencia;
        }

        if (validateFieldOptions('cf_enc_frecuencia_cocina', contactData.frecuencia_Cocina)) {
            payload["cf_enc_frecuencia_cocina"] = contactData.frecuencia_Cocina;
        }

        if (validateFieldOptions('cf_enc_profesional', contactData.profesional)) {
            payload["cf_enc_profesional"] = contactData.profesional;
        }

        if (validateFieldOptions('cf_enc_forma_pago', contactData.forma_pago)) {
            payload["cf_enc_forma_pago"] = contactData.forma_pago;
        }

        if (validateFieldOptions('cf_categoria_contacto', contactData.categiria_contacto)) {
            payload["cf_categoria_contacto"] = contactData.categiria_contacto;
        }

        // Agregar número de núcleo familiar solo si es válido
        const nucleoFamiliar = parseNumber(contactData.nucleo_familiar);
        if (nucleoFamiliar > 0) {
            payload["cf_enc_nucleo_familiar"] = nucleoFamiliar;
        }

        // Agregar sugerencia de contenido solo si no está vacía
        const sugerenciaContenido = contactData.sugerencia_contenido;
        if (sugerenciaContenido && sugerenciaContenido !== 'N/A' && sugerenciaContenido.trim() !== '') {
            payload["cf_enc_sugerencia_contenido"] = sugerenciaContenido;
        }

        const response = await axios.post(
            `${RD_STATION_CONFIG.API_BASE_URL}/platform/contacts`,
            payload,
            {
                headers: {
                    'Authorization': `Bearer ${credenciales.access_token}`,
                    'Content-Type': 'application/json'
                }
            }
        );
        return response.data;
    };

    try {
        await executeWithRetry(apiCall, 'CREATE', contactData);

        // Sincronizar con Chatwoot después de crear en RD Station
        await syncContactToChatwoot(contactData);

        return true;
    } catch (error) {
        // El error ya fue loggeado en executeWithRetry si fue necesario
        return false;
    }
};

/**
 * Actualiza un contacto existente en RD Station con reintentos automáticos
 * @param {string} contactUuid - UUID del contacto en RD Station
 * @param {Object} contactData - Datos del contacto a actualizar
 * @returns {Promise<boolean>} - True si el contacto se actualizó exitosamente, false en caso contrario
 */
const updateContact = async (contactUuid, contactData) => {
    // Función auxiliar para convertir strings booleanos específicos
    const parseBoolean = (value) => {
        if (typeof value === 'boolean') return value;
        if (typeof value === 'string') {
            return value.toLowerCase() === 'true';
        }
        return false;
    };

    // Función auxiliar para convertir strings a números
    const parseNumber = (value) => {
        if (typeof value === 'number') return value;
        if (typeof value === 'string') {
            const num = parseInt(value, 10);
            return isNaN(num) ? 0 : num;
        }
        return 0;
    };

    // Función auxiliar para validar cf_tiene_ichef
    const validateTieneIchef = (value) => {
        if (!value || value === null || value === undefined || value === '' || value === 'N/A') {
            return 'No';
        }
        return value;
    };

    // Determinar qué teléfono usar (phone o mobile)
    const phoneToUse = contactData.phone || contactData.mobile;

    // Limpiar email si está presente
    const cleanedEmail = contactData.email ? cleanEmail(contactData.email) : contactData.email;

    const apiCall = async () => {
        // Construir objeto de datos básicos
        const updateData = {
            "name": contactData.firstname + ' ' + contactData.lastname,
            "cf_lastname": contactData.lastname,
            "personal_phone": phoneToUse,
            "cf_nickname": contactData.nickname,
            "cf_cedula": contactData.cedula,
            "mobile_phone": phoneToUse,
            "cf_language": contactData.language,
            "cf_position": contactData.position,
            "cf_rut": contactData.rut,
            "cf_address1": contactData.address1,
            "cf_address2": contactData.address2,
            "cf_numero_puerta": contactData.numero_puerta,
            "city": contactData.city,
            "state": contactData.state,
            "cf_zip": contactData.zip,
            "country": contactData.country,
            "cf_demo_fecha_hora": contactData.Demo_Fecha_Hora,
            "cf_direccion_demo": contactData.direccion_demo,
            "facebook": contactData.facebook,
            "cf_instagram": contactData.instagram,
            "linkedin": contactData.linkedin,
            "twitter": contactData.twitter,
            "website": contactData.website,
            "cf_stage": contactData.stage,
            "cf_owner": contactData.owner,
            "cf_owner_name": contactData.ownerName,
            "cf_id_equipo": contactData.id_equipo,
            "cf_importado_px": parseBoolean(contactData.importado_px),
            "cf_cupon_url": contactData.cupon_url,
            "cf_envia_cupon_despues": parseBoolean(contactData.envia_cupon_despues),
            "cf_estado_sdr": contactData.estado_sdr,
            "cf_foreign_document": parseBoolean(contactData.foreignDocument),
            "cf_participo_sdr": contactData.participo_SDR,
            "cf_referente": parseBoolean(contactData.referente),
            "cf_tiene_ichef": validateTieneIchef(contactData.tiene_ichef),
            "cf_token_invitado": contactData.token_invitado,
            "cf_fuente_contacto": contactData.fuente_contacto,
            "cf_status_contacto": contactData.status_contacto,
            "cf_uso": contactData.uso,
            "cf_categoria_contacto": contactData.categiria_contacto,
            "cf_client_comments": contactData.clientComments,
            "cf_comments": contactData.comments,
            "cf_custom_data": contactData.customData,
            "cf_membership": contactData.membership,
            "cf_enc_nucleo_familiar": parseNumber(contactData.nucleo_familiar),
            "cf_referredatcampaignid": contactData.referredAtCampaignId,
            "cf_referredatinteractionid": contactData.referredAtInteractionId,
            "cf_referredbycontactid": contactData.referredByContactId,
            "cf_referreddate": contactData.referredDate,
            "cf_createdbycampaignid": contactData.createdByCampaignId,
            "cf_createdbyuserid": contactData.createdByUserId,
            "cf_createddate": contactData.createdDate,
            "cf_local_demo": contactData.local_demo,
            "cf_demo_fecha_hora_utc": contactData.demo_fecha_hora_utc
        };

        // Agregar email solo si es válido
        if (cleanedEmail && cleanedEmail.includes('@') && cleanedEmail.includes('.')) {
            updateData.email = cleanedEmail;
        }

        // Validar y agregar campos con opciones específicas solo si son válidos
        if (validateFieldOptions('cf_enc_forma_pago', contactData.forma_pago)) {
            updateData.cf_enc_forma_pago = contactData.forma_pago;
        }

        if (validateFieldOptions('cf_enc_acesso_ichef', contactData.acesso_ichef)) {
            updateData.cf_enc_acesso_ichef = contactData.acesso_ichef;
        }

        if (validateFieldOptions('cf_enc_cantidad_personas_cocina', contactData.cantidad_personas_Cocina)) {
            updateData.cf_enc_cantidad_personas_cocina = contactData.cantidad_personas_Cocina;
        }

        if (validateFieldOptions('cf_enc_condicion_alimenticia', contactData.condicion_alimenticia)) {
            updateData.cf_enc_condicion_alimenticia = contactData.condicion_alimenticia;
        }

        if (validateFieldOptions('cf_enc_contenido_preferido', contactData.contenido_preferido)) {
            updateData.cf_enc_contenido_preferido = contactData.contenido_preferido;
        }

        if (validateFieldOptions('cf_enc_experiencia', contactData.experiencia)) {
            updateData.cf_enc_experiencia = contactData.experiencia;
        }

        if (validateFieldOptions('cf_enc_frecuencia_cocina', contactData.frecuencia_Cocina)) {
            updateData.cf_enc_frecuencia_cocina = contactData.frecuencia_Cocina;
        }

        if (validateFieldOptions('cf_enc_gusta_cocinar', contactData.gusta_cocinar)) {
            updateData.cf_enc_gusta_cocinar = contactData.gusta_cocinar;
        }

        if (validateFieldOptions('cf_enc_gustos_alimenticios', contactData.gustos_alimenticios)) {
            updateData.cf_enc_gustos_alimenticios = contactData.gustos_alimenticios;
        }

        if (validateFieldOptions('cf_enc_mayor_desafio', contactData.mayor_desafio)) {
            updateData.cf_enc_mayor_desafio = contactData.mayor_desafio;
        }

        if (validateFieldOptions('cf_enc_profesional', contactData.profesional)) {
            updateData.cf_enc_profesional = contactData.profesional;
        }

        if (validateFieldOptions('cf_enc_sugerencia_contenido', contactData.sugerencia_contenido)) {
            updateData.cf_enc_sugerencia_contenido = contactData.sugerencia_contenido;
        }

        if (validateFieldOptions('cf_enc_via_se_entero_ichef', contactData.via_se_entero_ichef)) {
            updateData.cf_enc_via_se_entero_ichef = contactData.via_se_entero_ichef;
        }

        if (validateFieldOptions('cf_enc_quien_cocina_casa', contactData.quien_cocina_casa)) {
            updateData.cf_enc_quien_cocina_casa = contactData.quien_cocina_casa;
        }

        const response = await axios.patch(
            `${RD_STATION_CONFIG.API_BASE_URL}/platform/contacts/uuid:${contactUuid}`,
            updateData,
            {
                headers: {
                    'Authorization': `Bearer ${credenciales.access_token}`,
                    'Content-Type': 'application/json'
                }
            }
        );
        return response.data;
    };

    try {
        await executeWithRetry(apiCall, 'UPDATE', contactData);

        // Sincronizar con Chatwoot después de actualizar en RD Station
        await syncContactToChatwoot(contactData);

        return true;
    } catch (error) {
        console.log(`❌ Error al actualizar contacto | ID=${contactData?.id} | ${error.message}`);
        return false;
    }
};

/**
 * Crea un evento de conversión en RD Station
 * @param {string} email - Email del contacto
 * @param {string} eventName - Nombre del evento (demo, demo-antel, etc.)
 * @param {Object} eventData - Datos adicionales del evento
 * @returns {Promise<boolean>} - True si el evento se creó exitosamente
 */
const createConversionEvent = async (email, eventName, eventData = {}) => {
    console.log(`🔧 DEBUG: Iniciando createConversionEvent`);
    console.log(`📧 Email: ${email}`);
    console.log(`🎯 Event Name: ${eventName}`);
    console.log(`📊 Event Data:`, JSON.stringify(eventData, null, 2));

    // Verificar credenciales antes de proceder
    if (!credentialsValid) {
        console.error(`❌ DEBUG: Credenciales de RD Station no válidas`);
        return false;
    }

    if (!credenciales.access_token) {
        console.log(`⚠️ DEBUG: Access token no disponible, intentando renovar...`);

        try {
            const refreshSuccess = await refreshAccessToken();
            if (!refreshSuccess) {
                console.error(`❌ DEBUG: No se pudo renovar el access token`);
                return false;
            }
            console.log(`✅ DEBUG: Access token renovado exitosamente`);
        } catch (error) {
            console.error(`❌ DEBUG: Error al renovar access token:`, error.message);
            return false;
        }
    }

    const apiCall = async () => {
        // Estructura correcta según la documentación oficial de RD Station
        const payload = {
            conversion_identifier: eventName,
            name: eventData.name || '',
            email: email,
            personal_phone: eventData.phone || '',
            mobile_phone: eventData.phone || '',
            state: eventData.state || '',
            city: eventData.city || '',
            // Campos personalizados del demo
            cf_fecha_demo: eventData.date || '',
            cf_horario_demo: eventData.timeslot || '',
            cf_local_demo: eventData.local_demo || '',
            cf_direccion_demo: eventData.direccion_demo || '',
            cf_source_url: eventData.source_url || '',
            cf_calendar_id: eventData.calendar_id || '',
            // Campos adicionales recomendados
            available_for_mailing: true,
            ...(eventData.source_url ? { traffic_source: eventData.source_url } : {}),
            // Bases legales de consentimiento
            legal_bases: [
                {
                    category: "communications",
                    type: "consent",
                    status: "granted"
                }
            ]
        };


        // URL correcta según documentación
        const response = await axios.post(
            `${RD_STATION_CONFIG.API_BASE_URL}/platform/events`,
            {
                event_type: "CONVERSION",
                event_family: "CDP",
                payload: withTrafficSource(payload, eventName)
            },
            {
                headers: {
                    'Authorization': `Bearer ${credenciales.access_token}`,
                    'Content-Type': 'application/json',
                    'accept': 'application/json'
                }
            }
        );

        console.log(`✅ DEBUG: Respuesta de RD Station:`, {
            status: response.status,
            statusText: response.statusText,
            data: response.data
        });

        return response.data;
    };

    try {
        const result = await executeWithRetry(apiCall, 'CONVERSION_EVENT', { email, eventName });
        console.log(`✅ Evento de conversión creado exitosamente: ${eventName} para ${email}`);
        return true;
    } catch (error) {
        console.error(`❌ Error al crear evento de conversión | Email=${email} | Evento=${eventName}`);
        console.error(`❌ Status: ${error.response?.status} | Data:`, error.response?.data);
        console.error(`❌ Message: ${error.message}`);
        console.error(`❌ Full error:`, error);
        return false;
    }
};

/**
 * Registra un demo desde el sistema de agendamiento
 * Busca o crea el contacto y registra el evento de conversión correspondiente
 * @param {Object} req - Objeto de solicitud de Express
 * @param {Object} res - Objeto de respuesta de Express
 */
const registrarDemo = async (req, res) => {
    try {
        // Verificar credenciales antes de procesar
        if (!credentialsValid) {
            console.log(`❌ ERROR: Credenciales de RD Station no configuradas`);
            return res.status(500).json({
                success: false,
                statusCode: 500,
                error: 'Configuración de RD Station incompleta. Verificar variables de entorno.',
                credentialsStatus: getCredentialsStatus()
            });
        }

        const demoData = req.body;
        const demo_fecha_hora_utc = demoData.Demo_Fecha_Hora || null;

        console.log('📩 Demo recibido:', {
            email: demoData.email,
            name: demoData.name,
            date: demoData.date,
            timeslot: demoData.timeslot,
            source_url: demoData.source_url,
            demoFechaHora: demoData.Demo_Fecha_Hora,
            localDemo: demoData.local_demo,
        });

        // Validar datos requeridos
        if (!demoData.email || !demoData.name || !demoData.date) {
            return res.status(400).json({
                success: false,
                statusCode: 400,
                error: 'Faltan datos requeridos: email, name y date son obligatorios.'
            });
        }

        // Determinar el tipo de evento basado en la URL
        let eventName = 'demo'; // default
        if (demoData.source_url && demoData.source_url.includes('demo-antel')) {
            eventName = 'demo-antel';
        }

        console.log(`📋 Evento determinado: ${eventName}`);

        // Formatear demoFechaHora a formato legible en español
        // La fecha viene en hora LOCAL de Uruguay, no hacer conversión de zona horaria
        if (demoData.Demo_Fecha_Hora) {
            // Parsear la fecha asumiendo que ya está en hora local
            const dateStr = demoData.Demo_Fecha_Hora;
            const date = new Date(dateStr);

            // Extraer componentes de fecha sin conversión de zona horaria
            const year = date.getFullYear();
            const month = date.getMonth();
            const day = date.getDate();
            const hours = date.getHours();
            const minutes = date.getMinutes();

            // Nombres de meses en español
            const monthNames = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
                'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

            // Formatear manualmente para evitar conversiones de zona horaria
            const formattedDate = `${day} de ${monthNames[month]} de ${year} a las ${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}`;
            demoData.Demo_Fecha_Hora = formattedDate;
            console.log(`📅 Demo_Fecha_Hora formateada: ${demoData.Demo_Fecha_Hora}`);
        }


        // Preparar datos del contacto para buscar/crear
        const contactData = {
            email: cleanEmail(demoData.email),
            firstname: demoData.name,
            lastname: demoData.lastname || '',
            phone: demoData.phone,
            state: demoData.state,
            city: demoData.city,
            Demo_Fecha_Hora: demoData.Demo_Fecha_Hora,
            demo_fecha_hora_utc: demo_fecha_hora_utc,
            direccion_demo: demoData.direccion_demo,
            local_demo: demoData.local_demo,
        };

        let existingContact = null;
        let tokenRefreshed = false;
        let emailToUse = contactData.email;

        // Validar email principal
        if (!isValidEmail(contactData.email)) {
            console.log(`⚠️ Email inválido: ${contactData.email}`);

            // Si hay teléfono, generar email ficticio
            if (isValidPhone(contactData.phone)) {
                emailToUse = (await resolveContactEmail({ phone: contactData.phone, writeBack: false, context: 'registro-demo' })).email
                    || generateEmailFromPhone(contactData.phone);
                contactData.email = emailToUse;
                console.log(`🔄 Email generado desde teléfono: ${emailToUse}`);
            } else {
                return res.status(400).json({
                    success: false,
                    statusCode: 400,
                    error: 'Email inválido y no se puede generar desde teléfono.'
                });
            }
        }

        // Buscar contacto existente
        try {
            existingContact = await findContactByEmail(emailToUse, contactData);
        } catch (error) {
            console.log(`❌ Error en búsqueda de contacto: ${error.message}`);
            // Continuar con la creación si no se puede buscar
        }

        let contactAction = '';

        // Actualizar o crear contacto
        if (existingContact) {
            const updateSuccess = await updateContact(existingContact.uuid, contactData);
            if (updateSuccess) {
                console.log(`✅ CONTACTO ACTUALIZADO: ${emailToUse}`);
                contactAction = 'UPDATED';
            } else {
                console.log(`⚠️ Error al actualizar contacto: ${emailToUse}`);
                contactAction = 'UPDATE_FAILED';
            }
        } else {
            const createSuccess = await createContact(contactData);
            if (createSuccess) {
                console.log(`✅ CONTACTO CREADO: ${emailToUse}`);
                contactAction = 'CREATED';
            } else {
                console.log(`❌ Error al crear contacto: ${emailToUse}`);
                return res.status(500).json({
                    success: false,
                    statusCode: 500,
                    error: 'No se pudo crear el contacto en RD Station.'
                });
            }
        }

        // Crear evento de conversión
        console.log(`📅 DEBUG: Iniciando creación de evento de conversión`);
        console.log(`📅 DEBUG: eventName=${eventName}`);
        console.log(`📅 DEBUG: emailToUse=${emailToUse}`);
        console.log(`📅 DEBUG: contactAction=${contactAction}`);

        const eventSuccess = await createConversionEvent(emailToUse, eventName, {
            name: `${demoData.name} ${demoData.lastname || ''}`.trim(),
            email: emailToUse,
            phone: demoData.phone,
            date: demoData.date,
            timeslot: demoData.timeslot,
            local_demo: demoData.local_demo,
            direccion_demo: demoData.direccion_demo,
            state: demoData.state,
            city: demoData.city,
            source_url: demoData.source_url,
            calendar_id: demoData.calendar_id
        });

        console.log(`📅 DEBUG: Resultado del evento de conversión: ${eventSuccess ? 'SUCCESS' : 'FAILED'}`);

        // Abrir conversación de seguimiento en Chatwoot (canal WhatsApp "iChef Center Wpp")
        // con nota privada y los detalles de la demo, para el seguimiento de un agente.
        // Un fallo acá NO debe romper el registro del demo.
        let demoConversation = null;
        try {
            demoConversation = await openDemoConversation({
                email: emailToUse,
                phone: contactData.phone,
                name: `${demoData.name} ${demoData.lastname || ''}`.trim(),
                demo: {
                    fechaHora: demoData.Demo_Fecha_Hora, // ya formateada en español
                    local: demoData.local_demo,
                    direccion: demoData.direccion_demo,
                    sourceUrl: demoData.source_url
                }
            });
            console.log(`✅ Conversación de seguimiento de demo: ID ${demoConversation.conversationId} (${demoConversation.conversationAction})`);
        } catch (conversationError) {
            console.error(`⚠️ Demo registrada pero no se pudo abrir la conversación en Chatwoot (${emailToUse}):`, conversationError.message);
        }

        const responseData = {
            success: true,
            statusCode: 200,
            message: 'Demo registrado exitosamente.',
            data: {
                email: emailToUse,
                contactAction: contactAction,
                eventName: eventName,
                eventCreated: eventSuccess,
                conversationId: demoConversation?.conversationId || null,
                conversationAction: demoConversation?.conversationAction || null
            }
        };

        // Si el evento falló pero el contacto se procesó bien, aún considerarlo exitoso pero con advertencia
        if (!eventSuccess) {
            console.log(`⚠️ ADVERTENCIA: Contacto procesado pero evento falló: ${eventName} para ${emailToUse}`);
            responseData.message = 'Contacto procesado exitosamente, pero hubo un problema al registrar el evento de conversión.';
            responseData.warning = 'El evento de conversión no se pudo crear. Revisar configuración de eventos en RD Station.';
        } else {
            console.log(`✅ DEMO COMPLETAMENTE REGISTRADO: Contacto ${contactAction} + Evento ${eventName} para ${emailToUse}`);
        }

        return res.status(200).json(responseData);

    } catch (error) {
        console.error('Error inesperado en registrarDemo:', error);
        return res.status(500).json({
            success: false,
            statusCode: 500,
            error: 'Error interno del servidor.',
            details: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    }
};


/**
 * Función para obtener el estado del circuit breaker (útil para debugging)
 * @returns {Object} - Estado actual del circuit breaker
 */
const getCircuitBreakerStatus = () => {
    const now = Date.now();
    const timeToReset = circuitBreaker.lastFailureTime ?
        Math.max(0, circuitBreaker.resetTimeout - (now - circuitBreaker.lastFailureTime)) : 0;

    return {
        isOpen: circuitBreaker.isOpen,
        failureCount: circuitBreaker.failureCount,
        lastFailureTime: circuitBreaker.lastFailureTime,
        timeToResetMs: timeToReset,
        timeToResetMinutes: Math.ceil(timeToReset / 1000 / 60),
        canMakeRequest: circuitBreaker.canMakeRequest()
    };
};

/**
 * Función para resetear manualmente el circuit breaker (útil para testing/debugging)
 */
const resetCircuitBreaker = () => {
    console.log('🔄 Circuit breaker reseteado manualmente');
    circuitBreaker.reset();
};

export {
    isValidEmail,
    isValidPhone,
    generateEmailFromPhone,
    refreshAccessToken,
    findContactByEmail,
    createContact,
    updateContact,
    createConversionEvent,
    registrarDemo,
    getCircuitBreakerStatus,
    resetCircuitBreaker,
    getCredentialsStatus,
    initializeCredentials,
    normalizeUruguayanPhone
};