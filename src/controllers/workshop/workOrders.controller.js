// backend/src/controllers/workshop/workOrders.controller.js
const logger = require('../../config/logger');
const { sequelize } = require('../../config/database');
const {
  WorkOrder, WorkOrderItem, WorkOrderQuoteRequest, Vehicle, Customer, User,
  Warehouse, Product, InventoryMovement, Sale, SaleItem,
  DiagramTemplate, WorkOrderDiagnosisMark, CommissionCategory, Combo, ComboItem,
  WorkshopBay, Branch,
} = require('../../models');
const { Op } = require('sequelize');
const audit = require('../../utils/audit');
const { billingCustomerId, billingCustomer } = require('../../services/workshop/workOrderBilling');
const { plateConditions } = require('../../utils/searchText');
const { createMovement } = require('../inventory/movements.controller');
const { nextMovementNumber } = require('../../services/inventory/movementNumber.service');
const Tenant = require('../../models/auth/Tenant');
const { getCurrentSchema, runWithTenantSchema } = require('../../config/tenantContext');
const { resolveBranchFilter, getBranchWarehouseIds } = require('../../utils/branchFilter');
const { applyWorkOrderRemisionFilter } = require('../../utils/remisionVisibility');
const { buildStockWarnings } = require('../../services/inventory/stockInProcess.service');
const { resolveCategoryForProduct, resolveCategoryForDiagramSystem } = require('../../services/workshop/commissionCategory.service');
const { resolveUnitCost } = require('../../utils/costResolver');
const { pickComboFields, presentComboLines, expandComboApprovals } = require('../../utils/comboLines');
const dianService = require('../../services/dian/dianService');
const maintenanceService = require('../../services/workshop/maintenance.service');
const { resolveSelectedBankAccountId } = require('../../services/accounting/bankAccountSelection');
const { resolvePaymentSession } = require('../../services/finance/cashSession.service');
const woPayments = require('../../services/workshop/workOrderPayments.service');
const { normalizePlate, cleanPlate, findVehicleByPlate } = require('../../services/workshop/vehiclePlate.service');
const { isBlockedByAccountOwnership } = require('../../middleware/checkAccountOwnership');
const { deliverWhatsApp, waResponse, FALLBACK } = require('../../services/whatsappDelivery');
const { buildWaLink } = require('../../services/whatsappService');
const { getCustomerWhatsappNumber } = require('../../utils/customerWhatsappPhone');
const { tenantTimeZone, wallTimeToInstant, localDateStr } = require('../../utils/tenantTime');
const { getEventTemplate, eventTemplate, greetingName } = require('../../services/waEventTemplates');

// Tipos de ítem que cuentan como mano de obra para comisión (ver
// commissionSettlements.controller.js#SERVICE_TYPES) -- solo estos resuelven
// commission_category_id al crearse (sección 5, punto 3 del plan).
const COMMISSION_ITEM_TYPES = ['servicio', 'mano_obra'];

// Registros de mantenimiento del vehículo (cambio de aceite, etc.) al
// entregar una OT -- se llama desde LOS DOS caminos que dejan una OT en
// 'entregado' (changeStatus y generateSale), siempre después del commit: un
// fallo acá no debe impedir la entrega, solo se loguea. Es idempotente, así
// que si ambos caminos corren sobre la misma OT no duplica nada. Ver
// plan-portal-mantenimiento-vehiculo.md sección 2.2.
async function generateMaintenanceRecordsSafe(orderId, tenant_id) {
  try {
    await maintenanceService.generateRecordsForDeliveredOrder(orderId, tenant_id);
  } catch (err) {
    logger.warn(`[maintenance] Error generando registros de mantenimiento de la OT ${orderId}: ${err.message}`);
  }
}

// Los endpoints PÚBLICOS (sin autenticación: getPublicOrder, respondQuoteRequest)
// no tienen tenantMiddleware -- nadie les setea el schema del tenant antes de
// llegar acá, porque no hay JWT del que sacarlo. share_token sí es un UUID
// único a nivel global, así que se puede resolver a qué schema pertenece
// probando primero "public" (tenants legado) y, si no aparece ahí, cada
// schema de un tenant ya cortado -- son pocos, y esto solo corre cuando un
// cliente abre el link de WhatsApp, no en cada request normal del taller.
async function resolveWorkOrderSchemaByToken(token) {
  const [publicRows] = await sequelize.query(
    'SELECT id FROM "public"."work_orders" WHERE share_token = :token AND tenant_id IN (SELECT id FROM "public"."tenants" WHERE schema_name IS NULL) LIMIT 1',
    { replacements: { token } }
  );
  if (publicRows[0]) return { orderId: publicRows[0].id, schemaName: null };

  const [tenants] = await sequelize.query(
    'SELECT schema_name FROM "public"."tenants" WHERE schema_name IS NOT NULL'
  );
  for (const { schema_name } of tenants) {
    const [rows] = await sequelize.query(
      `SELECT id FROM "${schema_name}"."work_orders" WHERE share_token = :token LIMIT 1`,
      { replacements: { token } }
    );
    if (rows[0]) return { orderId: rows[0].id, schemaName: schema_name };
  }
  return null;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

// Atributos seguros de WorkOrder — share_token ya existe tras la migración
const WO_SAFE_ATTRS = [
  'id','tenant_id','order_number','vehicle_id','customer_id','technician_id',
  'warehouse_id','status','mileage_in','mileage_out','problem_description',
  'diagnosis','work_performed','photos_in','photos_out','received_at',
  'promised_at','completed_at','delivered_at','subtotal','tax_amount',
  'discount_type','discount_value','discount_amount','total_amount','paid_amount','payment_status','sale_id','notes','internal_notes',
  'created_by','created_at','updated_at','share_token','bay_id','status_changed_at',
  'driver_customer_id',
];

// Include para cargar el técnico responsable de cada ítem
const ITEM_TECHNICIAN_INCLUDE = {
  model: User, as: 'item_technician', attributes: ['id', 'first_name', 'last_name'], required: false,
};

// Include para el chip "Categoría · %" en la OT (ver WorkOrderDetailPage.jsx)
const ITEM_COMMISSION_CATEGORY_INCLUDE = {
  model: CommissionCategory, as: 'commission_category', attributes: ['id', 'name', 'default_percentage'], required: false,
};

// Sede de la OT: work_orders no tiene branch_id propio, sale de la bodega
// (warehouse_id → warehouses.branch_id). Se incluye para mostrarla en el
// listado, el detalle y el historial del vehículo.
const WAREHOUSE_BRANCH_INCLUDE = {
  model: Warehouse, as: 'warehouse', attributes: ['id', 'name', 'branch_id'], required: false,
  include: [{ model: Branch, as: 'branch', attributes: ['id', 'name'], required: false }],
};

async function generateOrderNumber(tenant_id, transaction) {
  const year   = new Date().getFullYear();
  const prefix = `OT-${year}-`;
  const last   = await WorkOrder.findOne({
    where: { tenant_id, order_number: { [Op.like]: `${prefix}%` } },
    order: [['order_number', 'DESC']],
    lock: transaction ? transaction.LOCK.UPDATE : undefined,
    transaction,
  });
  const lastSeq = last ? parseInt(last.order_number.replace(prefix, ''), 10) : 0;
  const seq = (isNaN(lastSeq) ? 0 : lastSeq) + 1;
  return `${prefix}${String(seq).padStart(4, '0')}`;
}

// Solo los ítems 'aprobado' (default para los que no usan cotización) cuentan
// en los totales de la OT — un ítem 'pendiente' todavía no tiene luz verde
// del cliente y uno 'rechazado' no se va a cobrar, así que ninguno de los
// dos debe inflar lo que se factura.
function calcTotals(items) {
  const billable    = items.filter(i => (i.approval_status || 'aprobado') === 'aprobado');
  const subtotal   = billable.reduce((s, i) => s + parseFloat(i.subtotal   || 0), 0);
  const tax_amount = billable.reduce((s, i) => s + parseFloat(i.tax_amount || 0), 0);
  return { subtotal, tax_amount, total_amount: subtotal + tax_amount };
}

// Descuento global de la OT — 'fixed' es un monto fijo (tope: no supera el
// total antes de descuento), 'percentage' es un % de ese mismo total. Se
// recalcula contra el subtotal/impuestos vigentes en cada recálculo de
// totales (no se guarda "congelado"), así que si se eligió porcentaje se
// mantiene proporcional aunque después se agreguen/quiten ítems.
// discount_amount queda persistido igual (para lecturas que no recalculan,
// ej. listados/PDF), pero siempre se deriva de discount_type/discount_value.
function resolveDiscountAmount(order, preDiscountTotal) {
  const value = parseFloat(order.discount_value) || 0;
  if (value <= 0) return 0;
  if (order.discount_type === 'percentage') {
    return Math.round(preDiscountTotal * Math.min(value, 100) / 100);
  }
  return Math.min(value, preDiscountTotal);
}

/**
 * Descuenta inventario por un ítem tipo 'repuesto' con track_inventory y
 * registra el InventoryMovement correspondiente. Extraído de addItem() para
 * poder reutilizarlo también cuando el cliente aprueba una cotización y el
 * taller aplica esos ítems (ver applyApprovedItems) — en ese caso el
 * descuento sucede recién en ese momento, no cuando se agregó el ítem.
 * Lanza error si la OT no tiene bodega asignada; el llamador decide cómo
 * responder (rollback + mensaje al usuario).
 */
async function applyItemStockMovement(item, order, product, tenant_id, user_id, transaction) {
  if (!order.warehouse_id) {
    throw new Error('La OT debe tener una bodega asignada para descontar repuestos');
  }

  // Releer con lock: los llamadores leen el producto sin bloquearlo, y dos
  // descuentos simultáneos del mismo repuesto calculaban el stock nuevo
  // sobre el mismo valor (uno de los dos se perdía). La validación de stock
  // suficiente sigue siendo de cada llamador, como antes.
  if (transaction) await product.reload({ lock: transaction.LOCK.UPDATE, transaction });

  const qty = parseFloat(item.quantity);
  const previous_stock = parseFloat(product.current_stock) || 0;
  const new_stock      = previous_stock - qty;
  const unit_cost_val  = resolveUnitCost(item, product);

  // Mismo generador que createMovement (secuencia, sin lock ni duplicados).
  const movement_number = await nextMovementNumber({ transaction });

  // Este movimiento no pasa por createMovement (movements.controller.js) --
  // sincronizar available_stock acá también, igual que se hizo ahí (H3),
  // para que el descuento al agregar un repuesto a la OT no deje el campo
  // desincronizado.
  await product.update({
    current_stock: new_stock,
    available_stock: new_stock - parseFloat(product.reserved_stock || 0)
  }, { transaction });

  const movement = await InventoryMovement.create({
    tenant_id,
    movement_number,
    movement_type:   'sale',
    direction:       'out',
    movement_reason: 'taller_repuesto',
    reference_type:  'work_order',
    reference_id:    order.id,
    product_id:      product.id,
    warehouse_id:    order.warehouse_id,
    quantity:        qty,
    unit_cost:       unit_cost_val,
    total_cost:      qty * unit_cost_val,
    previous_stock,
    new_stock,
    user_id,
    movement_date:   new Date(),
    notes:           `Repuesto OT ${order.order_number}: ${product.name}`,
  }, { transaction });

  await item.update({ inventory_movement_id: movement.id }, { transaction });
  return movement;
}

// Condiciones OR de búsqueda libre de OT por cliente y vehículo. `customer`
// es la ruta del include del cliente para sequelize.col ('customer' o
// 'work_order->customer'); `plate`, la columna de placa en formato '$...$'.
const workOrderSearchConditions = (term, { plate, customer, extra = [] }) => {
  const like = { [Op.iLike]: `%${term}%` };
  const path = customer.replace(/->/g, '.');
  return [
    ...extra,
    ...plateConditions(plate, term),
    { [`$${path}.business_name$`]: like },
    { [`$${path}.tax_id$`]: like },
    { [`$${path}.phone$`]: like },
    sequelize.where(
      sequelize.fn('concat_ws', ' ', sequelize.col(`${customer}.first_name`), sequelize.col(`${customer}.last_name`)),
      like,
    ),
  ];
};

// ── LIST ─────────────────────────────────────────────────────────────────────

const list = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const { status, technician_id, customer_id, search, page = 1, limit = 20 } = req.query;
    const offset = (page - 1) * limit;

    const where = { tenant_id };
    // work_orders no tiene branch_id propio -- la sede se deriva de la bodega
    // (warehouse_id → warehouses.branch_id), igual que al asignarla en create().
    const branch_id = resolveBranchFilter(req);
    if (branch_id) {
      where.warehouse_id = { [Op.in]: await getBranchWarehouseIds(tenant_id, branch_id) };
    }
    if (status) {
      // Soportar múltiples estados separados por coma: "recibido,en_proceso,listo"
      const statusList = status.split(',').map(s => s.trim()).filter(Boolean);
      where.status = statusList.length === 1 ? statusList[0] : { [Op.in]: statusList };
    }
    if (technician_id) where.technician_id = technician_id;
    if (customer_id)   where.customer_id   = customer_id;
    const term = String(search || '').trim();
    if (term) {
      // Número de OT, placa (también escrita con espacio o guion), cliente
      // por nombre completo o razón social, documento y teléfono.
      where[Op.or] = workOrderSearchConditions(term, {
        plate: '$vehicle.plate$', customer: 'customer',
        extra: [
          { order_number:        { [Op.iLike]: `%${term}%` } },
          { problem_description: { [Op.iLike]: `%${term}%` } },
        ],
      });
    }

    const { count, rows } = await WorkOrder.findAndCountAll({
      where,
      attributes: WO_SAFE_ATTRS,
      include: [
        { model: Vehicle,  as: 'vehicle',    attributes: ['id', 'plate', 'brand', 'model', 'year', 'color', 'vehicle_type', 'meter_unit'] },
        { model: Customer, as: 'customer',   attributes: ['id', 'first_name', 'last_name', 'business_name', 'phone'] },
        { model: Customer, as: 'driver',     attributes: ['id', 'first_name', 'last_name', 'business_name', 'phone'], required: false },
        { model: User,     as: 'technician', attributes: ['id', 'first_name', 'last_name'] },
        WAREHOUSE_BRANCH_INCLUDE,
      ],
      order:    [['received_at', 'DESC']],
      limit:    parseInt(limit),
      offset:   parseInt(offset),
      subQuery: false,
    });

    // Total pendiente de aprobación por OT, para informar en el listado (ver
    // WorkOrderDetailPage.jsx/WorkOrderPublicPage.jsx, mismo criterio: no
    // está incluido en total_amount porque calcTotals solo suma ítems
    // 'aprobado'). Se trae aparte con una query liviana agrupada, en vez de
    // un include hasMany en la query de arriba -- eso multiplicaría filas
    // por cada ítem y rompería el LIMIT/OFFSET (subQuery: false ya hace el
    // paginado a nivel de fila plana, no de OT distinta).
    const orderIds = rows.map(o => o.id);
    let pendingByOrder = {};
    if (orderIds.length > 0) {
      const pendingRows = await WorkOrderItem.findAll({
        attributes: ['work_order_id', [sequelize.fn('SUM', sequelize.col('total')), 'pending_total']],
        where: { tenant_id, work_order_id: { [Op.in]: orderIds }, approval_status: 'pendiente' },
        group: ['work_order_id'],
        raw: true,
      });
      pendingByOrder = Object.fromEntries(pendingRows.map(r => [r.work_order_id, parseFloat(r.pending_total || 0)]));
    }

    const data = rows.map(order => ({
      ...order.toJSON(),
      pending_items_total: pendingByOrder[order.id] || 0,
    }));

    res.json({ success: true, data, total: count, page: parseInt(page), pages: Math.ceil(count / limit) });
  } catch (error) {
    logger.error('Error listando OTs:', error);
    res.status(500).json({ success: false, message: 'Error al obtener órdenes de trabajo' });
  }
};

// ── GET BY ID ─────────────────────────────────────────────────────────────────

const getById = async (req, res) => {
  try {
    const order = await WorkOrder.findOne({
      where: { id: req.params.id, tenant_id: req.user.tenant_id },
      include: [
        { model: Vehicle,  as: 'vehicle' },
        { model: Customer, as: 'customer' },
        { model: Customer, as: 'driver', required: false },
        { model: User,     as: 'technician', attributes: ['id', 'first_name', 'last_name', 'phone'] },
        { model: User,     as: 'creator_wo', attributes: ['id', 'first_name', 'last_name'] },
        WAREHOUSE_BRANCH_INCLUDE,
        { model: WorkshopBay, as: 'bay',     attributes: ['id', 'name', 'kind'] },
        { model: Sale,     as: 'sale',       attributes: ['id', 'sale_number', 'status', 'total_amount'] },
        {
          model: WorkOrderItem, as: 'items',
          include: [
            { model: Product, as: 'product', attributes: ['id', 'name', 'sku', 'current_stock', 'product_type'] },
            ITEM_TECHNICIAN_INCLUDE,
            ITEM_COMMISSION_CATEGORY_INCLUDE,
          ],
        },
        {
          model: WorkOrderQuoteRequest, as: 'quote_requests',
          separate: true,
          order: [['sent_at', 'DESC']],
          include: [{
            model: WorkOrderItem, as: 'items',
            attributes: ['id', 'item_type', 'product_name', 'quantity', 'total', 'approval_status', 'inventory_movement_id'],
          }],
        },
      ],
    });
    if (!order) return res.status(404).json({ success: false, message: 'Orden no encontrada' });

    // Sequelize puede no incluir columnas JSONB añadidas post-creación — forzar con raw query.
    // OJO: antes esto era `FROM work_orders` sin calificar schema -- siempre
    // resolvía contra "public", así que para tenants ya cortados esta fila
    // nunca existía ahí y checklist_in quedaba silenciosamente en {} (sin
    // error visible, la página cargaba igual con el resto de datos del ORM).
    const schema = getCurrentSchema() || 'public';
    const rows = await sequelize.query(
      `SELECT checklist_in FROM "${schema}"."work_orders" WHERE id = :id`,
      { replacements: { id: req.params.id }, type: sequelize.QueryTypes.SELECT }
    );

    const data = order.toJSON();
    data.checklist_in = rows[0]?.checklist_in || {};

    res.json({ success: true, data });
  } catch (error) {
    logger.error('Error obteniendo OT:', error);
    res.status(500).json({ success: false, message: 'Error al obtener la orden' });
  }
};

// ── CREATE ────────────────────────────────────────────────────────────────────
//
// El núcleo de creación de la OT vive en createWorkOrderCore (dentro de la
// transacción) + finishWorkOrderCreation (después del commit), compartido por
// create() y quickCreate() (OT rápida): numeración, bodega por defecto de la
// sede, km → vehículo, vínculo del propietario, CRM y aviso de recepción
// tienen que comportarse igual venga la OT del formulario completo o del
// modal rápido -- si se duplicara, tarde o temprano una de las dos se queda
// atrás.

/**
 * Conductor de la OT (cliente a quien se factura si no es el propietario).
 * '' / null / el mismo propietario => null. Lanza 404 si no es un cliente del
 * tenant.
 */
async function resolveDriverId({ tenant_id, driverId, customerId, transaction }) {
  if (!driverId || (customerId && String(driverId) === String(customerId))) return null;
  const driver = await Customer.findOne({ where: { id: driverId, tenant_id }, attributes: ['id'], transaction });
  if (!driver) {
    const err = new Error('El conductor seleccionado no existe');
    err.status = 404;
    throw err;
  }
  return driver.id;
}

/**
 * Crea la OT dentro de `transaction` (no hace commit). Asume que vehicle_id y
 * customer_id ya fueron validados por el llamador.
 */
async function createWorkOrderCore({ tenant_id, user_id, branch_id, data, transaction }) {
  const {
    vehicle_id, customer_id, technician_id, warehouse_id,
    mileage_in, problem_description, promised_at, notes,
  } = data;

  const order_number = await generateOrderNumber(tenant_id, transaction);

  // Sanitizar campos UUID opcionales: convertir string vacío a null
  const sanitizedTechnicianId = technician_id || null;
  const sanitizedCustomerId = customer_id || null;

  // Si no viene bodega explícita, usar la bodega default de la sede activa
  // como respaldo (el frontend ya la precarga, pero esto protege contra
  // integraciones/clientes que no la envíen -- y la OT rápida nunca la envía).
  let sanitizedWarehouseId = warehouse_id || null;
  if (!sanitizedWarehouseId && branch_id) {
    const branchWarehouse = await Warehouse.findOne({
      where: { branch_id, tenant_id, is_active: true },
      order: [['is_default', 'DESC'], ['created_at', 'ASC']],
      transaction,
    });
    sanitizedWarehouseId = branchWarehouse?.id || null;
  }

  // Bahía opcional desde el formulario (pantalla de taller). Lanza 400/404/409.
  let bayId = null;
  if (data.bay_id) {
    const { assertBayAssignable } = require('../../services/workshop/workshopBoard.service');
    bayId = (await assertBayAssignable({ tenantId: tenant_id, bayId: data.bay_id, warehouseId: sanitizedWarehouseId, transaction })).id;
  }

  if (mileage_in) {
    await Vehicle.update({ current_mileage: mileage_in }, { where: { id: vehicle_id, tenant_id }, transaction });
  }

  // Si el vehículo no tiene propietario y la OT lleva cliente, vincularlo permanentemente
  if (sanitizedCustomerId) {
    await Vehicle.update(
      { customer_id: sanitizedCustomerId },
      { where: { id: vehicle_id, tenant_id, customer_id: null }, transaction }
    );
  }

  const driverCustomerId = await resolveDriverId({
    tenant_id, driverId: data.driver_customer_id, customerId: sanitizedCustomerId, transaction,
  });

  return WorkOrder.create({
    tenant_id, order_number, vehicle_id,
    customer_id: sanitizedCustomerId,
    driver_customer_id: driverCustomerId,
    technician_id: sanitizedTechnicianId,
    warehouse_id: sanitizedWarehouseId,
    bay_id: bayId,
    mileage_in, problem_description, promised_at, notes,
    created_by: user_id,
    received_at: new Date(),
  }, { transaction });
}

/**
 * Pasos posteriores al commit: vínculo CRM (asíncrono), recarga de la OT con
 * vehículo/cliente/técnico y aviso de recepción. Devuelve { full, reception_notice }.
 */
