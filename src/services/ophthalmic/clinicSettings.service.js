// backend/src/services/ophthalmic/clinicSettings.service.js
// Consultorio oftálmico, Fase 0: configuración del consultorio por sede
// (oc_settings, migración 2026113001).
//
//   - getForBranch: la configuración de una sede, o los valores por defecto
//     con configured: false si la sede aún no se ha configurado.
//   - listBranches: todas las sedes activas con su estado (configurada,
//     qué le falta). Lo usa la pantalla de inicio del módulo.
//   - saveForBranch: crea o actualiza la fila de la sede.
//
// Los datos del prestador (REPS, profesional responsable) salen después en la
// fórmula (art. 17 del Decreto 1030 de 2007) y en la factura en salud
// (Res. 948 de 2026), por eso "qué falta" se calcula aquí y no en la pantalla.
const { OcSettings, PROVIDER_TYPES, PROFESSIONS, HABILITATED_SERVICES } = require('../../models/ophthalmic/OphthalmicModels');

const httpError = (status, message) => Object.assign(new Error(message), { status });

const FIELDS = [
  'provider_type', 'provider_name', 'reps_code', 'habilitated_services', 'habilitation_valid_until',
  'responsible_name', 'responsible_document', 'responsible_profession', 'responsible_registration',
  'health_billing_enabled', 'rips_for_private_patients', 'dispenses_optical', 'fits_lenses_on_site', 'notes',
  'appointment_minutes', 'informed_consent_text', 'auto_reminders',
  'rx_reminders_auto', 'rx_reminder_days',
];

const DEFAULTS = {
  provider_type: 'independent_professional',
  provider_name: null,
  reps_code: null,
  habilitated_services: [],
  habilitation_valid_until: null,
  responsible_name: null,
  responsible_document: null,
  responsible_profession: null,
  responsible_registration: null,
  // RIPS obligatorio para todas las atenciones, también las particulares
  // (decisión del cliente, 30-nov-2026). Se puede apagar por sede.
  health_billing_enabled: true,
  rips_for_private_patients: true,
  dispenses_optical: true,
  fits_lenses_on_site: false,
  notes: null,
  appointment_minutes: 20,
  informed_consent_text: null,
  auto_reminders: false,
  rx_reminders_auto: false,
  rx_reminder_days: 30,
};

const text = (v, max) => {
  const s = String(v ?? '').trim();
  return s ? s.slice(0, max) : null;
};
const bool = (v) => v === true || v === 'true' || v === 1 || v === '1';

/** Lo que le falta a la sede para emitir fórmulas y facturar en salud. */
function missingFields(s) {
  const missing = [];
  if (!s.provider_name) missing.push('Nombre del prestador');
  if (!s.reps_code) missing.push('Código de habilitación (REPS)');
  if (!s.habilitated_services?.length) missing.push('Servicios habilitados');
  if (!s.responsible_name) missing.push('Profesional responsable');
  if (!s.responsible_profession) missing.push('Profesión del responsable');
  if (!s.responsible_registration) missing.push('Registro profesional del responsable');
  return missing;
}

function toDto(row, branchId) {
  const data = row ? { ...DEFAULTS, ...row.get({ plain: true }) } : { ...DEFAULTS, branch_id: branchId };
  const out = { branch_id: branchId, configured: Boolean(row) };
  for (const f of FIELDS) out[f] = data[f];
  out.updated_at = row?.updated_at || null;
  out.missing = missingFields(out);
  return out;
}

