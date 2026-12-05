// backend/src/services/landing/demoRequest.service.js
//
// "Solicitar demo" del sitio público (landing: modal y página /registro).
// POST /api/public/demo-request — ver routes/public.routes.js.
//
// El interesado queda donde ventas ya trabaja, por el mismo camino de los
// leads de Meta (controllers/metaWebhook.controller.js):
//   - en el CRM de la empresa dueña de Pitbox (LANDING_LEADS_TENANT_SLUG):
//     cliente (el que ya tenga ese correo, teléfono o NIT, o uno nuevo),
//     oportunidad en "nuevo" con origen "web" y una nota con todo lo que dejó;
//   - y un correo a LANDING_LEADS_NOTIFY (por defecto info@esc-datacore.com).
// Si no hay empresa configurada, solo sale el correo. Solo falla si no quedó
// en ninguna de las dos partes (para que el visitante escriba directamente).
//
// Contra bots: campo trampa `website`, tiempo mínimo para llenar el formulario
// y el límite por IP de la ruta. A un bot se le responde "ok" sin guardar nada.
const { Op } = require('sequelize');
const { sequelize } = require('../../config/database');
const { runWithTenantSchema } = require('../../config/tenantContext');
const logger = require('../../config/logger');

const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const MIN_FILL_MS = 2500;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const text = (v, max) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max);

/** NIT con dígito de verificación válido (mismo cálculo de la DIAN que en el formulario). */
function validNit(digits) {
  if (digits.length < 9) return false;
  const base = digits.slice(0, -1);
  const dv = Number(digits.slice(-1));
  const primes = [3, 7, 13, 17, 19, 23, 29, 37, 41, 43, 47, 53, 59, 67, 71];
  let sum = 0;
  for (let i = 0; i < base.length; i += 1) sum += Number(base[base.length - 1 - i]) * primes[i];
  const rem = sum % 11;
  return (rem > 1 ? 11 - rem : rem) === dv;
}

function cleanRequest(body) {
  const nombre = text(body.nombre, 150);
  const negocio = text(body.negocio, 200);
  const email = text(body.email, 150).toLowerCase();
  const telefono = String(body.telefono || '').replace(/[^\d+]/g, '').slice(0, 20);
  const nitDigits = String(body.nit || '').replace(/\D/g, '').slice(0, 15);
  if (nombre.length < 3) throw httpError(400, 'Escribe tu nombre');
  if (negocio.length < 2) throw httpError(400, 'Escribe el nombre de tu negocio');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw httpError(400, 'Revisa tu correo');
  if (telefono && telefono.replace(/\D/g, '').length < 7) throw httpError(400, 'Revisa el teléfono');
  if (nitDigits && !validNit(nitDigits)) throw httpError(400, 'Revisa el NIT: el dígito de verificación no coincide');
  if (body.consent !== true) throw httpError(400, 'Para continuar debes autorizar el tratamiento de tus datos');
  return {
    nombre,
    cargo: text(body.cargo, 100) || null,
    negocio,
    // Sin dígito de verificación: así se guarda el documento del cliente.
    nit: nitDigits ? nitDigits.slice(0, -1) : null,
    nitDv: nitDigits ? nitDigits.slice(-1) : null,
    email,
    telefono: telefono || null,
    modulo: text(body.modulo_interes, 120) || null,
    recorrido: text(body.recorrido_visto, 200) || null,
    pagina: text(body.pagina, 80) || null,
  };
}

async function findLeadsTenant() {
  const slug = String(process.env.LANDING_LEADS_TENANT_SLUG || '').trim();
  if (!slug) return null;
  const [rows] = await sequelize.query(
    'SELECT id, schema_name, company_name FROM public.tenants WHERE slug = :slug AND is_active = true LIMIT 1',
    { replacements: { slug } },
  );
  if (!rows[0]) {
    logger.warn(`[demo-request] LANDING_LEADS_TENANT_SLUG="${slug}" no corresponde a una empresa activa`);
    return null;
  }
  return rows[0];
}

function noteFor(r) {
  return [
    'Solicitud de demo desde el sitio web.',
    `Negocio: ${r.negocio}${r.nit ? ` (NIT ${r.nit}-${r.nitDv})` : ''}`,
    `Contacto: ${r.nombre}${r.cargo ? `, ${r.cargo}` : ''} · ${r.email}${r.telefono ? ` · ${r.telefono}` : ''}`,
    r.recorrido ? `Vio el recorrido de la demo: ${r.recorrido}${r.modulo ? ` (${r.modulo})` : ''}` : null,
    r.pagina ? `Desde la página: ${r.pagina}` : null,
  ].filter(Boolean).join('\n');
}

