// backend/src/services/sales/pendingBilling.service.js
//
// "Pendientes por facturar" de un cliente y facturación de varios
// documentos en UNA sola factura electrónica.
//
// Pendiente = OT en 'listo'/'entregado' que todavía no tiene documento
// (work_orders.sale_id NULL) o remisión del mes en curso aún sin facturar.
// Lo usan: el aviso antes de emitir una factura (cierre de OT / confirmar
// venta), la selección múltiple del listado de OT y la pantalla
// "Pendientes por facturar".
//
// billPending NO es un segundo camino de facturación: cada OT se cierra con
// remisión por el mismo núcleo del cierre normal (generateSaleCore: pagos,
// inventario, anticipos, asiento) y luego todas las remisiones se agrupan
// con consolidateRemisiones (factura fiscal is_consolidated_invoice). Las
// reglas de la agrupación (mismo cliente y sede, mes en curso, sin AIU ni
// descuento global...) son las de siempre; acá se validan ANTES de cerrar
// las OT para no dejar remisiones sueltas por un error previsible.
//
// Técnicos distintos no bloquean (las comisiones viven en las remisiones):
// solo se devuelven como aviso.

const { Op, fn, col } = require('sequelize');
const logger = require('../../config/logger');
const { Sale, SaleItem, WorkOrder, WorkOrderItem, Customer, Vehicle, User, Tenant } = require('../../models');
const invoicing = require('./remisionInvoicing.service');
const { isRemisionHidingEnabled } = require('../../utils/remisionVisibility');
// OT con conductor distinto al propietario se facturan al conductor.
const { billingCustomerId, billedToWhere } = require('../workshop/workOrderBilling');

const { httpError } = invoicing;
const OT_BILLABLE_STATUSES = ['listo', 'entregado'];
// OT todavía en trabajo: no se pueden facturar aún, pero el aviso las muestra
// para que el usuario decida esperar y facturarlas juntas.
const OT_OPEN_STATUSES = ['recibido', 'en_proceso', 'en_espera'];
// Con remisiones ocultas la factura agrupada (excluida de los agregados) y
// sus remisiones (ocultas) dejarían el ingreso sin verse: misma regla que el
// botón de agrupar del historial de ventas.
const groupingAvailable = (tenant) => invoicing.isEnabled(tenant) && !isRemisionHidingEnabled(tenant);
// Por qué no se puede agrupar (el aviso lo explica en vez de quedarse callado):
//   'remisiones_hidden' -- la empresa oculta las remisiones (solo superadmin la desactiva)
//   'feature_off'       -- falta activar "Permitir facturar remisiones" en Configuración
const groupingDisabledReason = (tenant) => {
  if (isRemisionHidingEnabled(tenant)) return 'remisiones_hidden';
  if (!invoicing.isEnabled(tenant)) return 'feature_off';
  return null;
};
const round2 = (n) => Math.round((parseFloat(n) || 0) * 100) / 100;
const personName = (u) => (u ? [u.first_name, u.last_name].filter(Boolean).join(' ') : null);

function customerName(c) {
  if (!c) return null;
  return c.business_name || [c.first_name, c.last_name].filter(Boolean).join(' ');
}

// Primer día del mes en curso (Bogotá) como fecha YYYY-MM-01: las remisiones
// de meses anteriores no se pueden facturar, así que ni se listan.
function currentMonthStart() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit' })
    .formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t).value;
  return new Date(`${get('year')}-${get('month')}-01T00:00:00-05:00`);
}

// Sede con la que saldría la remisión de la OT: misma regla que generateSaleCore.
async function orderBranchResolver(tenantId, requestBranchId) {
  const dianService = require('../dian/dianService');
  const cache = new Map();
  return async (order) => {
    if (requestBranchId) return requestBranchId;
    const key = order.warehouse_id || '';
    if (!cache.has(key)) cache.set(key, await dianService.resolveDocumentBranchId({ warehouse_id: order.warehouse_id }, tenantId));
    return cache.get(key);
  };
}

function orderBlockers(order) {
  const reasons = [];
  const label = order.order_number;
  if (order.sale_id) reasons.push(`${label} ya tiene un documento generado`);
  if (!OT_BILLABLE_STATUSES.includes(order.status)) reasons.push(`${label} no está lista (estado: ${order.status})`);
  const billable = (order.items || []).filter((i) => (i.approval_status || 'aprobado') === 'aprobado');
  if (billable.length === 0) reasons.push(`${label} no tiene ítems aprobados para facturar`);
  // Ver consolidateRemisiones: el descuento general no viaja en las líneas.
  if (parseFloat(order.discount_amount || 0) > 0) reasons.push(`${label} tiene descuento general: factúrala individualmente`);
  return reasons;
}

