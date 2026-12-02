// backend/src/controllers/ophthalmic/optical.controller.js
// Óptica, Fase 4. Ver services/ophthalmic/opticalCatalog.service.js y opticalOrders.service.js.
const logger = require('../../config/logger');
const audit = require('../../utils/audit');
const catalog = require('../../services/ophthalmic/opticalCatalog.service');
const orders = require('../../services/ophthalmic/opticalOrders.service');
const { can } = require('../../services/tenantPermissions.service');

const fail = (res, error, fallback) => {
  if (error.status) return res.status(error.status).json({ success: false, message: error.message });
  logger.error(`${fallback}:`, error);
  return res.status(500).json({ success: false, message: fallback });
};
const handler = (fn, fallback) => async (req, res) => {
  try { await fn(req, res); } catch (error) { fail(res, error, fallback); }
};
const isAdmin = (req) => ['admin', 'super_admin'].includes(req.user?.role);
const scope = (req) => (isAdmin(req) ? null : req.branch_id || '00000000-0000-0000-0000-000000000000');
const actor = (req) => ({ id: req.user.id, role: req.user.role, ip: req.ip });
const log = (req, action, entity, id, changes = null) => audit({ tenant_id: req.tenant_id, user_id: req.user?.id, action, entity, entity_id: id, changes, req });

// ── Configuración, laboratorios y catálogo ──

const getSettings = handler(async (req, res) => res.json({ success: true, data: await catalog.getSettings(req.tenant_id) }), 'Error al obtener la configuración de la óptica');
const saveSettings = handler(async (req, res) => {
  const data = await catalog.saveSettings(req.tenant_id, req.body || {});
  log(req, 'update', 'oo_settings', req.tenant_id, { min_deposit_percent: data.min_deposit_percent, notify_ready_whatsapp: data.notify_ready_whatsapp, warranty_months: data.warranty_months });
  res.json({ success: true, message: 'Configuración guardada', data });
}, 'Error al guardar la configuración de la óptica');

const listLabs = handler(async (req, res) => {
  res.json({ success: true, data: await catalog.listLabs(req.tenant_id, { all: req.query.all === 'true', search: req.query.search }) });
}, 'Error al listar los laboratorios');
const saveLab = handler(async (req, res) => {
  const data = await catalog.saveLab(req.tenant_id, req.params.supplierId, req.body || {});
  log(req, 'update', 'oo_lab_profile', req.params.supplierId, { certificate_number: data.certificate_number, expires: data.certificate_expires_at, is_lab: data.is_lab });
  res.json({ success: true, message: 'Laboratorio guardado', data });
}, 'Error al guardar el laboratorio');

const listCatalog = handler(async (req, res) => {
  res.json({ success: true, data: await catalog.listCatalog(req.tenant_id, { kind: req.query.kind || null, search: req.query.search, inStock: req.query.in_stock === 'true', limit: req.query.limit }) });
}, 'Error al listar el catálogo');
const saveProfile = handler(async (req, res) => {
  res.json({ success: true, message: 'Ficha óptica guardada', data: await catalog.saveProfile(req.tenant_id, req.params.productId, req.body || {}) });
}, 'Error al guardar la ficha óptica');
const createProduct = handler(async (req, res) => {
  const body = { ...(req.body || {}) };
  // El costo inicial es un permiso aparte de Inventario.
  if (body.cost && !(await can(req.tenant_id, req.user.role, 'inventory.costs.edit'))) delete body.cost;
  const data = await catalog.createProduct(req.tenant_id, body);
  log(req, 'create', 'product', data.product_id, { sku: data.sku, kind: data.kind, source: 'optical' });
  res.status(201).json({ success: true, message: 'Producto creado', data });
}, 'Error al crear el producto');

// ── Pedidos ──

const listOrders = handler(async (req, res) => {
  const branchId = isAdmin(req) ? (req.query.branch_id || null) : req.branch_id;
  res.json({ success: true, data: await orders.list(req.tenant_id, { branchId, status: req.query.status || null, patientId: req.query.patient_id || null, search: req.query.search }) });
}, 'Error al listar los pedidos');

const getOrder = handler(async (req, res) => {
  const data = await orders.get(req.tenant_id, req.params.id);
  if (!isAdmin(req) && data.branch_id !== req.branch_id) return res.status(404).json({ success: false, message: 'Pedido no encontrado' });
  return res.json({ success: true, data });
}, 'Error al obtener el pedido');

const createOrder = handler(async (req, res) => {
  const branchId = (isAdmin(req) && req.body?.branch_id) || req.branch_id;
  if (!branchId) return res.status(400).json({ success: false, message: 'No hay una sede activa' });
  const o = await orders.create(req.tenant_id, branchId, req.body || {}, req.user.id);
  log(req, 'create', 'oo_order', o.id, { number: o.number, prescription_id: o.prescription_id });
  return res.status(201).json({ success: true, message: `Pedido ${o.number} creado`, data: { id: o.id, number: o.number } });
}, 'Error al crear el pedido');

const step = (fn, message, action) => handler(async (req, res) => {
  const r = await fn(req);
  const o = r.order || r;
  log(req, action, 'oo_order', o.id, { number: o.number, status: o.status });
  res.json({ success: true, message: typeof message === 'function' ? message(r) : message, data: { id: o.id, status: o.status, ...(r.purchase ? { purchase: r.purchase } : {}), ...(r.sale ? { sale: { id: r.sale.id, sale_number: r.sale.sale_number } } : {}), ...(r.inspection ? { inspection: r.inspection } : {}) } });
}, 'Error al actualizar el pedido');

