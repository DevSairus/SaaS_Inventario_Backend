// backend/src/controllers/accounting/chartImport.controller.js
// Plantilla e importación del plan de cuentas desde Excel.
//   GET  /api/accounting/chart-of-accounts/import/template
//   POST /api/accounting/chart-of-accounts/import?dry_run=true|false&update_existing=true|false (archivo en "archivo";
//        move_to opcional en el cuerpo: JSON { códigoOrigen: códigoDestino } elegido al validar)
const logger = require('../../config/logger');
const audit = require('../../utils/audit');
const { buildTemplate, importChart } = require('../../services/accounting/chartImport.service');

const template = async (req, res) => {
  try {
    const buffer = await buildTemplate();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="Plantilla_Plan_de_Cuentas_Pitbox.xlsx"');
    res.send(Buffer.from(buffer));
  } catch (error) {
    logger.error('Plantilla del plan de cuentas:', error);
    res.status(500).json({ success: false, message: 'No se pudo generar la plantilla' });
  }
};

const importFile = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'Adjunta el archivo Excel' });
    const flag = (name) => req.query[name] === 'true' || req.body?.[name] === 'true';
    let moveTo = {};
    if (req.body?.move_to) {
      try { moveTo = JSON.parse(req.body.move_to) || {}; } catch { return res.status(400).json({ success: false, message: 'Destinos de traslado inválidos' }); }
    }
    const data = await importChart({ tenantId: req.tenant_id, buffer: req.file.buffer, dryRun: flag('dry_run'), updateExisting: flag('update_existing'), moveTo, userId: req.user?.id });
    if (!data.dry_run) {
      audit({ tenant_id: req.tenant_id, user_id: req.user?.id, action: 'import', entity: 'chart_of_accounts', entity_id: null, changes: { ...data.summary, transfers: data.transfers.map((t) => `${t.from_code}→${t.to_code} (${t.movements})`) }, req });
    }
    res.json({ success: true, data });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message, data: error.results ? { rows: error.results, transfers: error.transfers } : undefined });
    logger.error('Importación del plan de cuentas:', error);
    res.status(500).json({ success: false, message: `Error al importar: ${error.message}` });
  }
};

module.exports = { template, importFile };
