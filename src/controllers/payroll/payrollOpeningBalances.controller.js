// backend/src/controllers/payroll/payrollOpeningBalances.controller.js
// Saldo inicial de nómina por empleado y año (sistema anterior hasta la fecha
// de corte). Ver services/payroll/payrollOpeningBalance.service.js.
const logger = require('../../config/logger');
const audit = require('../../utils/audit');
const svc = require('../../services/payroll/payrollOpeningBalance.service');
const importSvc = require('../../services/payroll/payrollOpeningBalanceImport.service');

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

// GET /template?year= — plantilla con los empleados del año y sus saldos.
const importTemplate = async (req, res) => {
  try {
    const year = Number(req.query.year) || new Date().getFullYear();
    const buffer = await importSvc.buildTemplate(req.tenant_id, year);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="Saldos_iniciales_nomina_${year}.xlsx"`);
    res.send(Buffer.from(buffer));
  } catch (e) { fail(res, e, 'No se pudo generar la plantilla'); }
};

// POST /import?year=&dry_run=true|false (archivo en "archivo"). Con errores no importa nada.
const importFile = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'Adjunte el archivo Excel' });
    const dryRun = req.query.dry_run !== 'false' && req.body?.dry_run !== 'false';
    const data = await importSvc.importOpeningBalances({ tenantId: req.tenant_id, year: req.query.year || req.body?.year, buffer: req.file.buffer, dryRun, userId: req.user?.id });
    if (!data.dry_run) {
      audit({ tenant_id: req.tenant_id, user_id: req.user?.id, action: 'import', entity: 'payroll_opening_balance', entity_id: null, changes: data.summary, req });
    }
    res.json({ success: true, data });
  } catch (e) {
    if (e.results) return res.status(e.status).json({ success: false, message: e.message, data: { rows: e.results } });
    fail(res, e, 'Error al importar los saldos iniciales');
  }
};

module.exports = {
  importTemplate,
  importFile, list, save, remove, generateEntry };
