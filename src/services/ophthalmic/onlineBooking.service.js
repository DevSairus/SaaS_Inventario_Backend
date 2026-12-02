// backend/src/services/ophthalmic/onlineBooking.service.js
// Agendamiento de citas en línea del consultorio: enlace público
// (/citas/:slug) para redes sociales, WhatsApp o la página web.
//
// - Cada sede lo activa y define horario por día, tipos de cita, profesionales
//   que se ofrecen, anticipación mínima, días hacia adelante y fechas
//   bloqueadas (Configuración del consultorio → Agendamiento en línea).
// - Los cupos salen del horario de la sede en pasos de la duración de la cita;
//   un cupo está libre si algún profesional ofrecido no tiene otra cita que se
//   cruce (la misma regla y el mismo candado de la agenda interna).
// - El paciente se identifica con su documento: si ya existe se usa su ficha
//   (no se modifica desde el enlace público); si no, se crea con los datos
//   mínimos del RIPS. Debe aceptar el tratamiento de datos (Ley 1581): queda la
//   fecha y la IP en la cita.
// - La cita entra como "programada" con origen 'online' y un token para que el
//   paciente la vea o la cancele (/citas/estado/:token).
const crypto = require('crypto');
const { Op } = require('sequelize');
const { sequelize } = require('../../config/database');
const { OcSettings, OcAppointment, OcPatient, OcProfessional, APPOINTMENT_TYPES } = require('../../models/ophthalmic/OphthalmicModels');
const { tenantTimeZone, wallTimeToInstant, localDateStr, localTimeStr, weekdayOf, formatDateTimeEs } = require('../../utils/tenantTime');

const httpError = (status, message) => Object.assign(new Error(message), { status });

const OPEN = ['programada', 'confirmada', 'en_sala'];
const TYPE_LABELS = {
  consulta_optometria: 'Consulta de optometría (examen visual)',
  consulta_oftalmologia: 'Consulta de oftalmología',
  control: 'Control',
  ayuda_diagnostica: 'Examen diagnóstico',
  adaptacion_lentes_contacto: 'Adaptación de lentes de contacto',
};
// Profesión que atiende cada tipo (null = cualquiera).
const TYPE_PROFESSION = { consulta_oftalmologia: 'ophthalmologist', consulta_optometria: 'optometrist', adaptacion_lentes_contacto: 'optometrist' };
const PROFESSION_LABELS = { optometrist: 'Optómetra', ophthalmologist: 'Oftalmólogo(a)' };
const MAX_OPEN_PER_PATIENT = 2;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

