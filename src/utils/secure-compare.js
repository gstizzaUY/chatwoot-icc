import crypto from 'node:crypto';

/**
 * Compara un secreto recibido con el esperado en tiempo constante (SEG-08).
 * `a !== b` corta en el primer carácter distinto y deja medir cuánto acertó
 * quien prueba claves. Se comparan los hash SHA-256 para que el largo tampoco
 * cambie el tiempo. Vacío, null o undefined nunca coinciden: un secreto sin
 * configurar no deja pasar a quien no manda nada.
 *
 * @param {unknown} provided - lo que llegó en la petición
 * @param {unknown} expected - el valor de la variable de entorno
 * @returns {boolean}
 */
export function safeEqual(provided, expected) {
    if (provided == null || expected == null) return false;
    const a = String(provided);
    const b = String(expected);
    if (!a || !b) return false;
    const ha = crypto.createHash('sha256').update(a).digest();
    const hb = crypto.createHash('sha256').update(b).digest();
    return crypto.timingSafeEqual(ha, hb) && a === b;
}

export default safeEqual;
