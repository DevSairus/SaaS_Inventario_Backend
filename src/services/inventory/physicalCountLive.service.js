// backend/src/services/inventory/physicalCountLive.service.js
//
// Inventario físico EN LÍNEA: además de la plantilla de Excel, quien cuenta
// abre una sesión vacía y va agregando productos (buscándolos o escaneando el
// código), en uno o varios días, según su disponibilidad. Al terminar, quien
// tenga permiso revisa y genera los ajustes (entrada/salida), igual que el
// conteo por Excel (mismos AJ- con motivo toma_fisica y su asiento).
//
// Regla de la diferencia: system_qty de cada línea es el stock AL MOMENTO DE
// CONTARLA, y lo que se ajusta es conteo − ese stock. Así, si después de
// contar se vende o se compra, ese movimiento no se pierde: el ajuste solo
// corrige lo que estaba mal cuando se contó.
//  - "Reemplazar" la cantidad vuelve a tomar el stock del momento.
//  - "Sumar" (otra estantería, otra lectura del escáner) conserva el stock de
//    la primera vez que se contó el producto.
// Solo se ajustan los productos contados; el resto del inventario no se toca.
'use strict';

const { Op, QueryTypes } = require('sequelize');
const { sequelize } = require('../../config/database');
const {
  Product, Warehouse, PhysicalCount, PhysicalCountItem, InventoryAdjustment,
} = require('../../models/inventory');
const { createAdjustmentCore, confirmAdjustmentCore } = require('../../controllers/inventory/adjustments.controller');

const round2 = (n) => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100 + 0;
const round4 = (n) => Math.round(((Number(n) || 0) + Number.EPSILON) * 10000) / 10000 + 0;
const err = (statusCode, message, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });

async function nextCountNumber(tenantId, transaction) {
  const year = new Date().getFullYear();
  const last = await PhysicalCount.findOne({
    where: { tenant_id: tenantId, count_number: { [Op.like]: `TF-${year}-%` } },
    order: [['count_number', 'DESC']],
    transaction,
  });
  const n = last ? parseInt(last.count_number.split('-')[2], 10) + 1 : 1;
  return `TF-${year}-${String(n).padStart(5, '0')}`;
}

async function create({ tenantId, userId, warehouseId = null, blind = false, notes = null }) {
  return sequelize.transaction(async (transaction) => {
    if (warehouseId) {
      const wh = await Warehouse.findOne({ where: { id: warehouseId, tenant_id: tenantId }, transaction });
      if (!wh) throw err(400, 'La bodega indicada no existe');
    }
    // Número único por empresa: serializa la creación concurrente.
    await sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:k))', { replacements: { k: `physical_count_number:${tenantId}` }, transaction });
    const count = await PhysicalCount.create({
      tenant_id: tenantId,
      count_number: await nextCountNumber(tenantId, transaction),
      warehouse_id: warehouseId || null,
      count_mode: 'live',
      blind: !!blind,
      notes: notes ? String(notes).slice(0, 1000) : null,
      status: 'open',
      generated_by: userId,
      generated_at: new Date(),
      total_products: 0,
    }, { transaction });
    return count;
  });
}

async function loadOpenLive(tenantId, countId, transaction, { lock = false } = {}) {
  const count = await PhysicalCount.findOne({
    where: { id: countId, tenant_id: tenantId },
    transaction,
    ...(lock ? { lock: transaction.LOCK.UPDATE } : {}),
  });
  if (!count) throw err(404, 'Sesión de conteo no encontrada');
  if (count.count_mode !== 'live') throw err(400, 'Esta sesión es de plantilla Excel: se diligencia subiendo el archivo');
  if (count.status !== 'open') throw err(400, `Esta sesión ya está en estado "${count.status}"`);
  return count;
}

// Busca el producto por id, o por código exacto (código de barras o SKU) para el escáner.
async function resolveProduct(tenantId, { productId, code }, transaction) {
  let product = null;
  if (productId) {
    product = await Product.findOne({ where: { id: productId, tenant_id: tenantId }, transaction });
  } else if (code && String(code).trim()) {
    const c = String(code).trim();
    const matches = await Product.findAll({
      where: {
        tenant_id: tenantId,
        [Op.or]: [
          sequelize.where(sequelize.fn('LOWER', sequelize.col('barcode')), c.toLowerCase()),
          sequelize.where(sequelize.fn('LOWER', sequelize.col('sku')), c.toLowerCase()),
        ],
      },
      limit: 2,
      transaction,
    });
    if (matches.length > 1) throw err(409, `El código "${c}" corresponde a más de un producto: búscalo por nombre`);
    product = matches[0] || null;
    if (!product) throw err(404, `No hay ningún producto con el código "${c}". Búscalo por nombre.`);
  }
  if (!product) throw err(404, 'Producto no encontrado');
  if (product.product_type === 'service' || product.track_inventory === false) {
    throw err(400, `"${product.name}" no maneja inventario (servicio o sin control de stock)`);
  }
  return product;
}