const toMin = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const toHhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const addDays = (dateStr, n) => {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const fullName = (u) => `${u?.first_name || ''} ${u?.last_name || ''}`.trim();

// ── Configuración (interna) ────────────────────────────────────────────────

function configDto(s) {
  return {
    online_booking_enabled: Boolean(s?.online_booking_enabled),
    online_hours: s?.online_hours || {},
    online_types: s?.online_types || ['consulta_optometria', 'control'],
    online_professional_ids: s?.online_professional_ids || [],
    online_min_notice_hours: s?.online_min_notice_hours ?? 2,
    online_max_days: s?.online_max_days ?? 30,
    online_blocked_dates: s?.online_blocked_dates || [],
    online_message: s?.online_message || '',
    appointment_minutes: s?.appointment_minutes || 20,
    appointment_minutes_by_type: s?.appointment_minutes_by_type || {},
    online_slot_step_minutes: s?.online_slot_step_minutes ?? null,
    online_buffer_minutes: s?.online_buffer_minutes ?? 0,
  };
}

async function getConfig(tenantId, branchId) {
  const { Tenant } = require('../../models');
  const [s, tenant] = await Promise.all([
    OcSettings.findOne({ where: { tenant_id: tenantId, branch_id: branchId } }),
    Tenant.findByPk(tenantId, { attributes: ['slug'] }),
  ]);
  return { ...configDto(s), configured: Boolean(s), slug: tenant?.slug || null, branch_id: branchId };
}

function parseHours(input) {
  const out = {};
  for (let d = 0; d <= 6; d += 1) {
    const h = input?.[d] ?? input?.[String(d)];
    if (!h || !h.open || !h.close) continue;
    if (!HHMM.test(h.open) || !HHMM.test(h.close)) throw httpError(400, 'Horario inválido (HH:mm)');
    if (toMin(h.open) >= toMin(h.close)) throw httpError(400, 'En el horario, la hora de cierre debe ser posterior a la de apertura');
    out[d] = { open: h.open, close: h.close };
  }
  return out;
}

async function saveConfig(tenantId, branchId, body) {
  const row = await OcSettings.findOne({ where: { tenant_id: tenantId, branch_id: branchId } });
  if (!row) throw httpError(400, 'Guarda primero la configuración del consultorio de esta sede');
  const v = {};
  if (body.online_booking_enabled !== undefined) v.online_booking_enabled = body.online_booking_enabled === true || body.online_booking_enabled === 'true';
  if (body.online_hours !== undefined) v.online_hours = parseHours(body.online_hours);
  if (body.online_types !== undefined) {
    const types = [...new Set((Array.isArray(body.online_types) ? body.online_types : []).filter((t) => APPOINTMENT_TYPES.includes(t)))];
    if (!types.length) throw httpError(400, 'Elige al menos un tipo de cita');
    v.online_types = types;
  }
  if (body.online_professional_ids !== undefined) {
    const ids = [...new Set(Array.isArray(body.online_professional_ids) ? body.online_professional_ids : [])];
    const ok = ids.length ? await OcProfessional.findAll({ where: { tenant_id: tenantId, user_id: ids, is_active: true }, attributes: ['user_id'] }) : [];
    if (ok.length !== ids.length) throw httpError(400, 'Solo se ofrecen profesionales con perfil profesional activo');
    v.online_professional_ids = ids;
  }
  for (const [k, min, max] of [['online_min_notice_hours', 0, 168], ['online_max_days', 1, 180]]) {
    if (body[k] === undefined) continue;
    const n = Number(body[k]);
    if (!Number.isInteger(n) || n < min || n > max) throw httpError(400, `Valor inválido: ${k}`);
    v[k] = n;
  }
  if (body.online_blocked_dates !== undefined) {
    const dates = [...new Set((Array.isArray(body.online_blocked_dates) ? body.online_blocked_dates : []).map(String))];
    if (dates.some((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d))) throw httpError(400, 'Fecha bloqueada inválida');
    v.online_blocked_dates = dates.sort().slice(-200);
  }
  if (body.appointment_minutes_by_type !== undefined) {
    const out = {};
    for (const [t, m] of Object.entries(body.appointment_minutes_by_type || {})) {
      if (!APPOINTMENT_TYPES.includes(t) || m === '' || m === null || m === undefined) continue;
      const n = Number(m);
      if (!Number.isInteger(n) || n < 5 || n > 240) throw httpError(400, `Duración de «${TYPE_LABELS[t] || t}»: entre 5 y 240 minutos`);
      out[t] = n;
    }
    v.appointment_minutes_by_type = out;
  }
  if (body.online_slot_step_minutes !== undefined) {
    const raw = body.online_slot_step_minutes;
    if (raw === null || raw === '') v.online_slot_step_minutes = null;
    else {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 5 || n > 120) throw httpError(400, 'Intervalo entre horarios: entre 5 y 120 minutos');
      v.online_slot_step_minutes = n;
    }
  }
  if (body.online_buffer_minutes !== undefined) {
    const n = Number(body.online_buffer_minutes || 0);
    if (!Number.isInteger(n) || n < 0 || n > 60) throw httpError(400, 'Descanso entre citas: entre 0 y 60 minutos');
    v.online_buffer_minutes = n;
  }
  if (body.online_message !== undefined) v.online_message = String(body.online_message || '').trim().slice(0, 1000) || null;
  await row.update(v);
  return getConfig(tenantId, branchId);
}