async function finishWorkOrderCreation({ order, tenant_id, user_id, opportunity_id = null }) {
  // ── CRM (C.3): si esta OT nace de una Opportunity del pipeline, se
  // vincula y la etapa avanza — mismo patrón/criterio que C.2 en
  // sales.controller.js#create: no bloquea la respuesta, resuelve la
  // etapa contra la configuración real del tenant (CrmPipelineStage,
  // Fase B.4) en vez de asumir una key fija, y solo se mueve si la
  // oportunidad sigue abierta.
  if (opportunity_id) {
    setImmediate(async () => {
      try {
        const { Opportunity } = require('../../models');
        const { loadStageMap } = require('../../utils/crmPipelineStages');
        const opportunity = await Opportunity.findOne({ where: { id: opportunity_id, tenant_id } });
        if (!opportunity) return;

        const stageMap = await loadStageMap(tenant_id);
        const currentStage = stageMap[opportunity.stage];
        const updateData = { work_order_id: order.id };

        if (currentStage && currentStage.stage_type === 'open') {
          const quotedStage = stageMap['cotizado'] && stageMap['cotizado'].stage_type === 'open'
            ? stageMap['cotizado']
            : Object.values(stageMap)
                .filter(s => s.stage_type === 'open' && s.sort_order > currentStage.sort_order)
                .sort((a, b) => a.sort_order - b.sort_order)[0];

          if (quotedStage) {
            updateData.stage = quotedStage.key;
            updateData.stage_changed_at = new Date();
          }
        }

        await opportunity.update(updateData);
      } catch (err) {
        logger.warn(`[crm] Error vinculando OT ${order.order_number} a oportunidad ${opportunity_id}: ${err.message}`);
      }
    });
  }

  const full = await WorkOrder.findByPk(order.id, {
    include: [
      { model: Vehicle,  as: 'vehicle' },
      { model: Customer, as: 'customer' },
      { model: Customer, as: 'driver', required: false },
      { model: User,     as: 'technician', attributes: ['id', 'first_name', 'last_name'] },
    ],
  });

  // Aviso de recepción al cliente (seguimiento + acta de ingreso si está
  // activa) -- ver consent.service.js#notifyVehicleReception. Nunca tumba
  // la creación: si algo falla, la OT ya quedó creada.
  let reception_notice = null;
  try {
    const consentSvc = require('../../services/legal/consent.service');
    const tenant = await Tenant.findByPk(tenant_id);
    const settings = consentSvc.getConsentSettings(tenant);
    if (settings.vehicle_intake.notify_on_reception) {
      reception_notice = await consentSvc.notifyVehicleReception({ tenant, order: full, userId: user_id });
    }
  } catch (noticeErr) {
    logger.warn(`[OT] Aviso de recepción ${order.order_number} falló: ${noticeErr.message}`);
  }

  return { full, reception_notice };
}

const create = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const tenant_id = req.user.tenant_id;
    const { vehicle_id, customer_id, opportunity_id = null } = req.body;

    if (!vehicle_id) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'El vehículo es requerido' });
    }
    if (!customer_id) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'El cliente es requerido' });
    }

    const order = await createWorkOrderCore({
      tenant_id, user_id: req.user.id, branch_id: req.branch_id, data: req.body, transaction,
    });

    await transaction.commit();

    const { full, reception_notice } = await finishWorkOrderCreation({
      order, tenant_id, user_id: req.user.id, opportunity_id,
    });

    res.status(201).json({ success: true, message: 'Orden de trabajo creada', data: full, reception_notice });
  } catch (error) {
    // Si el fallo fue después del commit (recarga/aviso), ya no hay nada que revertir.
    if (!transaction.finished) await transaction.rollback();
    if (error.status) return res.status(error.status).json({ success: false, message: error.message });
    logger.error('Error creando OT:', error);
    res.status(500).json({ success: false, message: 'Error al crear la orden' });
  }
};

// ── OT RÁPIDA ─────────────────────────────────────────────────────────────────
//
// Recepción con lo mínimo (placa, cliente, km y opcionalmente el motivo) para
// no frenar la entrada del carro: marca/modelo/RUNT/etc. se completan después
// desde la ficha del vehículo. Todo en UNA transacción -- si falla la OT no
// queda un vehículo o cliente huérfano creado a medias. Ver
// QuickWorkOrderModal.jsx en el frontend.

// Hora local de "entrega prometida" por defecto de la OT rápida: el modal no
// pide fecha (sería un campo más en el celular), así que se asume "hoy al
// cierre" en la zona del tenant (business_config.timezone, mismo criterio que
// cashflow.controller.js) y se ajusta luego en la OT si hace falta. Si ya
// pasaron las 18:00 locales, se promete para mañana a la misma hora -- una
// fecha ya vencida al crear la OT la pintaría atrasada desde el primer minuto.
const QUICK_PROMISE_TIME = '18:00';

function defaultQuickPromisedAt(tenant, now = new Date()) {
  const timeZone = tenantTimeZone(tenant);
  const promised = wallTimeToInstant(localDateStr(now, timeZone), QUICK_PROMISE_TIME, timeZone);
  return promised > now ? promised : new Date(promised.getTime() + 24 * 60 * 60 * 1000);
}

const quickCreate = async (req, res) => {
  const tenant_id = req.user.tenant_id;
  const { plate, customer_id, new_customer, mileage_in, problem_description } = req.body || {};

  // ── Validaciones (antes de abrir la transacción) ──
  const plateToSave = cleanPlate(plate);
  if (!normalizePlate(plate)) {
    return res.status(400).json({ success: false, message: 'La placa es requerida' });
  }
  if (plateToSave.length > 20) {
    return res.status(400).json({ success: false, message: 'La placa no puede tener más de 20 caracteres' });
  }
  if (!customer_id && !new_customer) {
    return res.status(400).json({ success: false, message: 'El cliente es requerido: selecciona uno existente o registra uno nuevo' });
  }
  let newCustomerData = null;
  if (!customer_id) {
    const first_name = String(new_customer.first_name || '').trim();
    const mobile = String(new_customer.mobile || new_customer.phone || '').trim();
    if (!first_name) {
      return res.status(400).json({ success: false, message: 'El nombre del cliente es requerido' });
    }
    if (!mobile.replace(/\D/g, '')) {
      return res.status(400).json({ success: false, message: 'El celular del cliente es requerido' });
    }
    newCustomerData = {
      first_name,
      last_name: String(new_customer.last_name || '').trim() || null,
      // Celular en `mobile` (indicativo por defecto 57 en el modelo): así el
      // aviso de recepción y los recordatorios por WhatsApp lo pueden usar de
      // una vez (ver utils/customerWhatsappPhone.js).
      mobile,
      tax_id: String(new_customer.tax_id || '').trim() || null,
      // Tipo de documento DIAN (PPT, pasaporte, NIT…). Antes no se recibía y
      // todo quedaba como cédula de ciudadanía (13), el default de la tabla.
      document_type: ['11', '12', '13', '21', '22', '31', '41', '42', '47', '48', '50', '91'].includes(String(new_customer.document_type || ''))
        ? String(new_customer.document_type) : '13',
      // Correo opcional (facturas, recordatorios).
      email: String(new_customer.email || '').trim().toLowerCase() || null,
    };
    if (newCustomerData.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newCustomerData.email)) {
      return res.status(400).json({ success: false, message: 'El correo del cliente no es válido' });
    }
  }
  if (mileage_in === undefined || mileage_in === null || String(mileage_in).trim() === '') {
    return res.status(400).json({ success: false, message: 'El kilometraje (u horómetro) de ingreso es requerido' });
  }
  const km = Number(mileage_in);
  if (!Number.isFinite(km) || km < 0) {
    return res.status(400).json({ success: false, message: 'La lectura del medidor debe ser un número válido (0 o mayor)' });
  }
  const mileage = Math.round(km);

  const transaction = await sequelize.transaction();
  try {
    // ── Cliente ──
    let customer = null;
    let customerCreated = false;
    if (customer_id) {
      customer = await Customer.findOne({ where: { id: customer_id, tenant_id }, transaction });
      if (!customer) {
        await transaction.rollback();
        return res.status(404).json({ success: false, message: 'Cliente no encontrado' });
      }
    } else {
      // Si la cédula/NIT ya existe se reutiliza ese cliente en vez de fallar
      // como POST /customers (índice único tenant+tax_id): en recepción lo
      // que importa es no frenar la OT; los datos del existente mandan.
      if (newCustomerData.tax_id) {
        customer = await Customer.findOne({ where: { tenant_id, tax_id: newCustomerData.tax_id }, transaction });
        // checkAccountOwnership solo ve customer_id del body: un cliente
        // reutilizado por documento tiene que pasar por la misma regla.
        if (customer && isBlockedByAccountOwnership(customer, req.user)) {
          await transaction.rollback();
          return res.status(403).json({
            success: false,
            code: 'ACCOUNT_ASSIGNED_TO_ANOTHER_USER',
            message: 'Ya existe un cliente con esa cédula/NIT y es una cuenta asignada a otro asesor',
          });
        }
      }
      if (!customer) {
        customer = await Customer.create({ tenant_id, ...newCustomerData }, { transaction });
        customerCreated = true;
      }
    }

    // ── Vehículo ──
    let vehicle = await findVehicleByPlate(tenant_id, plate, { transaction });
    let vehicleCreated = false;
    if (!vehicle) {
      // Solo la placa (+ propietario); el tipo es el primero que atiende la
      // empresa (un taller de motos no deja motos como 'automovil'). El resto
      // se completa desde la ficha del vehículo.
      const { tenantVehicleTypes, defaultMeterUnit } = require('../../constants/vehicleTypes');
      const tenantCfg = await Tenant.findByPk(tenant_id, { attributes: ['id', 'business_config'], transaction });
      const vehicleType = tenantVehicleTypes(tenantCfg?.business_config)[0];
      vehicle = await Vehicle.create({
        tenant_id,
        plate: plateToSave,
        customer_id: customer.id,
        vehicle_type: vehicleType,
        meter_unit: defaultMeterUnit(vehicleType),
      }, { transaction });
      vehicleCreated = true;
    }

    const tenant = await Tenant.findByPk(tenant_id, { transaction });
    const order = await createWorkOrderCore({
      tenant_id, user_id: req.user.id, branch_id: req.branch_id, transaction,
      data: {
        vehicle_id: vehicle.id,
        customer_id: customer.id,
        mileage_in: mileage,
        problem_description: String(problem_description || '').trim() || null,
        promised_at: defaultQuickPromisedAt(tenant),
      },
    });

    await transaction.commit();

    // Gamificación CRM (cliente nuevo) -- mismo evento que customers.controller#create.
    if (customerCreated) {
      try {
        const { applyGoalProgressEvent } = require('../../services/crmGamificationService');
        await applyGoalProgressEvent({ tenant_id, event_type: 'customer_created', user_id: customer.owner_user_id || req.user.id });
      } catch (err) {
        logger.warn(`[OT rápida] Evento de gamificación de cliente nuevo falló: ${err.message}`);
      }
    }

    const { full, reception_notice } = await finishWorkOrderCreation({ order, tenant_id, user_id: req.user.id });

    res.status(201).json({
      success: true,
      message: 'Orden de trabajo creada',
      data: full,
      reception_notice,
      vehicle_created: vehicleCreated,
      customer_created: customerCreated,
    });
  } catch (error) {
    if (!transaction.finished) await transaction.rollback();
    logger.error('Error creando OT rápida:', error);
    res.status(500).json({ success: false, message: 'Error al crear la orden' });
  }
};

// ── CONVERTIR COTIZACIÓN EN OT (CRM Fase 1) ─────────────────────────────────
//
// Puente formal entre CRM/Ventas y Taller: una Sale con document_type=
// 'cotizacion' se convierte en WorkOrder. Solo disponible si el tenant tiene
// el módulo 'workshop' (gate a nivel de ruta con requireModule) y la
// cotización trae datos de vehículo — sin eso no hay nada que convertir.
// Conversión única e irreversible: sale.converted_to_work_order_id actúa
// de guard (ver migración 2026072703-add-quote-to-work-order-conversion.js).
const convertQuoteToWorkOrder = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const tenant_id = req.user.tenant_id;
    const { saleId } = req.params;

    const sale = await Sale.findOne({
      where: { id: saleId, tenant_id },
      include: [{ model: SaleItem, as: 'items' }],
      transaction,
    });

    if (!sale) {
      await transaction.rollback();
      return res.status(404).json({ success: false, message: 'Cotización no encontrada' });
    }
    if (sale.document_type !== 'cotizacion') {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'Solo se pueden convertir documentos de tipo cotización' });
    }
    if (sale.converted_to_work_order_id) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'Esta cotización ya fue convertida a una Orden de Trabajo' });
    }
    const { contractLockReason } = require('../../services/projects/projectCuts.service');
    const contractLock = await contractLockReason(tenant_id, sale, transaction);
    if (contractLock) {
      await transaction.rollback();
      return res.status(409).json({ success: false, message: contractLock });
    }
    if (!sale.vehicle_plate) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'La cotización no tiene datos de vehículo; no se puede convertir a OT' });
    }

    // Buscar o crear el vehículo a partir de los datos (texto libre) que
    // trae la cotización — Sale no tiene vehicle_id, WorkOrder sí lo exige.
    const plate = sale.vehicle_plate.toUpperCase().trim();
    let vehicle = await Vehicle.findOne({ where: { tenant_id, plate }, transaction });
    if (!vehicle) {
      vehicle = await Vehicle.create({
        tenant_id,
        customer_id: sale.customer_id || null,
        plate,
        vehicle_type: sale.vehicle_type || 'automovil',
        meter_unit: require('../../constants/vehicleTypes').defaultMeterUnit(sale.vehicle_type),
        brand: sale.vehicle_brand || null,
        model: sale.vehicle_model || null,
        year: sale.vehicle_year || null,
        color: sale.vehicle_color || null,
      }, { transaction });
    } else if (sale.customer_id && !vehicle.customer_id) {
      // Mismo criterio que create(): si el vehículo no tenía propietario, se
      // vincula ahora en vez de dejarlo huérfano.
      await vehicle.update({ customer_id: sale.customer_id }, { transaction });
    }

    const order_number = await generateOrderNumber(tenant_id, transaction);

    const order = await WorkOrder.create({
      tenant_id,
      order_number,
      vehicle_id: vehicle.id,
      customer_id: sale.customer_id || null,
      warehouse_id: sale.warehouse_id || null,
      mileage_in: sale.mileage || null,
      quote_sale_id: sale.id,
      discount_amount: sale.discount_amount || 0,
      notes: sale.notes || null,
      created_by: req.user.id,
      received_at: new Date(),
    }, { transaction });

    // Copiar ítems de la cotización. Los de tipo 'product' descuentan
    // inventario ahora (antes, como cotización, no tenían nada reservado) —
    // mismo mecanismo que addItem() para no duplicar lógica de stock.
    for (const saleItem of sale.items || []) {
      const item_type = saleItem.item_type === 'product' ? 'repuesto'
        : saleItem.item_type === 'service' ? 'servicio'
        : 'free_line';

      const item = await WorkOrderItem.create({
        tenant_id,
        work_order_id: order.id,
        item_type,
        product_id: saleItem.product_id,
        product_name: saleItem.product_name,
        product_sku: saleItem.product_sku,
        quantity: saleItem.quantity,
        unit_price: saleItem.unit_price,
        tax_percentage: saleItem.tax_percentage,
        tax_amount: saleItem.tax_amount,
        subtotal: saleItem.subtotal,
        total: saleItem.total,
        notes: saleItem.notes,
        approval_status: 'aprobado',
        ...pickComboFields(saleItem),
      }, { transaction });

      if (item_type === 'repuesto' && saleItem.product_id) {
        const product = await Product.findOne({ where: { id: saleItem.product_id, tenant_id }, transaction });
        if (product?.track_inventory) {
          const qty = parseFloat(saleItem.quantity);
          if (!product.allow_negative_stock && parseFloat(product.current_stock) < qty) {
            const { getEquivalentsWithStock } = require('../../utils/equivalenceHelper');
            const alternatives = await getEquivalentsWithStock(product.id, tenant_id);
            await transaction.rollback();
            return res.status(400).json({
              success: false,
              message: `Stock insuficiente para convertir: "${product.name}". Disponible: ${product.current_stock}`,
              alternatives,
            });
          }
          await applyItemStockMovement(item, order, product, tenant_id, req.user.id, transaction);
        }
      }
    }

    const items = await WorkOrderItem.findAll({ where: { work_order_id: order.id }, transaction });
    const { subtotal, tax_amount } = calcTotals(items);
    const disc = resolveDiscountAmount(order, subtotal + tax_amount);
    await order.update({ subtotal, tax_amount, discount_amount: disc, total_amount: subtotal + tax_amount - disc }, { transaction });

    await sale.update({ converted_to_work_order_id: order.id }, { transaction });

    // Trazabilidad CRM: queda registrada como interacción automática en el
    // timeline del cliente, si tiene uno identificado. Y si la cotización
    // tenía una Opportunity vinculada, se marca ganada con el work_order_id.
    if (sale.customer_id) {
      const { CustomerInteraction, Opportunity } = require('../../models');
      await CustomerInteraction.create({
        tenant_id,
        customer_id: sale.customer_id,
        user_id: req.user.id,
        type: 'nota',
        outcome: 'positivo',
        summary: `Cotización ${sale.sale_number} convertida a Orden de Trabajo ${order_number}`,
        related_sale_id: sale.id,
        related_work_order_id: order.id,
      }, { transaction });

      const opportunity = await Opportunity.findOne({ where: { quote_sale_id: sale.id, tenant_id }, transaction });
      if (opportunity && opportunity.stage !== 'ganado') {
        await opportunity.update({ stage: 'ganado', stage_changed_at: new Date(), work_order_id: order.id }, { transaction });
      }
    }

    await transaction.commit();

    const full = await WorkOrder.findByPk(order.id, {
      include: [
        { model: Vehicle,  as: 'vehicle' },
        { model: Customer, as: 'customer' },
        { model: WorkOrderItem, as: 'items' },
      ],
    });

    res.status(201).json({ success: true, message: 'Cotización convertida a Orden de Trabajo', data: full });
  } catch (error) {
    await transaction.rollback();
    logger.error('Error convirtiendo cotización a OT:', error);
    res.status(500).json({ success: false, message: 'Error al convertir la cotización' });
  }
};

// ── UPDATE ────────────────────────────────────────────────────────────────────

const update = async (req, res) => {
  try {
    const order = await WorkOrder.findOne({ where: { id: req.params.id, tenant_id: req.user.tenant_id } });
    if (!order) return res.status(404).json({ success: false, message: 'Orden no encontrada' });
    if (['listo', 'entregado', 'cancelado'].includes(order.status))
      return res.status(400).json({ success: false, message: 'No se puede editar una OT bloqueada — un administrador debe reversar el estado primero' });

    const {
      customer_id, vehicle_id, technician_id, warehouse_id, promised_at,
      problem_description, diagnosis, work_performed,
      notes, mileage_in, mileage_out, discount_type, discount_value,
      quality_checklist,
    } = req.body;

    // El cliente es obligatorio (ver create) -- si se envía explícitamente
    // vacío al editar, no se permite dejar la OT sin cliente.
    if (customer_id !== undefined && !customer_id) {
      return res.status(400).json({ success: false, message: 'El cliente es requerido' });
    }

    // El descuento global mueve el total a pagar -- igual que los precios,
    // el técnico no debe poder tocarlo (ver hidePrices en el frontend).
    const settingDiscount = discount_type !== undefined || discount_value !== undefined;
    if (settingDiscount && req.user.role === 'technician') {
      return res.status(403).json({ success: false, message: 'No tienes permiso para aplicar descuentos' });
    }
    if (discount_type !== undefined && !['fixed', 'percentage'].includes(discount_type)) {
      return res.status(400).json({ success: false, message: "discount_type debe ser 'fixed' o 'percentage'" });
    }

    // Conductor: undefined = no se toca; '' / null = el conductor es el propietario.
    let driverPatch = {};
    if (req.body.driver_customer_id !== undefined) {
      try {
        driverPatch = {
          driver_customer_id: await resolveDriverId({
            tenant_id: req.user.tenant_id, driverId: req.body.driver_customer_id, customerId: customer_id || order.customer_id,
          }),
        };
      } catch (e) {
        return res.status(e.status || 400).json({ success: false, message: e.message });
      }
    } else if (customer_id && order.driver_customer_id && String(customer_id) === String(order.driver_customer_id)) {
      driverPatch = { driver_customer_id: null }; // el conductor pasó a ser el propietario
    }

    await order.update({
      ...driverPatch,
      customer_id, vehicle_id,
      technician_id, warehouse_id, promised_at,
      problem_description, diagnosis, work_performed,
      notes, mileage_in, mileage_out,
      discount_type:  discount_type  !== undefined ? discount_type : order.discount_type,
      discount_value: discount_value !== undefined ? (parseFloat(discount_value) || 0) : order.discount_value,
      // Merge en vez de reemplazo: permite marcar un solo check (ej. "Limpieza
      // final") sin borrar los demás que ya estaban marcados.
      quality_checklist: quality_checklist
        ? { ...(order.quality_checklist || {}), ...quality_checklist }
        : order.quality_checklist,
    });

    const items = await WorkOrderItem.findAll({ where: { work_order_id: order.id } });
    const { subtotal, tax_amount } = calcTotals(items);
    const disc = resolveDiscountAmount(order, subtotal + tax_amount);
    await order.update({ subtotal, tax_amount, discount_amount: disc, total_amount: subtotal + tax_amount - disc });

    res.json({ success: true, message: 'Orden actualizada', data: order });
  } catch (error) {
    logger.error('Error actualizando OT:', error);
    res.status(500).json({ success: false, message: 'Error al actualizar la orden' });
  }
};

// ── CONDUCTOR ─────────────────────────────────────────────────────────────────
// PATCH /work-orders/:id/driver { driver_customer_id | null }
// Se puede cambiar mientras la OT no tenga documento generado (también en
// "listo", justo antes de facturar): solo decide a nombre de quién sale.
const setDriver = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const order = await WorkOrder.findOne({ where: { id: req.params.id, tenant_id } });
    if (!order) return res.status(404).json({ success: false, message: 'Orden no encontrada' });
    if (order.sale_id) {
      return res.status(400).json({ success: false, message: 'La OT ya tiene documento generado: el conductor ya no se puede cambiar' });
    }
    if (order.status === 'cancelado') {
      return res.status(400).json({ success: false, message: 'La OT está cancelada' });
    }
    const driverId = await resolveDriverId({
      tenant_id, driverId: req.body?.driver_customer_id, customerId: order.customer_id,
    });
    const previous = order.driver_customer_id || null;
    await order.update({ driver_customer_id: driverId });
    if (previous !== driverId) {
      setImmediate(() => audit({
        tenant_id, user_id: req.user.id, action: 'WORK_ORDER_DRIVER_CHANGED', entity: 'work_order', entity_id: order.id,
        changes: { driver_customer_id: { from: previous, to: driverId } }, req,
      }));
    }
    const driver = driverId
      ? await Customer.findOne({ where: { id: driverId, tenant_id } })
      : null;
    res.json({ success: true, data: { driver_customer_id: driverId, driver } });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ success: false, message: error.message });
    logger.error('Error cambiando conductor de la OT:', error);
    res.status(500).json({ success: false, message: 'Error al cambiar el conductor' });
  }
};

// ── CHANGE STATUS ─────────────────────────────────────────────────────────────

