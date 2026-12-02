// backend/src/controllers/ophthalmic/clinicSettings.controller.js
// Consultorio oftálmico, Fase 0: configuración del consultorio por sede.
// Ver services/ophthalmic/clinicSettings.service.js.
const logger = require('../../config/logger');
const audit = require('../../utils/audit');
const service = require('../../services/ophthalmic/clinicSettings.service');

const fail = (res, error, fallback) => {
  if (error.status) return res.status(error.status).json({ success: false, message: error.message });
  logger.error(`${fallback}:`, error);
  return res.status(500).json({ success: false, message: fallback });
};

// Solo el administrador elige otra sede por query/body. Los demás roles
// trabajan en la sede activa que validó branchMiddleware (x-branch-id contra
// sus sedes asignadas), para no repetir la fuga de sede por query.
function pickBranchId(req) {
  const canPick = ['admin', 'super_admin'].includes(req.user?.role);
  return (canPick && (req.query.branch_id || req.body?.branch_id)) || req.branch_id || null;
}

// GET /api/ophthalmic/settings?branch_id=
const getSettings = async (req, res) => {
  try {
    const branchId = pickBranchId(req);
    if (!branchId) return res.status(400).json({ success: false, message: 'No hay una sede activa' });
    res.json({ success: true, data: await service.getForBranch(req.tenant_id, branchId) });
  } catch (error) {
    fail(res, error, 'Error al obtener la configuración del consultorio');
  }
};

// GET /api/ophthalmic/settings/branches
const listBranches = async (req, res) => {
  try {
    let rows = await service.listBranches(req.tenant_id);
    if (!['admin', 'super_admin'].includes(req.user?.role)) rows = rows.filter((r) => r.branch_id === req.branch_id);
    res.json({ success: true, data: rows });
  } catch (error) {
    fail(res, error, 'Error al listar las sedes del consultorio');
  }
};

// PUT /api/ophthalmic/settings { branch_id?, ...campos }
const saveSettings = async (req, res) => {
  try {
    const branchId = pickBranchId(req);
    if (!branchId) return res.status(400).json({ success: false, message: 'No hay una sede activa' });
    const { settings, before } = await service.saveForBranch(req.tenant_id, branchId, req.body, req.user?.id);
    audit({
      tenant_id: req.tenant_id, user_id: req.user?.id, action: before ? 'update' : 'create',
      entity: 'oc_settings', entity_id: branchId, changes: { before, after: settings }, req,
    });
    res.json({ success: true, message: 'Configuración guardada', data: settings });
  } catch (error) {
    fail(res, error, 'Error al guardar la configuración del consultorio');
  }
};

// GET /api/ophthalmic/settings/options -- listas para el formulario
const getOptions = (req, res) => {
  res.json({
    success: true,
    data: {
      provider_types: service.PROVIDER_TYPES,
      professions: service.PROFESSIONS,
      habilitated_services: service.HABILITATED_SERVICES,
    },
  });
};

module.exports = { getSettings, listBranches, saveSettings, getOptions };