// ── Público ────────────────────────────────────────────────────────────────

/** Empresa por slug, solo si tiene el consultorio activo. */
async function resolveSlug(slug) {
  if (!/^[a-z0-9-]{2,80}$/i.test(String(slug || ''))) return null;
  const [rows] = await sequelize.query('SELECT id, schema_name, company_name, logo_url FROM "public"."tenants" WHERE slug = :slug AND is_active = true LIMIT 1', { replacements: { slug } });
  const t = rows[0];
  if (!t) return null;
  const { getEffectiveModulesForTenantId } = require('../moduleAccess');
  const modules = await getEffectiveModulesForTenantId(t.id);
  if (!modules.includes('ophthalmic_clinic')) return null;
  return { tenantId: t.id, schemaName: t.schema_name || null, companyName: t.company_name, logoUrl: t.logo_url || null };
}

async function offeredProfessionals(tenantId, settings, type = null) {
  const { User } = require('../../models');
  const ids = settings.online_professional_ids || [];
  const where = { tenant_id: tenantId, is_active: true };
  if (ids.length) where.user_id = ids;
  const profession = type ? TYPE_PROFESSION[type] : null;
  if (profession) where.profession = profession;
  const pros = await OcProfessional.findAll({ where, attributes: ['user_id', 'profession', 'specialty'] });
  if (!pros.length) return [];
  const users = await User.findAll({ where: { id: pros.map((p) => p.user_id), tenant_id: tenantId, is_active: true }, attributes: ['id', 'first_name', 'last_name'] });
  const byId = new Map(users.map((u) => [u.id, u]));
  return pros.filter((p) => byId.has(p.user_id)).map((p) => ({
    id: p.user_id,
    name: fullName(byId.get(p.user_id)),
    profession: p.profession,
    profession_label: PROFESSION_LABELS[p.profession] || p.profession,
    specialty: p.specialty || null,
  })).sort((a, b) => a.name.localeCompare(b.name));
}

/** Datos de la página pública: empresa y sedes con agendamiento activo. */
async function publicInfo(resolved) {
  const { Branch, Tenant } = require('../../models');
  const settings = await OcSettings.findAll({ where: { tenant_id: resolved.tenantId, online_booking_enabled: true } });
  if (!settings.length) return { company_name: resolved.companyName, logo_url: resolved.logoUrl, branches: [] };
  const [branches, tenant] = await Promise.all([
    Branch.findAll({ where: { id: settings.map((s) => s.branch_id), tenant_id: resolved.tenantId, is_active: true }, attributes: ['id', 'name', 'address', 'city', 'phone'] }),
    Tenant.findByPk(resolved.tenantId, { attributes: ['id', 'business_config'] }),
  ]);
  const tz = tenantTimeZone(tenant);
  const out = [];
  for (const b of branches) {
    const s = settings.find((x) => x.branch_id === b.id);
    const pros = await offeredProfessionals(resolved.tenantId, s);
    if (!pros.length) continue;
    out.push({
      id: b.id,
      name: s.provider_name && branches.length === 1 ? s.provider_name : b.name,
      address: b.address || null,
      city: b.city || null,
      phone: b.phone || null,
      message: s.online_message || null,
      minutes: s.appointment_minutes || 20,
      max_days: s.online_max_days,
      types: (s.online_types || []).map((t) => ({ code: t, label: TYPE_LABELS[t] || t, profession: TYPE_PROFESSION[t] || null, minutes: require('./appointments.service').durationFor(s, t) })),
      professionals: pros,
      hours: s.online_hours || {},
    });
  }
  return { company_name: resolved.companyName, logo_url: resolved.logoUrl, time_zone: tz, today: localDateStr(new Date(), tz), branches: out };
}

