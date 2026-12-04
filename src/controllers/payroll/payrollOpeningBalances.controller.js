// backend/src/controllers/payroll/payrollOpeningBalances.controller.js
// Saldo inicial de nómina por empleado y año (sistema anterior hasta la fecha
// de corte). Ver services/payroll/payrollOpeningBalance.service.js.
const logger = require('../../config/logger');
const audit = require('../../utils/audit');
const svc = require('../../services/payroll/payrollOpeningBalance.service');

const fail = (res, e, fallback) => {
  if (e.status) return res.status(e.status).json({ success: false, message: e.message });
  logger.error(`${fallback}:`, e);
  return res.status(500).json({ success: false, message: e.message || fallback });
};

const list = async (req, res) => {
  try {
    res.json({ success: true, data: await svc.list(req.tenant_id, req.query.year || new Date().getFullYear()) });
  } catch (e) { fail(res, e, 'Error al listar los saldos iniciales de nómina'); }
};

const save = async (req, res) => {
  try {
    const data = await svc.save(req.tenant_id, req.body || {}, req.user?.id);
    audit({ tenant_id: req.tenant_id, user_id: req.user?.id, action: 'update', entity: 'payroll_opening_balance', entity_id: data.id, changes: { year: data.year, employee_id: data.employee_id }, req });
    res.json({ success: true, message: 'Saldo inicial guardado', data });
  } catch (e) { fail(res, e, 'Error al guardar el saldo inicial'); }
};

const remove = async (req, res) => {
  try {
    await svc.remove(req.tenant_id, req.params.id);
    res.json({ success: true, message: 'Saldo inicial eliminado' });
  } catch (e) { fail(res, e, 'Error al eliminar el saldo inicial'); }
};

const generateEntry = async (req, res) => {
  try {
    const data = await svc.generateEntry(req.tenant_id, req.body?.year, req.user?.id, { entryDate: req.body?.entry_date || null });
    res.json({ success: true, message: `Asiento ${data.entry_number} en borrador (${data.employees} empleado(s))`, data });
  } catch (e) { fail(res, e, 'Error al generar el asiento de saldos iniciales'); }
};

module.exports = { list, save, remove, generateEntry };