/** Normaliza y valida lo que llega del formulario. Lanza 400 con el motivo. */
function parse(body) {
  const v = {};
  v.provider_type = PROVIDER_TYPES.includes(body.provider_type) ? body.provider_type : DEFAULTS.provider_type;
  v.provider_name = text(body.provider_name, 200);

  // Código de habilitación del REPS: 10 dígitos del prestador + 2 de la sede.
  // Se aceptan 10 a 12 dígitos; espacios y guiones se quitan.
  const reps = String(body.reps_code ?? '').replace(/[\s-]/g, '');
  if (reps && !/^\d{10,12}$/.test(reps)) throw httpError(400, 'El código REPS debe tener entre 10 y 12 dígitos');
  v.reps_code = reps || null;

  const services = Array.isArray(body.habilitated_services) ? body.habilitated_services : [];
  v.habilitated_services = HABILITATED_SERVICES.filter((s) => services.includes(s));

  const until = text(body.habilitation_valid_until, 10);
  if (until && !/^\d{4}-\d{2}-\d{2}$/.test(until)) throw httpError(400, 'Fecha de vigencia de la habilitación inválida');
  v.habilitation_valid_until = until;

  v.responsible_name = text(body.responsible_name, 150);
  v.responsible_document = text(body.responsible_document, 30);
  v.responsible_profession = PROFESSIONS.includes(body.responsible_profession) ? body.responsible_profession : null;
  v.responsible_registration = text(body.responsible_registration, 50);

  // Campo ausente = valor por defecto (RIPS encendido), no "apagado".
  v.health_billing_enabled = body.health_billing_enabled === undefined ? DEFAULTS.health_billing_enabled : bool(body.health_billing_enabled);
  // Sin facturación en salud no hay RIPS para nadie.
  v.rips_for_private_patients = v.health_billing_enabled
    && (body.rips_for_private_patients === undefined ? DEFAULTS.rips_for_private_patients : bool(body.rips_for_private_patients));
  v.dispenses_optical = body.dispenses_optical === undefined ? true : bool(body.dispenses_optical);
  v.fits_lenses_on_site = bool(body.fits_lenses_on_site);
  v.notes = text(body.notes, 2000);

  const minutes = body.appointment_minutes === undefined || body.appointment_minutes === '' ? DEFAULTS.appointment_minutes : Number(body.appointment_minutes);
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 240) throw httpError(400, 'La duración de la cita debe estar entre 5 y 240 minutos');
  v.appointment_minutes = minutes;
  v.informed_consent_text = text(body.informed_consent_text, 10000);
  v.auto_reminders = bool(body.auto_reminders);
  // Fase 5: recordatorio de control por vencimiento de la fórmula.
  v.rx_reminders_auto = bool(body.rx_reminders_auto);
  const days = body.rx_reminder_days === undefined || body.rx_reminder_days === '' ? DEFAULTS.rx_reminder_days : Number(body.rx_reminder_days);
  if (!Number.isInteger(days) || days < 1 || days > 120) throw httpError(400, 'Los días de anticipación del recordatorio de control deben estar entre 1 y 120');
  v.rx_reminder_days = days;
  return v;
}

async function getForBranch(tenantId, branchId) {
  const row = await OcSettings.findOne({ where: { tenant_id: tenantId, branch_id: branchId } });
  return toDto(row, branchId);
}

async function listBranches(tenantId) {
  const { Branch } = require('../../models');
  const [branches, rows] = await Promise.all([
    Branch.findAll({ where: { tenant_id: tenantId, is_active: true }, attributes: ['id', 'name', 'code'], order: [['name', 'ASC']] }),
    OcSettings.findAll({ where: { tenant_id: tenantId } }),
  ]);
  const byBranch = new Map(rows.map((r) => [r.branch_id, r]));
  return branches.map((b) => {
    const s = toDto(byBranch.get(b.id) || null, b.id);
    return {
      branch_id: b.id,
      branch_name: b.name,
      branch_code: b.code,
      configured: s.configured,
      provider_type: s.provider_type,
      reps_code: s.reps_code,
      responsible_name: s.responsible_name,
      health_billing_enabled: s.health_billing_enabled,
      habilitation_valid_until: s.habilitation_valid_until,
      missing: s.missing,
    };
  });
}

async function saveForBranch(tenantId, branchId, body, userId) {
  const { Branch } = require('../../models');
  const branch = await Branch.findOne({ where: { id: branchId, tenant_id: tenantId }, attributes: ['id'] });
  if (!branch) throw httpError(404, 'Sede no encontrada');
  const values = { ...parse(body || {}), updated_by: userId || null };
  const existing = await OcSettings.findOne({ where: { tenant_id: tenantId, branch_id: branchId } });
  const before = existing ? existing.get({ plain: true }) : null;
  const row = existing
    ? await existing.update(values)
    : await OcSettings.create({ tenant_id: tenantId, branch_id: branchId, ...values });
  return { settings: toDto(row, branchId), before };
}

module.exports = { getForBranch, listBranches, saveForBranch, HABILITATED_SERVICES, PROVIDER_TYPES, PROFESSIONS };