// Reglas de la agrupación que remisionBlockers no cubre (ver consolidateRemisiones).
function groupingBlockers(sale) {
  const reasons = [];
  if (sale.aiu_enabled) reasons.push(`${sale.sale_number} es factura AIU: factúrala individualmente`);
  if (parseFloat(sale.global_discount_amount || 0) > 0) reasons.push(`${sale.sale_number} tiene descuento global: factúrala individualmente`);
  const lines = (sale.items || []).reduce((sum, i) => sum + parseFloat(i.discount_amount || 0), 0);
  if (parseFloat(sale.discount_amount || 0) - lines > 0.01) reasons.push(`${sale.sale_number} tiene un descuento general: factúrala individualmente`);
  return reasons;
}

const SALE_ITEMS = { model: SaleItem, as: 'items', attributes: ['id', 'discount_amount'] };

function technicianWarning(docs) {
  const names = [...new Set(docs.map((d) => d.technician_name || null))];
  if (names.length <= 1) return null;
  return `Los documentos seleccionados son de técnicos distintos (${names.map((n) => n || 'sin técnico').join(', ')}). Las comisiones no cambian: se liquidan por cada OT/remisión.`;
}

async function loadOrders(where) {
  return WorkOrder.findAll({
    where,
    include: [
      { model: WorkOrderItem, as: 'items', attributes: ['id', 'approval_status'] },
      { model: Vehicle, as: 'vehicle', attributes: ['id', 'plate'], required: false },
      { model: User, as: 'technician', attributes: ['id', 'first_name', 'last_name'], required: false },
      { model: Customer, as: 'customer', attributes: ['id', 'first_name', 'last_name', 'business_name'], required: false },
    ],
    order: [['completed_at', 'ASC'], ['order_number', 'ASC']],
  });
}

// ── Pendientes de un cliente ─────────────────────────────────────────────
async function listPendingForCustomer({ tenantId, customerId, branchId = null }) {
  if (!customerId) throw httpError(400, 'Falta el cliente');
  const [tenant, customer] = await Promise.all([
    Tenant.findByPk(tenantId, { attributes: ['id', 'features'] }),
    Customer.findOne({ where: { id: customerId, tenant_id: tenantId } }),
  ]);
  if (!customer) throw httpError(404, 'Cliente no encontrado');

  const branchOf = await orderBranchResolver(tenantId, branchId);
  const orders = await loadOrders({
    tenant_id: tenantId, ...billedToWhere(customerId), sale_id: null, status: { [Op.in]: OT_BILLABLE_STATUSES },
  });
  const workOrders = [];
  for (const o of orders) {
    const reasons = orderBlockers(o);
    workOrders.push({
      id: o.id,
      order_number: o.order_number,
      status: o.status,
      vehicle_plate: o.vehicle?.plate || null,
      // Se le factura como conductor: el vehículo es de otra persona.
      owner_name: o.driver_customer_id ? customerName(o.customer) || null : null,
      technician_id: o.technician_id,
      technician_name: personName(o.technician),
      total_amount: round2(o.total_amount),
      paid_amount: round2(o.paid_amount),
      completed_at: o.completed_at,
      branch_id: await branchOf(o),
      eligible: reasons.length === 0,
      reasons,
    });
  }

  // Con las remisiones ocultas no se listan (ni en este aviso).
  const sales = isRemisionHidingEnabled(tenant) ? [] : await Sale.findAll({
    where: {
      tenant_id: tenantId,
      customer_id: customerId,
      document_type: 'remision',
      status: { [Op.in]: invoicing.INVOICEABLE_STATUSES },
      invoiced_in_sale_id: null,
      sale_date: { [Op.gte]: currentMonthStart() },
    },
    include: [SALE_ITEMS],
    order: [['sale_date', 'ASC'], ['sale_number', 'ASC']],
  });
  const remisiones = [];
  for (const s of sales) {
    if (!invoicing.isCurrentMonth(s.sale_date)) continue;
    const reasons = [...await invoicing.remisionBlockers(s), ...groupingBlockers(s)];
    remisiones.push({
      id: s.id,
      sale_number: s.sale_number,
      sale_date: s.sale_date,
      vehicle_plate: s.vehicle_plate,
      technician_id: s.technician_id,
      technician_name: s.technician_name,
      total_amount: round2(s.total_amount),
      paid_amount: round2(s.paid_amount),
      branch_id: s.branch_id,
      eligible: reasons.length === 0,
      reasons,
    });
  }

  const openOrders = await loadOrders({
    tenant_id: tenantId, ...billedToWhere(customerId), sale_id: null, status: { [Op.in]: OT_OPEN_STATUSES },
  });
  const openWorkOrders = openOrders.map((o) => ({
    id: o.id,
    order_number: o.order_number,
    status: o.status,
    vehicle_plate: o.vehicle?.plate || null,
    technician_name: personName(o.technician),
    total_amount: round2(o.total_amount),
  }));

  return {
    enabled: groupingAvailable(tenant),
    disabled_reason: groupingDisabledReason(tenant),
    open_work_orders: openWorkOrders,
    customer: { id: customer.id, name: customerName(customer), tax_id: customer.tax_id },
    work_orders: workOrders,
    remisiones,
    count: workOrders.length + remisiones.length,
  };
}