const changeStatus = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const { status, mileage_out } = req.body;
    const validStatuses = ['recibido', 'en_proceso', 'en_espera', 'listo', 'entregado', 'cancelado'];
    if (!validStatuses.includes(status)) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'Estado inválido' });
    }

    const order = await WorkOrder.findOne({
      where: { id: req.params.id, tenant_id: req.user.tenant_id },
      transaction,
    });
    if (!order) {
      await transaction.rollback();
      return res.status(404).json({ success: false, message: 'Orden no encontrada' });
    }

    if (['entregado', 'cancelado'].includes(order.status)) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: `La OT ya está ${order.status} y no puede cambiar de estado` });
    }

    // 'listo' bloquea edición (ver addItem/removeItem/etc.) -- por consistencia,
    // desde ahí solo se puede avanzar a 'entregado'. Para volver atrás hace
    // falta que un administrador la reverse explícitamente (ver revertStatus).
    if (order.status === 'listo' && status !== 'entregado') {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'La OT está en "Listo" (bloqueada). Solo puede pasar a "Entregado", o un administrador debe reversarla primero.' });
    }

    const updates = { status };
    if (status === 'listo')     updates.completed_at = new Date();
    if (status === 'entregado') {
      updates.delivered_at  = new Date();
      // Registrar km de salida si se proporciona
      if (mileage_out) {
        updates.mileage_out = parseInt(mileage_out);
        // Actualizar también el km actual del vehículo
        await Vehicle.update(
          { current_mileage: parseInt(mileage_out) },
          { where: { id: order.vehicle_id, tenant_id: req.user.tenant_id }, transaction }
        );
      }
    }

    // ── Cancelación con abonos: el dinero queda como anticipo del cliente ──────
    // (antes los abonos se quedaban colgados en una OT cancelada, sin forma
    // de devolverlos ni aplicarlos). Se puede devolver desde Anticipos.
    let cancelAdvances = [];
    if (status === 'cancelado') {
      const pending = (order.payment_history || []).filter((p) => woPayments.transferableAmount(p) > 0);
      if (pending.length) {
        if (!order.customer_id) {
          await transaction.rollback();
          return res.status(400).json({ success: false, message: 'Esta OT tiene abonos y no tiene cliente: asigna el cliente antes de cancelarla para dejar los abonos como anticipo.' });
        }
        const history = (order.payment_history || []).map((p) => (p.payment_id ? p : { ...p, payment_id: require('crypto').randomUUID() }));
        const accountedIds = await woPayments.accountedPaymentIds(req.user.tenant_id, history.map((p) => p.payment_id), transaction);
        const portions = history
          .filter((p) => woPayments.transferableAmount(p) > 0)
          .map((p) => ({ payment: p, amount: woPayments.transferableAmount(p), accounted: accountedIds.has(p.payment_id) }));
        const branchId = req.branch_id
          || await dianService.resolveDocumentBranchId({ warehouse_id: order.warehouse_id }, req.user.tenant_id, transaction);
        cancelAdvances = await woPayments.moveToAdvances({
          order,
          portions,
          tenantId: req.user.tenant_id,
          userId: req.user.id,
          branchId,
          reason: `Abonos de la OT ${order.order_number} (cancelada)`,
          transaction,
        });
        updates.payment_history = history.map((p) => ({ ...p, moved_to_advance_amount: Number(p.amount || 0) }));
        updates.paid_amount = 0;
        updates.payment_status = 'pending';
      }
    }

    // ── Cancelación: devolver stock de todos los repuestos descontados ──────────
    if (status === 'cancelado') {
      const items = await WorkOrderItem.findAll({
        where: { work_order_id: order.id },
        transaction,
      });

      for (const item of items) {
        if (item.item_type !== 'repuesto' || !item.inventory_movement_id) continue;

        const product = await Product.findByPk(item.product_id, { transaction });
        if (!product || !product.track_inventory) continue;

        const qty       = parseFloat(item.quantity);
        const prevStock = parseFloat(product.current_stock) || 0;
        const newStock  = prevStock + qty;

        await product.update({
          current_stock: newStock,
          available_stock: newStock - parseFloat(product.reserved_stock || 0)
        }, { transaction });

        // Eliminar el movimiento de salida original para mantener el historial limpio
        await InventoryMovement.destroy({
          where: { id: item.inventory_movement_id },
          transaction,
        });

        // Limpiar la referencia en el ítem
        await item.update({ inventory_movement_id: null }, { transaction });

        logger.info(`OT cancelada: stock revertido ${product.name} +${qty} (${prevStock} → ${newStock})`);
      }
    }

    await order.update(updates, { transaction });
    await transaction.commit();

    if (cancelAdvances.length) {
      setImmediate(() => woPayments.generateMovedAdvanceEntries(cancelAdvances, req.user.tenant_id, req.user.id));
    }

    if (status === 'entregado') await generateMaintenanceRecordsSafe(order.id, req.user.tenant_id);

    // Retornar la OT completa con includes
    const full = await WorkOrder.findOne({
      where: { id: req.params.id, tenant_id: req.user.tenant_id },
      include: [
        { model: Vehicle,  as: 'vehicle' },
        { model: Customer, as: 'customer' },
        { model: Customer, as: 'driver', required: false },
        { model: User,     as: 'technician', attributes: ['id', 'first_name', 'last_name', 'phone'] },
        { model: User,     as: 'creator_wo', attributes: ['id', 'first_name', 'last_name'] },
        { model: Warehouse,as: 'warehouse',  attributes: ['id', 'name'] },
        { model: Sale,     as: 'sale',       attributes: ['id', 'sale_number', 'status', 'total_amount'] },
        {
          model: WorkOrderItem, as: 'items',
          include: [
            { model: Product, as: 'product', attributes: ['id', 'name', 'sku', 'current_stock', 'product_type'] },
            ITEM_TECHNICIAN_INCLUDE,
          ],
        },
      ],
    });

    const advancesNote = cancelAdvances.length
      ? `. Los abonos (${cancelAdvances.map((r) => r.advance.advance_number).join(', ')}) quedaron como anticipo del cliente`
      : '';
    res.json({ success: true, message: `Estado actualizado a: ${status}${advancesNote}`, data: full });
  } catch (error) {
    await transaction.rollback();
    logger.error('Error cambiando estado OT:', error);
    res.status(500).json({ success: false, message: 'Error al cambiar estado' });
  }
};

// ── REVERT STATUS (solo administrador) ──────────────────────────────────────
//
// Reversa una OT bloqueada ('listo' o 'entregado') para poder volver a
// editarla. Si tiene un documento generado (remisión/factura):
//   - remisión, o factura nunca enviada/rechazada por DIAN -> se anula
//     directamente (mismo mecanismo que sales.controller.js#cancel: reversa
//     inventario del lado de la venta + asiento contable).
//   - factura ya ACEPTADA por DIAN -> no se puede anular a secas (no es legal
//     borrar una factura electrónica aceptada); se genera una nota crédito
//     real vía el mismo núcleo que usa la devolución de ventas (voidSale.js).
//   - factura en 'sending' -> se bloquea el reverso hasta que termine el envío.
// Las cotizaciones (WorkOrderQuoteRequest) no requieren tratamiento especial:
// resendQuoteRequest ya no depende del estado de la OT.
const REVERTIBLE_TARGET_STATUSES = ['recibido', 'en_proceso', 'en_espera', 'listo'];

const revertStatus = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;

    if (!['admin', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({ success: false, message: 'Solo un administrador puede reversar el estado de una OT bloqueada' });
    }

    const { target_status, reason } = req.body;
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ success: false, message: 'Debes indicar el motivo de la reversión' });
    }
    if (!REVERTIBLE_TARGET_STATUSES.includes(target_status)) {
      return res.status(400).json({ success: false, message: `Estado destino inválido. Debe ser uno de: ${REVERTIBLE_TARGET_STATUSES.join(', ')}` });
    }

    const order = await WorkOrder.findOne({
      where: { id: req.params.id, tenant_id },
      include: [{ model: Sale, as: 'sale' }],
    });
    if (!order) return res.status(404).json({ success: false, message: 'Orden no encontrada' });

    if (!['listo', 'entregado'].includes(order.status)) {
      return res.status(400).json({ success: false, message: 'Esta OT no está bloqueada — no hay nada que reversar' });
    }

    // Fase 0 (corrección de doble descuento, H2): repuestos que la propia OT
    // ya descontó al agregarse (inventory_movement_id todavía apuntando a su
    // movimiento de salida de work_order). Con generateSale ya corregido para
    // no volver a descontarlos, la remisión/factura generada no tiene un
    // movimiento propio para estos ítems -- reversarla no debe reingresarlos:
    // el repuesto sigue consumido por la OT, coherente con que al reabrirla
    // ese repuesto ya salió del estante (Opción B, ver documento de análisis).
    const retainedItems = await WorkOrderItem.findAll({
      where: {
        work_order_id: order.id,
        tenant_id,
        item_type: 'repuesto',
        inventory_movement_id: { [Op.ne]: null },
      },
      attributes: ['product_id'],
    });
    const retainedProductIds = [...new Set(retainedItems.map(i => i.product_id).filter(Boolean))];

    let documentVoidInfo = null;
    const sale = order.sale;

    // Abonos de la OT que se trasladaron a la venta al facturarla: al anularla
    // vuelven a ser abonos de la OT (que queda otra vez sin venta). Se sacan
    // de la venta para que ni el flujo de caja los cuente dos veces ni la
    // nota crédito los trate como dinero a devolver.
    const woTransferred = (sale?.payment_history || []).filter((p) => p.source === 'work_order');
    const releaseWorkOrderPayments = async (transaction) => {
      if (!woTransferred.length) return;
      const released = woPayments.round2(woTransferred.reduce((s, p) => s + Number(p.amount || 0), 0));
      const paid = Math.max(woPayments.round2(Number(sale.paid_amount || 0) - released), 0);
      await sale.update({
        payment_history: sale.payment_history.filter((p) => p.source !== 'work_order'),
        paid_amount: paid,
        payment_status: paid <= 0 ? 'pending' : (paid >= Number(sale.total_amount) - 0.01 ? 'paid' : 'partial'),
      }, { transaction });
    };

    if (sale && !['cancelled', 'voided'].includes(sale.status)) {
      if (sale.dian_status === 'sending') {
        return res.status(409).json({
          success: false,
          message: 'La factura de esta OT está en proceso de envío a DIAN. Espera a que termine antes de reversar.',
        });
      }

      if (sale.document_type === 'factura' && sale.dian_status === 'accepted') {
        // Factura ya aceptada -- requiere nota crédito real, no un simple cambio de estado.
        const { voidSaleCore } = require('../sales/voidSale');
        const fullItems = await SaleItem.findAll({ where: { sale_id: sale.id, tenant_id } });
        if (fullItems.length === 0) {
          return res.status(400).json({ success: false, message: 'La factura no tiene ítems — no se puede generar la nota crédito' });
        }
        await releaseWorkOrderPayments();
        const result = await voidSaleCore({
          sale_id: sale.id,
          tenant_id,
          user_id: req.user.id,
          items: fullItems.map(si => ({ sale_item_id: si.id, quantity: si.quantity, condition: 'used' })),
          reason: `Reversión de OT ${order.order_number} por administrador — ${reason}`,
          work_order_target_status: target_status,
          retained_product_ids: retainedProductIds,
        });
        // La nota crédito acreditó toda la cartera (sin los abonos): el
        // ajuste deja la cartera en cero y los abonos otra vez en 2805.
        if (woTransferred.length) {
          setImmediate(async () => {
            const { generateWorkOrderPaymentReopenEntry } = require('../../services/accounting/autoEntries.service');
            for (const p of woTransferred) {
              await generateWorkOrderPaymentReopenEntry(p, order, tenant_id, req.user.id);
            }
          });
        }
        documentVoidInfo = {
          method: 'nota_credito',
          return_number: result.return_number,
          dian_status: result.dian_status,
          message: 'La factura ya estaba aceptada por DIAN: se generó una nota crédito para anularla. La numeración de la factura original no se recupera.',
        };
      } else {
        // remisión, o factura nunca enviada / rechazada -- anulación directa segura.
        const transaction = await sequelize.transaction();
        try {
          const items = await SaleItem.findAll({ where: { sale_id: sale.id, tenant_id }, transaction });
          for (const item of items) {
            if (!item.product_id) continue;
            // Ver nota de retainedProductIds arriba: estos ítems nunca tuvieron
            // un movimiento propio de la venta (generateSale los saltó), así
            // que no hay salida de venta que reingresar aquí.
            if (retainedProductIds.includes(item.product_id)) continue;
            const product = await Product.findOne({ where: { id: item.product_id, tenant_id }, transaction });
            if (!product || !product.track_inventory) continue;
            await createMovement({
              tenant_id,
              movement_type: 'entrada',
              movement_reason: 'sale_reversal',
              reference_type: 'sale',
              reference_id: sale.id,
              product_id: item.product_id,
              warehouse_id: sale.warehouse_id || null,
              quantity: item.quantity,
              unit_cost: resolveUnitCost(item, product),
              user_id: req.user.id,
              notes: `Reversión de OT ${order.order_number} por administrador — ${reason}`,
            }, transaction);
          }
          await releaseWorkOrderPayments(transaction);
          await sale.update({
            status: 'cancelled',
            internal_notes: `Anulada por reversión de OT ${order.order_number} — ${reason}`,
          }, { transaction });
          await transaction.commit();
        } catch (err) {
          await transaction.rollback();
          throw err;
        }

        documentVoidInfo = { method: 'direct_cancel', document_type: sale.document_type };

        setImmediate(async () => {
          try {
            const { reverseSourceEntries } = require('../../services/accounting/autoEntries.service');
            await reverseSourceEntries('sale', sale.id, tenant_id, req.user.id, `OT ${order.order_number} reversada por administrador — ${reason}`);
            // Reversar el asiento de la venta devuelve a 2805 los abonos que
            // ya tenían asiento propio; los que no (se contabilizaron como
            // cobro dentro de la venta) necesitan ahora su asiento de abono.
            const { generateWorkOrderPaymentEntry } = require('../../services/accounting/autoEntries.service');
            for (const p of woTransferred.filter((x) => !x.advance_accounted)) {
              await generateWorkOrderPaymentEntry(p, order, tenant_id, req.user.id);
            }
          } catch (err) {
            logger.warn(`[accounting] Error revirtiendo asiento de venta ${sale.id} (reversión de OT ${order.id}): ${err.message}`);
          }
        });
      }
    }

    const previousStatus = order.status;
    const auditLine = `[${new Date().toISOString()}] Reversada de "${previousStatus}" a "${target_status}" por ${req.user.first_name || ''} ${req.user.last_name || ''} (${req.user.id}). Motivo: ${reason}`;

    await order.update({
      status: target_status,
      sale_id: null,
      delivered_at: null,
      internal_notes: [order.internal_notes, auditLine].filter(Boolean).join('\n'),
    });

    // Si estaba entregada, sus mantenimientos registrados dejan de ser
    // ciertos -- se regeneran al volver a entregarla.
    if (previousStatus === 'entregado') {
      try {
        await maintenanceService.removeRecordsForOrder(order.id, tenant_id);
      } catch (err) {
        logger.warn(`[maintenance] Error borrando registros de mantenimiento de la OT ${order.id}: ${err.message}`);
      }
    }

    const full = await WorkOrder.findOne({
      where: { id: req.params.id, tenant_id },
      include: [
        { model: Vehicle,  as: 'vehicle' },
        { model: Customer, as: 'customer' },
        { model: Customer, as: 'driver', required: false },
        { model: User,     as: 'technician', attributes: ['id', 'first_name', 'last_name', 'phone'] },
        { model: User,     as: 'creator_wo', attributes: ['id', 'first_name', 'last_name'] },
        { model: Warehouse,as: 'warehouse',  attributes: ['id', 'name'] },
        {
          model: WorkOrderItem, as: 'items',
          include: [
            { model: Product, as: 'product', attributes: ['id', 'name', 'sku', 'current_stock', 'product_type'] },
            ITEM_TECHNICIAN_INCLUDE,
          ],
        },
      ],
    });

    res.json({
      success: true,
      message: `OT revertida de "${previousStatus}" a "${target_status}"`,
      data: full,
      document_voided: documentVoidInfo,
    });
  } catch (error) {
    logger.error('Error reversando estado de OT:', error);
    res.status(500).json({ success: false, message: error.message || 'Error al reversar el estado de la OT' });
  }
};

// Error de validación al crear un ítem de catálogo en una OT -- lo lanza
// createCatalogItem y lo traducen a HTTP addItem / addCombo.
class WorkOrderItemError extends Error {
  constructor(status, message, alternatives) {
    super(message);
    this.status = status;
    this.alternatives = alternatives;
  }
}

const toBool = (v, def = false) => {
  // Normalizar booleanos: Sequelize/PG puede devolver true/false/null/string/'true'/'false'
  if (v === true  || v === 'true'  || v === 1) return true;
  if (v === false || v === 'false' || v === 0) return false;
  return def;
};

// Crea un ítem de catálogo (repuesto / servicio / mano_obra) en la OT: valida
// tipo y stock, calcula importes, resuelve la categoría de comisión y
// descuenta inventario si corresponde. Compartido por addItem (un ítem) y
// addCombo (todos los componentes de un combo en la misma transacción).
async function createCatalogItem({
  order, tenant_id, user_id, product_id, item_type, qty, unit_price, tax_percentage,
  technician_id, requiresApproval, comboFields = {}, transaction,
}) {
  let stockWarnings = [];

  const product = await Product.findOne({ where: { id: product_id, tenant_id }, transaction });
  if (!product) throw new WorkOrderItemError(404, 'Producto no encontrado');

  // Validar combinación tipo/producto
  if (item_type === 'repuesto' && product.product_type === 'service') {
    throw new WorkOrderItemError(400, 'Un producto de tipo servicio no puede ser "repuesto"');
  }

  // Validar stock si es repuesto físico
  if (!requiresApproval && item_type === 'repuesto' && product.track_inventory && !product.allow_negative_stock && parseFloat(product.current_stock) < qty) {
    const { getEquivalentsWithStock } = require('../../utils/equivalenceHelper');
    const alternatives = await getEquivalentsWithStock(product_id, tenant_id);
    throw new WorkOrderItemError(400, `Stock insuficiente de "${product.name}". Disponible: ${product.current_stock}`, alternatives);
  }

  // Calcular importes — respetar price_includes_tax y has_tax
  const price           = parseFloat(unit_price) || parseFloat(product.base_price) || 0;
  const taxPct          = parseFloat(tax_percentage ?? product.tax_percentage ?? 19);
  const hasTax          = toBool(product.has_tax, true) && taxPct > 0;
  const priceIncludesTax = toBool(product.price_includes_tax, false);

  let subtotal, tax_amount;
  if (!hasTax) {
    // Producto exento de IVA
    subtotal   = qty * price;
    tax_amount = 0;
  } else if (priceIncludesTax) {
    // El precio ya incluye IVA — extraer el impuesto embebido
    const totalBruto = qty * price;
    subtotal   = Math.round(totalBruto / (1 + taxPct / 100));
    tax_amount = totalBruto - subtotal;
  } else {
    // Precio no incluye IVA — sumarlo encima
    subtotal   = qty * price;
    tax_amount = Math.round(subtotal * (taxPct / 100));
  }
  const total = subtotal + tax_amount;

  // Categoría de comisión (Frenos, Suspensión...), resuelta desde
  // product.category_id -- solo aplica a mano de obra/servicio, no a
  // repuestos (esos siguen liquidándose aparte, sin categoría).
  let commission_category_id = null;
  if (COMMISSION_ITEM_TYPES.includes(item_type)) {
    commission_category_id = await resolveCategoryForProduct(tenant_id, product, transaction);
  }

  const item = await WorkOrderItem.create({
    tenant_id,
    work_order_id: order.id,
    item_type,
    product_id,
    product_name: product.name,
    product_sku:  product.sku,
    quantity:     qty,
    unit_price:   price,
    tax_percentage: taxPct,
    tax_amount,
    subtotal,
    total,
    technician_id: technician_id || null,
    approval_status: requiresApproval ? 'pendiente' : 'aprobado',
    commission_category_id,
    ...comboFields,
  }, { transaction });

  // Advertencia (NO bloqueante) de "cantidad en trámite": el chequeo de
  // stock insuficiente de arriba compara contra current_stock crudo, así
  // que puede pasar aunque otros documentos (ventas en borrador / ítems
  // de OT aprobados sin aplicar) ya estén comprometiendo esas mismas
  // unidades. Se calcula con el current_stock ANTES de que este ítem
  // descuente el suyo (ver services/inventory/stockInProcess.service.js)
  // y excluyendo esta misma OT para que un ítem 'pendiente' de aprobación
  // no se cuente a sí mismo.
  if (item_type === 'repuesto' && product.track_inventory) {
    try {
      stockWarnings = await buildStockWarnings(tenant_id, [{
        product_id: product.id,
        product_name: product.name,
        quantity: qty,
        current_stock: parseFloat(product.current_stock || 0),
        track_inventory: true,
      }], { excludeWorkOrderId: order.id, transaction });
    } catch (warnError) {
      logger.warn('No se pudo calcular advertencia de cantidad en trámite:', warnError.message);
    }
  }

  // Descontar inventario si es repuesto físico con track_inventory —
  // salvo que requiera aprobación del cliente: en ese caso queda
  // 'pendiente' sin tocar inventario hasta que se apruebe (ver
  // applyApprovedItems), sea cual sea el momento de la OT en que se agregó.
  if (!requiresApproval && item_type === 'repuesto' && product.track_inventory) {
    try {
      await applyItemStockMovement(item, order, product, tenant_id, user_id, transaction);
    } catch (stockError) {
      throw new WorkOrderItemError(400, stockError.message);
    }
  }

  return { item, stockWarnings };
}

// ── ADD ITEM ──────────────────────────────────────────────────────────────────