async function loadBranchSettings(tenantId, branchId) {
  const s = await OcSettings.findOne({ where: { tenant_id: tenantId, branch_id: branchId, online_booking_enabled: true } });
  if (!s) throw httpError(404, 'Esta sede no tiene agendamiento en línea');
  return s;
}

/**
 * Cupos de un día: [{ time: 'HH:mm', professional_ids: [...] }]. Si se pide un
 * profesional, solo los suyos.
 */
async function availability(tenantId, branchId, { date, type, professionalId = null }) {
  const { Tenant } = require('../../models');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) throw httpError(400, 'Fecha inválida');
  const s = await loadBranchSettings(tenantId, branchId);
  if (!(s.online_types || []).includes(type)) throw httpError(400, 'Tipo de cita no disponible');
  const tenant = await Tenant.findByPk(tenantId, { attributes: ['id', 'business_config'] });
  const tz = tenantTimeZone(tenant);
  const today = localDateStr(new Date(), tz);
  if (date < today || date > addDays(today, s.online_max_days)) return { date, slots: [] };
  if ((s.online_blocked_dates || []).includes(date)) return { date, slots: [], closed: true };
  const hours = (s.online_hours || {})[weekdayOf(date)];
  if (!hours) return { date, slots: [], closed: true };

  let pros = await offeredProfessionals(tenantId, s, type);
  if (professionalId) pros = pros.filter((p) => p.id === professionalId);
  if (!pros.length) return { date, slots: [] };

  // Duración del tipo de cita, cada cuánto se ofrece un horario y descanso
  // después de cada cita (también alrededor de las citas ya agendadas).
  const minutes = require('./appointments.service').durationFor(s, type);
  const step = s.online_slot_step_minutes || minutes;
  const buffer = s.online_buffer_minutes || 0;
  const dayStart = wallTimeToInstant(date, '00:00', tz);
  const busy = await OcAppointment.findAll({
    where: {
      tenant_id: tenantId,
      professional_id: pros.map((p) => p.id),
      status: { [Op.in]: OPEN },
      scheduled_at: { [Op.between]: [new Date(dayStart.getTime() - 8 * 3600000), new Date(dayStart.getTime() + 32 * 3600000)] },
    },
    attributes: ['professional_id', 'scheduled_at', 'duration_minutes'],
  });
  const earliest = Date.now() + (s.online_min_notice_hours || 0) * 3600000;
  const slots = [];
  for (let m = toMin(hours.open); m + minutes <= toMin(hours.close); m += step) {
    const start = wallTimeToInstant(date, toHhmm(m), tz);
    if (start.getTime() < earliest) continue;
    const end = start.getTime() + (minutes + buffer) * 60000;
    const free = pros.filter((p) => !busy.some((a) => a.professional_id === p.id
      && new Date(a.scheduled_at).getTime() < end
      && new Date(a.scheduled_at).getTime() + (a.duration_minutes + buffer) * 60000 > start.getTime()));
    if (free.length) slots.push({ time: toHhmm(m), professional_ids: free.map((p) => p.id) });
  }
  return { date, minutes, step, buffer, slots };
}

const txt = (v, max) => String(v ?? '').trim().slice(0, max);