/**
 * Registra el conteo de un producto.
 * mode 'set' = la cantidad contada es el total (reemplaza); 'add' = se suma a lo ya contado.
 */
async function record({ tenantId, userId, countId, productId, code, quantity, mode = 'set' }) {
  const qty = Number(quantity);
  if (!Number.isFinite(qty)) throw err(400, 'Cantidad inválida');
  if (mode === 'set' && qty < 0) throw err(400, 'La cantidad contada no puede ser negativa');
  return sequelize.transaction(async (transaction) => {
    // Lock de la sesión: dos personas contando el mismo producto a la vez no duplican la línea.
    const count = await loadOpenLive(tenantId, countId, transaction, { lock: true });
    const product = await resolveProduct(tenantId, { productId, code }, transaction);
    const stockNow = Number(product.current_stock) || 0;
    let item = await PhysicalCountItem.findOne({ where: { count_id: count.id, product_id: product.id }, transaction });
    const now = new Date();
    if (!item) {
      if (qty < 0) throw err(400, 'La cantidad contada no puede ser negativa');
      item = await PhysicalCountItem.create({
        count_id: count.id, tenant_id: tenantId, product_id: product.id,
        product_sku: product.sku, product_name: product.name, location_code: null,
        system_qty: stockNow, unit_cost: Number(product.average_cost) || 0,
        counted_qty: qty, diff_qty: round2(qty - stockNow),
        counted_at: now, counted_by: userId, has_conflict: false, applied: false,
      }, { transaction });
      await count.increment('total_products', { by: 1, transaction });
    } else {
      const prevCounted = Number(item.counted_qty) || 0;
      const newCounted = mode === 'add' ? prevCounted + qty : qty;
      if (newCounted < 0) throw err(400, 'La cantidad contada no puede quedar negativa');
      // 'set' vuelve a tomar el stock del momento; 'add' conserva el de la primera vez.
      const systemQty = mode === 'add' ? Number(item.system_qty) || 0 : stockNow;
      await item.update({
        counted_qty: round4(newCounted), system_qty: systemQty, diff_qty: round2(newCounted - systemQty),
        unit_cost: Number(product.average_cost) || 0, counted_at: now, counted_by: userId,
      }, { transaction });
    }
    return { item: await item.reload({ transaction }), product };
  });
}

async function removeItem({ tenantId, countId, itemId }) {
  return sequelize.transaction(async (transaction) => {
    const count = await loadOpenLive(tenantId, countId, transaction, { lock: true });
    const deleted = await PhysicalCountItem.destroy({ where: { id: itemId, count_id: count.id, tenant_id: tenantId }, transaction });
    if (!deleted) throw err(404, 'Línea no encontrada');
    await count.decrement('total_products', { by: 1, transaction });
    return { deleted };
  });
}

function shapeItem(i, product, { showSystem }) {
  const systemQty = Number(i.system_qty) || 0;
  const counted = Number(i.counted_qty) || 0;
  const current = product ? Number(product.current_stock) || 0 : null;
  const diff = round4(counted - systemQty);
  const unitCost = Number(i.unit_cost) || 0;
  return {
    id: i.id, product_id: i.product_id, sku: i.product_sku, name: i.product_name,
    barcode: product?.barcode || null, unit: product?.unit_of_measure || null,
    counted_qty: round4(counted),
    counted_at: i.counted_at, counted_by: i.counted_by,
    ...(showSystem ? {
      system_qty: round4(systemQty),
      diff_qty: diff,
      diff_value: round2(diff * unitCost),
      unit_cost: unitCost,
      current_stock: current,
      // Hubo movimientos del producto después de contarlo (se ajusta igual la diferencia del conteo).
      moved_after_count: current != null && Math.abs(current - systemQty) > 0.0001,
      stock_after_apply: current != null ? round4(current + diff) : null,
    } : {}),
  };
}