const addItem = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const tenant_id = req.user.tenant_id;

    const order = await WorkOrder.findOne({ where: { id: req.params.id, tenant_id }, transaction });
    if (!order) {
      await transaction.rollback();
      return res.status(404).json({ success: false, message: 'Orden no encontrada' });
    }
    if (['listo', 'entregado', 'cancelado'].includes(order.status)) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'No se pueden agregar ítems a una OT bloqueada' });
    }

    const { product_id, product_name, item_type, quantity, unit_price, tax_percentage, technician_id: itemTechnicianId, requires_approval } = req.body;
    if (!item_type || !quantity) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'Tipo y cantidad son requeridos' });
    }

    // Cotización con aprobación del cliente: no descuenta inventario todavía,
    // así que tampoco tiene sentido bloquear por stock insuficiente ahora
    // mismo — puede llegar a reponerse antes de que el cliente apruebe.
    const requiresApproval = requires_approval === true || requires_approval === 'true' || requires_approval === 1;
    const qty = parseFloat(quantity);

    let item;
    let stockWarnings = [];

    if (item_type === 'free_line') {
      // Línea libre ad-hoc: sin producto de catálogo, sin descuento de inventario.
      if (!product_name || !product_name.trim()) {
        await transaction.rollback();
        return res.status(400).json({ success: false, message: 'La descripción de la línea libre es requerida' });
      }

      const price  = parseFloat(unit_price) || 0;
      const taxPct = parseFloat(tax_percentage ?? 0);
      const subtotal   = qty * price;
      const tax_amount = taxPct > 0 ? Math.round(subtotal * (taxPct / 100)) : 0;
      const total = subtotal + tax_amount;

      item = await WorkOrderItem.create({
        tenant_id,
        work_order_id: order.id,
        item_type,
        product_id: null,
        product_name: product_name.trim(),
        product_sku: null,
        quantity:     qty,
        unit_price:   price,
        tax_percentage: taxPct,
        tax_amount,
        subtotal,
        total,
        technician_id: itemTechnicianId || null,
        approval_status: requiresApproval ? 'pendiente' : 'aprobado',
      }, { transaction });
    } else {
      if (!product_id) {
        await transaction.rollback();
        return res.status(400).json({ success: false, message: 'Producto, tipo y cantidad son requeridos' });
      }

      try {
        ({ item, stockWarnings } = await createCatalogItem({
          order, tenant_id, user_id: req.user.id, product_id, item_type, qty,
          unit_price, tax_percentage, technician_id: itemTechnicianId, requiresApproval, transaction,
        }));
      } catch (itemError) {
        await transaction.rollback();
        if (itemError instanceof WorkOrderItemError) {
          return res.status(itemError.status).json({
            success: false,
            message: itemError.message,
            ...(itemError.alternatives ? { alternatives: itemError.alternatives } : {}),
          });
        }
        throw itemError;
      }
    }

    // Recalcular totales de la OT
    const allItems = await WorkOrderItem.findAll({ where: { work_order_id: order.id }, transaction });
    const { subtotal: s, tax_amount: t } = calcTotals(allItems);
    const disc = resolveDiscountAmount(order, s + t);
    await order.update({ subtotal: s, tax_amount: t, discount_amount: disc, total_amount: s + t - disc }, { transaction });

    await transaction.commit();

    res.status(201).json({
      success: true,
      message: 'Ítem agregado',
      data: item,
      ...(stockWarnings.length > 0 ? { warnings: stockWarnings } : {}),
    });
  } catch (error) {
    await transaction.rollback();
    logger.error('Error agregando ítem a OT:', error);
    res.status(500).json({ success: false, message: 'Error al agregar ítem' });
  }
};

// ── REMOVE ITEM ───────────────────────────────────────────────────────────────

// Borra un ítem de la OT revirtiendo su movimiento de inventario si lo tenía.
// Compartido por removeItem y removeCombo.
async function destroyItemRestoringStock(item, transaction) {
  if (item.item_type === 'repuesto' && item.inventory_movement_id) {
    const product = await Product.findByPk(item.product_id, { transaction });
    if (product && product.track_inventory) {
      const restored = parseFloat(product.current_stock) + parseFloat(item.quantity);
      await product.update({
        current_stock: restored,
        available_stock: restored - parseFloat(product.reserved_stock || 0)
      }, { transaction });
      await InventoryMovement.destroy({ where: { id: item.inventory_movement_id }, transaction });
    }
  }
  await item.destroy({ transaction });
}


const removeItem = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const tenant_id = req.user.tenant_id;

    const order = await WorkOrder.findOne({ where: { id: req.params.id, tenant_id }, transaction });
    if (!order) { await transaction.rollback(); return res.status(404).json({ success: false, message: 'Orden no encontrada' }); }
    if (['listo', 'entregado', 'cancelado'].includes(order.status)) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'No se pueden eliminar ítems de una OT bloqueada' });
    }

    const item = await WorkOrderItem.findOne({ where: { id: req.params.itemId, work_order_id: order.id }, transaction });
    if (!item) { await transaction.rollback(); return res.status(404).json({ success: false, message: 'Ítem no encontrado' }); }

    await destroyItemRestoringStock(item, transaction);

    // Recalcular totales
    const remaining = await WorkOrderItem.findAll({ where: { work_order_id: order.id }, transaction });
    const { subtotal, tax_amount } = calcTotals(remaining);
    const disc = resolveDiscountAmount(order, subtotal + tax_amount);
    await order.update({ subtotal, tax_amount, discount_amount: disc, total_amount: subtotal + tax_amount - disc }, { transaction });

    await transaction.commit();
    res.json({ success: true, message: 'Ítem eliminado' });
  } catch (error) {
    await transaction.rollback();
    logger.error('Error eliminando ítem OT:', error);
    res.status(500).json({ success: false, message: 'Error al eliminar ítem' });
  }
};

// ── COMBOS ────────────────────────────────────────────────────────────────────
// Un combo entra a la OT como sus componentes (líneas normales con el mismo
// combo_group_id), todos en UNA transacción: si un repuesto no tiene stock no
// se agrega nada. Ver controllers/inventory/combos.controller.js.

function workOrderItemTypeForProduct(product) {
  if (product.product_type === 'service') return product.is_labor ? 'mano_obra' : 'servicio';
  return 'repuesto';
}

async function recalcOrderTotals(order, transaction) {
  const allItems = await WorkOrderItem.findAll({ where: { work_order_id: order.id }, transaction });
  const { subtotal, tax_amount } = calcTotals(allItems);
  const disc = resolveDiscountAmount(order, subtotal + tax_amount);
  await order.update({ subtotal, tax_amount, discount_amount: disc, total_amount: subtotal + tax_amount - disc }, { transaction });
}

// POST /:id/combos
// body: { combo_id, quantity?, show_breakdown?, requires_approval?, technician_id?,
//         items?: [{ product_id, quantity, unit_price }] }
// `items` son los componentes ya editados en el selector (cantidad total y
// precio por línea); si no vienen se usan los del combo × quantity.
const addCombo = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const tenant_id = req.user.tenant_id;
    const order = await WorkOrder.findOne({ where: { id: req.params.id, tenant_id }, transaction });
    if (!order) {
      await transaction.rollback();
      return res.status(404).json({ success: false, message: 'Orden no encontrada' });
    }
    if (['listo', 'entregado', 'cancelado'].includes(order.status)) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'No se pueden agregar ítems a una OT bloqueada' });
    }

    const { combo_id, quantity, show_breakdown, requires_approval, technician_id, items } = req.body;
    const combo = combo_id && await Combo.findOne({
      where: { id: combo_id, tenant_id },
      include: [{ model: ComboItem, as: 'items' }],
      order: [[{ model: ComboItem, as: 'items' }, 'sort_order', 'ASC']],
      transaction,
    });
    if (!combo) {
      await transaction.rollback();
      return res.status(404).json({ success: false, message: 'Combo no encontrado' });
    }

    const comboQty = parseFloat(quantity) > 0 ? parseFloat(quantity) : 1;
    const lines = Array.isArray(items) && items.length > 0
      ? items
      : combo.items.map(ci => ({
        product_id: ci.product_id,
        quantity: parseFloat(ci.quantity) * comboQty,
        unit_price: ci.unit_price,
      }));
    if (lines.length === 0) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'El combo no tiene componentes' });
    }

    const requiresApproval = requires_approval === true || requires_approval === 'true' || requires_approval === 1;
    const comboFields = pickComboFields({
      combo_id: combo.id,
      combo_group_id: require('crypto').randomUUID(),
      combo_name: combo.name,
      combo_quantity: comboQty,
      combo_show_breakdown: show_breakdown === undefined ? combo.show_breakdown : !!show_breakdown,
    });

    const products = await Product.findAll({
      where: { id: { [Op.in]: lines.map(l => l.product_id).filter(Boolean) }, tenant_id },
      attributes: ['id', 'product_type', 'is_labor'],
      transaction,
    });
    const productById = Object.fromEntries(products.map(p => [p.id, p]));

    const created = [];
    let warnings = [];
    for (const line of lines) {
      const product = productById[line.product_id];
      const qty = parseFloat(line.quantity);
      if (!product || !(qty > 0)) {
        await transaction.rollback();
        return res.status(400).json({ success: false, message: 'Componente del combo inválido' });
      }
      try {
        const { item, stockWarnings } = await createCatalogItem({
          order, tenant_id, user_id: req.user.id, product_id: product.id,
          item_type: workOrderItemTypeForProduct(product), qty,
          unit_price: line.unit_price, tax_percentage: undefined,
          technician_id, requiresApproval, comboFields, transaction,
        });
        created.push(item);
        warnings = warnings.concat(stockWarnings);
      } catch (itemError) {
        await transaction.rollback();
        if (itemError instanceof WorkOrderItemError) {
          return res.status(itemError.status).json({
            success: false,
            message: itemError.message,
            ...(itemError.alternatives ? { alternatives: itemError.alternatives } : {}),
          });
        }
        throw itemError;
      }
    }

    await recalcOrderTotals(order, transaction);
    await transaction.commit();

    res.status(201).json({
      success: true,
      message: `Combo "${combo.name}" agregado`,
      data: created,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
  } catch (error) {
    await transaction.rollback();
    logger.error('Error agregando combo a OT:', error);
    res.status(500).json({ success: false, message: 'Error al agregar el combo' });
  }
};

// PATCH /:id/combos/:groupId  body: { show_breakdown }
// Solo cambia cómo se presenta el combo en esta OT.
const updateCombo = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const order = await WorkOrder.findOne({ where: { id: req.params.id, tenant_id } });
    if (!order) return res.status(404).json({ success: false, message: 'Orden no encontrada' });
    if (req.body.show_breakdown === undefined)
      return res.status(400).json({ success: false, message: 'Nada para actualizar' });

    const [count] = await WorkOrderItem.update(
      { combo_show_breakdown: !!req.body.show_breakdown },
      { where: { work_order_id: order.id, combo_group_id: req.params.groupId } }
    );
    if (count === 0) return res.status(404).json({ success: false, message: 'Combo no encontrado en la orden' });
    res.json({ success: true, message: 'Combo actualizado' });
  } catch (error) {
    logger.error('Error actualizando combo de OT:', error);
    res.status(500).json({ success: false, message: 'Error al actualizar el combo' });
  }
};

// DELETE /:id/combos/:groupId -- quita todos los componentes del combo
// (revirtiendo inventario igual que removeItem).
const removeCombo = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const tenant_id = req.user.tenant_id;
    const order = await WorkOrder.findOne({ where: { id: req.params.id, tenant_id }, transaction });
    if (!order) { await transaction.rollback(); return res.status(404).json({ success: false, message: 'Orden no encontrada' }); }
    if (['listo', 'entregado', 'cancelado'].includes(order.status)) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'No se pueden eliminar ítems de una OT bloqueada' });
    }

    const items = await WorkOrderItem.findAll({
      where: { work_order_id: order.id, combo_group_id: req.params.groupId },
      transaction,
    });
    if (items.length === 0) {
      await transaction.rollback();
      return res.status(404).json({ success: false, message: 'Combo no encontrado en la orden' });
    }
    for (const item of items) await destroyItemRestoringStock(item, transaction);

    await recalcOrderTotals(order, transaction);
    await transaction.commit();
    res.json({ success: true, message: 'Combo eliminado' });
  } catch (error) {
    await transaction.rollback();
    logger.error('Error eliminando combo de OT:', error);
    res.status(500).json({ success: false, message: 'Error al eliminar el combo' });
  }
};

// ── UPDATE ITEM ───────────────────────────────────────────────────────────────
// Solo se puede editar un ítem 'pendiente' (todavía sin decisión del cliente).
// Uno 'aprobado' ya puede tener movimiento de inventario o estar facturado, y
// uno 'rechazado' ya es una decisión cerrada -- editar cualquiera de los dos
// por debajo dejaría el total y el stock desincronizados de lo que el
// cliente vio/aprobó.
const updateItem = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const tenant_id = req.user.tenant_id;

    const order = await WorkOrder.findOne({ where: { id: req.params.id, tenant_id }, transaction });
    if (!order) { await transaction.rollback(); return res.status(404).json({ success: false, message: 'Orden no encontrada' }); }
    if (['listo', 'entregado', 'cancelado'].includes(order.status)) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'No se pueden editar ítems de una OT bloqueada' });
    }

    const item = await WorkOrderItem.findOne({ where: { id: req.params.itemId, work_order_id: order.id }, transaction });
    if (!item) { await transaction.rollback(); return res.status(404).json({ success: false, message: 'Ítem no encontrado' }); }

    if ((item.approval_status || 'aprobado') !== 'pendiente') {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: item.approval_status === 'aprobado'
          ? 'Este ítem ya fue aprobado por el cliente, no se puede editar'
          : 'Este ítem ya fue rechazado por el cliente, no se puede editar',
      });
    }

    const { product_name, quantity, unit_price, tax_percentage } = req.body;

    const qty   = quantity   !== undefined ? parseFloat(quantity)   : parseFloat(item.quantity);
    const price = unit_price !== undefined ? parseFloat(unit_price) : parseFloat(item.unit_price);
    if (!(qty > 0) || isNaN(price) || price < 0) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'Cantidad y precio deben ser válidos' });
    }

    const updates = { quantity: qty, unit_price: price };

    if (item.item_type === 'free_line' && product_name !== undefined) {
      if (!product_name.trim()) {
        await transaction.rollback();
        return res.status(400).json({ success: false, message: 'La descripción de la línea libre es requerida' });
      }
      updates.product_name = product_name.trim();
    }

    const taxPct = tax_percentage !== undefined ? parseFloat(tax_percentage) : parseFloat(item.tax_percentage) || 0;
    updates.tax_percentage = taxPct;
    updates.subtotal   = qty * price;
    updates.tax_amount = taxPct > 0 ? Math.round(updates.subtotal * (taxPct / 100)) : 0;
    updates.total       = updates.subtotal + updates.tax_amount;

    await item.update(updates, { transaction });

    // Recalcular totales de la OT
    const allItems = await WorkOrderItem.findAll({ where: { work_order_id: order.id }, transaction });
    const { subtotal: s, tax_amount: t } = calcTotals(allItems);
    const disc = resolveDiscountAmount(order, s + t);
    await order.update({ subtotal: s, tax_amount: t, discount_amount: disc, total_amount: s + t - disc }, { transaction });

    await transaction.commit();

    res.json({ success: true, message: 'Ítem actualizado', data: item });
  } catch (error) {
    await transaction.rollback();
    logger.error('Error editando ítem de OT:', error);
    res.status(500).json({ success: false, message: 'Error al editar ítem' });
  }
};

// ── DIAGRAMAS INTERACTIVOS DE INTERVENCIÓN ──────────────────────────────────
// "Hoja de inspección" de la OT: el técnico elige un diagrama (vehicle_type +
// system + configuration), marca los puntos dañados y opcionalmente los
// puede convertir en WorkOrderItem — ver propuesta, secciones 2 y 2.5.

const DIAGNOSIS_MARK_INCLUDE = [
  { model: Product, as: 'suggested_product', attributes: ['id', 'name', 'sku', 'base_price'], required: false },
  { model: User, as: 'marked_by_user', attributes: ['id', 'first_name', 'last_name'], required: false },
  { model: DiagramTemplate, as: 'diagram_template', attributes: ['id', 'name', 'system', 'configuration'], required: false },
];

/**
 * GET /work-orders/:id/diagnosis-marks
 * Lista las marcas hechas sobre uno o varios diagramas para esta OT.
 */
const listDiagnosisMarks = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const order = await WorkOrder.findOne({ where: { id: req.params.id, tenant_id } });
    if (!order) return res.status(404).json({ success: false, message: 'Orden no encontrada' });

    const marks = await WorkOrderDiagnosisMark.findAll({
      where: { work_order_id: order.id, tenant_id },
      include: DIAGNOSIS_MARK_INCLUDE,
      order: [['marked_at', 'ASC']],
    });

    res.json({ success: true, data: marks });
  } catch (error) {
    logger.error('Error listando marcas de diagnóstico:', error);
    res.status(500).json({ success: false, message: 'Error al obtener las marcas del diagrama' });
  }
};

/**
 * POST /work-orders/:id/diagnosis-marks
 * Registra un punto marcado por el técnico sobre un diagrama.
 */
const addDiagnosisMark = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const order = await WorkOrder.findOne({ where: { id: req.params.id, tenant_id } });
    if (!order) return res.status(404).json({ success: false, message: 'Orden no encontrada' });
    if (['listo', 'entregado', 'cancelado'].includes(order.status)) {
      return res.status(400).json({ success: false, message: 'No se pueden agregar marcas a una OT bloqueada' });
    }

    const { diagram_template_id, point_number, severity, side, observation, suggested_product_id } = req.body;
    if (!diagram_template_id || !point_number) {
      return res.status(400).json({ success: false, message: 'El diagrama y el número de punto son requeridos' });
    }

    const template = await DiagramTemplate.findOne({
      where: { id: diagram_template_id, is_active: true, [Op.or]: [{ tenant_id: null }, { tenant_id }] },
    });
    if (!template) return res.status(404).json({ success: false, message: 'Diagrama no encontrado' });

    const pointExists = (template.points || []).some(p => p.point_number === parseInt(point_number));
    if (!pointExists) {
      return res.status(400).json({ success: false, message: 'Ese punto no existe en el diagrama seleccionado' });
    }

    const mark = await WorkOrderDiagnosisMark.create({
      tenant_id,
      work_order_id: order.id,
      diagram_template_id,
      point_number: parseInt(point_number),
      severity: severity || 'revisar',
      side: side || null,
      observation: observation || null,
      suggested_product_id: suggested_product_id || null,
      marked_by: req.user.id,
    });

    const full = await WorkOrderDiagnosisMark.findByPk(mark.id, { include: DIAGNOSIS_MARK_INCLUDE });
    res.status(201).json({ success: true, message: 'Marca registrada', data: full });
  } catch (error) {
    logger.error('Error agregando marca de diagnóstico:', error);
    res.status(500).json({ success: false, message: 'Error al registrar la marca' });
  }
};

/**
 * PUT /work-orders/:id/diagnosis-marks/:markId
 * Edita severidad/lado/observación/producto sugerido de una marca existente.
 */
const updateDiagnosisMark = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const order = await WorkOrder.findOne({ where: { id: req.params.id, tenant_id }, attributes: ['id', 'status'] });
    if (!order) return res.status(404).json({ success: false, message: 'Orden no encontrada' });
    if (['listo', 'entregado', 'cancelado'].includes(order.status)) {
      return res.status(400).json({ success: false, message: 'No se pueden editar marcas de una OT bloqueada' });
    }

    const mark = await WorkOrderDiagnosisMark.findOne({
      where: { id: req.params.markId, work_order_id: req.params.id, tenant_id },
    });
    if (!mark) return res.status(404).json({ success: false, message: 'Marca no encontrada' });
    if (mark.generated_item_id) {
      return res.status(400).json({ success: false, message: 'Esta marca ya generó un ítem y no se puede editar' });
    }

    const { severity, side, observation, suggested_product_id } = req.body;
    await mark.update({
      severity: severity || mark.severity,
      side: side !== undefined ? side : mark.side,
      observation: observation !== undefined ? observation : mark.observation,
      suggested_product_id: suggested_product_id !== undefined ? suggested_product_id : mark.suggested_product_id,
    });

    const full = await WorkOrderDiagnosisMark.findByPk(mark.id, { include: DIAGNOSIS_MARK_INCLUDE });
    res.json({ success: true, message: 'Marca actualizada', data: full });
  } catch (error) {
    logger.error('Error actualizando marca de diagnóstico:', error);
    res.status(500).json({ success: false, message: 'Error al actualizar la marca' });
  }
};

/**
 * DELETE /work-orders/:id/diagnosis-marks/:markId
 */
const removeDiagnosisMark = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const order = await WorkOrder.findOne({ where: { id: req.params.id, tenant_id }, attributes: ['id', 'status'] });
    if (!order) return res.status(404).json({ success: false, message: 'Orden no encontrada' });
    if (['listo', 'entregado', 'cancelado'].includes(order.status)) {
      return res.status(400).json({ success: false, message: 'No se pueden eliminar marcas de una OT bloqueada' });
    }

    const mark = await WorkOrderDiagnosisMark.findOne({
      where: { id: req.params.markId, work_order_id: req.params.id, tenant_id },
    });
    if (!mark) return res.status(404).json({ success: false, message: 'Marca no encontrada' });
    if (mark.generated_item_id) {
      return res.status(400).json({ success: false, message: 'Esta marca ya generó un ítem — elimina el ítem primero' });
    }

    await mark.destroy();
    res.json({ success: true, message: 'Marca eliminada' });
  } catch (error) {
    logger.error('Error eliminando marca de diagnóstico:', error);
    res.status(500).json({ success: false, message: 'Error al eliminar la marca' });
  }
};

/**
 * POST /work-orders/:id/diagnosis-marks/generate-items
 * Convierte las marcas con producto sugerido (y que aún no generaron ítem)
 * en WorkOrderItem — el "reduce doble trabajo" de la sección 2.5.3. Los
 * ítems quedan 'pendiente' de aprobación del cliente, igual que cualquier
 * otro ítem agregado antes de una ronda de cotización.
 */
const generateItemsFromMarks = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const tenant_id = req.user.tenant_id;
    const order = await WorkOrder.findOne({ where: { id: req.params.id, tenant_id }, transaction });
    if (!order) { await transaction.rollback(); return res.status(404).json({ success: false, message: 'Orden no encontrada' }); }
    if (['listo', 'entregado', 'cancelado'].includes(order.status)) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'No se pueden generar ítems en una OT bloqueada' });
    }

    const { mark_ids } = req.body; // opcional: subset de marcas a convertir
    const where = { work_order_id: order.id, tenant_id, generated_item_id: null, suggested_product_id: { [Op.ne]: null } };
    if (Array.isArray(mark_ids) && mark_ids.length) where.id = { [Op.in]: mark_ids };

    const marks = await WorkOrderDiagnosisMark.findAll({
      where,
      include: [{ model: DiagramTemplate, as: 'diagram_template', attributes: ['id', 'system'], required: false }],
      transaction,
    });
    if (!marks.length) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'No hay marcas pendientes con producto sugerido para generar' });
    }

    const toBool = (v, def = false) => {
      if (v === true || v === 'true' || v === 1) return true;
      if (v === false || v === 'false' || v === 0) return false;
      return def;
    };

    const created = [];
    for (const mark of marks) {
      const product = await Product.findOne({ where: { id: mark.suggested_product_id, tenant_id }, transaction });
      if (!product) continue; // producto desactivado/borrado desde que se marcó — se omite, no se rompe el lote

      const qty   = 1;
      const price = parseFloat(product.base_price) || 0;
      const taxPct = parseFloat(product.tax_percentage ?? 19);
      const hasTax = toBool(product.has_tax, true) && taxPct > 0;
      const priceIncludesTax = toBool(product.price_includes_tax, false);

      let subtotal, tax_amount;
      if (!hasTax) {
        subtotal = qty * price; tax_amount = 0;
      } else if (priceIncludesTax) {
        const totalBruto = qty * price;
        subtotal = Math.round(totalBruto / (1 + taxPct / 100));
        tax_amount = totalBruto - subtotal;
      } else {
        subtotal = qty * price;
        tax_amount = Math.round(subtotal * (taxPct / 100));
      }

      const item_type = product.is_labor ? 'mano_obra' : (product.product_type === 'service' ? 'servicio' : 'repuesto');

      // Categoría de comisión heredada del sistema del diagrama (frenos,
      // suspensión...) -- el técnico no elige nada, ya la eligió
      // implícitamente al marcar sobre ese diagrama (sección 4.3 del plan).
      let commission_category_id = null;
      if (COMMISSION_ITEM_TYPES.includes(item_type)) {
        commission_category_id = await resolveCategoryForDiagramSystem(tenant_id, mark.diagram_template?.system, transaction);
      }

      const item = await WorkOrderItem.create({
        tenant_id,
        work_order_id: order.id,
        item_type,
        product_id: product.id,
        product_name: product.name,
        product_sku: product.sku,
        quantity: qty,
        unit_price: price,
        tax_percentage: taxPct,
        tax_amount,
        subtotal,
        total: subtotal + tax_amount,
        approval_status: 'pendiente',
        commission_category_id,
      }, { transaction });

      await mark.update({ generated_item_id: item.id }, { transaction });
      created.push(item);
    }

    // El ítem queda 'pendiente' (no facturable todavía), así que no se
    // recalculan totales de la OT aquí — se recalculan cuando el cliente
    // aprueba, igual que el resto del flujo de cotización.
    await transaction.commit();
    res.status(201).json({ success: true, message: `${created.length} ítem(s) generados desde el diagrama`, data: created });
  } catch (error) {
    await transaction.rollback();
    logger.error('Error generando ítems desde marcas de diagnóstico:', error);
    res.status(500).json({ success: false, message: 'Error al generar los ítems' });
  }
};

