#!/usr/bin/env node
/**
 * Reprocesa oportunidades abiertas de RD Station cuya conversación en Chatwoot
 * no se creó (p. ej. cuando el inbox iChef Center Wpp cambió de ID 34 → 76).
 *
 * Usa exactamente la misma lógica que POST /api/v2/oportunidad/abierta
 * (processOportunidadLead): busca/crea el contacto, REUTILIZA la conversación
 * abierta del inbox si existe (no duplica), asegura la etiqueta "oportunidad"
 * y agrega la nota interna.
 *
 * Uso:
 *   node scripts/reprocess-oportunidades.js [--dry-run] <email|uuid> [<email|uuid> ...]
 *   node scripts/reprocess-oportunidades.js [--dry-run] --file=lista.txt
 *
 *   --dry-run   Solo consulta y muestra lo que haría. No crea nada.
 *   --file=...  Archivo con un email o uuid de RD por línea (# = comentario).
 *
 * Ejemplo:
 *   node scripts/reprocess-oportunidades.js --dry-run 59899618996@email.com
 *
 * Nota: sin --dry-run, si el lead ya tiene conversación abierta se agrega
 * igualmente una nueva nota interna (mismo comportamiento que el endpoint).
 */
import fs from 'node:fs';
import dotenv from 'dotenv';
import rdStationClient from '../src/clients/rdstation.client.js';
import { processOportunidadLead } from '../src/controllers/oportunidad.controller.js';
import { INBOXES } from '../src/config/inboxes.js';

dotenv.config();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseArgs(argv) {
    const dryRun = argv.includes('--dry-run');
    const fileArg = argv.find((arg) => arg.startsWith('--file='));
    const ids = argv.filter((arg) => !arg.startsWith('--'));

    if (fileArg) {
        const content = fs.readFileSync(fileArg.slice('--file='.length), 'utf8');
        for (const line of content.split(/\r?\n/)) {
            const value = line.split('#')[0].trim();
            if (value) ids.push(value);
        }
    }
    return { dryRun, ids: [...new Set(ids.map((id) => id.trim()).filter(Boolean))] };
}

/**
 * Arma un lead con la misma forma que manda la automatización de RD Station.
 * Si el contacto no está en RD pero el valor es un email, usa un lead mínimo
 * (la búsqueda en Chatwoot por email sigue funcionando).
 */
async function buildLead(identifier) {
    const isUuid = UUID_RE.test(identifier);
    let rd = null;
    try {
        rd = isUuid
            ? await rdStationClient.getContactByUuid(identifier)
            : await rdStationClient.getContact(identifier);
    } catch (err) {
        console.warn(`  ⚠️  No se pudo leer ${identifier} en RD Station (HTTP ${err.response?.status ?? 'N/A'}): ${err.message}`);
    }

    if (!rd) {
        if (isUuid) throw new Error(`UUID ${identifier} no encontrado en RD Station`);
        console.warn(`  ⚠️  ${identifier} no encontrado en RD Station; se usa lead mínimo con el email`);
        return { email: identifier, name: identifier };
    }

    return {
        uuid: rd.uuid,
        email: rd.email,
        name: rd.name,
        personal_phone: rd.personal_phone,
        mobile_phone: rd.mobile_phone,
        city: rd.city,
        country: rd.country
    };
}

async function main() {
    const { dryRun, ids } = parseArgs(process.argv.slice(2));

    if (ids.length === 0) {
        console.error('Uso: node scripts/reprocess-oportunidades.js [--dry-run] <email|uuid> ... | --file=lista.txt');
        process.exit(1);
    }

    console.log(`\n🔁 Reproceso de oportunidades — ${ids.length} lead(s) — inbox ${INBOXES.CENTER_WPP}${dryRun ? ' — DRY-RUN (no crea nada)' : ''}\n`);

    const summary = { ok: 0, dryRun: 0, errors: 0 };
    for (const identifier of ids) {
        console.log(`▶ ${identifier}`);
        try {
            const lead = await buildLead(identifier);
            const result = await processOportunidadLead(lead, { dryRun });
            if (result.status === 'dry-run') {
                summary.dryRun += 1;
                console.log(`  ↳ [dry-run] contacto=${result.contactId ?? '(no existe)'} → ${result.action}`);
            } else {
                summary.ok += 1;
                console.log(
                    `  ↳ ✓ contacto=${result.contactId}${result.contactCreated ? ' (creado)' : ''} ` +
                    `conversación=${result.conversationId} ${result.conversationReused ? '(reutilizada)' : '(creada)'}`
                );
            }
        } catch (err) {
            summary.errors += 1;
            console.error(`  ↳ ✗ ${err.message}${err.response?.status ? ` (HTTP ${err.response.status})` : ''}`);
            if (err.response?.data) console.error('    Detalle:', JSON.stringify(err.response.data));
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
    }

    console.log('\nResumen:', summary);
    process.exit(summary.errors > 0 ? 1 : 0);
}

main().catch((err) => {
    console.error('Error fatal:', err);
    process.exit(1);
});
