// backend/src/controllers/ophthalmic/charges.controller.js
// Consultorio oftálmico, Fase 3: tarifas y cobro de la consulta. Ver services/ophthalmic/charges.service.js.
const { Op } = require('sequelize');
const logger = require('../../config/logger');
const audit = require('../../utils/audit');
const service = require('../../services/ophthalmic/charges.service');
const { tenantTimeZone } = require('../../utils/tenantTime');

const fail = (res, error, fallback) => {
  if (error.status) return res.status(error.status).json({ success: false, message: error.message });
  if (error.name === 'SequelizeUniqueConstraintError') return res.status(409).json({ success: false, message: 'Esta cita ya tiene un cobro en curso' });
  logger.error(`${fallback}:`, error);
  return res.status(500).json({ success: false, message: fallback });
};
const handler = (fn, fallback) => async (req, res) => {
  try { await fn(req, res); } catch (error) { fail(res, error, fallback); }
};
const isAdmin = (req) => ['admin', 'super_admin'].includes(req.user?.role);
const writeScope = (req) => (isAdmin(req) ? null : req.branch_id || '00000000-0000-0000-0000-000000000000');

const listTariffs = handler(async (req, res) => {
  res.json({ success: true, data: await service.listTariffs(req.tenant_id) });
}, 'Error al listar las tarifas');

const setTariff = handler(async (req, res) => {
  const r = await service.setTariff(req.tenant_id, req.params.type, req.body?.product_id || null);
  audit({ tenant_id: req.tenant_id, user_id: req.user?.id, action: 'update', entity: 'oc_tariff', entity_id: req.params.type, changes: { product_id: req.body?.product_id || null }, req });
  res.json({ success: true, message: 'Tarifa guardada', data: r?.product || null, warning: r?.warning || null });
}, 'Error al guardar la tarifa');

const createDefaults = handler(async (req, res) => {
  const { created, revenue_account: account } = await service.createDefaultTariffs(req.tenant_id, req.body?.prices || {});
  audit({ tenant_id: req.tenant_id, user_id: req.user?.id, action: 'create', entity: 'oc_tariff', changes: { created: created.map((c) => c.product.sku), revenue_account: account?.code || null }, req });
  res.status(201).json({
    success: true,
    message: created.length ? `${created.length} producto(s) de consulta creado(s)` : 'No había tarifas por crear',
    data: created,
    revenue_account: account,
    warning: created.length && !account ? 'El plan de cuentas no tiene una subcuenta 4165 (servicios de salud): los productos quedaron con la cuenta de servicios por defecto. Pide al contador que la asigne en Inventario → producto.' : null,
  });
}, 'Error al crear las tarifas');

// GET /tariffs/products?search= -- productos de servicio para elegir como tarifa
const serviceProducts = handler(async (req, res) => {
  const { Product } = require('../../models');
  const where = { tenant_id: req.tenant_id, product_type: 'service', is_active: true };
  const q = String(req.query.search || '').trim();
  if (q) where[Op.or] = [{ name: { [Op.iLike]: `%${q}%` } }, { sku: { [Op.iLike]: `%${q}%` } }];
  const rows = await Product.findAll({ where, attributes: ['id', 'name', 'sku', 'sale_price', 'base_price', 'has_tax', 'tax_config'], order: [['name', 'ASC']], limit: 50 });
  res.json({
    success: true,
    data: rows.map((p) => ({
      id: p.id, name: p.name, sku: p.sku, price: Number(p.sale_price || p.base_price || 0),
      iva_status: p.has_tax === false || p.tax_config?.iva_status === 'excluido' ? 'excluido' : p.tax_config?.iva_status || 'gravado',
    })),
  });
}, 'Error al listar los servicios');

// GET /appointments/:id/charge
const preview = handler(async (req, res) => {
  res.json({ success: true, data: await service.preview(req.tenant_id, req.params.id, writeScope(req)) });
}, 'Error al preparar el cobro');

// POST /appointments/:id/charge
const charge = handler(async (req, res) => {
  const { charge: row, sale } = await service.charge(req.tenant_id, req.params.id, writeScope(req), req.body || {}, { id: req.user.id, role: req.user.role, ip: req.ip });
  audit({ tenant_id: req.tenant_id, user_id: req.user?.id, action: 'charge', entity: 'oc_charge', entity_id: row.id, changes: { appointment_id: row.appointment_id, sale_id: row.sale_id, tariff: row.tariff_amount, copay: row.copay_amount }, req });
  res.status(201).json({
    success: true,
    message: `Factura ${sale?.sale_number || ''} emitida`.trim(),
    data: { charge: row, sale: sale ? { id: sale.id, sale_number: sale.sale_number, dian_status: sale.dian_status, total_amount: sale.total_amount } : null },
  });
}, 'Error al cobrar la consulta');

// GET /charges?from=&to=&branch_id=
const list = handler(async (req, res) => {
  const { Tenant } = require('../../models');
  const tenant = await Tenant.findByPk(req.tenant_id, { attributes: ['id', 'business_config'] });
  const branchId = isAdmin(req) ? (req.query.branch_id || null) : req.branch_id;
  res.json({ success: true, ...(await service.list(req.tenant_id, { branchId, from: req.query.from, to: req.query.to, timeZone: tenantTimeZone(tenant) })) });
}, 'Error al listar los cobros');

module.exports = { listTariffs, setTariff, createDefaults, serviceProducts, preview, charge, list };