/** Reserva desde el enlace público. */
async function book(tenantId, branchId, body, { ip = null } = {}) {
  if (body.website) throw httpError(400, 'Solicitud inválida'); // honeypot: los humanos no ven ese campo
  if (body.accept_data_policy !== true) throw httpError(400, 'Debes autorizar el tratamiento de tus datos personales para agendar');
  const type = String(body.appointment_type || '');
  const date = String(body.date || '');
  const time = String(body.time || '');
  if (!HHMM.test(time)) throw httpError(400, 'Hora inválida');

  const avail = await availability(tenantId, branchId, { date, type, professionalId: body.professional_id || null });
  const slot = avail.slots.find((x) => x.time === time);
  if (!slot) throw httpError(409, 'Ese horario ya no está disponible. Elige otro.');

  const patients = require('./patients.service');
  const appointments = require('./appointments.service');
  const docType = String(body.document_type || 'CC');
  const docNumber = String(body.document_number || '').replace(/[\s.-]/g, '').toUpperCase();
  let patient = await OcPatient.findOne({ where: { tenant_id: tenantId, document_type: docType, document_number: docNumber } });
  if (patient && !patient.is_active) throw httpError(409, 'No pudimos agendar con ese documento. Comunícate con el consultorio.');
  if (!patient) {
    const created = await patients.create(tenantId, {
      document_type: docType,
      document_number: docNumber,
      first_name: body.first_name,
      second_name: body.second_name,
      first_last_name: body.first_last_name,
      second_last_name: body.second_last_name,
      birth_date: body.birth_date,
      sex: body.sex,
      user_type: '12',
      residence_country: 'CO',
      residence_city_code: body.residence_city_code,
      mobile: txt(body.mobile, 30),
      email: txt(body.email, 150) || undefined,
      notes: 'Registrado desde el agendamiento en línea',
    }, null);
    patient = await OcPatient.findByPk(created.patient.id);
  } else {
    // Ficha existente: solo se completa el celular o el correo si faltaban.
    const fill = {};
    if (!patient.mobile && txt(body.mobile, 30)) fill.mobile = txt(body.mobile, 30);
    if (!patient.email && txt(body.email, 150)) fill.email = txt(body.email, 150);
    if (Object.keys(fill).length) await patient.update(fill);
  }

  const pending = await OcAppointment.count({
    where: { tenant_id: tenantId, patient_id: patient.id, status: { [Op.in]: ['programada', 'confirmada'] }, scheduled_at: { [Op.gte]: new Date() } },
  });
  if (pending >= MAX_OPEN_PER_PATIENT) throw httpError(409, 'Ya tienes citas pendientes con nosotros. Si necesitas cambiarlas, comunícate con el consultorio.');

  // Profesional: el elegido, o el primero libre en ese cupo. Si otro lo tomó
  // en el último segundo, la agenda (con candado) responde 409.
  const candidates = body.professional_id ? [body.professional_id] : slot.professional_ids;
  const payerType = ['particular', 'eps', 'plan_complementario', 'poliza'].includes(body.payer_type) ? body.payer_type : 'particular';
  let appt = null;
  let lastErr = null;
  for (const professionalId of candidates) {
    try {
      appt = await appointments.create(tenantId, branchId, {
        patient_id: patient.id,
        professional_id: professionalId,
        date,
        time,
        appointment_type: type,
        duration_minutes: avail.minutes,
        reason: txt(body.reason, 500) || null,
        payer_type: payerType,
        payer_name: payerType === 'particular' ? null : txt(body.payer_name, 150) || null,
        notes: 'Agendada en línea por el paciente',
      }, null);
      break;
    } catch (e) {
      lastErr = e;
      if (e.status !== 409) throw e;
    }
  }
  if (!appt) throw lastErr?.status === 409 ? httpError(409, 'Ese horario ya no está disponible. Elige otro.') : lastErr;

  // UUID aleatorio (v4): es el formato que resuelve utils/publicTokenResolver.
  const token = crypto.randomUUID();
  await OcAppointment.update(
    { source: 'online', public_token: token, booking_ip: ip ? String(ip).slice(0, 64) : null, data_consent_at: new Date() },
    { where: { id: appt.id, tenant_id: tenantId } },
  );
  return { appointment: appt, token, patient };
}

