const express = require('express');
const router = express.Router();
const movementsController = require('../../controllers/inventory/movements.controller');

/**
 * Rutas para movimientos de inventario
 * Base: /api/inventory/movements
 */

// Obtener todos los movimientos (con filtros)
router.get('/', movementsController.getMovements);

// Kardex general de inventario (todas las referencias): resumen por producto
// y detalle de movimientos, con exportación a Excel
// (services/inventory/inventoryReport.service.js).
const inventoryReport = require('../../services/inventory/inventoryReport.service');
const reportHandler = (fn, label) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    console.error(`Error en ${label}:`, error);
    res.status(500).json({ success: false, message: `Error en ${label}` });
  }
};
const sendXlsx = (res, buffer, filename) => {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(Buffer.from(buffer));
};
router.get('/report/summary', reportHandler(async (req, res) => {
  res.json({ success: true, data: await inventoryReport.summary(req.user.tenant_id, req.query) });
}, 'kardex general'));
router.get('/report/summary/export', reportHandler(async (req, res) => {
  sendXlsx(res, await inventoryReport.exportSummary(req.user.tenant_id, req.query), `Kardex_general_${req.query.from || ''}_${req.query.to || ''}.xlsx`);
}, 'exportar kardex general'));
router.get('/report/movements', reportHandler(async (req, res) => {
  res.json({ success: true, data: await inventoryReport.movements(req.user.tenant_id, req.query) });
}, 'detalle de movimientos'));
router.get('/report/movements/export', reportHandler(async (req, res) => {
  sendXlsx(res, await inventoryReport.exportMovements(req.user.tenant_id, req.query), `Movimientos_inventario_${req.query.from || ''}_${req.query.to || ''}.xlsx`);
}, 'exportar movimientos'));

// Regularización de saldos sin movimiento de soporte (vista previa, aplicar,
// deshacer lote). Solo completa el kardex: no cambia existencias ni contabilidad.
const { checkRole: checkRoleReg } = require('../../middleware/auth');
const stockRegularization = require('../../services/inventory/stockRegularization.service');
const regRoles = checkRoleReg('admin', 'super_admin', 'accountant', 'manager');
router.get('/regularization', regRoles, reportHandler(async (req, res) => {
  res.json({ success: true, data: await stockRegularization.preview(req.user.tenant_id, { limit: req.query.limit }) });
}, 'vista previa de regularización'));
router.post('/regularization', regRoles, reportHandler(async (req, res) => {
  res.json({ success: true, data: await stockRegularization.apply(req.user.tenant_id, req.user.id) });
}, 'regularizar saldos'));
router.delete('/regularization/:batch_id', regRoles, reportHandler(async (req, res) => {
  res.json({ success: true, data: await stockRegularization.undo(req.user.tenant_id, req.params.batch_id) });
}, 'deshacer regularización'));

// Obtener kardex de un producto
router.get('/kardex/:product_id', movementsController.getProductKardex);

// Obtener estadísticas
router.get('/stats', movementsController.getMovementsStats);

// Recálculo del kardex en orden de fecha (costo promedio ponderado): vista
// previa con dry_run=true; al aplicar corrige costos y genera el ajuste contable.
const { checkRole } = require('../../middleware/auth');
const { recalculateKardex } = require('../../services/inventory/kardexRecalc.service');
router.post('/kardex/recalculate', checkRole('admin', 'super_admin', 'accountant', 'manager'), async (req, res) => {
  try {
    const { product_id: productId, from, dry_run: dryRun } = req.body || {};
    if (from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) return res.status(400).json({ success: false, message: 'Fecha inválida' });
    if (!productId && !from) return res.status(400).json({ success: false, message: 'Indica un producto o una fecha desde la cual revisar' });
    const data = await recalculateKardex({
      tenantId: req.user.tenant_id, productId: productId || null, from: from || null,
      apply: dryRun === false || dryRun === 'false', userId: req.user.id,
    });
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error en recálculo de kardex:', error);
    res.status(500).json({ success: false, message: `No se pudo recalcular: ${error.message}` });
  }
});

// Nota: no hay rutas para crear, editar o borrar movimientos porque
// se crean automáticamente desde otros procesos
// (recepción de compras, ajustes, ventas, etc.)

module.exports = router;