// backend/src/services/ophthalmic/appointments.service.js
// Consultorio oftálmico, Fase 1: agenda, admisión y recordatorios
// (oc_appointments, migración 2026113002).
//
// Estados:  programada → confirmada → en_sala → atendida
//           programada/confirmada → cancelada | no_asistio
//           en_sala → cancelada (el paciente se fue sin atenderse)
// - Un profesional no puede tener dos citas que se crucen (las canceladas y
//   no asistidas no cuentan). Se revisa con un candado por profesional dentro
//   de la transacción para que dos recepcionistas no agenden el mismo hueco.
// - La admisión (en_sala) fija el tipo de usuario y el pagador de ESA atención
//   (van al RIPS en la Fase 6) y exige la constancia del consentimiento
//   informado: firma en papel (texto de la sede, guardado con su hash) o
//   registrada por el profesional.
// - Recordatorios por WhatsApp: a mano desde la agenda (wa.me si no hay
//   WhatsApp conectado) o automáticos el día anterior si la sede los activa
//   (solo salen con plantilla aprobada; si falla queda reminder_error).
const crypto = require('crypto');
const { Op } = require('sequelize');
const { sequelize } = require('../../config/database');
const { OcAppointment, OcPatient, OcSettings, associateCore, APPOINTMENT_TYPES } = require('../../models/ophthalmic/OphthalmicModels');
const rips = require('../../data/ophthalmic/ripsCatalogs');
const { tenantTimeZone, wallTimeToInstant, localDateStr, localDayRange, formatDateTimeEs } = require('../../utils/tenantTime');

const httpError = (status, message) => Object.assign(new Error(message), { status });

const OPEN = ['programada', 'confirmada', 'en_sala'];
const TRANSITIONS = {
  confirm: ['programada'],
  admit: ['programada', 'confirmada'],
  cancel: ['programada', 'confirmada', 'en_sala'],
  no_show: ['programada', 'confirmada'],
  attend: ['en_sala'],
  reschedule: ['programada', 'confirmada'],
};
const CONSENT_METHODS = ['firma_fisica', 'registro_profesional'];

const fullName = (u) => (u ? `${u.first_name || ''} ${u.last_name || ''}`.trim() : null);
const patientName = (p) => [p.first_name, p.second_name, p.first_last_name, p.second_last_name].filter(Boolean).join(' ');

async function tenantOf(tenantId) {
  const { Tenant } = require('../../models');
  return Tenant.findByPk(tenantId, { attributes: ['id', 'company_name', 'business_config'] });
}

/** 'YYYY-MM-DD' + 'HH:mm' en la hora local de la empresa → instante. */
function parseWhen(body, timeZone) {
  if (body.scheduled_at && !body.date) {
    const d = new Date(body.scheduled_at);
    if (Number.isNaN(d.getTime())) throw httpError(400, 'Fecha y hora inválidas');
    return d;
  }
  const date = String(body.date || '');
  const time = String(body.time || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) throw httpError(400, 'Fecha y hora inválidas');
  return wallTimeToInstant(date, time, timeZone);
}

async function assertProfessional(tenantId, professionalId) {
  const { User } = require('../../models');
  const u = professionalId && await User.findOne({ where: { id: professionalId, tenant_id: tenantId, is_active: true }, attributes: ['id', 'first_name', 'last_name'] });
  if (!u) throw httpError(400, 'Profesional no encontrado o inactivo');
  return u;
}

/** Lanza 409 si el profesional ya tiene una cita que se cruza. Debe ir en transacción. */
async function assertNoOverlap({ tenantId, professionalId, start, minutes, excludeId = null, transaction }) {
  await sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:k))', { replacements: { k: `oc_appt:${professionalId}` }, transaction });
  const end = new Date(start.getTime() + minutes * 60000);
  const where = {
    tenant_id: tenantId,
    professional_id: professionalId,
    status: { [Op.in]: OPEN },
    scheduled_at: { [Op.lt]: end, [Op.gte]: new Date(start.getTime() - 8 * 3600000) },
  };
  if (excludeId) where.id = { [Op.ne]: excludeId };
  const candidates = await OcAppointment.findAll({ where, attributes: ['id', 'scheduled_at', 'duration_minutes'], transaction });
  const clash = candidates.find((a) => new Date(a.scheduled_at).getTime() + a.duration_minutes * 60000 > start.getTime());
  if (clash) throw httpError(409, 'El profesional ya tiene una cita que se cruza con ese horario');
}

