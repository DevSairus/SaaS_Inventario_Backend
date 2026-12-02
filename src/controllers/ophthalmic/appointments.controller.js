// backend/src/controllers/ophthalmic/appointments.controller.js
// Consultorio oftálmico, Fase 1: agenda y admisión. Ver services/ophthalmic/appointments.service.js.
const logger = require('../../config/logger');
const audit = require('../../utils/audit');
const service = require('../../services/ophthalmic/appointments.service');
const { waResponse } = require('../../services/whatsappDelivery');

const fail = (res, error, fallback) => {
  if (error.status) return res.status(error.status).json({ success: false, message: error.message });
  logger.error(`${fallback}:`, error);
  return res.status(500).json({ success: false, message: fallback });
};

const isAdmin = (req) => ['admin', 'super_admin'].includes(req.user?.role);
// Solo el administrador mira o agenda en otra sede; los demás, en su sede activa.
const pickBranchId = (req) => (isAdmin(req) && (req.query.branch_id || req.body?.branch_id)) || req.branch_id || null;
// Para operar una cita por id: el administrador cualquiera de la empresa; los
// demás solo las de su sede activa.
const scopeBranch = (req) => (isAdmin(req) ? null : req.branch_id || '00000000-0000-0000-0000-000000000000');

const log = (req, action, a, changes = null) => audit({
  tenant_id: req.tenant_id, user_id: req.user?.id, action, entity: 'oc_appointment', entity_id: a.id, changes, req,
});

// GET /api/ophthalmic/appointments?date=|from=&to=&professional_id=&status=&patient_id=&branch_id=
const list = async (req, res) => {
  try {
    const branchId = req.query.patient_id && isAdmin(req) && !req.query.branch_id ? null : pickBranchId(req);
    const data = await service.list(req.tenant_id, {
      branchId,
      date: req.query.date,
      from: req.query.from,
      to: req.query.to,
      professionalId: req.query.professional_id,
      status: req.query.status,
      patientId: req.query.patient_id,
    });
    res.json({ success: true, data });
  } catch (error) {
    fail(res, error, 'Error al listar las citas');
  }
};

// GET /api/ophthalmic/appointments/professionals
const professionals = async (req, res) => {
  try {
    res.json({ success: true, data: await service.listProfessionals(req.tenant_id) });
  } catch (error) {
    fail(res, error, 'Error al listar los profesionales');
  }
};

// POST /api/ophthalmic/appointments { patient_id, professional_id, date, time, duration_minutes?, appointment_type, reason, payer_type, payer_name }
const create = async (req, res) => {
  try {
    const branchId = pickBranchId(req);
    if (!branchId) return res.status(400).json({ success: false, message: 'No hay una sede activa' });
    const a = await service.create(req.tenant_id, branchId, req.body, req.user?.id);
    log(req, 'create', a, { scheduled_at: a.scheduled_at, professional_id: a.professional_id, patient_id: a.patient_id });
    res.status(201).json({ success: true, message: 'Cita agendada', data: a });
  } catch (error) {
    fail(res, error, 'Error al agendar la cita');
  }
};

const action = (fn, verb, auditAction) => async (req, res) => {
  try {
    const result = await fn(req);
    const a = result.appointment || result;
    log(req, auditAction, a, result.changes || null);
    res.json({ success: true, message: verb, data: result.appointment ? { ...result, appointment: a } : a });
  } catch (error) {
    fail(res, error, 'Error al actualizar la cita');
  }
};

const confirm = action((req) => service.confirm(req.tenant_id, req.params.id, scopeBranch(req), req.user?.id), 'Cita confirmada', 'confirm');
const cancel = action((req) => service.cancel(req.tenant_id, req.params.id, scopeBranch(req), req.body?.reason), 'Cita cancelada', 'cancel');
const noShow = action((req) => service.noShow(req.tenant_id, req.params.id, scopeBranch(req)), 'Cita marcada como no asistida', 'no_show');
const attend = action((req) => service.attend(req.tenant_id, req.params.id, scopeBranch(req)), 'Cita atendida', 'attend');
const reschedule = action((req) => service.reschedule(req.tenant_id, req.params.id, scopeBranch(req), req.body || {}), 'Cita reagendada', 'reschedule');
const admit = action((req) => service.admit(req.tenant_id, req.params.id, scopeBranch(req), req.body || {}, req.user?.id), 'Paciente admitido', 'admit');

// POST /api/ophthalmic/appointments/:id/whatsapp { type }
const whatsapp = async (req, res) => {
  try {
    const sent = await service.sendWhatsApp(req.tenant_id, req.params.id, scopeBranch(req), req.body?.type, req.user?.id);
    res.json({ success: true, ...waResponse(sent) });
  } catch (error) {
    fail(res, error, 'Error al enviar el WhatsApp');
  }
};

module.exports = { list, professionals, create, confirm, cancel, noShow, attend, reschedule, admit, whatsapp };
