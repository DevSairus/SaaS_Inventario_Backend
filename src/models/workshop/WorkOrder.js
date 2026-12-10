// backend/src/models/workshop/WorkOrder.js
const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

const WorkOrder = sequelize.define('WorkOrder', {
  id: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true
  },
  tenant_id: {
    type: DataTypes.UUID,
    allowNull: false,
    references: { model: 'tenants', key: 'id' }
  },
  order_number: {
    type: DataTypes.STRING(50),
    allowNull: false,
    comment: 'OT-2026-0001'
  },
  // Vehículo y cliente
  vehicle_id: {
    type: DataTypes.UUID,
    allowNull: false,
    references: { model: 'vehicles', key: 'id' }
  },
  customer_id: {
    type: DataTypes.UUID,
    allowNull: true,
    references: { model: 'customers', key: 'id' },
    onDelete: 'SET NULL'
  },
  // Conductor, si es distinto al propietario (customer_id): quien trae el
  // vehículo y paga. La OT se factura a su nombre (services/workshop/workOrderBilling.js).
  driver_customer_id: {
    type: DataTypes.UUID,
    allowNull: true,
    references: { model: 'customers', key: 'id' },
    onDelete: 'SET NULL'
  },
  // Técnico asignado
  technician_id: {
    type: DataTypes.UUID,
    allowNull: true,
    references: { model: 'users', key: 'id' },
    onDelete: 'SET NULL'
  },
  // Bodega de donde salen los repuestos
  warehouse_id: {
    type: DataTypes.UUID,
    allowNull: true,
    references: { model: 'warehouses', key: 'id' },
    onDelete: 'SET NULL'
  },
  // Estado del flujo
  status: {
    type: DataTypes.ENUM('recibido', 'en_proceso', 'en_espera', 'listo', 'entregado', 'cancelado'),
    defaultValue: 'recibido',
    comment: 'recibido → en_proceso → listo → entregado'
  },
  // Datos de ingreso
  mileage_in: {
    type: DataTypes.INTEGER,
    allowNull: true,
    comment: 'Kilometraje al ingreso'
  },
  mileage_out: {
    type: DataTypes.INTEGER,
    allowNull: true,
    comment: 'Kilometraje al entregar'
  },
  // Descripción del problema
  problem_description: {
    type: DataTypes.TEXT,
    allowNull: true,
    comment: 'Descripción del problema reportado por el cliente'
  },
  diagnosis: {
    type: DataTypes.TEXT,
    allowNull: true,
    comment: 'Diagnóstico técnico'
  },
  work_performed: {
    type: DataTypes.TEXT,
    allowNull: true,
    comment: 'Trabajo realizado'
  },
  // Fotos (URLs Cloudinary o locales)
  photos_in: {
    type: DataTypes.JSONB,
    defaultValue: [],
    comment: 'Fotos de ingreso: [{url, public_id, caption}]'
  },
  photos_out: {
    type: DataTypes.JSONB,
    defaultValue: [],
    comment: 'Fotos de entrega: [{url, public_id, caption}]'
  },
  // Fechas
  received_at: {
    type: DataTypes.DATE,
    defaultValue: DataTypes.NOW
  },
  promised_at: {
    type: DataTypes.DATE,
    allowNull: true,
    comment: 'Fecha prometida de entrega'
  },
  completed_at: {
    type: DataTypes.DATE,
    allowNull: true
  },
  delivered_at: {
    type: DataTypes.DATE,
    allowNull: true
  },
  // Totales
  subtotal: {
    type: DataTypes.DECIMAL(15, 2),
    defaultValue: 0
  },
  tax_amount: {
    type: DataTypes.DECIMAL(15, 2),
    defaultValue: 0
  },
  // Descuento global de la OT -- 'fixed' (discount_value = monto en $) o
  // 'percentage' (discount_value = % del total antes de descuento). Se
  // recalcula en cada cambio de ítems (ver resolveDiscountAmount en
  // workOrders.controller.js); discount_amount queda persistido como el
  // monto ya resuelto, para lecturas que no recalculan (listados, PDF).
  discount_type: {
    type: DataTypes.STRING(10),
    defaultValue: 'fixed',
    validate: { isIn: [['fixed', 'percentage']] },
  },
  discount_value: {
    type: DataTypes.DECIMAL(15, 2),
    defaultValue: 0
  },
  discount_amount: {
    type: DataTypes.DECIMAL(15, 2),
    defaultValue: 0
  },
  total_amount: {
    type: DataTypes.DECIMAL(15, 2),
    defaultValue: 0
  },
  // Vínculo con remisión generada
  sale_id: {
    type: DataTypes.UUID,
    allowNull: true,
    references: { model: 'sales', key: 'id' },
    onDelete: 'SET NULL',
    comment: 'Remisión generada al entregar'
  },
  // Cotización de origen (distinta de sale_id de arriba) — si esta OT nació
  // de convertir una cotización, no de crearse directamente.
  quote_sale_id: {
    type: DataTypes.UUID,
    allowNull: true,
    references: { model: 'sales', key: 'id' },
    onDelete: 'SET NULL',
    comment: 'Cotización desde la que se convirtió esta OT, si aplica'
  },
  // Abonos / pagos parciales recibidos antes de la remisión final
  paid_amount: {
    type: DataTypes.DECIMAL(15, 2),
    defaultValue: 0,
    comment: 'Suma de abonos recibidos sobre esta OT'
  },
  payment_status: {
    type: DataTypes.ENUM('pending', 'partial', 'paid'),
    defaultValue: 'pending',
    comment: 'Estado de pago de la OT en función de paid_amount vs total_amount'
  },
  payment_history: {
    type: DataTypes.JSONB,
    defaultValue: [],
    comment: 'Historial de abonos: [{date, amount, method, user_id, notes, receipt_number}]'
  },
  notes: {
    type: DataTypes.TEXT,
    allowNull: true
  },
  internal_notes: {
    type: DataTypes.TEXT,
    allowNull: true
  },
  created_by: {
    type: DataTypes.UUID,
    allowNull: true,
    references: { model: 'users', key: 'id' },
    onDelete: 'SET NULL'
  },
  // Liquidación de comisiones — mano de obra
  settled_at: {
    type: DataTypes.DATE,
    allowNull: true,
    comment: 'Fecha en que la mano de obra fue liquidada'
  },
  settlement_id: {
    type: DataTypes.UUID,
    allowNull: true,
    comment: 'Liquidación de servicios en la que fue incluida'
  },
  // Liquidación de comisiones — productos/repuestos
  product_settled_at: {
    type: DataTypes.DATE,
    allowNull: true,
    comment: 'Fecha en que los productos fueron liquidados'
  },
  product_settlement_id: {
    type: DataTypes.UUID,
    allowNull: true,
    comment: 'Liquidación de productos en la que fue incluida'
  },
  // Token público para compartir estado de la OT con el cliente (sin auth)
  share_token: {
    type: DataTypes.UUID,
    allowNull: true,
    unique: true,
    comment: 'Token único para que el cliente consulte el estado de su OT sin autenticarse'
  },
  // Bahía que ocupa la OT (pantalla de taller). NULL = sin bahía. Se libera
  // sola al entregar o cancelar (hook beforeUpdate abajo).
  bay_id: {
    type: DataTypes.UUID,
    allowNull: true,
    references: { model: 'workshop_bays', key: 'id' },
    onDelete: 'SET NULL'
  },
  // Desde cuándo la OT está en su estado actual (hooks abajo). NULL en OTs
  // anteriores a la pantalla de taller: se usa received_at.
  status_changed_at: {
    type: DataTypes.DATE,
    allowNull: true
  },
  // Checklist de control de calidad al cierre — se muestra en el PDF final
  // de la OT (sección "Proceso Calidad y Servicio al Cliente").
  quality_checklist: {
    type: DataTypes.JSONB,
    defaultValue: { limpieza_final: false, torques_finales: false, entrega_repuestos: false },
    comment: 'Checklist de calidad al cierre: {limpieza_final, torques_finales, entrega_repuestos}'
  }
}, {
  tableName: 'work_orders',
  timestamps: true,
  underscored: true,
  indexes: [
    { fields: ['tenant_id', 'order_number'], unique: true },
    { fields: ['tenant_id', 'status'] },
    { fields: ['vehicle_id'] },
    { fields: ['customer_id'] }
  ],
  hooks: {
    beforeCreate: (order) => {
      if (!order.status_changed_at) order.status_changed_at = new Date();
    },
    // Cubre todos los caminos que cambian el estado (changeStatus,
    // generateSale, revertStatus...) sin tocarlos uno por uno.
    beforeUpdate: (order) => {
      if (order.changed('status')) {
        order.status_changed_at = new Date();
        // Sin mirar order.bay_id: la instancia puede venir cargada con
        // attributes que no lo incluyen.
        if (['entregado', 'cancelado'].includes(order.status)) order.bay_id = null;
      }
    },
  },
});

module.exports = WorkOrder;