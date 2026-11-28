const express = require('express');
const router = express.Router();
const { requirePermission } = require('../../middleware/requirePermission');
const physicalCountsController = require('../../controllers/inventory/physicalCounts.controller');
const { checkRole } = require('../../middleware/auth');
const uploadExcelMiddleware = require('../../middleware/uploadProductsExcel');

/**
 * Rutas de Inventario físico (conteo por Excel y en línea)
 * Base: /api/inventory/physical-counts
 *
 * Mismo criterio de rol que adjustments.routes.js (H4): las acciones que
 * escriben (crear sesión, subir y aplicar/pre-visualizar el conteo) requieren
 * uno de estos roles; las de solo lectura quedan abiertas a cualquier usuario
 * autenticado del tenant, igual que en /api/inventory/adjustments.
 */
const PHYSICAL_COUNT_WRITE_ROLES = ['admin', 'manager', 'warehouse_keeper', 'super_admin'];

// ── Conteo EN LÍNEA (buscar/escanear productos y contar en pantalla) ──
// services/inventory/physicalCountLive.service.js
const live = require('../../services/inventory/physicalCountLive.service');
const { can } = require('../../services/tenantPermissions.service');
const { markProductsForAlertCheck } = require('../../middleware/autoCheckAlerts.middleware');
const audit = require('../../utils/audit');
const liveHandler = (fn, label) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    console.error(`Error en ${label}:`, error);
    res.status(500).json({ success: false, message: `Error al ${label}` });
  }
};
router.post('/live', requirePermission('inventory.physical_counts.create'), liveHandler(async (req, res) => {
  const { warehouse_id: warehouseId, blind, notes } = req.body || {};
  const count = await live.create({ tenantId: req.user.tenant_id, userId: req.user.id, warehouseId, blind: blind === true || blind === 'true', notes });
  res.status(201).json({ success: true, data: { id: count.id, count_number: count.count_number } });
}, 'crear el conteo en línea'));
router.get('/:id/live', liveHandler(async (req, res) => {
  const canSeeSystem = await can(req.user.tenant_id, req.user.role, 'inventory.physical_counts.approve');
  res.json({ success: true, data: await live.detail({ tenantId: req.user.tenant_id, countId: req.params.id, canSeeSystem }) });
}, 'cargar el conteo'));
router.post('/:id/live/items', requirePermission('inventory.physical_counts.create'), liveHandler(async (req, res) => {
  const { product_id: productId, code, quantity, mode } = req.body || {};
  const r = await live.record({
    tenantId: req.user.tenant_id, userId: req.user.id, countId: req.params.id,
    productId, code, quantity: quantity == null || quantity === '' ? 1 : quantity, mode: mode === 'add' ? 'add' : 'set',
  });
  res.json({ success: true, data: { id: r.item.id, product_id: r.product.id, sku: r.product.sku, name: r.product.name, counted_qty: Number(r.item.counted_qty) } });
}, 'registrar el conteo'));
router.delete('/:id/live/items/:itemId', requirePermission('inventory.physical_counts.create'), liveHandler(async (req, res) => {
  res.json({ success: true, data: await live.removeItem({ tenantId: req.user.tenant_id, countId: req.params.id, itemId: req.params.itemId }) });
}, 'quitar la línea'));
router.post('/:id/live/cancel', requirePermission('inventory.physical_counts.create'), liveHandler(async (req, res) => {
  res.json({ success: true, data: await live.cancel({ tenantId: req.user.tenant_id, countId: req.params.id }) });
}, 'cancelar el conteo'));
router.post('/:id/live/apply', requirePermission('inventory.physical_counts.approve'), liveHandler(async (req, res) => {
  const r = await live.apply({ tenantId: req.user.tenant_id, userId: req.user.id, countId: req.params.id });
  markProductsForAlertCheck(res, r.productIds, req.user.tenant_id);
  setImmediate(() => audit({
    tenant_id: req.user.tenant_id, user_id: req.user.id, action: 'PHYSICAL_COUNT_APPLIED',
    entity: 'physical_count', entity_id: r.count.id,
    changes: { count_number: r.count.count_number, mode: 'live', products_affected: r.productIds.length }, req,
  }));
  res.json({ success: true, message: 'Conteo aplicado. Inventario ajustado.', data: r.data });
}, 'aplicar el conteo'));

// Historial y detalle
router.get('/', physicalCountsController.getPhysicalCounts);
router.get('/:id', physicalCountsController.getPhysicalCountById);

// Descargas
router.get('/:id/template', physicalCountsController.downloadTemplate);
router.get('/:id/report', physicalCountsController.downloadReport);

// Crear sesión
router.post('/', requirePermission('inventory.physical_counts.create'), physicalCountsController.createPhysicalCount);

// Subir Excel (preview con dry_run=true, aplicar con dry_run=false).
// Aquí alcanza con 'create' (crear/previsualizar); aplicar el conteo exige además
// 'inventory.physical_counts.approve', que se verifica en el controlador porque
// dry_run puede venir en el cuerpo multipart y multer rompe el contexto del tenant.
router.post(
  '/:id/upload',
  requirePermission('inventory.physical_counts.create'),
  uploadExcelMiddleware.single('archivo'),
  physicalCountsController.uploadPhysicalCount
);

module.exports = router;