/** Cliente + oportunidad + nota en el CRM de la empresa de Pitbox. */
async function saveToCrm(tenant, r) {
  const { getEffectiveModulesForTenantId } = require('../moduleAccess');
  const modules = await getEffectiveModulesForTenantId(tenant.id);
  if (!modules.includes('crm')) {
    logger.warn(`[demo-request] La empresa ${tenant.id} no tiene el módulo CRM: la solicitud solo va por correo`);
    return null;
  }
  return runWithTenantSchema(tenant.schema_name || null, async () => {
    const { Customer, Opportunity, CustomerInteraction } = require('../../models');
    // El cliente que ya exista: primero por NIT, luego por correo y luego por
    // teléfono — nunca el de mostrador (CONSUMIDOR FINAL, NIT 222222222222):
    // en ESC DataCore ese cliente tenía un correo real y la oportunidad de
    // una solicitud quedó a su nombre (dic-2026).
    const notGeneric = { [Op.or]: [{ tax_id: null }, { tax_id: { [Op.notRegexp]: '^2+$' } }] };
    const lookups = [
      r.nit && { tax_id: r.nit },
      { email: r.email },
      r.telefono && { [Op.or]: [{ phone: r.telefono }, { mobile: r.telefono }] },
    ].filter(Boolean);
    let customer = null;
    for (const match of lookups) {
      customer = await Customer.findOne({ where: { tenant_id: tenant.id, [Op.and]: [match, notGeneric] }, order: [['created_at', 'DESC']] });
      if (customer) break;
    }
    if (!customer) {
      const parts = r.nombre.split(' ');
      customer = await Customer.create({
        tenant_id: tenant.id,
        customer_type: r.nit ? 'company' : 'individual',
        first_name: parts[0],
        last_name: parts.slice(1).join(' ') || '',
        business_name: r.negocio,
        tax_id: r.nit,
        document_type: r.nit ? '31' : '13',
        email: r.email,
        phone: r.telefono,
        is_active: true,
      });
    }
    // Si la misma persona vuelve a enviar el formulario el mismo día, se suma
    // la nota a la oportunidad que ya existe en vez de duplicarla.
    const recent = await Opportunity.findOne({
      where: { tenant_id: tenant.id, customer_id: customer.id, source: 'web', created_at: { [Op.gte]: new Date(Date.now() - 24 * 3600 * 1000) } },
      order: [['created_at', 'DESC']],
    });
    const opportunity = recent || await Opportunity.create({
      tenant_id: tenant.id, branch_id: null, customer_id: customer.id, owner_user_id: null,
      source: 'web', stage: 'nuevo', stage_changed_at: new Date(),
    });
    await CustomerInteraction.create({
      tenant_id: tenant.id, customer_id: customer.id, user_id: null,
      type: 'nota', outcome: 'sin_respuesta', summary: noteFor(r),
    });
    if (recent) return { customerId: customer.id, opportunityId: recent.id, repeated: true };
    try {
      await require('../crmAutomationEngine').applyOpportunityCreatedRules(tenant.id, opportunity);
    } catch (error) {
      logger.warn(`[demo-request] Reglas del CRM para la oportunidad ${opportunity.id}: ${error.message}`);
    }
    return { customerId: customer.id, opportunityId: opportunity.id };
  });
}

async function notifyByEmail(r, crm) {
  const { sendEmail } = require('../emailService');
  const to = String(process.env.LANDING_LEADS_NOTIFY || 'info@esc-datacore.com').split(/[,;\s]+/).filter(Boolean);
  const rows = [
    ['Nombre', r.nombre], ['Cargo', r.cargo], ['Negocio', r.negocio],
    ['NIT', r.nit ? `${r.nit}-${r.nitDv}` : null], ['Correo', r.email], ['Teléfono / WhatsApp', r.telefono],
    ['Recorrido de la demo', r.recorrido ? `${r.recorrido}${r.modulo ? ` (${r.modulo})` : ''}` : null],
    ['Página', r.pagina],
    ['CRM', crm ? 'Oportunidad creada en "Nuevo"' : 'No se guardó en el CRM (revisar LANDING_LEADS_TENANT_SLUG)'],
  ].filter(([, v]) => v);
  const html = `<h2 style="font-family:sans-serif">Nueva solicitud de demo de Pitbox</h2>
<table style="font-family:sans-serif;font-size:14px;border-collapse:collapse">${rows.map(([k, v]) => `<tr><td style="padding:4px 12px 4px 0;color:#666">${esc(k)}</td><td style="padding:4px 0"><b>${esc(v)}</b></td></tr>`).join('')}</table>`;
  const result = await sendEmail({
    to, replyTo: { email: r.email, name: r.nombre },
    subject: `Solicitud de demo: ${r.negocio}`,
    html,
    text: rows.map(([k, v]) => `${k}: ${v}`).join('\n'),
  });
  return result?.success !== false;
}

async function createDemoRequest(body = {}, meta = {}) {
  // Bots: responder "ok" sin guardar ni avisar.
  const elapsed = Number(body.elapsed_ms);
  if (body.website || (Number.isFinite(elapsed) && elapsed < MIN_FILL_MS)) {
    logger.warn(`[demo-request] Descartada como bot (ip ${meta.ip || '?'})`);
    return { received: true };
  }
  const r = cleanRequest(body);

  let crm = null;
  try {
    const tenant = await findLeadsTenant();
    if (tenant) crm = await saveToCrm(tenant, r);
  } catch (error) {
    logger.error(`[demo-request] No se guardó en el CRM: ${error.message}`, { stack: error.stack });
  }

  let mailed = false;
  try {
    mailed = await notifyByEmail(r, crm);
  } catch (error) {
    logger.error(`[demo-request] No se envió el correo: ${error.message}`);
  }

  if (!crm && !mailed) {
    logger.error(`[demo-request] Solicitud perdida: ${JSON.stringify(r)}`);
    throw httpError(503, 'No pudimos registrar tu solicitud en este momento. Escríbenos a info@esc-datacore.com');
  }
  logger.info(`[demo-request] ${r.negocio} <${r.email}> -> CRM ${crm ? crm.opportunityId : 'no'} · correo ${mailed ? 'sí' : 'no'}`);
  return { received: true };
}

module.exports = { createDemoRequest, cleanRequest, validNit };