// ── COTIZACIÓN CON APROBACIÓN DEL CLIENTE ───────────────────────────────────
// Ítems agregados con requires_approval:true quedan 'pendiente' sueltos
// (quote_request_id NULL) hasta que el taller decide mandarlos a aprobar —
// ese envío es lo que agrupa una "ronda" (WorkOrderQuoteRequest).

/**
 * POST /work-orders/:id/quote-requests
 * Agrupa los ítems 'pendiente' sueltos de la OT en una ronda nueva y arma
 * el enlace de WhatsApp para enviarla — mismo patrón que sendWhatsApp/
 * generateShareToken (reusa share_token, wa.me).
 */
/**
 * GET /work-orders/quote-notifications/pending
 * Bandeja de rondas de cotización respondidas por el cliente que el
 * personal del taller todavía no ha visto. El aviso en vivo (socket
 * /quotes, ver emitQuoteApproved) se pierde si nadie tenía la pantalla
 * abierta en ese momento — esto reconstruye esa bandeja por consulta
 * directa a `staff_seen_at`, sin depender del socket.
 */
const getPendingQuoteNotifications = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const quoteRequests = await WorkOrderQuoteRequest.findAll({
      where: { tenant_id, status: 'respondida', staff_seen_at: null },
      include: [
        { model: WorkOrder, as: 'work_order', attributes: ['id', 'order_number'] },
        { model: WorkOrderItem, as: 'items', attributes: ['id', 'approval_status', 'total'] },
      ],
      order: [['responded_at', 'DESC']],
      limit: 20,
    });

    const data = quoteRequests.map(q => {
      const items = q.items || [];
      const anyApproved = items.some(i => i.approval_status === 'aprobado');
      const anyRejected = items.some(i => i.approval_status === 'rechazado');
      const status = anyApproved && anyRejected ? 'parcial' : anyApproved ? 'aprobada' : 'rechazada';
      const total_amount = items
        .filter(i => i.approval_status === 'aprobado')
        .reduce((sum, i) => sum + parseFloat(i.total || 0), 0);
      return {
        id: q.id,
        work_order_id: q.work_order_id,
        order_number: q.work_order?.order_number,
        approved_by_name: q.approved_by_name,
        responded_at: q.responded_at,
        status,
        total_amount,
      };
    });

    res.json({ success: true, data });
  } catch (error) {
    logger.error('Error obteniendo notificaciones de cotización:', error);
    res.status(500).json({ success: false, message: 'Error al obtener notificaciones' });
  }
};

/**
 * GET /workshop/work-orders/quote-requests
 * Listado transversal de rondas de cotización de todas las OTs del tenant —
 * a diferencia de getPendingQuoteNotifications (solo respondidas y no
 * vistas), este trae todas para poder mostrarlas junto a las cotizaciones
 * de Ventas en QuotesPage.jsx. El status real ('enviada'/'aprobada'/
 * 'rechazada'/'parcial') se deriva igual que en getPendingQuoteNotifications.
 */
// Rondas de cotización de taller, filtradas, contadas y paginadas en SQL
// (antes se traían todas y se filtraban en memoria). El estado se deriva de
// los ítems igual que en getPendingQuoteNotifications: 'enviada' mientras no
// responden; si no, parcial/aprobada/rechazada según lo aprobado. El total es
// la suma de lo aprobado. Orden: más reciente primero. Lo usa también el
// listado unificado de cotizaciones (sales/quotes.controller.js).
const listWorkshopQuoteRows = async (tenant_id, { status, from_date, to_date, customer_name, vehicle_plate, search } = {}, { limit = 50, offset = 0 } = {}) => {
  const schema = getCurrentSchema() || 'public';
  const items = `"${schema}"."work_order_items"`;
  const countWhere = (approval) => `(SELECT COUNT(*) FROM ${items} i WHERE i.quote_request_id = "WorkOrderQuoteRequest"."id" AND i.approval_status = '${approval}')`;
  const derivedStatusSql = `(CASE WHEN "WorkOrderQuoteRequest"."status" = 'enviada' THEN 'enviada'
    WHEN ${countWhere('aprobado')} > 0 AND ${countWhere('rechazado')} > 0 THEN 'parcial'
    WHEN ${countWhere('aprobado')} > 0 THEN 'aprobada' ELSE 'rechazada' END)`;
  const approvedTotalSql = `(SELECT COALESCE(SUM(i.total), 0) FROM ${items} i WHERE i.quote_request_id = "WorkOrderQuoteRequest"."id" AND i.approval_status = 'aprobado')`;

  const and = [{ tenant_id }];
  if (from_date) and.push({ sent_at: { [Op.gte]: from_date } });
  if (to_date) and.push({ sent_at: { [Op.lte]: to_date } });
  if (status) and.push(sequelize.where(sequelize.literal(derivedStatusSql), status));
  if (customer_name) {
    const term = `%${String(customer_name).trim()}%`;
    and.push({ [Op.or]: [
      { '$work_order.customer.business_name$': { [Op.iLike]: term } },
      sequelize.where(
        sequelize.fn('concat_ws', ' ', sequelize.col('work_order->customer.first_name'), sequelize.col('work_order->customer.last_name')),
        { [Op.iLike]: term },
      ),
    ] });
  }
  if (vehicle_plate) and.push({ [Op.or]: plateConditions('$work_order.vehicle.plate$', vehicle_plate) });
  // Buscador libre del listado de cotizaciones: cliente, documento, placa u OT.
  const term = String(search || '').trim();
  if (term) {
    and.push({ [Op.or]: workOrderSearchConditions(term, {
      plate: '$work_order.vehicle.plate$', customer: 'work_order->customer',
      extra: [{ '$work_order.order_number$': { [Op.iLike]: `%${term}%` } }],
    }) });
  }

  const { rows, count } = await WorkOrderQuoteRequest.findAndCountAll({
    where: { [Op.and]: and },
    attributes: {
      include: [
        [sequelize.literal(derivedStatusSql), 'derived_status'],
        [sequelize.literal(approvedTotalSql), 'approved_total'],
      ],
    },
    include: [
      {
        model: WorkOrder, as: 'work_order',
        attributes: ['id', 'order_number'],
        required: true,
        include: [
          { model: Vehicle,  as: 'vehicle',  attributes: ['id', 'plate'] },
          { model: Customer, as: 'customer', attributes: ['id', 'first_name', 'last_name', 'business_name'] },
        ],
      },
    ],
    order: [['sent_at', 'DESC'], ['id', 'DESC']],
    limit,
    offset,
    subQuery: false,
    distinct: true,
  });

  const data = rows.map(q => {
    const customer = q.work_order?.customer;
    return {
      id: q.id,
      work_order_id: q.work_order_id,
      order_number: q.work_order?.order_number,
      vehicle_plate: q.work_order?.vehicle?.plate || null,
      customer_name: customer
        ? (customer.business_name || `${customer.first_name || ''} ${customer.last_name || ''}`.trim())
        : null,
      quote_status: q.get('derived_status'),
      sent_at: q.sent_at,
      responded_at: q.responded_at,
      approved_by_name: q.approved_by_name,
      total_amount: parseFloat(q.get('approved_total') || 0),
    };
  });

  return { rows: data, total: count };
};

const getWorkshopQuotes = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const { limit = 50, offset = 0 } = req.query;
    const safeLimit  = Math.min(Math.max(1, parseInt(limit)  || 50), 200);
    const safeOffset = Math.max(0, parseInt(offset) || 0);

    const { rows: paged, total } = await listWorkshopQuoteRows(tenant_id, req.query, { limit: safeLimit, offset: safeOffset });

    res.json({
      success: true,
      data: paged,
      pagination: { total, limit: safeLimit, offset: safeOffset, hasMore: total > (safeOffset + safeLimit) },
    });
  } catch (error) {
    logger.error('Error listando cotizaciones de OT:', error);
    res.status(500).json({ success: false, message: 'Error al obtener cotizaciones de taller' });
  }
};

/**
 * POST /work-orders/quote-notifications/:quoteRequestId/seen
 * Marca una ronda como vista por el taller — visto por tenant (no por
 * usuario individual): quien la abra primero la saca de la bandeja para
 * todos, igual que hoy el aviso en vivo llega a todo el staff conectado.
 */
const markQuoteNotificationSeen = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const [updated] = await WorkOrderQuoteRequest.update(
      { staff_seen_at: new Date() },
      { where: { id: req.params.quoteRequestId, tenant_id } }
    );
    if (!updated) return res.status(404).json({ success: false, message: 'Notificación no encontrada' });
    res.json({ success: true });
  } catch (error) {
    logger.error('Error marcando notificación de cotización como vista:', error);
    res.status(500).json({ success: false, message: 'Error al marcar la notificación' });
  }
};

/**
 * POST /work-orders/quote-notifications/seen-all
 * Marca como vistas TODAS las rondas de cotización respondidas y no vistas
 * de una vez -- se llama al abrir el panel de notificaciones
 * (NotificationsCenter.jsx), a diferencia de markQuoteNotificationSeen que
 * marca una sola (se sigue usando cuando el staff hace clic en "Ir" desde
 * la fila individual).
 */
const markAllQuoteNotificationsSeen = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    await WorkOrderQuoteRequest.update(
      { staff_seen_at: new Date() },
      { where: { tenant_id, status: 'respondida', staff_seen_at: null } }
    );
    res.json({ success: true });
  } catch (error) {
    logger.error('Error marcando notificaciones de cotización como vistas:', error);
    res.status(500).json({ success: false, message: 'Error al marcar las notificaciones' });
  }
};

// La ronda ya quedó guardada (y la transacción cerrada): nada de WhatsApp
// puede tumbar la respuesta. Sin celular queda el wa.me sin destinatario
// para que el asesor elija el contacto.
// Con plantilla de cotización configurada (Meta y WhatsApp) sale por ella,
// con el token de la OT en el botón.
async function quoteWhatsApp({ tenantId, order, customer, message, token, userId }) {
  const phone = getCustomerWhatsappNumber(customer);
  const waMe = (reason) => ({
    channel: 'wa_me', whatsapp_url: buildWaLink(phone, message), conversation_id: null, fallback_reason: reason,
  });
  if (!phone) return waMe('no_phone');
  try {
    const tenant = await Tenant.findByPk(tenantId, { attributes: ['id', 'business_config'] });
    let template = null;
    if (getEventTemplate(tenant, 'quote_ot')) {
      const vehicle = order.vehicle_id
        ? await Vehicle.findOne({ where: { id: order.vehicle_id, tenant_id: tenantId }, attributes: ['plate', 'brand', 'model'] })
        : null;
      const vehicleText = [vehicle?.brand, vehicle?.model, vehicle?.plate].filter(Boolean).join(' ');
      template = eventTemplate(tenant, 'quote_ot', [greetingName(customer), order.order_number, vehicleText], token);
    }
    const sent = await deliverWhatsApp({ tenantId, to: phone, body: message, template, userId: userId || null });
    const { waLink, ...rest } = waResponse(sent);
    return { ...rest, whatsapp_url: waLink || null, conversation_id: sent.conversation_id || null };
  } catch (err) {
    logger.warn(`[WhatsApp] Cotización OT tenant=${tenantId}: ${err.message}`);
    return waMe(FALLBACK.ERROR);
  }
}

const sendQuoteRequest = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const tenant_id = req.user.tenant_id;
    const order = await WorkOrder.findOne({ where: { id: req.params.id, tenant_id }, transaction });
    if (!order) {
      await transaction.rollback();
      return res.status(404).json({ success: false, message: 'Orden no encontrada' });
    }

    const pendingItems = await WorkOrderItem.findAll({
      where: { work_order_id: order.id, approval_status: 'pendiente', quote_request_id: null },
      transaction,
    });
    if (pendingItems.length === 0) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'No hay ítems pendientes de enviar a cotizar' });
    }

    // Una sola ronda por OT: si ya existe una (de un envío anterior, ya
    // respondida o no), los ítems nuevos se suman ahí en vez de abrir un
    // bloque aparte -- evita que el cliente (y el taller) tengan que leer
    // varias secciones de cotización para la misma OT. Se toma la más
    // antigua por si quedaron varias de antes de este cambio.
    let quoteRequest = await WorkOrderQuoteRequest.findOne({
      where: { work_order_id: order.id, tenant_id },
      order: [['created_at', 'ASC']],
      transaction,
    });

    if (quoteRequest) {
      // Reabrir la ronda: los ítems ya decididos en rondas previas (aprobado/
      // rechazado) no se toca acá, solo se suman los 'pendiente' nuevos.
      // staff_seen_at se limpia para que la próxima respuesta del cliente
      // vuelva a aparecer en la bandeja de notificaciones del taller.
      await quoteRequest.update({ status: 'enviada', sent_at: new Date(), staff_seen_at: null }, { transaction });
    } else {
      quoteRequest = await WorkOrderQuoteRequest.create({
        tenant_id,
        work_order_id: order.id,
        status: 'enviada',
      }, { transaction });
    }

    await WorkOrderItem.update(
      { quote_request_id: quoteRequest.id },
      { where: { id: pendingItems.map(i => i.id) }, transaction }
    );

    // Reusar/crear share_token de la OT (mismo patrón que generateShareToken/sendWhatsApp).
    // `order` ya viene del ORM (schema-aware) -- evita el SQL crudo sin
    // calificar schema que antes siempre resolvía contra "public".
    let token = order.share_token;
    if (!token) {
      token = require('crypto').randomUUID();
      await order.update({ share_token: token }, { transaction });
    }

    const customer = await Customer.findOne({ where: { id: order.customer_id }, transaction });

    const frontendUrl = process.env.FRONTEND_URL || 'https://tu-app.vercel.app';
    const shareUrl = `${frontendUrl}/ot/${token}`;
    const itemsSummary = presentComboLines(pendingItems, i => ({ product_name: i.product_name, quantity: i.quantity, total: i.total }))
      .map(i => `• ${i.product_name} (${i.quantity} x ${i.total})`).join('\n');
    const message = `Hola! Tenemos una cotización pendiente de tu aprobación para la orden ${order.order_number}:\n${itemsSummary}\n\nRevísala y apruébala aquí:\n${shareUrl}`;

    await transaction.commit();

    res.status(201).json({
      success: true,
      message: 'Cotización enviada',
      data: {
        quote_request_id: quoteRequest.id,
        share_url: shareUrl,
        ...await quoteWhatsApp({ tenantId: tenant_id, order, customer, message, token, userId: req.user?.id }),
        items_count: pendingItems.length,
      },
    });
  } catch (error) {
    await transaction.rollback();
    logger.error('Error enviando cotización:', error);
    res.status(500).json({ success: false, message: 'Error al enviar la cotización' });
  }
};

/**
 * POST /work-orders/:id/quote-requests/:quoteRequestId/resend
 * Regenera el link/mensaje de WhatsApp de una ronda que sigue 'enviada'
 * (el cliente no respondió o no vio el mensaje). No crea una ronda nueva ni
 * toca los ítems -- son los mismos, solo se reenvía la notificación. Antes
 * de esto no había forma de volver a contactar al cliente por una ronda que
 * quedó colgada, ni de ver qué ítems seguían pendientes de esa ronda.
 */
const resendQuoteRequest = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const order = await WorkOrder.findOne({ where: { id: req.params.id, tenant_id } });
    if (!order) return res.status(404).json({ success: false, message: 'Orden no encontrada' });

    const quoteRequest = await WorkOrderQuoteRequest.findOne({
      where: { id: req.params.quoteRequestId, work_order_id: order.id, tenant_id },
    });
    if (!quoteRequest) return res.status(404).json({ success: false, message: 'Cotización no encontrada' });
    if (quoteRequest.status !== 'enviada') {
      return res.status(400).json({ success: false, message: 'Esta cotización ya fue respondida y no se puede reenviar' });
    }

    // Solo los 'pendiente' -- si la ronda se reabrió sumando ítems nuevos,
    // los ya decididos en un envío anterior no hacen parte de lo que el
    // cliente todavía tiene que revisar.
    const items = await WorkOrderItem.findAll({
      where: { quote_request_id: quoteRequest.id, approval_status: 'pendiente' },
    });

    let token = order.share_token;
    if (!token) {
      token = require('crypto').randomUUID();
      await order.update({ share_token: token });
    }

    const customer = await Customer.findOne({ where: { id: order.customer_id } });

    const frontendUrl = process.env.FRONTEND_URL || 'https://tu-app.vercel.app';
    const shareUrl = `${frontendUrl}/ot/${token}`;
    const itemsSummary = presentComboLines(items, i => ({ product_name: i.product_name, quantity: i.quantity, total: i.total }))
      .map(i => `• ${i.product_name} (${i.quantity} x ${i.total})`).join('\n');
    const message = `Hola! Recordatorio: sigue pendiente tu aprobación para la orden ${order.order_number}:\n${itemsSummary}\n\nRevísala y apruébala aquí:\n${shareUrl}`;

    // No se toca `status` ni `quote_request_id` de los ítems -- sigue siendo
    // la misma ronda, solo se refresca `sent_at` para reflejar el reenvío.
    await quoteRequest.update({ sent_at: new Date() });

    res.json({
      success: true,
      message: 'Cotización reenviada',
      data: {
        quote_request_id: quoteRequest.id,
        share_url: shareUrl,
        ...await quoteWhatsApp({ tenantId: tenant_id, order, customer, message, token, userId: req.user?.id }),
        items_count: items.length,
      },
    });
  } catch (error) {
    logger.error('Error reenviando cotización:', error);
    res.status(500).json({ success: false, message: 'Error al reenviar la cotización' });
  }
};

/**
 * POST /work-orders/:id/quote-requests/:quoteRequestId/apply
 * Descuenta inventario de los ítems 'aprobado' de esa ronda que todavía no
 * se hayan aplicado — recién en este momento se toca inventario, nunca
 * antes (ver applyItemStockMovement / diseño en addItem).
 */
const applyApprovedItems = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const tenant_id = req.user.tenant_id;
    const order = await WorkOrder.findOne({ where: { id: req.params.id, tenant_id }, transaction });
    if (!order) {
      await transaction.rollback();
      return res.status(404).json({ success: false, message: 'Orden no encontrada' });
    }

    const quoteRequest = await WorkOrderQuoteRequest.findOne({
      where: { id: req.params.quoteRequestId, work_order_id: order.id },
      transaction,
    });
    if (!quoteRequest) {
      await transaction.rollback();
      return res.status(404).json({ success: false, message: 'Cotización no encontrada' });
    }

    const items = await WorkOrderItem.findAll({
      where: { quote_request_id: quoteRequest.id, approval_status: 'aprobado', inventory_movement_id: null },
      transaction,
    });

    let applied = 0;
    for (const item of items) {
      if (item.item_type !== 'repuesto') continue; // servicio/mano_obra no descuenta inventario
      const product = await Product.findByPk(item.product_id, { transaction });
      if (!product || !product.track_inventory) continue;
      await applyItemStockMovement(item, order, product, tenant_id, req.user.id, transaction);
      applied += 1;
    }

    await transaction.commit();
    res.json({ success: true, message: `${applied} ítem(s) aplicado(s) — inventario descontado`, data: { applied } });
  } catch (error) {
    await transaction.rollback();
    logger.error('Error aplicando ítems aprobados:', error);
    res.status(500).json({ success: false, message: error.message || 'Error al aplicar los ítems aprobados' });
  }
};

/**
 * POST /public/work-orders/:token/quote-requests/:quoteRequestId/respond
 * Endpoint PÚBLICO (sin autenticación) — el cliente aprueba/rechaza los
 * ítems de la ronda activa. Bloqueo total: si la ronda ya no está en
 * 'enviada', se rechaza con 409 sin tocar nada (protege contra doble envío,
 * reintento, o reabrir un link viejo).
 */
const respondQuoteRequest = async (req, res) => {
  const { token, quoteRequestId } = req.params;
  const { approvals, approved_by_name, approved_by_document } = req.body;

  if (!approved_by_name || !approved_by_document) {
    return res.status(400).json({ success: false, message: 'Nombre y documento son requeridos para responder' });
  }
  if (!Array.isArray(approvals) || approvals.length === 0) {
    return res.status(400).json({ success: false, message: 'No se recibió ninguna decisión' });
  }

  // Resolver a qué schema pertenece esta OT ANTES de abrir la transacción --
  // mismo problema que getPublicOrder: sin esto, todo el resto asumía
  // "public" y nunca encontraba nada para un tenant ya cortado.
  let resolved;
  try {
    resolved = await resolveWorkOrderSchemaByToken(token);
  } catch {
    return res.status(503).json({ success: false, message: 'Función no disponible aún' });
  }
  if (!resolved) {
    return res.status(404).json({ success: false, message: 'Orden no encontrada o enlace inválido' });
  }

  return runWithTenantSchema(resolved.schemaName, () =>
    respondQuoteRequestBody({ orderId: resolved.orderId, quoteRequestId, approvals, approved_by_name, approved_by_document, req, res })
  );
};

