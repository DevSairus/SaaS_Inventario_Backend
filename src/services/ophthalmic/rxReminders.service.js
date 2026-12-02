// backend/src/services/ophthalmic/rxReminders.service.js
//
// Consultorio, Fase 5 — recordatorio de control cuando la fórmula está por
// vencer (o venció sin control).
//
// - Lista de controles por vencer: fórmulas vigentes que vencen en los
//   próximos N días (oc_settings.rx_reminder_days de la sede) o vencidas en
//   los últimos 90 días. Se omiten las fórmulas reemplazadas por una más
//   reciente del mismo tipo y los pacientes que ya tienen cita futura.
// - Recordar: por WhatsApp (plantilla «Recordatorio de control») o, sin
//   WhatsApp conectado, con enlace wa.me; o como tarea de seguimiento en el
//   CRM (si la empresa tiene CRM) para que alguien llame.
// - Automático (sedes con rx_reminders_auto): una vez por fórmula, a las
//   9:25 a. m. (jobs/scheduler.js), solo por WhatsApp conectado.
// Cada envío queda en oc_rx_reminders (la fórmula es inmutable).

const { Op } = require('sequelize');
const {
  OcPrescription, OcPatient, OcAppointment, OcSettings, OcRxReminder, OcDocumentAnnulment,
} = require('../../models/ophthalmic/OphthalmicModels');
const { tenantTimeZone, localDateStr } = require('../../utils/tenantTime');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const fullName = (p) => (p ? [p.first_name, p.second_name, p.first_last_name, p.second_last_name].filter(Boolean).join(' ') : null);
const capital = (s) => (s ? s.charAt(0) + s.slice(1).toLowerCase() : s);
const addDays = (ymd, n) => { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const fmtDate = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('es-CO', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' });
const KIND_TEXT = { gafas: 'gafas', lentes_contacto: 'lentes de contacto' };
const EXPIRED_LOOKBACK_DAYS = 90;

async function tenantOf(tenantId) {
  const { Tenant } = require('../../models');
  return Tenant.findByPk(tenantId, { attributes: ['id', 'company_name', 'business_config'] });
}

async function reminderDays(tenantId, branchId) {
  const s = branchId ? await OcSettings.findOne({ where: { tenant_id: tenantId, branch_id: branchId }, attributes: ['rx_reminder_days'] }) : null;
  return s?.rx_reminder_days || 30;
}

/**
 * Fórmulas candidatas en [from, to], sin anular, sin una fórmula más reciente
 * del mismo tipo y sin cita futura del paciente. Devuelve filas planas.
 */
async function candidates(tenantId, { branchId = null, from, to }) {
  const where = { tenant_id: tenantId, valid_until: { [Op.between]: [from, to] } };
  if (branchId) where.branch_id = branchId;
  const rxs = await OcPrescription.findAll({
    where,
    attributes: ['id', 'number', 'kind', 'patient_id', 'branch_id', 'valid_until', 'issued_at'],
    order: [['valid_until', 'ASC']],
    limit: 1000,
  });
  if (!rxs.length) return [];
  const ids = rxs.map((r) => r.id);
  const patientIds = [...new Set(rxs.map((r) => r.patient_id))];
  const [annulled, newer, upcoming, patients, reminders] = await Promise.all([
    OcDocumentAnnulment.findAll({ where: { tenant_id: tenantId, entity_type: 'oc_prescription', entity_id: ids }, attributes: ['entity_id'] }),
    OcPrescription.findAll({ where: { tenant_id: tenantId, patient_id: patientIds }, attributes: ['id', 'patient_id', 'kind', 'issued_at'] }),
    OcAppointment.findAll({
      where: { tenant_id: tenantId, patient_id: patientIds, status: ['programada', 'confirmada'], scheduled_at: { [Op.gte]: new Date() } },
      attributes: ['patient_id', 'scheduled_at'],
    }),
    OcPatient.findAll({ where: { tenant_id: tenantId, id: patientIds }, attributes: ['id', 'first_name', 'second_name', 'first_last_name', 'second_last_name', 'document_type', 'document_number', 'mobile', 'phone', 'customer_id'] }),
    OcRxReminder.findAll({ where: { tenant_id: tenantId, prescription_id: ids }, order: [['created_at', 'DESC']] }),
  ]);
  const annulledSet = new Set(annulled.map((a) => a.entity_id));
  const withAppointment = new Set(upcoming.map((a) => a.patient_id));
  const patientMap = new Map(patients.map((p) => [p.id, p]));
  return rxs
    .filter((r) => !annulledSet.has(r.id))
    .filter((r) => !newer.some((n) => n.patient_id === r.patient_id && n.kind === r.kind && n.id !== r.id && new Date(n.issued_at) > new Date(r.issued_at)))
    .filter((r) => !withAppointment.has(r.patient_id))
    .map((r) => {
      const p = patientMap.get(r.patient_id);
      const own = reminders.filter((m) => m.prescription_id === r.id);
      const last = own[0] || null;
      return {
        prescription_id: r.id,
        number: r.number,
        kind: r.kind,
        branch_id: r.branch_id,
        valid_until: r.valid_until,
        patient_id: r.patient_id,
        patient_name: fullName(p),
        patient_document: p ? `${p.document_type} ${p.document_number}` : null,
        mobile: p?.mobile || p?.phone || null,
        customer_id: p?.customer_id || null,
        reminders_count: own.filter((m) => m.status === 'enviado').length,
        last_reminder: last ? { at: last.created_at, channel: last.channel, status: last.status, error: last.error, automatic: last.automatic } : null,
      };
    });
}

/** window: 'por_vencer' (hoy a hoy+N) | 'vencidas' (últimos 90 días). */
async function listDue(tenantId, { branchId = null, window = 'por_vencer' } = {}) {
  const tenant = await tenantOf(tenantId);
  const today = localDateStr(new Date(), tenantTimeZone(tenant));
  const days = await reminderDays(tenantId, branchId);
  const range = window === 'vencidas'
    ? { from: addDays(today, -EXPIRED_LOOKBACK_DAYS), to: addDays(today, -1) }
    : { from: today, to: addDays(today, days) };
  const rows = await candidates(tenantId, { branchId, ...range });
  return { days, today, window, rows: window === 'vencidas' ? rows.reverse() : rows };
}

async function buildMessage(tenant, rx, patient) {
  const { Branch } = require('../../models');
  const { eventTemplate } = require('../waEventTemplates');
  const branch = await Branch.findOne({ where: { id: rx.branch_id }, attributes: ['name'] });
  const name = capital(patient?.first_name) || 'paciente';
  const when = fmtDate(rx.valid_until);
  const today = localDateStr(new Date(), tenantTimeZone(tenant));
  const verb = rx.valid_until < today ? 'venció' : 'vence';
  return {
    body: `Hola ${name}! Tu fórmula de ${KIND_TEXT[rx.kind] || 'gafas'} en *${tenant.company_name}* ${verb} el ${when}.\n\nTe recomendamos agendar tu control visual${branch?.name ? ` en ${branch.name}` : ''}. ¡Te esperamos!`,
    template: eventTemplate(tenant, 'oc_rx_control', [name, when, branch?.name || tenant.company_name]),
    phone: patient?.mobile || patient?.phone || '',
  };
}

async function loadRx(tenantId, rxId, branchId) {
  const rx = await OcPrescription.findOne({ where: { id: rxId, tenant_id: tenantId }, attributes: ['id', 'number', 'kind', 'patient_id', 'branch_id', 'valid_until'] });
  if (!rx || (branchId && rx.branch_id !== branchId)) throw httpError(404, 'Fórmula no encontrada');
  const patient = await OcPatient.findOne({ where: { id: rx.patient_id, tenant_id: tenantId } });
  return { rx, patient };
}

/**
 * Recordar un control a mano. channel: 'whatsapp' (o wa.me si no hay
 * conexión) | 'crm_task' (tarea de seguimiento en el CRM).
 */
async function send(tenantId, rxId, branchId, channel, user) {
  const { rx, patient } = await loadRx(tenantId, rxId, branchId);
  if (channel === 'crm_task') {
    const { getEffectiveModulesForTenantId } = require('../moduleAccess');
    if (!(await getEffectiveModulesForTenantId(tenantId)).includes('crm')) throw httpError(400, 'La empresa no tiene el módulo CRM');
    if (!patient?.customer_id) throw httpError(400, 'El paciente no está vinculado a un cliente: edítalo y guárdalo para crearlo');
    const { FollowUpTask } = require('../../models');
    const due = new Date();
    due.setDate(due.getDate() + 1);
    const task = await FollowUpTask.create({
      tenant_id: tenantId,
      branch_id: rx.branch_id,
      customer_id: patient.customer_id,
      assigned_to_user_id: user.id,
      created_by_user_id: user.id,
      title: `Recordar control visual: fórmula ${rx.number} ${rx.valid_until < localDateStr(new Date(), 'America/Bogota') ? 'venció' : 'vence'} el ${fmtDate(rx.valid_until)}`.slice(0, 255),
      due_at: due,
    });
    await OcRxReminder.create({ tenant_id: tenantId, prescription_id: rx.id, patient_id: rx.patient_id, channel: 'crm_task', status: 'enviado', follow_up_task_id: task.id, created_by: user.id });
    return { channel: 'crm_task', task_id: task.id };
  }
  const tenant = await tenantOf(tenantId);
  const { deliverWhatsApp, FALLBACK } = require('../whatsappDelivery');
  const { body, template, phone } = await buildMessage(tenant, rx, patient);
  const sent = String(phone).replace(/\D/g, '')
    ? await deliverWhatsApp({ tenantId, to: phone, body, template, userId: user.id, source: 'oc_rx_control' })
    : { channel: 'wa_me', waLink: `https://wa.me/?text=${encodeURIComponent(body)}`, reason: FALLBACK.NOT_CONNECTED };
  await OcRxReminder.create({
    tenant_id: tenantId, prescription_id: rx.id, patient_id: rx.patient_id,
    channel: sent.channel === 'cloud_api' ? 'whatsapp' : 'wa_link', status: 'enviado', created_by: user.id,
  });
  return sent;
}

/** Automático: sedes con rx_reminders_auto, una vez por fórmula. Schema del tenant ya fijado. */
async function processTenant(tenant, results) {
  const sedes = await OcSettings.findAll({ where: { tenant_id: tenant.id, rx_reminders_auto: true }, attributes: ['branch_id', 'rx_reminder_days'] });
  if (!sedes.length) return;
  const today = localDateStr(new Date(), tenantTimeZone(tenant));
  const { deliverWhatsApp, FALLBACK } = require('../whatsappDelivery');
  for (const sede of sedes) {
    const rows = await candidates(tenant.id, { branchId: sede.branch_id, from: today, to: addDays(today, sede.rx_reminder_days || 30) });
    for (const row of rows.filter((r) => !r.last_reminder)) {
      const { rx, patient } = await loadRx(tenant.id, row.prescription_id, null);
      const { body, template, phone } = await buildMessage(tenant, rx, patient);
      const log = { tenant_id: tenant.id, prescription_id: rx.id, patient_id: rx.patient_id, channel: 'whatsapp', automatic: true };
      if (!String(phone).replace(/\D/g, '')) {
        await OcRxReminder.create({ ...log, status: 'error', error: 'El paciente no tiene celular' });
        results.skipped++;
        continue;
      }
      try {
        await deliverWhatsApp({ tenantId: tenant.id, to: phone, body, template, allowWaLink: false, source: 'oc_rx_control' });
        await OcRxReminder.create({ ...log, status: 'enviado' });
        results.sent++;
      } catch (err) {
        const detail = {
          [FALLBACK.NOT_CONNECTED]: 'WhatsApp no está conectado',
          [FALLBACK.WINDOW_CLOSED]: 'Sin plantilla de WhatsApp para «Recordatorio de control»',
        }[err.fallbackReason] || String(err.message || 'Error').slice(0, 240);
        await OcRxReminder.create({ ...log, status: 'error', error: detail });
        results.errors++;
      }
    }
  }
}

async function runAuto() {
  const { Tenant } = require('../../models');
  const { runWithTenantSchema } = require('../../config/tenantContext');
  const { getEffectiveModulesForTenantId } = require('../moduleAccess');
  const results = { sent: 0, skipped: 0, errors: 0 };
  const tenants = await Tenant.findAll({ attributes: ['id', 'schema_name', 'company_name', 'business_config'] });
  for (const tenant of tenants) {
    try {
      if (!(await getEffectiveModulesForTenantId(tenant.id)).includes('ophthalmic_clinic')) continue;
      if (tenant.schema_name) await runWithTenantSchema(tenant.schema_name, () => processTenant(tenant, results));
      else await processTenant(tenant, results);
    } catch (err) {
      results.errors++;
      console.error(`❌ [OC-RX-REMINDER] ${tenant.company_name}:`, err.message);
    }
  }
  return results;
}

module.exports = { listDue, send, runAuto, processTenant, candidates, buildMessage };