const updateOrder = step((req) => orders.update(req.tenant_id, req.params.id, scope(req), req.body || {}), 'Cotización guardada', 'update');
const approveOrder = step((req) => orders.approve(req.tenant_id, req.params.id, scope(req), req.body || {}, actor(req)), 'Pedido aprobado', 'approve');
const addDeposit = step((req) => orders.addDeposit(req.tenant_id, req.params.id, scope(req), req.body || {}, actor(req)), 'Abono registrado', 'deposit');
const orderToLab = step((req) => orders.orderToLab(req.tenant_id, req.params.id, scope(req), req.body || {}, actor(req)), 'Orden de compra al laboratorio creada', 'lab_order');
const markReceived = step((req) => orders.markReceived(req.tenant_id, req.params.id, scope(req), req.body || {}), 'Recibido del laboratorio', 'received');
const inspect = step((req) => orders.inspect(req.tenant_id, req.params.id, scope(req), req.body || {}, req.user.id),
  (r) => (r.inspection.result === 'aprobado' ? 'Control de calidad aprobado: listo para entregar' : 'Rechazado: vuelve al laboratorio para reproceso'), 'qc');
const deliver = step((req) => orders.deliver(req.tenant_id, req.params.id, scope(req), req.body || {}, actor(req)),
  (r) => `Entregado. Factura ${r.sale?.sale_number || ''}`.trim(), 'deliver');
const cancelOrder = step((req) => orders.cancel(req.tenant_id, req.params.id, scope(req), req.body?.reason), 'Pedido cancelado', 'cancel');

// ── Fase 5: seguimiento y posventa ──
const aftersales = require('../../services/ophthalmic/opticalAftersales.service');
const { waResponse } = require('../../services/whatsappDelivery');

const notifyReady = handler(async (req, res) => {
  const sent = await aftersales.notifyReady(req.tenant_id, req.params.id, scope(req), req.user.id);
  res.json({ success: true, ...waResponse(sent) });
}, 'Error al avisar al paciente');

const deliveryPdf = handler(async (req, res) => {
  const { buffer, order } = await aftersales.deliveryPdf(req.tenant_id, req.params.id, scope(req));
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="Acta-${order.number}.pdf"`);
  res.send(buffer);
}, 'Error al generar el acta');

/** Público (sin sesión): GET /api/public/optical/:token. Solo estado y fechas. */
const publicTracking = async (req, res) => {
  try {
    const data = await aftersales.publicTracking(req.params.token);
    if (!data) return res.status(404).json({ success: false, message: 'Pedido no encontrado o enlace inválido' });
    return res.json({ success: true, data });
  } catch (error) {
    return fail(res, error, 'Error consultando el pedido');
  }
};

const listIncidents = handler(async (req, res) => {
  const branchId = isAdmin(req) ? (req.query.branch_id || null) : req.branch_id;
  res.json({ success: true, data: await aftersales.listIncidents(req.tenant_id, {
    branchId, status: req.query.status || null, kind: req.query.kind || null, orderId: req.query.order_id || null, patientId: req.query.patient_id || null, search: req.query.search,
  }) });
}, 'Error al listar los casos de posventa');
const getIncident = handler(async (req, res) => {
  const data = await aftersales.getIncident(req.tenant_id, req.params.id);
  if (!isAdmin(req) && data.branch_id !== req.branch_id) return res.status(404).json({ success: false, message: 'Caso no encontrado' });
  return res.json({ success: true, data });
}, 'Error al obtener el caso');
const createIncident = handler(async (req, res) => {
  const branchId = isAdmin(req) ? (req.body?.branch_id || req.branch_id) : req.branch_id;
  const x = await aftersales.createIncident(req.tenant_id, branchId, req.body || {}, req.user.id);
  log(req, 'create', 'oo_incident', x.id, { number: x.number, kind: x.kind, severity: x.severity });
  res.status(201).json({ success: true, message: `Caso ${x.number} abierto`, data: x });
}, 'Error al abrir el caso');
const updateIncident = handler(async (req, res) => {
  const x = await aftersales.updateIncident(req.tenant_id, req.params.id, scope(req), req.body || {}, req.user.id);
  log(req, 'update', 'oo_incident', x.id, req.body || {});
  res.json({ success: true, message: 'Caso actualizado', data: x });
}, 'Error al actualizar el caso');
const incidentAction = handler(async (req, res) => {
  const x = await aftersales.addAction(req.tenant_id, req.params.id, scope(req), req.body || {}, req.user.id);
  res.json({ success: true, message: 'Gestión registrada', data: x });
}, 'Error al registrar la gestión');
const resolveIncident = handler(async (req, res) => {
  const x = await aftersales.resolveIncident(req.tenant_id, req.params.id, scope(req), req.body || {}, req.user.id);
  log(req, 'update', 'oo_incident', x.id, { status: 'resuelto', resolution_kind: x.resolution_kind });
  res.json({ success: true, message: 'Caso resuelto', data: x });
}, 'Error al resolver el caso');
const closeIncident = handler(async (req, res) => {
  const x = await aftersales.closeIncident(req.tenant_id, req.params.id, scope(req), req.user.id);
  log(req, 'update', 'oo_incident', x.id, { status: 'cerrado' });
  res.json({ success: true, message: 'Caso cerrado', data: x });
}, 'Error al cerrar el caso');

module.exports = {
  getSettings, saveSettings, listLabs, saveLab, listCatalog, saveProfile, createProduct,
  listOrders, getOrder, createOrder, updateOrder, approveOrder, addDeposit, orderToLab, markReceived, inspect, deliver, cancelOrder,
  notifyReady, deliveryPdf, publicTracking,
  listIncidents, getIncident, createIncident, updateIncident, incidentAction, resolveIncident, closeIncident,
};