function summarize(items) {
  const s = { lines: items.length, counted_units: 0, surplus: { products: 0, qty: 0, value: 0 }, shortage: { products: 0, qty: 0, value: 0 }, matches: 0, zero_cost: 0, moved_after_count: 0 };
  for (const i of items) {
    s.counted_units += i.counted_qty;
    if (i.diff_qty === undefined) continue;
    if (i.moved_after_count) s.moved_after_count += 1;
    if (i.diff_qty > 0) { s.surplus.products += 1; s.surplus.qty += i.diff_qty; s.surplus.value += i.diff_value; }
    else if (i.diff_qty < 0) { s.shortage.products += 1; s.shortage.qty += -i.diff_qty; s.shortage.value += -i.diff_value; }
    else s.matches += 1;
    if (i.diff_qty !== 0 && !i.unit_cost) s.zero_cost += 1;
  }
  s.counted_units = round4(s.counted_units);
  ['surplus', 'shortage'].forEach((k) => { s[k].qty = round4(s[k].qty); s[k].value = round2(s[k].value); });
  return s;
}

/**
 * Detalle de la sesión con sus líneas. En conteo ciego, quien no puede aplicar
 * no ve cantidades del sistema ni diferencias.
 */
async function detail({ tenantId, countId, canSeeSystem }) {
  const count = await PhysicalCount.findOne({
    where: { id: countId, tenant_id: tenantId },
    include: [
      { model: Warehouse, as: 'warehouse', attributes: ['id', 'name'] },
      { model: InventoryAdjustment, as: 'entry_adjustment', attributes: ['id', 'adjustment_number', 'status'] },
      { model: InventoryAdjustment, as: 'exit_adjustment', attributes: ['id', 'adjustment_number', 'status'] },
    ],
  });
  if (!count) throw err(404, 'Sesión de conteo no encontrada');
  if (count.count_mode !== 'live') throw err(400, 'Esta sesión es de plantilla Excel');
  const items = await PhysicalCountItem.findAll({ where: { count_id: count.id, tenant_id: tenantId }, order: [['counted_at', 'DESC'], ['created_at', 'DESC']] });
  const products = items.length
    ? await Product.findAll({ where: { id: { [Op.in]: items.map((i) => i.product_id) }, tenant_id: tenantId }, attributes: ['id', 'current_stock', 'barcode', 'unit_of_measure'] })
    : [];
  const byId = new Map(products.map((p) => [p.id, p]));
  // Quién contó cada línea (pueden contar varias personas en la misma sesión).
  const userIds = [...new Set(items.map((i) => i.counted_by).filter(Boolean))];
  const users = userIds.length
    ? await sequelize.query(`SELECT id, TRIM(CONCAT(first_name, ' ', last_name)) AS name FROM public.users WHERE id IN (:ids)`, { replacements: { ids: userIds }, type: QueryTypes.SELECT })
    : [];
  const userName = new Map(users.map((u) => [u.id, u.name]));
  const showSystem = !count.blind || !!canSeeSystem || count.status !== 'open';
  // Una sesión aplicada muestra la diferencia que se aplicó (diff_qty guardado).
  const rows = items.map((i) => {
    const r = shapeItem(i, byId.get(i.product_id), { showSystem });
    r.counted_by_name = userName.get(i.counted_by) || null;
    if (count.status === 'applied') { r.diff_qty = round4(i.diff_qty); r.moved_after_count = false; r.stock_after_apply = null; }
    return r;
  });
  return {
    count: {
      id: count.id, count_number: count.count_number, status: count.status, blind: count.blind,
      warehouse: count.warehouse, notes: count.notes, generated_at: count.generated_at, generated_by: count.generated_by,
      applied_at: count.applied_at, entry_adjustment: count.entry_adjustment, exit_adjustment: count.exit_adjustment,
    },
    show_system: showSystem,
    items: rows,
    summary: summarize(rows),
  };
}

