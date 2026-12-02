// backend/src/controllers/ophthalmic/rxReminders.controller.js
// Consultorio, Fase 5: controles por vencer. Ver services/ophthalmic/rxReminders.service.js.
const logger = require('../../config/logger');
const service = require('../../services/ophthalmic/rxReminders.service');
const { waResponse } = require('../../services/whatsappDelivery');

const fail = (res, error, fallback) => {
  if (error.status) return res.status(error.status).json({ success: false, message: error.message });
  logger.error(`${fallback}:`, error);
  return res.status(500).json({ success: false, message: fallback });
};
const isAdmin = (req) => ['admin', 'super_admin'].includes(req.user?.role);
const pickBranchId = (req) => (isAdmin(req) && (req.query.branch_id || req.body?.branch_id)) || req.branch_id || null;
const scopeBranch = (req) => (isAdmin(req) ? null : req.branch_id || '00000000-0000-0000-0000-000000000000');

// GET /api/ophthalmic/rx-reminders?window=por_vencer|vencidas&branch_id=
const list = async (req, res) => {
  try {
    res.json({ success: true, data: await service.listDue(req.tenant_id, { branchId: pickBranchId(req), window: req.query.window === 'vencidas' ? 'vencidas' : 'por_vencer' }) });
  } catch (error) {
    fail(res, error, 'Error al listar los controles por vencer');
  }
};

// POST /api/ophthalmic/rx-reminders/:prescriptionId  { channel: 'whatsapp' | 'crm_task' }
const send = async (req, res) => {
  try {
    const channel = req.body?.channel === 'crm_task' ? 'crm_task' : 'whatsapp';
    const sent = await service.send(req.tenant_id, req.params.prescriptionId, scopeBranch(req), channel, req.user);
    if (channel === 'crm_task') return res.json({ success: true, message: 'Tarea creada en el CRM', ...sent });
    return res.json({ success: true, ...waResponse(sent) });
  } catch (error) {
    return fail(res, error, 'Error al enviar el recordatorio');
  }
};

module.exports = { list, send };