/** Duración de un tipo de cita en la sede (minutos). */
function durationFor(settings, type) {
  const byType = Number(settings?.appointment_minutes_by_type?.[type]);
  return Number.isInteger(byType) && byType >= 5 ? byType : (settings?.appointment_minutes || 20);
}

async function settingsFor(tenantId, branchId) {
  return OcSettings.findOne({ where: { tenant_id: tenantId, branch_id: branchId } });
}

function toDto(a, timeZone) {
  const plain = a.get ? a.get({ plain: true }) : a;
  return {
    ...plain,
    local_date: localDateStr(plain.scheduled_at, timeZone),
    patient_name: plain.patient ? patientName(plain.patient) : null,
    professional_name: fullName(plain.professional),
  };
}

const INCLUDE = () => {
  associateCore();
  const { User } = require('../../models');
  return [
    { model: OcPatient, as: 'patient', attributes: ['id', 'document_type', 'document_number', 'first_name', 'second_name', 'first_last_name', 'second_last_name', 'mobile', 'phone', 'birth_date', 'user_type', 'customer_id'] },
    { model: User, as: 'professional', attributes: ['id', 'first_name', 'last_name'] },
  ];
};

async function list(tenantId, { branchId, date, from, to, professionalId, status, patientId } = {}) {
  const tenant = await tenantOf(tenantId);
  const tz = tenantTimeZone(tenant);
  const where = { tenant_id: tenantId };
  if (branchId) where.branch_id = branchId;
  if (professionalId) where.professional_id = professionalId;
  if (patientId) where.patient_id = patientId;
  if (status) where.status = String(status).split(',');
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  if (date && dateRe.test(date)) {
    const [s, e] = localDayRange(date, tz);
    where.scheduled_at = { [Op.between]: [s, e] };
  } else if (from && to && dateRe.test(from) && dateRe.test(to)) {
    where.scheduled_at = { [Op.between]: [localDayRange(from, tz)[0], localDayRange(to, tz)[1]] };
  }
  const rows = await OcAppointment.findAll({ where, include: INCLUDE(), order: [['scheduled_at', 'ASC']], limit: 500 });
  // Estado del cobro (Fase 3) para mostrar "Cobrar" o la factura.
  const { OcCharge } = require('../../models/ophthalmic/OphthalmicModels');
  const charges = rows.length ? await OcCharge.findAll({
    where: { tenant_id: tenantId, appointment_id: rows.map((r) => r.id), status: { [Op.ne]: 'anulado' } },
    attributes: ['appointment_id', 'status', 'sale_id', 'message'],
  }) : [];
  const byAppt = new Map(charges.map((c) => [c.appointment_id, c.get({ plain: true })]));
  return rows.map((a) => ({ ...toDto(a, tz), charge: byAppt.get(a.id) || null }));
}

async function load(tenantId, id, branchId) {
  const a = await OcAppointment.findOne({ where: { id, tenant_id: tenantId }, include: INCLUDE() });
  if (!a) throw httpError(404, 'Cita no encontrada');
  if (branchId && a.branch_id !== branchId) throw httpError(404, 'Cita no encontrada');
  return a;
}

function assertTransition(a, action) {
  if (!TRANSITIONS[action].includes(a.status)) {
    throw httpError(409, `No se puede ${{
      confirm: 'confirmar', admit: 'admitir', cancel: 'cancelar', no_show: 'marcar como no asistida', attend: 'marcar como atendida', reschedule: 'reagendar',
    }[action]} una cita en estado "${a.status.replace('_', ' ')}"`);
  }
}

