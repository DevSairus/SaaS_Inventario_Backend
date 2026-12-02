// backend/src/models/ophthalmic/OpticalModels.js
// Óptica del consultorio (migración 2026113005). Ver services/ophthalmic/optical*.service.js.
// Modelos de tenant: models/index.js los carga antes de registerTenantSchemaHooks.
const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

const opts = (tableName, extra = {}) => ({ tableName, timestamps: true, underscored: true, createdAt: 'created_at', updatedAt: 'updated_at', ...extra });
const base = {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
};

const PRODUCT_KINDS = ['montura', 'lente_stock', 'lente_contacto', 'solucion', 'accesorio'];
const ORDER_KINDS = ['gafa_completa', 'solo_lentes', 'solo_montura'];
const ORDER_STATUSES = ['cotizado', 'aprobado', 'pedido_lab', 'recibido', 'calidad_ok', 'entregado', 'cancelado'];

const OoSettings = sequelize.define('OoSettings', {
  ...base,
  lens_product_id: { type: DataTypes.UUID, allowNull: true },
  min_deposit_percent: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 50 },
  // Fase 5 (migración 2026120101)
  notify_ready_whatsapp: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  warranty_months: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 6 },
}, opts('oo_settings'));

const OoLabProfile = sequelize.define('OoLabProfile', {
  ...base,
  supplier_id: { type: DataTypes.UUID, allowNull: false },
  certificate_number: { type: DataTypes.STRING(60), allowNull: true },
  certificate_issued_at: { type: DataTypes.DATEONLY, allowNull: true },
  certificate_expires_at: { type: DataTypes.DATEONLY, allowNull: true },
  typical_days: { type: DataTypes.INTEGER, allowNull: true },
  is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  notes: { type: DataTypes.TEXT, allowNull: true },
}, opts('oo_lab_profiles'));

const OoProductProfile = sequelize.define('OoProductProfile', {
  ...base,
  product_id: { type: DataTypes.UUID, allowNull: false },
  kind: { type: DataTypes.STRING(20), allowNull: false, validate: { isIn: [PRODUCT_KINDS] } },
  brand: { type: DataTypes.STRING(80), allowNull: true },
  reference: { type: DataTypes.STRING(80), allowNull: true },
  color: { type: DataTypes.STRING(60), allowNull: true },
  size: { type: DataTypes.STRING(20), allowNull: true },
  bridge: { type: DataTypes.STRING(20), allowNull: true },
  temple: { type: DataTypes.STRING(20), allowNull: true },
  material: { type: DataTypes.STRING(60), allowNull: true },
  notes: { type: DataTypes.TEXT, allowNull: true },
}, opts('oo_product_profiles'));

const OoOrder = sequelize.define('OoOrder', {
  ...base,
  branch_id: { type: DataTypes.UUID, allowNull: false },
  number: { type: DataTypes.STRING(20), allowNull: false },
  patient_id: { type: DataTypes.UUID, allowNull: false },
  customer_id: { type: DataTypes.UUID, allowNull: true },
  prescription_id: { type: DataTypes.UUID, allowNull: true },
  kind: { type: DataTypes.STRING(20), allowNull: false, validate: { isIn: [ORDER_KINDS] } },
  status: { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'cotizado', validate: { isIn: [ORDER_STATUSES] } },
  frame_source: { type: DataTypes.STRING(10), allowNull: true },
  frame_product_id: { type: DataTypes.UUID, allowNull: true },
  frame_description: { type: DataTypes.STRING(200), allowNull: true },
  frame_price: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
  lens_spec: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
  measurements: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
  lab_supplier_id: { type: DataTypes.UUID, allowNull: true },
  lens_cost: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
  lens_price: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
  extra_items: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
  subtotal: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
  tax_amount: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
  total: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
  deposit_total: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
  advance_ids: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
  purchase_id: { type: DataTypes.UUID, allowNull: true },
  lab_reference: { type: DataTypes.STRING(60), allowNull: true },
  promised_date: { type: DataTypes.DATEONLY, allowNull: true },
  approved_at: { type: DataTypes.DATE, allowNull: true },
  approved_by: { type: DataTypes.UUID, allowNull: true },
  lab_ordered_at: { type: DataTypes.DATE, allowNull: true },
  received_at: { type: DataTypes.DATE, allowNull: true },
  qc_passed_at: { type: DataTypes.DATE, allowNull: true },
  delivered_at: { type: DataTypes.DATE, allowNull: true },
  sale_id: { type: DataTypes.UUID, allowNull: true },
  reprocess_count: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  cancelled_reason: { type: DataTypes.STRING(500), allowNull: true },
  notes: { type: DataTypes.TEXT, allowNull: true },
  created_by: { type: DataTypes.UUID, allowNull: true },
  // Fase 5 (migración 2026120101): seguimiento público y aviso de "gafas listas".
  share_token: { type: DataTypes.UUID, allowNull: false, defaultValue: DataTypes.UUIDV4 },
  ready_notified_at: { type: DataTypes.DATE, allowNull: true },
  ready_notify_error: { type: DataTypes.STRING(255), allowNull: true },
}, opts('oo_orders'));