async function respondQuoteRequestBody({ orderId, quoteRequestId, approvals, approved_by_name, approved_by_document, req, res }) {
  const transaction = await sequelize.transaction();
  try {
    const order = { id: orderId };

    // Bloqueo total: si la ronda ya fue respondida, no se acepta un segundo envío.
    const quoteRequest = await WorkOrderQuoteRequest.findOne({
      where: { id: quoteRequestId, work_order_id: order.id },
      transaction,
    });
    if (!quoteRequest || quoteRequest.status !== 'enviada') {
      await transaction.rollback();
      return res.status(409).json({ success: false, message: 'Esta cotización ya fue respondida anteriormente' });
    }

    // Un combo resumido se aprueba/rechaza como una sola línea (id
    // `combo:<groupId>`, ver presentComboLines): aplica a todos sus componentes.
    const roundItems = await WorkOrderItem.findAll({
      where: { work_order_id: order.id, quote_request_id: quoteRequestId },
      attributes: ['id', 'combo_group_id'],
      transaction,
    });
    approvals = expandComboApprovals(approvals, roundItems);

    for (const a of approvals) {
      await WorkOrderItem.update(
        {
          approval_status: a.approved ? 'aprobado' : 'rechazado',
          rejection_reason: a.approved ? null : (a.rejection_reason || null),
        },
        { where: { id: a.item_id, work_order_id: order.id, quote_request_id: quoteRequestId }, transaction }
      );
    }

    await quoteRequest.update(
      {
        status: 'respondida',
        responded_at: new Date(),
        approved_by_name,
        approved_by_document,
        approved_ip: req.ip,
      },
      { transaction }
    );

    // Recalcular totales de la OT — los ítems recién aprobados ahora sí
    // cuentan en lo que se factura (ver calcTotals).
    const fullOrder = await WorkOrder.findByPk(order.id, { transaction });
    const allItems = await WorkOrderItem.findAll({ where: { work_order_id: order.id }, transaction });
    const { subtotal, tax_amount } = calcTotals(allItems);
    const disc = resolveDiscountAmount(fullOrder, subtotal + tax_amount);
    await fullOrder.update({ subtotal, tax_amount, discount_amount: disc, total_amount: subtotal + tax_amount - disc }, { transaction });

    await transaction.commit();

    // Notificar en vivo al taller (staff conectado al namespace /quotes)
    try {
      const { emitQuoteApproved } = require('../../services/quoteNotifications.socket');
      const anyApproved = approvals.some(a => a.approved);
      const anyRejected = approvals.some(a => !a.approved);
      emitQuoteApproved(fullOrder.tenant_id, {
        work_order_id: fullOrder.id,
        order_number: fullOrder.order_number,
        quote_request_id: quoteRequestId,
        approved_by_name,
        status: anyApproved && anyRejected ? 'parcial' : anyApproved ? 'aprobada' : 'rechazada',
        total_amount: fullOrder.total_amount,
      });
    } catch (e) {
      logger.error('Error emitiendo notificación de cotización aprobada:', e);
    }
    // Pantalla de taller: suena y quita el "Esperando aprobación" de la tarjeta.
    require('../../services/workshop/workshopBoard.service')
      .notifyOrder(fullOrder, 'quote')
      .catch((e) => logger.warn(`[workshop-board] aviso de cotización: ${e.message}`));

    res.json({ success: true, message: 'Respuesta registrada correctamente' });
  } catch (error) {
    await transaction.rollback();
    logger.error('Error en respondQuoteRequestBody:', error);
    res.status(500).json({ success: false, message: 'Error al procesar la respuesta' });
  }
}

// ── GENERATE REMISION ─────────────────────────────────────────────────────────

// Núcleo del cierre de una OT con remisión o factura. Recibe un objeto con
// la forma de un request ({ params: { id }, user, branch_id, body }) y
// devuelve { status, body } en vez de responder: así lo reutiliza la
// facturación de varias OT en una sola factura (pendingBilling.service.js).
async function generateSaleCore(req) {
  const reply = (status, body) => ({ status, body });
  const transaction = await sequelize.transaction();
  try {
    const tenant_id = req.user.tenant_id;

    const order = await WorkOrder.findOne({
      where: { id: req.params.id, tenant_id },
      include: [
        { model: WorkOrderItem, as: 'items' },
        { model: Vehicle,       as: 'vehicle' },
        { model: Customer,      as: 'customer' },
        { model: Customer,      as: 'driver', required: false },
        { model: User,          as: 'technician', attributes: ['id', 'first_name', 'last_name'], required: false },
      ],
      transaction,
    });

    if (!order) { await transaction.rollback(); return reply(404, { success: false, message: 'Orden no encontrada' }); }
    if (order.sale_id) { await transaction.rollback(); return reply(400, { success: false, message: 'Esta OT ya tiene un documento generado' }); }
    if (!['listo', 'entregado'].includes(order.status)) {
      await transaction.rollback();
      return reply(400, { success: false, message: 'La OT debe estar en estado "listo" para generar el documento' });
    }
    if (!order.items || order.items.length === 0) {
      await transaction.rollback();
      return reply(400, { success: false, message: 'La OT no tiene ítems' });
    }

    // Solo los ítems 'aprobado' se facturan -- uno 'rechazado' no se cobra y uno
    // 'pendiente' todavía no tiene luz verde del cliente (mismo criterio que
    // calcTotals). Sin este filtro, generateSale copiaba TODOS los ítems al
    // documento pero el total venía de order.total_amount (que ya los excluía),
    // dejando remisiones/facturas con ítems visibles pero total en 0.
    const billableItems = order.items.filter(i => (i.approval_status || 'aprobado') === 'aprobado');
    if (billableItems.length === 0) {
      await transaction.rollback();
      return reply(400, { success: false, message: 'La OT no tiene ítems aprobados para facturar' });
    }

    // Tipo de documento: factura o remisión (el frontend pregunta al usuario)
    const { document_type = 'remision' } = req.body;
    if (!['factura', 'remision'].includes(document_type)) {
      await transaction.rollback();
      return reply(400, { success: false, message: 'document_type debe ser "factura" o "remision"' });
    }

    // Si se va a facturar, el cliente debe tener ciudad DIVIPOLA y tipo de
    // identificación -- se valida ANTES de consumir el consecutivo DIAN de
    // abajo, para no quemar numeración en un intento que de todas formas no
    // se puede transmitir bien (mismo criterio que sales.controller.js#confirm
    // y dianService.js). Antes de este chequeo, este flujo ni siquiera
    // copiaba estos campos al Sale generado -- ver customer_city_code etc.
    // más abajo en Sale.create.
    if (document_type === 'factura') {
      const { checkReadiness } = require('../../services/dian/customerDianReadiness');
      const { ready, missing } = checkReadiness({
        customer_city_code: billingCustomer(order)?.city_code,
        customer_document_type: billingCustomer(order)?.document_type,
      });
      if (!ready) {
        await transaction.rollback();
        return reply(422, {
          success: false,
          code: 'DIAN_CUSTOMER_INCOMPLETE',
          message: `No se puede facturar: falta ${missing.map(m => m.label).join(', ')} en la ficha del cliente. Complétala e intenta de nuevo.`,
          customerId: billingCustomerId(order),
          missingFields: missing.map(m => m.key),
        });
      }
    }

    // Número del documento
    // Sede del documento: la del request (branchMiddleware); si no hay --
    // super_admin -- la de la bodega de la OT o la principal del tenant.
    // Misma regla que usa dianService al numerar, para que la resolución
    // con la que se valida acá sea la misma con la que se envía.
    const saleBranchId = req.branch_id
      || await dianService.resolveDocumentBranchId({ warehouse_id: order.warehouse_id }, tenant_id, transaction);
    let sale_number;
    if (document_type === 'factura') {
      // Usar resolución DIAN activa del tenant
      // Mismo criterio que generateSaleNumber en sales.controller.js: el
      // sale_number es PROVISIONAL (consecutivo actual, sin consumirlo); el
      // número definitivo lo toma dianService.sendInvoiceToDian con lock al
      // enviar (getNextConsecutive). Antes este flujo hacía current_number + 1,
      // lo guardaba sin lock y con otro formato (padStart), y luego el envío
      // a la DIAN volvía a incrementar -> cada factura de OT se saltaba un
      // número y el sale_number no coincidía con el dian_invoice_number.
      const { DianResolution } = require('../../models');
      const resolution = await DianResolution.findOne({
        where: { tenant_id, branch_id: saleBranchId || null, is_active: true, document_type: 'invoice' },
        order: [['is_test', 'ASC'], ['created_at', 'DESC']], // producción primero
        transaction,
      });
      if (!resolution) {
        await transaction.rollback();
        return reply(400, { success: false, message: 'No hay resolución DIAN activa para generar facturas. Configure la resolución en ajustes DIAN.' });
      }
      // Siguiente provisional libre: otra factura aún sin enviar puede tener
      // ya este mismo número (ver nextFreeSaleNumber).
      const { nextFreeSaleNumber } = require('../sales/sales.controller');
      sale_number = await nextFreeSaleNumber(tenant_id, resolution.prefix, Number(resolution.current_number), transaction);
    } else {
      // Mismo consecutivo REM que Ventas: salta también los REM de remisiones
      // ya convertidas a factura (guardados en remision_number).
      const { generateSaleNumber } = require('../sales/sales.controller');
      sale_number = await generateSaleNumber(tenant_id, 'remision', transaction);
    }

    const customer     = billingCustomer(order); // conductor, si la OT tiene uno distinto al propietario
    const customerName = customer
      ? (customer.business_name || `${customer.first_name} ${customer.last_name}`)
      : 'Cliente General';

    // Recalculado desde billableItems (no desde order.total_amount) para que el
    // documento generado sea consistente con los ítems que realmente copia.
    let { subtotal: saleSubtotal, tax_amount: saleTaxAmount } = calcTotals(billableItems);
    const saleDiscount = parseFloat(order.discount_amount) || 0;

    // Líneas del documento (copia de los ítems facturables de la OT). En una
    // factura AIU quedan como costo directo sin IVA y A, I, U + IVA sobre la
    // Utilidad se calculan aparte -- ver services/sales/aiu.service.js.
    const saleLines = billableItems.map((item) => ({
      item,
      // Tipo de venta (bienes / servicios): las retenciones estimadas tienen
      // base mínima y tarifa distintas para cada uno.
      item_type: item.item_type === 'servicio' ? 'service' : item.item_type === 'free_line' ? 'free_line' : 'product',
      tax_percentage: item.tax_percentage,
      tax_amount: item.tax_amount,
      subtotal: item.subtotal,
      total: item.total,
    }));
    const tenantTaxConfig = (await Tenant.findByPk(tenant_id, { attributes: ['tax_config'], transaction }))?.tax_config || {};
    const aiuService = require('../../services/sales/aiu.service');
    let aiu = null;
    let aiuResult = null;
    try {
      aiu = aiuService.resolveAiu(req.body, tenantTaxConfig);
    } catch (aiuErr) {
      await transaction.rollback();
      return res.status(aiuErr.statusCode || 400).json({ success: false, message: aiuErr.message });
    }
    if (aiu) {
      if (saleDiscount > 0) {
        await transaction.rollback();
        return reply(400, { success: false, message: 'Una factura AIU no admite el descuento general de la OT: quítelo o aplíquelo en los ítems' });
      }
      aiuResult = aiuService.applyAiu(saleLines, aiu);
      saleSubtotal = aiuResult.subtotal;
      saleTaxAmount = aiuResult.iva;
    }
    const saleTotalAmount = Math.max(0, saleSubtotal + saleTaxAmount - saleDiscount);

    // Retenciones que practicará el cliente y desglose de impuestos (mismo
    // cálculo que sales.controller.js#create; antes este flujo no lo hacía).
    const taxService = require('../../services/taxService');
    let retentions = { retefuente: { rate: 0, amount: 0 }, reteiva: { rate: 0, amount: 0 }, reteica: { rate: 0, amount: 0 }, total: 0 };
    if (customer) {
      retentions = aiuResult
        ? taxService.calculateRetentions(aiuService.aiuTaxLines(aiuResult, aiu), tenantTaxConfig, taxService.customerRetentionConfig(customer), 'sale', aiuService.aiuRetentionBases(aiuResult, aiu))
        : taxService.calculateRetentions(saleLines, tenantTaxConfig, taxService.customerRetentionConfig(customer));
    }
    // El descuento de la OT se resta después de impuestos: baja la base de las retenciones.
    retentions = taxService.scaleRetentions(retentions, saleSubtotal + saleTaxAmount, saleTotalAmount < saleSubtotal + saleTaxAmount ? saleSubtotal + saleTaxAmount - saleTotalAmount : 0);
    const tax_breakdown = taxService.buildTaxBreakdown(aiuResult ? [...saleLines, ...aiuService.aiuTaxLines(aiuResult, aiu)] : saleLines, retentions);

    // Abonos cobrados en la OT: pasan a la venta como pagos ya recibidos
    // (antes la venta nacía debiendo el total y los abonos desaparecían del
    // flujo de caja, que deja de leer la OT cuando tiene sale_id). Los que
    // ya tienen asiento propio (generateWorkOrderPaymentEntry, 2805) se
    // cruzan contra Anticipos en el asiento de la venta; los anteriores a
    // ese asiento se contabilizan ahí mismo como cobro a caja/bancos.
    // Lo que exceda el total facturado queda como anticipo del cliente.
    // Los abonos viejos sin payment_id reciben uno (se guarda también en la
    // OT para poder reabrirlos si la OT se reversa).
    const woHistory = (order.payment_history || []).map((p) => (p.payment_id ? p : { ...p, payment_id: require('crypto').randomUUID() }));
    const accountedIds = await woPayments.accountedPaymentIds(tenant_id, woHistory.map((p) => p.payment_id), transaction);
    let leftToBill = saleTotalAmount;
    const transferredPayments = [];
    const excessPortions = [];
    const updatedWoHistory = woHistory.map((p) => {
      const available = woPayments.transferableAmount(p);
      if (available <= 0) return p;
      const accounted = accountedIds.has(p.payment_id);
      const inSale = woPayments.round2(Math.min(available, Math.max(leftToBill, 0)));
      leftToBill = woPayments.round2(leftToBill - inSale);
      if (inSale > 0) {
        const { moved_to_advance_amount, ...rest } = p;
        transferredPayments.push({ ...rest, amount: inSale, source: 'work_order', work_order_id: order.id, in_sale_entry: true, advance_accounted: accounted });
      }
      const excess = woPayments.round2(available - inSale);
      if (excess <= 0) return p;
      if (!billingCustomerId(order)) {
        logger.warn(`[workOrders] OT ${order.order_number}: abono ${p.payment_id} excede lo facturado en ${excess} y la OT no tiene cliente para dejarlo como anticipo`);
        return p;
      }
      excessPortions.push({ payment: p, amount: excess, accounted });
      return { ...p, moved_to_advance_amount: woPayments.round2(Number(p.moved_to_advance_amount || 0) + excess) };
    });
    const salePaid = woPayments.round2(transferredPayments.reduce((sum, p) => sum + p.amount, 0));
    const woMethods = [...new Set(transferredPayments.map((p) => p.method).filter(Boolean))];

    const sale = await Sale.create({
      tenant_id,
      branch_id: saleBranchId || null,
      sale_number,
      document_type,
      customer_id:      billingCustomerId(order),
      customer_name:    customerName,
      customer_phone:   customer?.phone  || null,
      customer_email:   customer?.email  || null,
      customer_tax_id:  customer?.tax_id || null,
      customer_address: customer?.address || null,
      // Antes ausentes -- sin esto, una factura generada desde el cierre de
      // una OT siempre caía al fallback hardcodeado de Bogotá/Cundinamarca
      // en dianKitAdapter, sin importar los datos reales del cliente.
      customer_city_code:        customer?.city_code || null,
      customer_city_name:        customer?.city || null,
      customer_department_name:  customer?.state || null,
      customer_document_type:    customer?.document_type || null,
      vehicle_plate:    order.vehicle?.plate || null,
      vehicle_brand:    order.vehicle?.brand || null,
      vehicle_model:    order.vehicle?.model || null,
      vehicle_year:     order.vehicle?.year  || null,
      vehicle_color:    order.vehicle?.color || null,
      mileage:          order.mileage_in || null,
      technician_id:    order.technician_id || null,
      technician_name:  order.technician
        ? [order.technician.first_name, order.technician.last_name].filter(Boolean).join(' ')
        : null,
      warehouse_id:     order.warehouse_id,
      subtotal:         saleSubtotal,
      tax_amount:       saleTaxAmount,
      discount_amount:  order.discount_amount || 0,
      total_amount:     saleTotalAmount,
      status:           'pending',
      paid_amount:      salePaid,
      payment_status:   salePaid <= 0 ? 'pending' : (salePaid >= saleTotalAmount - 0.01 ? 'paid' : 'partial'),
      payment_method:   woMethods.length === 1 ? woMethods[0] : (woMethods.length > 1 ? 'mixed' : null),
      // Contado si los abonos de la OT cubren el total; si no, crédito con el
      // plazo enviado o el del cliente (XML DIAN + RADIAN, ver paymentTerms.service.js).
      ...require('../../services/sales/paymentTerms.service').resolvePaymentTerms({
        total: saleTotalAmount,
        settled: salePaid,
        creditDays: req.body.credit_days,
        paymentTerms: customer?.payment_terms,
      }),
      payment_history:  transferredPayments,
      dian_status:      document_type === 'factura' ? 'pending' : 'not_applicable',
      notes: `Generada desde OT ${order.order_number}${order.work_performed ? '. ' + order.work_performed : ''}`.trim(),
      created_by: req.user.id,
      retefuente_rate:   retentions.retefuente.rate,
      retefuente_amount: retentions.retefuente.amount,
      reteiva_rate:      retentions.reteiva.rate,
      reteiva_amount:    retentions.reteiva.amount,
      reteica_rate:      retentions.reteica.rate,
      reteica_amount:    retentions.reteica.amount,
      total_retentions:  retentions.total,
      tax_breakdown,
      ...(aiuResult ? aiuResult.fields : {}),
    }, { transaction });

    // Ítems de la venta + movimientos de inventario (solo los aprobados/facturables)
    for (const line of saleLines) {
      const { item } = line;
      // Obtener costo actual del producto si es un producto con inventario
      let unit_cost = 0;
      let product = null;
      if (item.product_id) {
        product = await Product.findOne({ where: { id: item.product_id, tenant_id }, transaction });
        unit_cost = product?.average_cost || 0;
      }

      // Fase 0 (corrección de doble descuento, H2): si el ítem ya tiene
      // inventory_movement_id, addItem() ya descontó el stock cuando el
      // repuesto se agregó a la OT (ver applyItemStockMovement) -- crear otro
      // movimiento de salida acá lo descontaría por segunda vez, y si la OT
      // consumió las últimas unidades esto hacía fallar la remisión con
      // "Stock insuficiente" contra un current_stock que ya había bajado de
      // más. Se reutiliza el costo del movimiento original para que el costo
      // de venta del SaleItem coincida con el que ya quedó en el kardex.
      let originalMovement = null;
      if (item.inventory_movement_id) {
        originalMovement = await InventoryMovement.findOne({
          where: { id: item.inventory_movement_id, tenant_id },
          transaction,
        });
        if (originalMovement) unit_cost = parseFloat(originalMovement.unit_cost) || unit_cost;
      }

      // WorkOrderItem.item_type usa su propio vocabulario ('repuesto',
      // 'servicio', 'mano_obra', 'free_line'); SaleItem.item_type es
      // 'product'/'service'/'free_line' y por defecto cae en 'product' si no
      // se especifica. Sin este mapeo, toda la mano de obra quedaba como
      // 'product' -- generateSaleEntry la acreditaba como ingreso de
      // mercancía (413501) en vez de ingreso por servicios (415595), e
      // inflaba productRevenue mientras sale_revenue_service/sale_cogs_service
      // nunca se usaban para nada generado desde Taller.
      const saleItemType = item.item_type === 'repuesto' ? 'product'
        : item.item_type === 'free_line' ? 'free_line'
        : 'service'; // 'servicio' / 'mano_obra'

      await SaleItem.create({
        tenant_id,
        sale_id:          sale.id,
        item_type:        saleItemType,
        product_id:       item.product_id,
        product_name:     item.product_name,
        product_sku:      item.product_sku,
        quantity:         item.quantity,
        unit_price:       item.unit_price,
        unit_cost,
        discount_percentage: 0,
        discount_amount:  0,
        tax_percentage:   line.tax_percentage,
        tax_amount:       line.tax_amount,
        subtotal:         line.subtotal,
        total:            line.total,
        technician_id:    item.technician_id || null,
        // Para descontar de la comisión de la OT lo devuelto sobre esta factura.
        work_order_item_id: item.id,
        ...pickComboFields(item),
      }, { transaction });

      // Crear movimiento de salida de inventario -- solo si este ítem todavía
      // no había descontado stock (ver nota arriba). Si ya lo hizo vía
      // addItem/applyItemStockMovement, el kardex ya refleja la salida y no
      // hay nada que validar ni descontar de nuevo.
      if (!item.inventory_movement_id && product && product.track_inventory && item.product_id) {
        // Validar stock si no permite negativos
        if (!product.allow_negative_stock) {
          const disponible = parseFloat(product.current_stock || 0);
          const solicitado = parseFloat(item.quantity);
          if (disponible < solicitado) {
            const { getEquivalentsWithStock } = require('../../utils/equivalenceHelper');
            const alternatives = await getEquivalentsWithStock(product.id, tenant_id);
            await transaction.rollback();
            return reply(400, {
              success: false,
              message: `Stock insuficiente para ${product.name}: disponible ${disponible}, solicitado ${solicitado}`,
              alternatives,
            });
          }
        }

        await createMovement({
          tenant_id,
          movement_type:   'salida',
          movement_reason: 'sale',
          reference_type:  'sale',
          reference_id:    sale.id,
          product_id:      item.product_id,
          warehouse_id:    order.warehouse_id || null,
          quantity:        item.quantity,
          unit_cost,
          user_id:         req.user.id,
          movement_date:   new Date().toISOString().split('T')[0],
          notes:           `Remisión ${sale_number} - OT ${order.order_number}`,
        }, transaction);
      }
    }

    const excessAdvances = await woPayments.moveToAdvances({
      order,
      portions: excessPortions,
      tenantId: tenant_id,
      userId: req.user.id,
      branchId: saleBranchId,
      reason: `Excedente de abonos de la OT ${order.order_number} sobre lo facturado en ${sale_number}`,
      transaction,
    });

    // Vincular y cerrar OT
    await order.update({
      sale_id: sale.id, status: 'entregado', delivered_at: new Date(), payment_history: updatedWoHistory,
      // Sin lo que pasó a anticipo (excedente): así, si la OT se reversa, su saldo vuelve a ser real.
      paid_amount: woPayments.round2(updatedWoHistory.reduce((sum, p) => sum + woPayments.transferableAmount(p), 0)),
    }, { transaction });

    await transaction.commit();

    if (excessAdvances.length) {
      setImmediate(() => woPayments.generateMovedAdvanceEntries(excessAdvances, tenant_id, req.user.id));
    }

    await generateMaintenanceRecordsSafe(order.id, tenant_id);

    // Asiento contable en borrador (no bloqueante: si falla, solo se loguea).
    // Mismo patrón que sales.controller.js#update — antes de este fix, las
    // remisiones/facturas generadas desde el cierre de una OT nunca pasaban
    // por acá y quedaban sin asiento, descuadrando el libro diario contra
    // las ventas reales del taller.
    setImmediate(async () => {
      try {
        const { generateSaleEntry } = require('../../services/accounting/autoEntries.service');
        const finalSaleForAccounting = await Sale.findByPk(sale.id, { include: [{ model: SaleItem, as: 'items' }] });
        await generateSaleEntry(finalSaleForAccounting, finalSaleForAccounting.items, tenant_id, req.user.id);
      } catch (err) {
        logger.warn(`[accounting] Error generando asiento de venta ${sale.id} (desde cierre de OT ${order.id}): ${err.message}`);
      }
    });

    // Factura electrónica: envío a la DIAN en segundo plano, igual que
    // sales.controller.js#confirm (antes una factura generada desde la OT
    // nunca se enviaba sola -- quedaba 'pending' hasta el envío manual).
    if (document_type === 'factura') {
      setImmediate(async () => {
        try {
          const finalSale = await Sale.findByPk(sale.id, { include: [{ model: SaleItem, as: 'items' }] });
          const tenant = await Tenant.findByPk(tenant_id);
          await dianService.sendInvoiceToDian(finalSale, tenant);
        } catch (err) {
          logger.error(`[DIAN] Error async al enviar factura ${sale.sale_number} (desde cierre de OT ${order.id}):`, err.message);
        }
      });
    }

    return reply(201, {
      success: true,
      message: document_type === 'factura' ? 'Factura generada; se está enviando a la DIAN' : 'Remisión generada exitosamente',
      data: { sale_id: sale.id, sale_number: sale.sale_number, total_amount: sale.total_amount },
    });
  } catch (error) {
    if (!transaction.finished) await transaction.rollback();
    logger.error('Error generando remisión desde OT:', error);
    return reply(500, { success: false, message: 'Error al generar la remisión' });
  }
}