// ── Clientes con pendientes (pantalla "Pendientes por facturar") ─────────
async function listCustomersWithPending({ tenantId }) {
  const [orderRows, saleRows] = await Promise.all([
    // Sin GROUP BY: el cliente a facturar es el conductor si lo hay (se agrupa abajo).
    WorkOrder.findAll({
      where: {
        tenant_id: tenantId, sale_id: null, status: { [Op.in]: OT_BILLABLE_STATUSES },
        [Op.or]: [{ customer_id: { [Op.ne]: null } }, { driver_customer_id: { [Op.ne]: null } }],
      },
      attributes: ['customer_id', 'driver_customer_id', 'total_amount'],
      raw: true,
    }),
    Sale.findAll({
      where: {
        tenant_id: tenantId,
        document_type: 'remision',
        status: { [Op.in]: invoicing.INVOICEABLE_STATUSES },
        invoiced_in_sale_id: null,
        customer_id: { [Op.ne]: null },
        sale_date: { [Op.gte]: currentMonthStart() },
      },
      attributes: ['customer_id', [fn('COUNT', col('id')), 'count'], [fn('SUM', col('total_amount')), 'total']],
      group: ['customer_id'],
      raw: true,
    }),
  ]);
  const byCustomer = new Map();
  const entry = (id) => {
    if (!byCustomer.has(id)) byCustomer.set(id, { customer_id: id, work_orders: 0, remisiones: 0, total_amount: 0 });
    return byCustomer.get(id);
  };
  for (const r of orderRows) {
    const e = entry(billingCustomerId(r));
    e.work_orders += 1;
    e.total_amount = round2(e.total_amount + parseFloat(r.total_amount || 0));
  }
  for (const r of saleRows) {
    const e = entry(r.customer_id);
    e.remisiones = Number(r.count);
    e.total_amount = round2(e.total_amount + parseFloat(r.total || 0));
  }
  const customers = await Customer.findAll({
    where: { tenant_id: tenantId, id: { [Op.in]: [...byCustomer.keys()] } },
    attributes: ['id', 'business_name', 'first_name', 'last_name', 'tax_id'],
  });
  const names = new Map(customers.map((c) => [c.id, c]));
  return [...byCustomer.values()]
    .filter((e) => names.has(e.customer_id))
    .map((e) => ({ ...e, customer_name: customerName(names.get(e.customer_id)), tax_id: names.get(e.customer_id).tax_id }))
    .sort((a, b) => (b.work_orders + b.remisiones) - (a.work_orders + a.remisiones) || b.total_amount - a.total_amount);
}