/** Genera los ajustes de entrada/salida con las líneas contadas y cierra la sesión. */
async function apply({ tenantId, userId, countId }) {
  const result = await sequelize.transaction(async (transaction) => {
    const count = await loadOpenLive(tenantId, countId, transaction, { lock: true });
    const items = await PhysicalCountItem.findAll({ where: { count_id: count.id, tenant_id: tenantId }, transaction });
    if (!items.length) throw err(400, 'No hay productos contados en esta sesión');

    let warehouseId = count.warehouse_id;
    if (!warehouseId) {
      const wh = await Warehouse.findOne({ where: { tenant_id: tenantId }, order: [['is_default', 'DESC'], ['is_main', 'DESC'], ['created_at', 'ASC']], transaction });
      warehouseId = wh ? wh.id : null;
    }

    const entryItems = [];
    const exitItems = [];
    const s = { surplus_products: 0, surplus_qty: 0, surplus_value: 0, shortage_products: 0, shortage_qty: 0, shortage_value: 0 };
    for (const i of items) {
      const diff = round4((Number(i.counted_qty) || 0) - (Number(i.system_qty) || 0));
      const cost = Number(i.unit_cost) || 0;
      if (diff > 0) { entryItems.push({ product_id: i.product_id, quantity: diff }); s.surplus_products += 1; s.surplus_qty += diff; s.surplus_value += diff * cost; }
      if (diff < 0) { exitItems.push({ product_id: i.product_id, quantity: -diff }); s.shortage_products += 1; s.shortage_qty += -diff; s.shortage_value += -diff * cost; }
    }

    const notes = `Toma física ${count.count_number} (conteo en línea)`;
    let entry = null;
    let exit = null;
    const productIds = new Set();
    if (entryItems.length) {
      const created = await createAdjustmentCore({ tenant_id: tenantId, user_id: userId, adjustment_type: 'entrada', reason: 'toma_fisica', warehouse_id: warehouseId, adjustment_date: new Date(), notes, items: entryItems, physical_count_id: count.id }, transaction);
      const confirmed = await confirmAdjustmentCore({ tenant_id: tenantId, user_id: userId, adjustment_id: created.adjustment_id }, transaction);
      entry = confirmed.adjustment;
      confirmed.product_ids.forEach((p) => productIds.add(p));
    }
    if (exitItems.length) {
      const created = await createAdjustmentCore({ tenant_id: tenantId, user_id: userId, adjustment_type: 'salida', reason: 'toma_fisica', warehouse_id: warehouseId, adjustment_date: new Date(), notes, items: exitItems, physical_count_id: count.id }, transaction);
      const confirmed = await confirmAdjustmentCore({ tenant_id: tenantId, user_id: userId, adjustment_id: created.adjustment_id }, transaction);
      exit = confirmed.adjustment;
      confirmed.product_ids.forEach((p) => productIds.add(p));
    }

    await PhysicalCountItem.update({ applied: true }, { where: { count_id: count.id, tenant_id: tenantId }, transaction });
    await count.update({
      status: 'applied', applied_by: userId, applied_at: new Date(),
      entry_adjustment_id: entry?.id || null, exit_adjustment_id: exit?.id || null,
      total_products: items.length, counted_products: items.length, not_counted_products: 0, conflict_products: 0, error_rows: 0,
      surplus_products: s.surplus_products, surplus_qty: round2(s.surplus_qty), surplus_value: round2(s.surplus_value),
      shortage_products: s.shortage_products, shortage_qty: round2(s.shortage_qty), shortage_value: round2(s.shortage_value),
    }, { transaction });

    return {
      count, entry, exit, productIds: [...productIds],
      data: {
        id: count.id, count_number: count.count_number, status: 'applied',
        entry_adjustment: entry ? { id: entry.id, adjustment_number: entry.adjustment_number } : null,
        exit_adjustment: exit ? { id: exit.id, adjustment_number: exit.adjustment_number } : null,
        lines: items.length,
        surplus: { products: s.surplus_products, qty: round4(s.surplus_qty), value: round2(s.surplus_value) },
        shortage: { products: s.shortage_products, qty: round4(s.shortage_qty), value: round2(s.shortage_value) },
      },
    };
  });

  // Asientos en borrador, igual que el conteo por Excel (no bloqueante).
  setImmediate(async () => {
    try {
      const { generateAdjustmentEntry } = require('../accounting/autoEntries.service');
      if (result.entry) await generateAdjustmentEntry(result.entry, result.entry.items, tenantId, userId);
      if (result.exit) await generateAdjustmentEntry(result.exit, result.exit.items, tenantId, userId);
    } catch (e) {
      console.error(`[accounting] Error generando asiento del conteo en línea ${countId}: ${e.message}`);
    }
  });
  return result;
}

async function cancel({ tenantId, countId }) {
  return sequelize.transaction(async (transaction) => {
    const count = await loadOpenLive(tenantId, countId, transaction, { lock: true });
    await count.update({ status: 'cancelled' }, { transaction });
    return { id: count.id, status: 'cancelled' };
  });
}

module.exports = { create, record, removeItem, detail, apply, cancel };