/** Avisos después de reservar (no bloquean la respuesta). */
async function afterBooking(tenantId, appt, patient) {
  const logger = require('../../config/logger');
  try {
    const { emitNewAppointment } = require('../appointmentNotifications.socket');
    emitNewAppointment(tenantId, { kind: 'ophthalmic', id: appt.id, customer_name: `${patient.first_name} ${patient.first_last_name}`, scheduled_at: appt.scheduled_at });
  } catch (e) {
    logger.warn(`Aviso de cita en línea: ${e.message}`);
  }
  try {
    const appointments = require('./appointments.service');
    const { deliverWhatsApp } = require('../whatsappDelivery');
    const { Tenant } = require('../../models');
    const a = await appointments.load(tenantId, appt.id);
    const tenant = await Tenant.findByPk(tenantId, { attributes: ['id', 'company_name', 'business_config'] });
    const msg = await appointments.buildMessage(tenant, a, 'agendada');
    if (String(msg.phone).replace(/\D/g, '')) {
      await deliverWhatsApp({ tenantId, to: msg.phone, body: msg.body, template: msg.template, allowWaLink: false, source: 'oc_online_booking' });
    }
  } catch (e) {
    logger.warn(`WhatsApp de cita en línea: ${e.message}`);
  }
}

/** Cita vista por el paciente con su token (sin datos clínicos). */
async function publicStatus(tenantId, token) {
  const { Branch, User, Tenant } = require('../../models');
  const a = await OcAppointment.findOne({ where: { tenant_id: tenantId, public_token: token } });
  if (!a) throw httpError(404, 'Cita no encontrada');
  const [branch, pro, patient, tenant, s] = await Promise.all([
    Branch.findOne({ where: { id: a.branch_id }, attributes: ['name', 'address', 'city', 'phone'] }),
    User.findOne({ where: { id: a.professional_id }, attributes: ['first_name', 'last_name'] }),
    OcPatient.findOne({ where: { id: a.patient_id }, attributes: ['first_name'] }),
    Tenant.findByPk(tenantId, { attributes: ['id', 'company_name', 'logo_url', 'business_config', 'slug'] }),
    OcSettings.findOne({ where: { tenant_id: tenantId, branch_id: a.branch_id }, attributes: ['online_min_notice_hours'] }),
  ]);
  const tz = tenantTimeZone(tenant);
  return {
    company_name: tenant.company_name,
    logo_url: tenant.logo_url || null,
    slug: tenant.slug,
    patient_first_name: patient?.first_name || null,
    status: a.status,
    when: formatDateTimeEs(a.scheduled_at, tz),
    date: localDateStr(a.scheduled_at, tz),
    time: localTimeStr(a.scheduled_at, tz),
    type_label: TYPE_LABELS[a.appointment_type] || a.appointment_type,
    professional: fullName(pro),
    branch: branch ? { name: branch.name, address: branch.address, city: branch.city, phone: branch.phone } : null,
    can_cancel: ['programada', 'confirmada'].includes(a.status) && new Date(a.scheduled_at).getTime() > Date.now(),
    min_notice_hours: s?.online_min_notice_hours ?? 2,
  };
}

async function publicCancel(tenantId, token, reason) {
  const a = await OcAppointment.findOne({ where: { tenant_id: tenantId, public_token: token } });
  if (!a) throw httpError(404, 'Cita no encontrada');
  if (!['programada', 'confirmada'].includes(a.status)) throw httpError(409, 'La cita ya no se puede cancelar');
  if (new Date(a.scheduled_at).getTime() <= Date.now()) throw httpError(409, 'La cita ya pasó');
  await a.update({ status: 'cancelada', cancelled_at: new Date(), cancelled_reason: `Cancelada por el paciente en línea${reason ? `: ${txt(reason, 200)}` : ''}`.slice(0, 250) });
  return a;
}

module.exports = {
  getConfig, saveConfig, resolveSlug, publicInfo, availability, book, afterBooking, publicStatus, publicCancel, TYPE_LABELS, parseHours,
};
