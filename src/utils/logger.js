/**
 * Logger estructurado (pino) con identificador de petición.
 *
 * - Nivel: LOG_LEVEL (trace, debug, info, warn, error; default info).
 * - Formato: LOG_FORMAT=json (una línea JSON por log) o pretty (legible).
 *   Sin LOG_FORMAT: pretty en una terminal, json en producción (Easypanel).
 * - Cada log hecho durante una petición HTTP lleva su reqId (también en la
 *   cabecera x-request-id de la respuesta), incluso en lo que corre después
 *   con setImmediate o promesas.
 * - installConsole() redirige console.log/info/warn/error/debug al logger,
 *   así el código viejo sale con nivel y reqId sin cambiarlo. Código nuevo:
 *   import logger from './utils/logger.js' y logger.info({ datos }, 'mensaje').
 */
import 'dotenv/config';
import pino from 'pino';
import pinoPretty from 'pino-pretty';
import util from 'node:util';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

export const requestContext = new AsyncLocalStorage();

const format = process.env.LOG_FORMAT || (process.stdout.isTTY ? 'pretty' : 'json');

const destination = format === 'pretty'
    ? pinoPretty({ sync: true, colorize: true, translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname' })
    : pino.destination({ sync: true });

const logger = pino({
    level: process.env.LOG_LEVEL || 'info',
    base: undefined,
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    mixin() {
        const ctx = requestContext.getStore();
        return ctx ? { reqId: ctx.reqId } : {};
    },
}, destination);

/**
 * Error en forma segura para el log: sin config/headers de axios,
 * que llevan tokens.
 */
export function serializeError(err) {
    if (!(err instanceof Error)) return err;
    const out = { type: err.name, message: err.message, stack: err.stack };
    if (err.code) out.code = err.code;
    if (err.response?.status) out.status = err.response.status;
    if (err.config?.method && err.config?.url) {
        out.request = `${String(err.config.method).toUpperCase()} ${err.config.url.split('?')[0]}`;
    }
    return out;
}

let consoleInstalled = false;

export function installConsole() {
    if (consoleInstalled) return;
    consoleInstalled = true;
    const toLogger = (level) => (...args) => {
        const err = args.find((a) => a instanceof Error);
        const msg = util.format(...args.map((a) => (a === err ? a.message : a)));
        if (err) logger[level]({ err: serializeError(err) }, msg);
        else logger[level](msg);
    };
    console.log = toLogger('info');
    console.info = toLogger('info');
    console.warn = toLogger('warn');
    console.error = toLogger('error');
    console.debug = toLogger('debug');
}

/**
 * Middleware: asigna reqId (o usa x-request-id si viene), lo devuelve en la
 * respuesta y loguea cada petición al terminar. Montarlo después de
 * express.json(): el parser de body pierde el contexto asíncrono.
 */
export function requestLogger(req, res, next) {
    const incoming = String(req.get('x-request-id') || '').replace(/[^\w.-]/g, '').slice(0, 64);
    const reqId = incoming || crypto.randomBytes(4).toString('hex');
    req.id = reqId;
    res.setHeader('x-request-id', reqId);
    const start = process.hrtime.bigint();
    res.on('finish', () => {
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
        const url = req.originalUrl.split('?')[0];
        logger[level](
            { reqId, method: req.method, url, status: res.statusCode, ms: Math.round(ms) },
            `${req.method} ${url} ${res.statusCode} ${Math.round(ms)}ms`
        );
    });
    requestContext.run({ reqId }, next);
}

export default logger;