async function create(tenantId, branchId, body, userId) {
  const { Branch } = require('../../models');
  const branch = await Branch.findOne({ where: { id: branchId, tenant_id: tenantId, is_active: true }, attributes: ['id'] });
  if (!branch) throw httpError(400, 'Sede no encontrada');
  const patient = await OcPatient.findOne({ where: { id: body.patient_id, tenant_id: tenantId } });
  if (!patient) throw httpError(400, 'Paciente no encontrado');
  if (!patient.is_active) throw httpError(400, 'El paciente está inactivo');
  await assertProfessional(tenantId, body.professional_id);

  const tenant = await tenantOf(tenantId);
  const start = parseWhen(body, tenantTimeZone(tenant));
  const settings = await settingsFor(tenantId, branchId);
  const type = APPOINTMENT_TYPES.includes(body.appointment_type) ? body.appointment_type : 'consulta_optometria';
  // Sin duración explícita: la del tipo de cita en la sede, o la general.
  const minutes = body.duration_minutes ? Number(body.duration_minutes) : durationFor(settings, type);
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 480) throw httpError(400, 'Duración inválida');
  const payerType = rips.codes(rips.PAYER_TYPES).includes(body.payer_type) ? body.payer_type : 'particular';

  const row = await sequelize.transaction(async (transaction) => {
    await assertNoOverlap({ tenantId, professionalId: body.professional_id, start, minutes, transaction });
    return OcAppointment.create({
      tenant_id: tenantId,
      branch_id: branchId,
      patient_id: patient.id,
      professional_id: body.professional_id,
      scheduled_at: start,
      duration_minutes: minutes,
      appointment_type: type,
      reason: String(body.reason || '').trim().slice(0, 2000) || null,
      payer_type: payerType,
      payer_name: payerType === 'particular' ? null : (String(body.payer_name || '').trim().slice(0, 150) || patient.insurer_name || null),
      notes: String(body.notes || '').trim().slice(0, 2000) || null,
      created_by: userId || null,
    }, { transaction });
  });
  return toDto(await load(tenantId, row.id), tenantTimeZone(tenant));
}

async function confirm(tenantId, id, branchId, userId) {
  const a = await load(tenantId, id, branchId);
  assertTransition(a, 'confirm');
  await a.update({ status: 'confirmada', confirmed_at: new Date(), confirmed_by: userId || null });
  return a;
}

async function cancel(tenantId, id, branchId, reason) {
  const a = await load(tenantId, id, branchId);
  assertTransition(a, 'cancel');
  const r = String(reason || '').trim().slice(0, 250);
  if (!r) throw httpError(400, 'Escribe el motivo de la cancelación');
  await a.update({ status: 'cancelada', cancelled_at: new Date(), cancelled_reason: r });
  return a;
}

async function noShow(tenantId, id, branchId) {
  const a = await load(tenantId, id, branchId);
  assertTransition(a, 'no_show');
  if (new Date(a.scheduled_at) > new Date()) throw httpError(409, 'La cita todavía no ha empezado');
  await a.update({ status: 'no_asistio' });
  return a;
}

async function attend(tenantId, id, branchId) {
  const a = await load(tenantId, id, branchId);
  assertTransition(a, 'attend');
  await a.update({ status: 'atendida', attended_at: new Date() });
  return a;
}

async function reschedule(tenantId, id, branchId, body) {
  const a = await load(tenantId, id, branchId);
  assertTransition(a, 'reschedule');
  const tenant = await tenantOf(tenantId);
  const start = parseWhen(body, tenantTimeZone(tenant));
  const professionalId = body.professional_id || a.professional_id;
  if (professionalId !== a.professional_id) await assertProfessional(tenantId, professionalId);
  const minutes = body.duration_minutes ? Number(body.duration_minutes) : a.duration_minutes;
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 480) throw httpError(400, 'Duración inválida');

  await sequelize.transaction(async (transaction) => {
    await assertNoOverlap({ tenantId, professionalId, start, minutes, excludeId: a.id, transaction });
    await a.update({
      previous_scheduled_at: a.scheduled_at,
      scheduled_at: start,
      professional_id: professionalId,
      duration_minutes: minutes,
      rescheduled_count: a.rescheduled_count + 1,
      // La cita movida vuelve a programada y se le puede recordar otra vez.
      status: 'programada',
      confirmed_at: null,
      confirmed_by: null,
      reminder_sent_at: null,
      reminder_error: null,
    }, { transaction });
  });
  return toDto(await load(tenantId, a.id), tenantTimeZone(tenant));
}

/**
 * Admisión: el paciente llegó. body: { user_type, payer_type, payer_name,
 * informed_consent: true, consent_method }.
 */