const generateSale = async (req, res) => {
  const result = await generateSaleCore(req);
  res.status(result.status).json(result.body);
};


// ── UPLOAD PHOTOS ─────────────────────────────────────────────────────────────

/**
 * El upload de archivos (multer/busboy, ver workOrders.routes.js) corre entre
 * tenantMiddleware y este controller, y rompe la propagación del
 * AsyncLocalStorage que tenantMiddleware usa para fijar el schema del
 * tenant (ver tenantContext.js) -- para cuando este handler arranca,
 * getCurrentSchema() ya da undefined y WorkOrder.findOne cae silenciosamente
 * a `public` en vez del schema real del tenant, así que nunca encuentra la
 * OT (404 "Orden no encontrada" aunque la OT sí exista). Mismo bug ya visto
 * y resuelto en invoiceImport.controller.js -- mismo fix: re-fijar el
 * contexto acá con el schema_name que tenantMiddleware ya dejó en req.tenant.
 */
const uploadPhotos = async (req, res) => {
  if (req.tenant?.schema_name) {
    return runWithTenantSchema(req.tenant.schema_name, () => uploadPhotosInner(req, res));
  }
  return uploadPhotosInner(req, res);
};

const uploadPhotosInner = async (req, res) => {
  try {
    const { phase } = req.params;
    if (!['in', 'out'].includes(phase))
      return res.status(400).json({ success: false, message: 'Fase inválida. Usa "in" o "out"' });

    const order = await WorkOrder.findOne({ where: { id: req.params.id, tenant_id: req.user.tenant_id } });
    if (!order) return res.status(404).json({ success: false, message: 'Orden no encontrada' });
    if (!req.files || req.files.length === 0)
      return res.status(400).json({ success: false, message: 'No se recibieron archivos' });

    const useCloudinary =
      process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET;

    const newPhotos = [];

    for (const file of req.files) {
      if (useCloudinary) {
        const cloudinary = require('cloudinary').v2;
        cloudinary.config({
          cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
          api_key:    process.env.CLOUDINARY_API_KEY,
          api_secret: process.env.CLOUDINARY_API_SECRET,
        });
        const result = await new Promise((resolve, reject) => {
          const stream = cloudinary.uploader.upload_stream(
            { folder: `workshop/${order.tenant_id}/${order.id}`, resource_type: 'auto' },
            (err, r) => (err ? reject(err) : resolve(r))
          );
          stream.end(file.buffer);
        });
        newPhotos.push({ url: result.secure_url, public_id: result.public_id, caption: '', type: file.mimetype?.startsWith('video') ? 'video' : 'image' });
      } else {
        const path  = require('path');
        const fs    = require('fs');
        const dir   = path.join(__dirname, '../../../uploads/workshop');
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const filename = `wo-${Date.now()}-${file.originalname}`;
        fs.writeFileSync(path.join(dir, filename), file.buffer);
        newPhotos.push({ url: `/uploads/workshop/${filename}`, public_id: filename, caption: '', type: file.mimetype?.startsWith('video') ? 'video' : 'image' });
      }
    }

    const field    = phase === 'in' ? 'photos_in' : 'photos_out';
    const existing = order[field] || [];
    await order.update({ [field]: [...existing, ...newPhotos] });

    res.json({ success: true, message: `${newPhotos.length} foto(s) subida(s)`, data: newPhotos });
  } catch (error) {
    logger.error('Error subiendo fotos OT:', error);
    res.status(500).json({ success: false, message: 'Error al subir fotos' });
  }
};

// ── DELETE PHOTO ──────────────────────────────────────────────────────────────

const deletePhoto = async (req, res) => {
  try {
    const { phase, photoIndex } = req.params;
    const order = await WorkOrder.findOne({ where: { id: req.params.id, tenant_id: req.user.tenant_id } });
    if (!order) return res.status(404).json({ success: false, message: 'Orden no encontrada' });

    const field  = phase === 'in' ? 'photos_in' : 'photos_out';
    const photos = [...(order[field] || [])];
    const idx    = parseInt(photoIndex);
    if (idx < 0 || idx >= photos.length)
      return res.status(400).json({ success: false, message: 'Índice de foto inválido' });

    const removed = photos.splice(idx, 1)[0];

    if (removed.url?.includes('cloudinary') && removed.public_id) {
      const cloudinary = require('cloudinary').v2;
      await cloudinary.uploader.destroy(removed.public_id).catch(() => {});
    } else if (removed.url?.startsWith('/uploads/')) {
      const path = require('path');
      const fs   = require('fs');
      const filePath = path.join(__dirname, '../../../', removed.url);
      fs.unlink(filePath, () => {}); // best-effort, no romper si falta
    }

    await order.update({ [field]: photos });
    res.json({ success: true, message: 'Foto eliminada' });
  } catch (error) {
    logger.error('Error eliminando foto OT:', error);
    res.status(500).json({ success: false, message: 'Error al eliminar foto' });
  }
};


// ── TECHNICIAN PRODUCTIVITY ───────────────────────────────────────────────────

const productivity = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const { date_from, date_to } = req.query;

    const where = { tenant_id };
    if (date_from || date_to) {
      where.received_at = {};
      if (date_from) where.received_at[Op.gte] = new Date(date_from);
      if (date_to)   where.received_at[Op.lte] = new Date(date_to + 'T23:59:59');
    }
    // OT cerradas con remisión fuera, si están ocultas (utils/remisionVisibility.js)
    applyWorkOrderRemisionFilter(req, where);

    // Fetch all relevant orders with items and technician
    const orders = await WorkOrder.findAll({
      where,
      include: [
        { model: User,          as: 'technician', attributes: ['id', 'first_name', 'last_name'] },
        { model: WorkOrderItem, as: 'items',       attributes: ['id', 'item_type', 'total', 'tax_amount'] },
      ],
    });

    // Group by technician
    const map = {};

    for (const o of orders) {
      const techId   = o.technician_id || '__unassigned__';
      const techName = o.technician
        ? `${o.technician.first_name} ${o.technician.last_name}`
        : 'Sin asignar';

      if (!map[techId]) {
        map[techId] = {
          technician_id:      techId === '__unassigned__' ? null : techId,
          technician_name:    techName,
          total_orders:       0,
          completed_orders:   0,
          in_progress_orders: 0,
          total_revenue:      0,  // solo mano de obra (servicios)
          labor_revenue:      0,
        };
      }

      const entry = map[techId];
      entry.total_orders += 1;
      if (o.status === 'entregado') entry.completed_orders += 1;
      if (['en_proceso', 'en_espera', 'listo'].includes(o.status)) entry.in_progress_orders += 1;

      for (const item of (o.items || [])) {
        const itemTotal = parseFloat(item.total || 0);
        if (['service', 'servicio', 'mano_obra'].includes(item.item_type)) {
          entry.labor_revenue += itemTotal;
          entry.total_revenue += itemTotal;
        }
        // productos/repuestos no se suman a la productividad
      }
    }

    const result = Object.values(map).sort((a, b) => b.total_revenue - a.total_revenue);

    res.json({ success: true, data: result, period: { date_from, date_to } });
  } catch (error) {
    logger.error('Error en productividad técnicos:', error);
    res.status(500).json({ success: false, message: 'Error al calcular productividad' });
  }
};


// ── PAGOS / ABONOS ───────────────────────────────────────────────────────────

// Registrar un abono/pago parcial sobre la OT (antes de generar la remisión final)
const registerPayment = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const { id } = req.params;
    const tenant_id = req.user.tenant_id;
    const userId = req.user.id;
    const { amount, payment_method, payment_date, notes, bank_account_id } = req.body;

    if (!amount || parseFloat(amount) <= 0) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'El monto debe ser mayor a 0' });
    }

    // SELECT FOR UPDATE: evita que dos pagos concurrentes lean el mismo paid_amount
    const order = await WorkOrder.findOne({
      where: { id, tenant_id },
      lock: transaction.LOCK.UPDATE,
      transaction,
    });
    if (!order) {
      await transaction.rollback();
      return res.status(404).json({ success: false, message: 'Orden no encontrada' });
    }
    if (order.status === 'cancelado') {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'No se puede registrar un pago en una OT cancelada' });
    }
    // Ya facturada: el cobro va contra la venta (cartera), no contra la OT --
    // un abono acá quedaría en 2805 sin cruzarse nunca con la factura.
    if (order.sale_id) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'Esta OT ya tiene documento generado: registra el pago en la venta' });
    }

    const total = parseFloat(order.total_amount || 0);
    const alreadyPaid = parseFloat(order.paid_amount || 0);
    const remaining = total - alreadyPaid;

    if (total > 0 && remaining <= 0) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'Esta orden ya está pagada en su totalidad' });
    }

    // Si aún no hay total_amount definido (OT sin ítems cerrados), se acepta el abono tal cual;
    // si sí hay total, se limita el monto al saldo pendiente para evitar sobrepagos.
    const effectiveAmount = total > 0 ? Math.min(parseFloat(amount), remaining) : parseFloat(amount);
    const paid_amount = alreadyPaid + effectiveAmount;

    let payment_status = 'pending';
    if (total > 0 && paid_amount >= total) payment_status = 'paid';
    else if (paid_amount > 0) payment_status = 'partial';

    // Cobrar un abono mueve dinero hoy: caja abierta, igual que los cobros
    // de ventas (solo para tenants con Tesorería activa).
    let openSession = null;
    const cashCheck = await resolvePaymentSession(tenant_id, req.branch_id, transaction);
    openSession = cashCheck.session;
    if (cashCheck.missing) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'No hay una caja abierta en esta sede. Abre la caja antes de registrar pagos.' });
    }

    const effectiveMethod = payment_method || 'cash';
    const selectedBankAccountId = await resolveSelectedBankAccountId(tenant_id, bank_account_id, effectiveMethod, transaction);
    const payment_id = require('crypto').randomUUID();
    const effectiveDate = payment_date || new Date();

    // Recibo real (antes era un 'REC-xxxxxx' armado con la hora, sin fila en
    // receipts ni consecutivo).
    const { generateReceiptNumber } = require('../../services/finance/receiptNumber.service');
    const { Receipt } = require('../../models');
    const receipt_number = await generateReceiptNumber(tenant_id, transaction);
    const customerName = order.customer_id
      ? await Customer.findOne({ where: { id: order.customer_id, tenant_id }, attributes: ['first_name', 'last_name', 'business_name'], transaction })
          .then((c) => c && (c.business_name || `${c.first_name || ''} ${c.last_name || ''}`.trim()))
      : null;
    await Receipt.create({
      tenant_id,
      branch_id: req.branch_id,
      receipt_number,
      source_type: 'work_order',
      source_id: order.id,
      payment_id,
      cash_session_id: openSession?.id || null,
      amount: effectiveAmount,
      method: effectiveMethod,
      payment_date: effectiveDate,
      reference: order.order_number,
      customer_name: customerName,
      created_by: userId,
    }, { transaction });

    const payment = {
      payment_id,
      date: effectiveDate,
      amount: effectiveAmount,
      method: effectiveMethod,
      bank_account_id: selectedBankAccountId,
      user_id: userId,
      notes: notes || null,
      cash_session_id: openSession?.id || null,
      branch_id: req.branch_id,
      receipt_number,
    };
    const payment_history = [...(order.payment_history || []), payment];

    await order.update(
      { paid_amount, payment_status, payment_history },
      { transaction }
    );

    await transaction.commit();

    // Asiento del abono (caja/bancos vs anticipos de clientes: todavía no hay
    // venta ni cartera), no bloqueante. Al facturar la OT, el asiento de la
    // venta cruza este anticipo (ver generateSale).
    setImmediate(async () => {
      try {
        const { generateWorkOrderPaymentEntry } = require('../../services/accounting/autoEntries.service');
        await generateWorkOrderPaymentEntry(payment, order, tenant_id, userId);
      } catch (err) {
        logger.warn(`[accounting] Error generando asiento de abono a OT ${order.id}: ${err.message}`);
      }
    });

    const updatedOrder = await WorkOrder.findOne({
      where: { id, tenant_id },
      attributes: WO_SAFE_ATTRS,
      include: [
        { model: Vehicle,  as: 'vehicle',    attributes: ['id', 'plate', 'brand', 'model', 'year', 'color'] },
        { model: Customer, as: 'customer',   attributes: ['id', 'first_name', 'last_name', 'business_name', 'phone'] },
      ],
    });

    res.json({
      success: true,
      message: 'Pago registrado exitosamente',
      data: { order: updatedOrder, payment_id, receipt_number, amount_applied: effectiveAmount, balance: total - paid_amount },
    });
  } catch (error) {
    if (transaction && !transaction.finished) await transaction.rollback();
    if (error.status === 400) return res.status(400).json({ success: false, message: error.message });
    logger.error('Error registrando pago de OT:', error);
    res.status(500).json({ success: false, message: 'Error registrando el pago' });
  }
};

// Historial de abonos de una OT
const getPaymentHistory = async (req, res) => {
  try {
    const { id } = req.params;
    const tenant_id = req.user.tenant_id;

    const order = await WorkOrder.findOne({
      where: { id, tenant_id },
      attributes: ['id', 'order_number', 'total_amount', 'paid_amount', 'payment_status', 'payment_history'],
    });
    if (!order) return res.status(404).json({ success: false, message: 'Orden no encontrada' });

    const balance = parseFloat(order.total_amount || 0) - parseFloat(order.paid_amount || 0);
    const paymentHistory = order.payment_history || [];

    // Enriquecer historial con nombre de usuario (una sola query)
    const userIds = [...new Set(paymentHistory.map(p => p.user_id).filter(Boolean))];
    const users = userIds.length > 0
      ? await User.findAll({ where: { id: userIds }, attributes: ['id', 'first_name', 'last_name'] })
      : [];
    const usersMap = Object.fromEntries(users.map(u => [u.id, u]));

    const enrichedHistory = paymentHistory.map((payment) => {
      const user = payment.user_id ? usersMap[payment.user_id] : null;
      const userName = user ? `${user.first_name} ${user.last_name}`.trim() : 'Usuario desconocido';
      return { ...payment, user_name: userName };
    });

    res.json({
      success: true,
      data: {
        order_number: order.order_number,
        total_amount: parseFloat(order.total_amount || 0),
        paid_amount: parseFloat(order.paid_amount || 0),
        payment_status: order.payment_status,
        balance,
        payment_history: enrichedHistory,
      },
    });
  } catch (error) {
    logger.error('Error obteniendo historial de pagos de OT:', error);
    res.status(500).json({ success: false, message: 'Error obteniendo historial de pagos' });
  }
};

// ── PDF GENERATION ───────────────────────────────────────────────────────────
const { generatePaymentReceiptBuffer, generateIntakeFormBuffer, generateWorkOrderPDFBuffer, generateTechSheetBuffer } = require('../../services/workshopPdfService');
async function getOrderWithTenant(id, tenant_id) {
  const { WorkOrderDiagnosisMark, DiagramTemplate } = require('../../models');
  const order = await WorkOrder.findOne({
    where: { id, tenant_id },
    include: [
      { model: Vehicle,       as: 'vehicle' },
      { model: Customer,      as: 'customer' },
      { model: Customer,      as: 'driver', required: false },
      { model: User,          as: 'technician', attributes: ['id', 'first_name', 'last_name', 'phone'] },
      { model: WorkOrderItem, as: 'items',
        include: [
          { model: require('../../models/inventory/Product'), as: 'product', attributes: ['id', 'name', 'sku'] },
          ITEM_TECHNICIAN_INCLUDE,
        ] },
      { model: WorkOrderDiagnosisMark, as: 'diagnosis_marks',
        include: [{ model: DiagramTemplate, as: 'diagram_template' }],
      },
    ],
  });

  if (order) {
    // Inyectar checklist_in con raw query (Sequelize omite JSONB agregado post-migración)
    const schema = getCurrentSchema() || 'public';
    const rows = await sequelize.query(
      `SELECT checklist_in FROM "${schema}"."work_orders" WHERE id = :id`,
      { replacements: { id }, type: sequelize.QueryTypes.SELECT }
    );
    const data = order.toJSON();
    data.checklist_in = rows[0]?.checklist_in || {};
    const tenant = await Tenant.findByPk(tenant_id, {
      attributes: ['id', 'company_name', 'tax_id', 'phone', 'address', 'email', 'logo_url', 'pdf_config', 'features', 'business_config'],
    });
    return { order: data, tenant };
  }

  const tenant = await Tenant.findByPk(tenant_id, {
    attributes: ['id', 'company_name', 'tax_id', 'phone', 'address', 'email', 'logo_url', 'pdf_config', 'features', 'business_config'],
  });
  return { order: null, tenant };
}

const generatePDF = async (req, res) => {
  try {
    const { id } = req.params;
    const { type } = req.query; // 'intake' | 'receipt' | 'workorder' | 'technician'
    const tenant_id = req.user.tenant_id;

    const { order, tenant } = await getOrderWithTenant(id, tenant_id);
    if (!order) return res.status(404).json({ success: false, message: 'Orden no encontrada' });

    let pdfBuffer, filename;

    if (type === 'intake') {
      // Acta aceptada por el cliente: el PDF lleva la constancia electrónica
      // en lugar de la línea de firma del cliente.
      const { CustomerConsent, LegalDocumentVersion } = require('../../models');
      order.intake_consent = await CustomerConsent.findOne({
        where: { work_order_id: order.id, kind: 'vehicle_intake', status: 'accepted' },
        include: [{ model: LegalDocumentVersion, as: 'document_version' }],
        order: [['accepted_at', 'DESC']],
      });
      pdfBuffer = await generateIntakeFormBuffer(order, tenant);
      filename  = `ingreso-${order.order_number}.pdf`;
    } else if (type === 'receipt') {
      const paymentData = {
        amount:         parseFloat(req.query.amount || 0),
        method:         req.query.method || 'cash',
        notes:          req.query.notes  || '',
        date:           req.query.date   || new Date(),
        receipt_number: req.query.receipt_number || `REC-${Date.now().toString().slice(-6)}`,
      };
      pdfBuffer = await generatePaymentReceiptBuffer(order, tenant, paymentData);
      filename  = `recibo-${order.order_number}.pdf`;
    } else if (type === 'technician') {
      // Hoja para pegar en el vehículo -- sin ningún valor monetario (ver
      // generateTechSheetPDF en workshopPdfService.js).
      pdfBuffer = await generateTechSheetBuffer(order, tenant);
      filename  = `OT-${order.order_number}-tecnico.pdf`;
    } else {
      pdfBuffer = await generateWorkOrderPDFBuffer(order, tenant);
      filename  = `OT-${order.order_number}.pdf`;
    }

    res.set({
      'Content-Type':        'application/pdf',
      'Content-Disposition': `inline; filename="${filename}"`,
      'Content-Length':      pdfBuffer.length,
      'Cache-Control':       'no-store',
    });
    res.send(pdfBuffer);
  } catch (error) {
    logger.error('Error generando PDF taller:', error);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Error generando PDF' });
  }
};

// ── CHECKLIST INGRESO ────────────────────────────────────────────────────────
const updateChecklist = async (req, res) => {
  try {
    const { id } = req.params;
    const tenant_id = req.user.tenant_id;

    // Verificar que la OT existe y pertenece al tenant
    const order = await WorkOrder.findOne({ where: { id, tenant_id } });
    if (!order) return res.status(404).json({ success: false, message: 'Orden no encontrada' });

    // Si el cliente ya aceptó el acta de ingreso, el inventario es la
    // evidencia de lo que aceptó: no se cambia sin anular antes el acta.
    const { CustomerConsent } = require('../../models');
    const acceptedIntake = await CustomerConsent.count({
      where: { work_order_id: id, kind: 'vehicle_intake', status: 'accepted' },
    });
    if (acceptedIntake) {
      return res.status(409).json({
        success: false,
        message: 'El cliente ya aceptó el acta de ingreso. Para modificar el inventario, anula primero esa autorización.',
      });
    }

    // Raw SQL para evitar problemas de Sequelize con JSONB. OJO: antes esto
    // era `UPDATE work_orders` sin calificar schema -- para un tenant ya
    // cortado, el UPDATE afectaba 0 filas en "public" SIN error (una fila
    // que no matchea no es un fallo de SQL), así que el endpoint respondía
    // success:true pero el checklist nunca se guardaba de verdad.
    const schema = getCurrentSchema() || 'public';
    await sequelize.query(
      `UPDATE "${schema}"."work_orders" SET checklist_in = :data::jsonb WHERE id = :id AND tenant_id = :tenant_id`,
      {
        replacements: {
          data: JSON.stringify(req.body),
          id,
          tenant_id,
        },
        type: sequelize.QueryTypes.UPDATE,
      }
    );

    // Una solicitud de acta pendiente debe mostrar el inventario actual.
    try {
      const { refreshPendingIntake } = require('../../services/legal/consent.service');
      const tenant = await Tenant.findByPk(tenant_id);
      await refreshPendingIntake({ tenant, workOrderId: id });
    } catch (refreshErr) {
      logger.warn(`[OT] No se pudo actualizar el acta pendiente de ${order.order_number}: ${refreshErr.message}`);
    }

    res.json({ success: true, data: req.body });
  } catch (error) {
    logger.error('Error actualizando checklist:', error);
    res.status(500).json({ success: false, message: 'Error al actualizar checklist' });
  }
};