// ── Facturar varias OT y/o remisiones en una sola factura ────────────────
async function billPending({ tenantId, user, branchId = null, workOrderIds = [], saleIds = [], notes, creditDays }) {
  const orderIds = [...new Set(workOrderIds || [])];
  const remisionIds = [...new Set(saleIds || [])];
  if (orderIds.length + remisionIds.length < 2) {
    throw httpError(400, 'Selecciona al menos dos documentos (OT o remisiones) para facturar juntos');
  }
  const tenant = await invoicing.loadTenantWithFeature(tenantId);
  if (isRemisionHidingEnabled(tenant)) {
    throw httpError(400, 'Con las remisiones ocultas no se pueden agrupar documentos en una factura: factúralos uno por uno');
  }

  const orders = orderIds.length ? await loadOrders({ tenant_id: tenantId, id: { [Op.in]: orderIds } }) : [];
  if (orders.length !== orderIds.length) throw httpError(404, 'Alguna de las OT no existe');
  const remisiones = remisionIds.length
    ? await Sale.findAll({ where: { id: { [Op.in]: remisionIds }, tenant_id: tenantId }, include: [SALE_ITEMS] })
    : [];
  if (remisiones.length !== remisionIds.length) throw httpError(404, 'Alguna de las remisiones no existe');

  // Validación previa (todo o nada antes de cerrar la primera OT).
  const reasons = [];
  const customerIds = new Set([...orders.map((o) => billingCustomerId(o)), ...remisiones.map((r) => r.customer_id || null)]);
  if (customerIds.has(null)) reasons.push('Todos los documentos deben tener un cliente registrado');
  else if (customerIds.size > 1) reasons.push('Todos los documentos deben ser del mismo cliente');
  for (const o of orders) reasons.push(...orderBlockers(o));
  for (const r of remisiones) reasons.push(...await invoicing.remisionBlockers(r), ...groupingBlockers(r));

  const branchOf = await orderBranchResolver(tenantId, branchId);
  const branches = new Set(remisiones.map((r) => r.branch_id || null));
  for (const o of orders) branches.add(await branchOf(o));
  if (branches.size > 1) reasons.push('Todos los documentos deben ser de la misma sede');
  if (reasons.length) throw httpError(400, reasons.join('. '));

  const customerId = [...customerIds][0];
  await invoicing.loadDianReadyCustomer(customerId, tenantId);
  await invoicing.requireActiveResolution(tenantId, [...branches][0]);

  const warnings = [];
  const techWarning = technicianWarning([
    ...orders.map((o) => ({ technician_name: personName(o.technician) })),
    ...remisiones.map((r) => ({ technician_name: r.technician_name })),
  ]);
  if (techWarning) warnings.push(techWarning);

  // 1. Cerrar cada OT con remisión (cada una en su transacción, igual que
  //    el cierre normal). Si una falla, las ya creadas quedan como remisiones
  //    pendientes y se pueden agrupar después desde "Pendientes por facturar".
  const { generateSaleCore } = require('../../controllers/workshop/workOrders.controller');
  const created = [];
  for (const o of orders) {
    const result = await generateSaleCore({
      params: { id: o.id },
      user,
      branch_id: branchId,
      body: { document_type: 'remision', ...(creditDays != null ? { credit_days: creditDays } : {}) },
    });
    if (result.status !== 201) {
      const createdText = created.length
        ? ` Ya se cerraron con remisión: ${created.map((c) => `${c.order_number} → ${c.sale_number}`).join(', ')}; quedan pendientes por facturar.`
        : '';
      throw httpError(result.status >= 500 ? 500 : 409, `No se pudo cerrar la OT ${o.order_number}: ${result.body?.message || 'error'}.${createdText}`, {
        created_remisiones: created,
        failed_work_order_id: o.id,
      });
    }
    created.push({ work_order_id: o.id, order_number: o.order_number, sale_id: result.body.data.sale_id, sale_number: result.body.data.sale_number });
  }

  // 2. Agrupar todo en una factura.
  try {
    const result = await invoicing.consolidateRemisiones({
      saleIds: [...remisionIds, ...created.map((c) => c.sale_id)],
      tenantId,
      userId: user.id,
      notes,
    });
    return { ...result, created_remisiones: created, warnings };
  } catch (err) {
    if (!created.length) throw err;
    logger.warn(`[pendingBilling] OT cerradas pero no agrupadas: ${created.map((c) => c.sale_number).join(', ')} -- ${err.message}`);
    throw httpError(err.status || 500, `${err.message}. Las OT ya quedaron cerradas con remisión (${created.map((c) => c.sale_number).join(', ')}); agrúpalas desde "Pendientes por facturar".`, {
      created_remisiones: created,
    });
  }
}

module.exports = { listPendingForCustomer, listCustomersWithPending, billPending, technicianWarning, groupingBlockers, orderBlockers, currentMonthStart };