async function admit(tenantId, id, branchId, body, userId) {
  const a = await load(tenantId, id, branchId);
  assertTransition(a, 'admit');
  if (body.informed_consent !== true) throw httpError(400, 'Falta la constancia del consentimiento informado');
  const method = CONSENT_METHODS.includes(body.consent_method) ? body.consent_method : 'firma_fisica';
  const userType = body.user_type || a.patient?.user_type || '12';
  if (!rips.codes(rips.USER_TYPES).includes(userType)) throw httpError(400, 'Tipo de usuario inválido');
  const payerType = body.payer_type ? body.payer_type : a.payer_type;
  if (!rips.codes(rips.PAYER_TYPES).includes(payerType)) throw httpError(400, 'Pagador inválido');
  const payerName = payerType === 'particular' ? null : (String(body.payer_name ?? a.payer_name ?? '').trim().slice(0, 150) || null);
  if (payerType !== 'particular' && !payerName) throw httpError(400, 'Escribe el nombre del pagador');

  // Hash del texto de consentimiento vigente en la sede (lo que firmó el paciente).
  const settings = await settingsFor(tenantId, a.branch_id);
  const consentText = settings?.informed_consent_text || null;
  const now = new Date();
  await a.update({
    status: 'en_sala',
    admitted_at: now,
    admitted_by: userId || null,
    user_type: userType,
    payer_type: payerType,
    payer_name: payerName,
    informed_consent_at: now,
    informed_consent_by: userId || null,
    informed_consent_method: method,
    informed_consent_hash: consentText ? crypto.createHash('sha256').update(consentText).digest('hex') : null,
  });

  // Habeas data: aviso, no bloquea (el flujo de autorización ya existe en Ventas).
  let habeas = null;
  if (a.patient?.customer_id) {
    const { Customer } = require('../../models');
    const c = await Customer.findOne({ where: { id: a.patient.customer_id, tenant_id: tenantId }, attributes: ['habeas_data_status'] });
    habeas = c?.habeas_data_status || null;
  }
  return { appointment: a, habeas_data_status: habeas };
}

// ── WhatsApp ─────────────────────────────────────────────────────────────────

const MESSAGES = {
  confirmacion: (name, company, when, branch) => `Hola ${name}! Tu cita en *${company}*${branch ? ` (${branch})` : ''} quedó *confirmada* para el ${when}.\n\n¡Te esperamos!`,
  recordatorio: (name, company, when, branch) => `Hola ${name}! Te recordamos tu cita en *${company}*${branch ? ` (${branch})` : ''} el ${when}.\n\nSi no puedes asistir, avísanos para darle el espacio a otro paciente.`,
  reagendamiento: (name, company, when, branch) => `Hola ${name}! Tu cita en *${company}*${branch ? ` (${branch})` : ''} fue *reagendada* para el ${when}.\n\n¡Te esperamos!`,
  agendada: (name, company, when, branch) => `Hola ${name}! Recibimos tu cita en *${company}*${branch ? ` (${branch})` : ''} para el ${when}.

Si no puedes asistir, puedes cancelarla desde el enlace que te dimos al agendar.`,
  cancelacion: (name, company, when) => `Hola ${name}, tu cita en *${company}* del ${when} fue *cancelada*.\n\nSi deseas, puedes agendar una nueva cuando quieras.`,
};

async function buildMessage(tenant, a, type) {
  const { Branch } = require('../../models');
  const branch = await Branch.findOne({ where: { id: a.branch_id }, attributes: ['name'] });
  const tz = tenantTimeZone(tenant);
  const when = formatDateTimeEs(a.scheduled_at, tz);
  const name = a.patient?.first_name ? a.patient.first_name.charAt(0) + a.patient.first_name.slice(1).toLowerCase() : 'paciente';
  const { eventTemplate } = require('../waEventTemplates');
  return {
    body: MESSAGES[type](name, tenant.company_name, when, branch?.name),
    template: eventTemplate(tenant, `oc_appointment_${type}`, [name, when, branch?.name || tenant.company_name]),
    phone: a.patient?.mobile || a.patient?.phone || '',
  };
}