/**
 * Reporte general del taller — exportable
 */
const getReport = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const { date_from, date_to, format = 'json' } = req.query;
    // Igual criterio que WorkOrderDetailPage.jsx/WorkOrderPublicPage.jsx/el
    // listado de OT: lo pendiente de aprobación del cliente NO está incluido
    // en total_amount (calcTotals solo suma ítems 'aprobado'). Acá se deja
    // como toggle explícito porque el reporte se usa para análisis
    // financiero -- mezclar cotizaciones sin aprobar en ingresos/márgenes
    // reales sería engañoso si no es intencional.
    const includePending = ['true', '1'].includes(String(req.query.include_pending).toLowerCase());

    const where = { tenant_id };
    if (date_from || date_to) {
      where.created_at = {};
      if (date_from) where.created_at[Op.gte] = new Date(date_from);
      if (date_to)   where.created_at[Op.lte] = new Date(date_to + 'T23:59:59');
    }
    // OT cerradas con remisión fuera, si están ocultas -- mismo criterio que
    // ventas/dashboard, para que los ingresos cuadren (utils/remisionVisibility.js)
    applyWorkOrderRemisionFilter(req, where);

    const orders = await WorkOrder.findAll({
      where,
      attributes: WO_SAFE_ATTRS,
      include: [
        { model: User,          as: 'technician', attributes: ['id', 'first_name', 'last_name'] },
        { model: Customer,      as: 'customer',   attributes: ['id', 'first_name', 'last_name', 'business_name'] },
        { model: Vehicle,       as: 'vehicle',    attributes: ['id', 'plate', 'brand', 'model'] },
        { model: WorkOrderItem, as: 'items', include: [{ model: Product, as: 'product', attributes: ['average_cost'] }] },
      ],
      order: [['created_at', 'DESC']]
    });

    // Costo de mano de obra (real si liquidado, estimado si no) — una sola
    // query batch para todas las OT del reporte, no N+1.
    const { getLaborCostByWorkOrderIds, resolveLaborCost } = require('../../services/workshop/laborCost.service');
    const { pct, settledMap } = await getLaborCostByWorkOrderIds(tenant_id, orders.map(o => o.id));

    const rows = orders.map(o => {
      const allItems     = o.items || [];
      const approvedItems = allItems.filter(i => (i.approval_status || 'aprobado') === 'aprobado');
      const pendingItems  = allItems.filter(i => i.approval_status === 'pendiente');
      // Antes esto sumaba SIEMPRE de allItems sin filtrar por
      // approval_status -- labor_total/parts_total quedaban inflados con
      // cotizaciones sin aprobar mientras total_amount (que sale de
      // calcTotals en el backend, solo ítems 'aprobado') no. Ahora ambos
      // lados usan el mismo criterio, gobernado por el toggle.
      const relevantItems = includePending ? allItems : approvedItems;
      const laborTotal  = relevantItems.filter(i => ['servicio','mano_obra'].includes(i.item_type)).reduce((s, i) => s + parseFloat(i.total || 0), 0);
      const partsTotal  = relevantItems.filter(i => i.item_type === 'repuesto').reduce((s, i) => s + parseFloat(i.total || 0), 0);
      const partsCost   = relevantItems.filter(i => i.item_type === 'repuesto')
        .reduce((s, i) => s + parseFloat(i.quantity || 0) * parseFloat(i.product?.average_cost || 0), 0);
      const { labor_cost: laborCost, is_real: laborCostIsReal } = resolveLaborCost(o.id, laborTotal, settledMap, pct);
      // pendingAmount es informativo y siempre se calcula (independiente del
      // toggle) para poder mostrarlo en el reporte aunque no se esté
      // incluyendo en los totales -- mismo patrón que pending_items_total
      // del listado de OT.
      const pendingAmount = pendingItems.reduce((s, i) => s + parseFloat(i.total || 0), 0);
      const totalAmount = includePending
        ? parseFloat(o.total_amount || 0) + pendingAmount
        : parseFloat(o.total_amount || 0);
      const netMargin   = totalAmount - partsCost - laborCost;

      const customerName = o.customer ? (o.customer.business_name || `${o.customer.first_name} ${o.customer.last_name}`) : 'Sin cliente';
      const techName     = o.technician ? `${o.technician.first_name} ${o.technician.last_name}` : 'Sin asignar';
      const resolutionDays = o.delivered_at && o.created_at
        ? Math.round((new Date(o.delivered_at) - new Date(o.created_at)) / 86400000)
        : null;

      return {
        order_number:      o.order_number,
        status:            o.status,
        customer:          customerName,
        vehicle:           o.vehicle ? `${o.vehicle.brand || ''} ${o.vehicle.model || ''} - ${o.vehicle.plate}`.trim() : '',
        technician:        techName,
        created_at:        o.created_at ? new Date(o.created_at).toLocaleDateString('es-CO') : '',
        delivered_at:      o.delivered_at ? new Date(o.delivered_at).toLocaleDateString('es-CO') : '',
        resolution_days:   resolutionDays,
        labor_total:       laborTotal,
        parts_total:       partsTotal,
        total_amount:      totalAmount,
        pending_amount:    pendingAmount,
        parts_cost:        partsCost,
        labor_cost:        laborCost,
        labor_cost_is_real: laborCostIsReal,
        net_margin:        netMargin,
        margin_percentage: totalAmount > 0 ? (netMargin / totalAmount) * 100 : 0,
        work_performed:    o.work_performed || '',
      };
    });

    // Totales
    const summary = {
      total_orders:       rows.length,
      completed:          rows.filter(r => r.status === 'entregado').length,
      cancelled:          rows.filter(r => r.status === 'cancelado').length,
      in_progress:        rows.filter(r => !['entregado','cancelado'].includes(r.status)).length,
      total_labor:        rows.reduce((s, r) => s + r.labor_total, 0),
      total_parts:        rows.reduce((s, r) => s + r.parts_total, 0),
      total_revenue:      rows.reduce((s, r) => s + r.total_amount, 0),
      total_pending:      rows.reduce((s, r) => s + r.pending_amount, 0),
      orders_with_pending: rows.filter(r => r.pending_amount > 0).length,
      total_parts_cost:   rows.reduce((s, r) => s + r.parts_cost, 0),
      total_labor_cost:   rows.reduce((s, r) => s + r.labor_cost, 0),
      total_net_margin:   rows.reduce((s, r) => s + r.net_margin, 0),
      avg_margin_percentage: (() => {
        const totalRevenue = rows.reduce((s, r) => s + r.total_amount, 0);
        const totalMargin  = rows.reduce((s, r) => s + r.net_margin, 0);
        return totalRevenue > 0 ? (totalMargin / totalRevenue) * 100 : 0;
      })(),
      orders_with_estimated_cost: rows.filter(r => r.labor_total > 0 && !r.labor_cost_is_real).length,
      avg_resolution_days: (() => {
        const resolved = rows.filter(r => r.resolution_days !== null);
        return resolved.length ? Math.round(resolved.reduce((s, r) => s + r.resolution_days, 0) / resolved.length) : 0;
      })(),
    };

    res.json({ success: true, data: rows, summary, period: { date_from, date_to }, include_pending: includePending });
  } catch (error) {
    logger.error('Error en reporte taller:', error);
    res.status(500).json({ success: false, message: 'Error al generar reporte del taller' });
  }
};

/**
 * POST /work-orders/:id/share-token
 * Genera (o devuelve el existente) token único para compartir la OT por WhatsApp.
 * Requiere autenticación (solo el taller puede generar el link).
 */
const generateShareToken = async (req, res) => {
  try {
    // Verificar que la OT existe y pertenece al tenant usando solo atributos seguros
    const order = await WorkOrder.findOne({
      where: { id: req.params.id, tenant_id: req.user.tenant_id },
      attributes: WO_SAFE_ATTRS,
      include: [
        { model: Customer, as: 'customer', attributes: ['first_name', 'phone', 'mobile', 'mobile_country_code'] },
      ],
    });
    if (!order) return res.status(404).json({ success: false, message: 'Orden no encontrada' });

    // OJO: antes esto era SQL crudo sin calificar schema (`FROM work_orders`),
    // que siempre resolvía contra "public" sin importar el tenant -- para
    // tenants ya cortados a su propio schema, esa fila no existe ahí, así
    // que share_token nunca se leía ni se escribía de verdad (el endpoint
    // igual devolvía success:true con un token que no quedaba guardado en
    // ningún lado). Usar el `order` que ya trajo el ORM (schema-aware, ver
    // registerTenantSchemaHooks.js) evita el problema por completo.
    let token = order.share_token;
    if (!token) {
      token = require('crypto').randomUUID();
      await order.update({ share_token: token });
    }

    const frontendUrl = process.env.FRONTEND_URL || 'https://tu-app.vercel.app';
    const shareUrl = `${frontendUrl}/ot/${token}`;

    const whatsappUrl = buildWaLink(
      getCustomerWhatsappNumber(order.customer),
      `Hola! Puedes consultar el estado de tu orden de trabajo ${order.order_number} aquí:\n${shareUrl}`,
    );

    res.json({
      success: true,
      data: { token, share_url: shareUrl, whatsapp_url: whatsappUrl },
    });
  } catch (error) {
    logger.error('Error generando share token:', error);
    res.status(500).json({ success: false, message: 'Error al generar enlace' });
  }
};

/**
 * GET /public/work-orders/:token
 * Endpoint PÚBLICO (sin autenticación) para que el cliente consulte su OT.
 */
const getPublicOrder = async (req, res) => {
  try {
    const { token } = req.params;

    // Resolver primero A QUÉ SCHEMA pertenece esta OT (ver
    // resolveWorkOrderSchemaByToken) -- sin esto, todo lo que sigue asumía
    // "public" a secas y nunca encontraba nada para un tenant ya cortado.
    let resolved;
    try {
      resolved = await resolveWorkOrderSchemaByToken(token);
    } catch {
      return res.status(503).json({ success: false, message: 'Función no disponible aún' });
    }

    if (!resolved) {
      return res.status(404).json({ success: false, message: 'Orden no encontrada o enlace inválido' });
    }
    const { orderId, schemaName } = resolved;

    return runWithTenantSchema(schemaName, () => getPublicOrderBody(orderId, res));
  } catch (error) {
    logger.error('Error en getPublicOrder:', error);
    res.status(500).json({ success: false, message: 'Error al obtener orden' });
  }
};

// Cuerpo real de getPublicOrder, corriendo ya dentro del schema correcto
// (ver runWithTenantSchema arriba) -- todas las queries ORM de acá para
// abajo (WorkOrder, WorkOrderQuoteRequest, WorkOrderDiagnosisMark) resuelven
// solas contra ese schema vía el getter dinámico de registerTenantSchemaHooks.js.
async function getPublicOrderBody(orderId, res) {
  try {
    const order = await WorkOrder.findOne({
      where: { id: orderId },
      attributes: WO_SAFE_ATTRS,
      include: [
        {
          model: Vehicle,
          as: 'vehicle',
          attributes: ['plate', 'brand', 'model', 'year', 'color', 'fuel_type', 'vehicle_type', 'meter_unit'],
        },
        {
          model: Customer,
          as: 'customer',
          attributes: ['first_name', 'last_name', 'business_name', 'phone', 'mobile'],
        },
        {
          model: User,
          as: 'technician',
          attributes: ['first_name', 'last_name'],
        },
        {
          model: WorkOrderItem,
          as: 'items',
          attributes: ['item_type', 'product_name', 'product_sku', 'quantity', 'unit_price', 'subtotal', 'tax_amount', 'total', 'approval_status', 'combo_group_id', 'combo_name', 'combo_quantity', 'combo_show_breakdown'],
        },
      ],
    });

    if (!order) {
      return res.status(404).json({ success: false, message: 'Orden no encontrada o enlace inválido' });
    }

    // Rondas de cotización de esta OT — la más reciente 'enviada' (si existe)
    // es la que el cliente puede responder; las 'respondida' se muestran
    // como historial de solo-lectura.
    const quoteRequests = await WorkOrderQuoteRequest.findAll({
      where: { work_order_id: orderId },
      order: [['sent_at', 'DESC']],
      include: [{
        model: WorkOrderItem,
        as: 'items',
        attributes: ['id', 'product_name', 'product_sku', 'quantity', 'unit_price', 'subtotal', 'tax_amount', 'total', 'item_type', 'approval_status', 'rejection_reason', 'combo_group_id', 'combo_name', 'combo_quantity', 'combo_show_breakdown'],
      }],
    });

    const activeQuoteRequest = quoteRequests.find(q => q.status === 'enviada');
    const respondedQuoteRequests = quoteRequests.filter(q => q.status === 'respondida');

    // Mapa de intervención — diagramas marcados por el técnico (fase 4 de la
    // propuesta de diagramas interactivos). Se agrupan por diagrama, con solo
    // los campos seguros: nada de suggested_product_id/generated_item_id/
    // marked_by, que son internos del taller.
    const diagnosisMarks = await WorkOrderDiagnosisMark.findAll({
      where: { work_order_id: orderId },
      include: [{
        model: DiagramTemplate,
        as: 'diagram_template',
        attributes: ['id', 'name', 'svg_content', 'image_path', 'view_box', 'points'],
      }],
      order: [['marked_at', 'ASC']],
    });

    const diagramsMap = new Map();
    for (const mark of diagnosisMarks) {
      const tpl = mark.diagram_template;
      if (!tpl) continue;
      if (!diagramsMap.has(tpl.id)) {
        diagramsMap.set(tpl.id, {
          id: tpl.id,
          name: tpl.name,
          svg_content: tpl.svg_content,
          image_path: tpl.image_path,
          view_box: tpl.view_box,
          points: tpl.points || [],
          marks: [],
        });
      }
      diagramsMap.get(tpl.id).marks.push({
        point_number: mark.point_number,
        severity: mark.severity,
        side: mark.side,
        observation: mark.observation,
      });
    }
    const diagrams = Array.from(diagramsMap.values());

    // Buscar datos del taller (tenant) para mostrar nombre y contacto
    const tenant = await Tenant.findByPk(order.tenant_id, {
      attributes: ['company_name', 'phone', 'email', 'address', 'logo_url', 'primary_color', 'features', 'business_config'],
    });
    // Ítems del inventario de ingreso configurados por el taller (ver
    // consent.service.js#getConsentSettings) -- la vista pública los muestra
    // con las mismas etiquetas que el asesor usó al recibir el vehículo.
    const { getConsentSettings } = require('../../services/legal/consent.service');
    const intakeChecklistItems = getConsentSettings(tenant).vehicle_intake.checklist_items;
    // Config independiente de la de remisiones/facturas de ventas — oculto
    // por defecto salvo que se desactive explícitamente
    // (features.hide_workorder_tax === false). Antes usaba hide_remision_tax,
    // compartido con SaleFormPage/SaleDetailPage/pdfService, lo que causaba
    // que activar/desactivar IVA en remisiones de ventas afectara también las
    // OT sin querer. Se separó a su propia llave.
    const hideWorkOrderTax = tenant?.features?.hide_workorder_tax !== false;

    // checklist_in (inventario de ingreso + nivel de combustible) es una
    // columna JSONB agregada post-creación -- Sequelize la omite del modelo,
    // igual que en getById/getOrderWithTenant, así que se trae con raw query.
    const schema = getCurrentSchema() || 'public';
    const checklistRows = await sequelize.query(
      `SELECT checklist_in FROM "${schema}"."work_orders" WHERE id = :id`,
      { replacements: { id: orderId }, type: sequelize.QueryTypes.SELECT }
    );
    const checklistIn = checklistRows[0]?.checklist_in || {};

    // Retornar solo campos seguros para el cliente (sin notas internas, sin IDs)
    const publicData = {
      order_number: order.order_number,
      status: order.status,
      problem_description: order.problem_description,
      diagnosis: order.diagnosis,
      work_performed: order.work_performed,
      mileage_in: order.mileage_in,
      received_at: order.received_at,
      promised_at: order.promised_at,
      completed_at: order.completed_at,
      delivered_at: order.delivered_at,
      subtotal: order.subtotal,
      tax_amount: order.tax_amount,
      discount_amount: order.discount_amount,
      total_amount: order.total_amount,
      // Mismo criterio que en la vista interna de la OT: si el taller oculta
      // el IVA discriminado para órdenes de trabajo, la vista pública
      // tampoco lo desglosa (solo total).
      hide_workorder_tax: hideWorkOrderTax,
      photos_in: order.photos_in || [],
      photos_out: order.photos_out || [],
      checklist_in: checklistIn,
      intake_checklist_items: intakeChecklistItems,
      notes: order.notes,
      vehicle: order.vehicle,
      customer: order.customer ? {
        name: order.customer.business_name || `${order.customer.first_name} ${order.customer.last_name || ''}`.trim(),
      } : null,
      technician: order.technician ? `${order.technician.first_name} ${order.technician.last_name}` : null,
      // Mapa de intervención — diagrama(s) con los puntos marcados por el
      // técnico, para que el cliente entienda visualmente de dónde salen
      // los ítems cotizados (ver propuesta, sección 3).
      diagrams,
      // Solo los ítems ya confirmados (aprobado) — los pendientes de cotizar
      // se muestran aparte en active_quote_request, no acá.
      // Combos "solo nombre y total" resumidos en una línea (presentComboLines).
      items: presentComboLines(
        (order.items || []).filter(i => (i.approval_status || 'aprobado') === 'aprobado'),
        i => ({
          item_type: i.item_type,
          product_name: i.product_name,
          product_sku: i.product_sku,
          quantity: parseFloat(i.quantity),
          unit_price: parseFloat(i.unit_price),
          subtotal: parseFloat(i.subtotal || 0),
          tax_amount: parseFloat(i.tax_amount || 0),
          total: parseFloat(i.total),
        })
      ).map(({ id, approval_status, image_url, ...rest }) => rest),
      active_quote_request: activeQuoteRequest ? {
        id: activeQuoteRequest.id,
        sent_at: activeQuoteRequest.sent_at,
        // Solo lo 'pendiente' -- si la ronda se reabrió sumando ítems, lo ya
        // decidido en un envío anterior no vuelve a quedar sujeto a que el
        // cliente lo (des)marque otra vez (ver respondQuoteRequestBody).
        // Un combo resumido llega como una sola línea con id `combo:<groupId>`
        // (respondQuoteRequestBody la expande a sus componentes).
        items: presentComboLines(
          (activeQuoteRequest.items || []).filter(i => (i.approval_status || 'aprobado') === 'pendiente'),
          i => ({
            id: i.id,
            item_type: i.item_type,
            product_name: i.product_name,
            product_sku: i.product_sku,
            quantity: parseFloat(i.quantity),
            unit_price: parseFloat(i.unit_price),
            subtotal: parseFloat(i.subtotal || 0),
            tax_amount: parseFloat(i.tax_amount || 0),
            total: parseFloat(i.total),
          })
        ).map(({ approval_status, image_url, ...rest }) => rest),
      } : null,
      quote_history: respondedQuoteRequests.map(q => ({
        id: q.id,
        sent_at: q.sent_at,
        responded_at: q.responded_at,
        approved_by_name: q.approved_by_name,
        items: presentComboLines(q.items || [], i => ({
          product_name: i.product_name,
          quantity: parseFloat(i.quantity),
          subtotal: parseFloat(i.subtotal || 0),
          tax_amount: parseFloat(i.tax_amount || 0),
          total: parseFloat(i.total),
          approval_status: i.approval_status,
          rejection_reason: i.rejection_reason,
        })).map(({ id, item_type, product_sku, image_url, unit_price, ...rest }) => rest),
      })),
      workshop: tenant ? {
        name: tenant.company_name,
        phone: tenant.phone,
        email: tenant.email,
        address: tenant.address,
        logo_url: tenant.logo_url,
        primary_color: tenant.primary_color || '#2563eb',
      } : null,
    };

    res.json({ success: true, data: publicData });
  } catch (error) {
    logger.error('Error en getPublicOrderBody:', error);
    res.status(500).json({ success: false, message: 'Error al obtener orden' });
  }
}

// Enviar enlace OT por WhatsApp (wa.me)
// Genera un enlace wa.me con el estado de la OT pre-cargado.
// El frontend lo abre; el usuario presiona Enviar en WhatsApp.
const sendWhatsApp = async (req, res) => {
  try {
    const { id } = req.params;
    const tenant_id = req.user.tenant_id;

    // Obtener o crear share token. OJO: antes esto era SQL crudo sin
    // calificar schema (`FROM work_orders`), que siempre resolvía contra
    // "public" -- para tenants ya cortados esa fila no existe ahí, así que
    // siempre daba "Orden no encontrada". El ORM (WorkOrder.findOne) sí es
    // schema-aware (ver registerTenantSchemaHooks.js).
    const wo = await WorkOrder.findOne({ where: { id, tenant_id } });
    if (!wo) return res.status(404).json({ success: false, message: 'Orden no encontrada' });

    let token = wo.share_token;
    if (!token) {
      token = require('crypto').randomUUID();
      await wo.update({ share_token: token });
    }

    // Datos del cliente y la orden
    const { order, tenant } = await getOrderWithTenant(id, tenant_id);
    const phone = getCustomerWhatsappNumber(order?.customer);
    if (!phone) {
      return res.status(400).json({ success: false, message: 'El cliente no tiene número de teléfono registrado.' });
    }

    const frontendUrl = process.env.FRONTEND_URL || 'https://tu-app.vercel.app';
    const shareUrl = `${frontendUrl}/ot/${token}`;
    const message  = `Hola! Te compartimos el estado de tu Orden de Trabajo *${order.order_number}*.\nPuedes consultarla en tiempo real aquí:\n${shareUrl}`;
    const template = eventTemplate(tenant, 'work_order_status', [greetingName(order.customer), order.order_number], token);

    const sent = await deliverWhatsApp({ tenantId: tenant_id, to: phone, body: message, template, userId: req.user?.id || null });
    res.json({ success: true, ...waResponse(sent), shareUrl });
  } catch (error) {
    logger.error('[WhatsApp] Error generando enlace OT:', error.message, error.stack);
    res.status(error.status || 500).json({ success: false, message: error.message || 'Error al generar enlace de WhatsApp' });
  }
}
module.exports = { list, getById, create, update, setDriver, changeStatus, revertStatus, addItem, updateItem, removeItem, addCombo, updateCombo, removeCombo, generateSale, generateSaleCore, uploadPhotos, deletePhoto, productivity, generatePDF, updateChecklist, getReport, generateShareToken, getPublicOrder, sendWhatsApp, registerPayment, getPaymentHistory, sendQuoteRequest, resendQuoteRequest, applyApprovedItems, respondQuoteRequest, getPendingQuoteNotifications, markQuoteNotificationSeen, markAllQuoteNotificationsSeen, getWorkshopQuotes, listWorkshopQuoteRows, listDiagnosisMarks, addDiagnosisMark, updateDiagnosisMark, removeDiagnosisMark, generateItemsFromMarks, convertQuoteToWorkOrder, quickCreate };