const OoQcInspection = sequelize.define('OoQcInspection', {
  ...base,
  order_id: { type: DataTypes.UUID, allowNull: false },
  measured: { type: DataTypes.JSONB, allowNull: false },
  deviations: { type: DataTypes.JSONB, allowNull: false },
  tolerances_version: { type: DataTypes.STRING(60), allowNull: false },
  result: { type: DataTypes.STRING(10), allowNull: false, validate: { isIn: [['aprobado', 'rechazado']] } },
  notes: { type: DataTypes.TEXT, allowNull: true },
  inspected_by: { type: DataTypes.UUID, allowNull: true },
}, opts('oo_qc_inspections', { updatedAt: false }));

const OoDelivery = sequelize.define('OoDelivery', {
  ...base,
  order_id: { type: DataTypes.UUID, allowNull: false },
  supervisor_id: { type: DataTypes.UUID, allowNull: false },
  supervisor_snapshot: { type: DataTypes.JSONB, allowNull: false },
  receiver_name: { type: DataTypes.STRING(150), allowNull: false },
  receiver_document: { type: DataTypes.STRING(30), allowNull: true },
  receiver_relationship: { type: DataTypes.STRING(50), allowNull: true },
  instructions: { type: DataTypes.TEXT, allowNull: false },
  confrontation: { type: DataTypes.JSONB, allowNull: false },
  sale_id: { type: DataTypes.UUID, allowNull: true },
  delivered_by: { type: DataTypes.UUID, allowNull: true },
  delivered_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
}, { tableName: 'oo_deliveries', timestamps: false });

const INCIDENT_KINDS = ['garantia', 'queja', 'devolucion', 'ajuste', 'incidente_adverso'];
const INCIDENT_STATUSES = ['abierto', 'en_gestion', 'resuelto', 'cerrado'];
const RESOLUTION_KINDS = ['reproceso_lab', 'cambio', 'ajuste', 'reembolso', 'sin_lugar', 'otro'];

// Posventa (Fase 5): garantías, quejas, devoluciones, ajustes e incidentes adversos.
const OoIncident = sequelize.define('OoIncident', {
  ...base,
  branch_id: { type: DataTypes.UUID, allowNull: false },
  number: { type: DataTypes.STRING(20), allowNull: false },
  kind: { type: DataTypes.STRING(20), allowNull: false, validate: { isIn: [INCIDENT_KINDS] } },
  status: { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'abierto', validate: { isIn: [INCIDENT_STATUSES] } },
  patient_id: { type: DataTypes.UUID, allowNull: true },
  order_id: { type: DataTypes.UUID, allowNull: true },
  lab_supplier_id: { type: DataTypes.UUID, allowNull: true },
  product_id: { type: DataTypes.UUID, allowNull: true },
  device_description: { type: DataTypes.STRING(255), allowNull: true },
  description: { type: DataTypes.TEXT, allowNull: false },
  occurred_at: { type: DataTypes.DATEONLY, allowNull: false },
  detected_at: { type: DataTypes.DATEONLY, allowNull: false },
  warranty_until: { type: DataTypes.DATEONLY, allowNull: true },
  warranty_applies: { type: DataTypes.BOOLEAN, allowNull: true },
  severity: { type: DataTypes.STRING(10), allowNull: true },
  invima_reportable: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  invima_deadline: { type: DataTypes.DATEONLY, allowNull: true },
  invima_reported_at: { type: DataTypes.DATEONLY, allowNull: true },
  invima_report_reference: { type: DataTypes.STRING(80), allowNull: true },
  lab_notified_at: { type: DataTypes.DATEONLY, allowNull: true },
  resolution_kind: { type: DataTypes.STRING(25), allowNull: true },
  resolution: { type: DataTypes.TEXT, allowNull: true },
  responsible_user_id: { type: DataTypes.UUID, allowNull: true },
  actions: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
  closed_at: { type: DataTypes.DATE, allowNull: true },
  created_by: { type: DataTypes.UUID, allowNull: true },
}, opts('oo_incidents'));

OoOrder.hasMany(OoQcInspection, { foreignKey: 'order_id', as: 'inspections' });
OoOrder.hasOne(OoDelivery, { foreignKey: 'order_id', as: 'delivery' });

module.exports = {
  OoSettings, OoLabProfile, OoProductProfile, OoOrder, OoQcInspection, OoDelivery, OoIncident,
  PRODUCT_KINDS, ORDER_KINDS, ORDER_STATUSES, INCIDENT_KINDS, INCIDENT_STATUSES, RESOLUTION_KINDS,
};