async function sendWhatsApp(tenantId, id, branchId, type, userId) {
  if (!MESSAGES[type]) throw httpError(400, 'Tipo de mensaje inválido');
  const a = await load(tenantId, id, branchId);
  const tenant = await tenantOf(tenantId);
  const { deliverWhatsApp, FALLBACK } = require('../whatsappDelivery');
  const { body, template, phone } = await buildMessage(tenant, a, type);
  const sent = String(phone).replace(/\D/g, '')
    ? await deliverWhatsApp({ tenantId, to: phone, body, template, userId: userId || null })
    : { channel: 'wa_me', waLink: `https://wa.me/?text=${encodeURIComponent(body)}`, reason: FALLBACK.NOT_CONNECTED };
  if (type === 'recordatorio') await a.update({ reminder_sent_at: new Date(), reminder_error: null });
  return sent;
}

/**
 * Recordatorio automático: citas de MAÑANA (hora local) de las sedes con
 * auto_reminders. Corre con el schema del tenant ya fijado.
 */
async function processTenantReminders(tenant, results) {
  const sedes = await OcSettings.findAll({ where: { tenant_id: tenant.id, auto_reminders: true }, attributes: ['branch_id'] });
  if (!sedes.length) return;
  const tz = tenantTimeZone(tenant);
  const tomorrow = new Date(`${localDateStr(new Date(), tz)}T12:00:00Z`);
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  const [s, e] = localDayRange(tomorrow.toISOString().slice(0, 10), tz);
  associateCore();
  const rows = await OcAppointment.findAll({
    where: {
      tenant_id: tenant.id,
      branch_id: sedes.map((x) => x.branch_id),
      status: ['programada', 'confirmada'],
      reminder_sent_at: null,
      reminder_error: null,
      scheduled_at: { [Op.between]: [s, e] },
    },
    include: [{ model: OcPatient, as: 'patient', attributes: ['first_name', 'mobile', 'phone'] }],
  });
  if (!rows.length) return;
  const { deliverWhatsApp, FALLBACK } = require('../whatsappDelivery');
  for (const a of rows) {
    const { body, template, phone } = await buildMessage(tenant, a, 'recordatorio');
    if (!String(phone).replace(/\D/g, '')) {
      await a.update({ reminder_error: 'El paciente no tiene celular' });
      results.skipped++;
      continue;
    }
    try {
      await deliverWhatsApp({ tenantId: tenant.id, to: phone, body, template, allowWaLink: false, source: 'oc_reminder' });
      await a.update({ reminder_sent_at: new Date(), reminder_error: null });
      results.sent++;
    } catch (err) {
      const detail = {
        [FALLBACK.NOT_CONNECTED]: 'WhatsApp no está conectado',
        [FALLBACK.WINDOW_CLOSED]: 'Sin plantilla de WhatsApp para el recordatorio',
      }[err.fallbackReason] || String(err.message || 'Error').slice(0, 240);
      await a.update({ reminder_error: detail });
      results.errors++;
    }
  }
}

async function runAutoReminders() {
  const { Tenant } = require('../../models');
  const { runWithTenantSchema } = require('../../config/tenantContext');
  const { getEffectiveModulesForTenantId } = require('../moduleAccess');
  const results = { sent: 0, skipped: 0, errors: 0 };
  const tenants = await Tenant.findAll({ attributes: ['id', 'schema_name', 'company_name', 'business_config'] });
  for (const tenant of tenants) {
    try {
      if (!(await getEffectiveModulesForTenantId(tenant.id)).includes('ophthalmic_clinic')) continue;
      if (tenant.schema_name) await runWithTenantSchema(tenant.schema_name, () => processTenantReminders(tenant, results));
      else await processTenantReminders(tenant, results);
    } catch (err) {
      results.errors++;
      console.error(`❌ [OC-REMINDER] ${tenant.company_name}:`, err.message);
    }
  }
  return results;
}

/** Usuarios activos de la empresa que pueden tener agenda. */
async function listProfessionals(tenantId) {
  const { User } = require('../../models');
  const users = await User.findAll({
    where: { tenant_id: tenantId, is_active: true, role: { [Op.ne]: 'viewer' } },
    attributes: ['id', 'first_name', 'last_name', 'role'],
    order: [['first_name', 'ASC'], ['last_name', 'ASC']],
  });
  return users.map((u) => ({ id: u.id, name: fullName(u), role: u.role }));
}

module.exports = {
  list, load, create, confirm, cancel, noShow, attend, reschedule, admit, sendWhatsApp, runAutoReminders, processTenantReminders,
  listProfessionals, toDto, buildMessage, durationFor, TRANSITIONS, CONSENT_METHODS,
};
