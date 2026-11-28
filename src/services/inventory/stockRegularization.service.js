// backend/src/services/inventory/stockRegularization.service.js
//
// Regularización de saldos sin movimiento de soporte.
//
// Hay productos con existencia que ningún movimiento de kardex explica
// (current_stock − neto de todos sus movimientos ≠ 0), típico de datos
// migrados o cargados directo en la ficha. El kardex general ya los muestra
// como "saldo sin documento" (inventoryReport.service). Esta acción, que el
// usuario ejecuta a propósito y con vista previa, los deja documentados:
//
//  - Un movimiento por producto: "Inventario inicial" (entrada) si falta
//    existencia en el kardex, o "Ajuste salida" si sobra.
//  - Fechado ANTES de todo movimiento del producto (el día anterior al primero,
//    o la fecha de creación si es anterior), para que el kardex corra desde ahí.
//  - En la bodega del producto, o la bodega por defecto.
//  - Valor = el que falta para que el kardex cierre en stock × costo promedio.
//  - NO cambia current_stock ni average_cost, y NO genera asiento contable:
//    la existencia ya estaba en el producto (y en la contabilidad, si se cargó
//    su saldo inicial). Solo completa el kardex.
//  - Cada ejecución es un lote (reference_id) que se puede deshacer completo.
const crypto = require('crypto');
const { sequelize } = require('../../config/database');
const { QueryTypes } = require('sequelize');
const { getCurrentSchema } = require('../../config/tenantContext');
const { nextMovementNumbers } = require('./movementNumber.service');

const REF_TYPE = 'stock_regularization';
const schema = () => getCurrentSchema() || 'public';
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100 + 0;
const round4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000 + 0;
const signedQty = "CASE m.direction WHEN 'in' THEN m.quantity WHEN 'out' THEN -m.quantity ELSE 0 END";
const costSql = 'COALESCE(NULLIF(m.total_cost, 0), m.quantity * COALESCE(m.unit_cost, 0))';
const signedCost = `CASE m.direction WHEN 'in' THEN ${costSql} WHEN 'out' THEN -${costSql} ELSE 0 END`;
const localDate = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(d);

// Productos con saldo sin soporte y lo que se registraría para cada uno.
async function pendingRows(tenantId, { transaction } = {}) {
  const S = schema();
  const rows = await sequelize.query(`
    WITH allmv AS (
      SELECT m.product_id, SUM(${signedQty}) AS qty, SUM(${signedCost}) AS val, MIN(m.movement_date)::date AS first_date
      FROM "${S}"."inventory_movements" m
      WHERE m.tenant_id = :tenantId
      GROUP BY m.product_id
    ),
    dw AS (
      SELECT (SELECT w.id FROM "${S}"."warehouses" w WHERE w.tenant_id = :tenantId
        ORDER BY w.is_default DESC NULLS LAST, w.is_main DESC NULLS LAST, w.created_at ASC LIMIT 1) AS id
    )
    SELECT p.id, p.sku, p.name, p.is_active,
      COALESCE(p.current_stock, 0) AS current_stock, COALESCE(p.average_cost, 0) AS average_cost,
      COALESCE(p.current_stock, 0) - COALESCE(a.qty, 0) AS undoc_qty,
      COALESCE(p.current_stock, 0) * COALESCE(p.average_cost, 0) - COALESCE(a.val, 0) AS undoc_val,
      COALESCE(p.warehouse_id, dw.id) AS warehouse_id, w.name AS warehouse,
      to_char(LEAST(p.created_at::date, a.first_date - 1), 'YYYY-MM-DD') AS reg_date,
      to_char(a.first_date, 'YYYY-MM-DD') AS first_movement_date
    FROM "${S}"."products" p
    CROSS JOIN dw
    LEFT JOIN allmv a ON a.product_id = p.id
    LEFT JOIN "${S}"."warehouses" w ON w.id = COALESCE(p.warehouse_id, dw.id)
    WHERE p.tenant_id = :tenantId AND p.product_type <> 'service'
      AND ABS(COALESCE(p.current_stock, 0) - COALESCE(a.qty, 0)) > 0.0001
    ORDER BY ABS(COALESCE(p.current_stock, 0) * COALESCE(p.average_cost, 0) - COALESCE(a.val, 0)) DESC, p.name`, {
    replacements: { tenantId }, type: QueryTypes.SELECT, transaction,
  });
  const today = localDate(new Date());
  return rows.map((r) => {
    const qty = round4(r.undoc_qty);
    const absQty = Math.abs(qty);
    let value = round2(Math.abs(Number(r.undoc_val) || 0));
    // Valor con signo contrario a la cantidad (datos inconsistentes): al costo promedio.
    if ((Number(r.undoc_val) || 0) * qty < 0) value = round2(absQty * Number(r.average_cost));
    return {
      product_id: r.id, sku: r.sku, name: r.name, is_active: r.is_active,
      current_stock: round4(r.current_stock),
      direction: qty > 0 ? 'in' : 'out',
      quantity: absQty,
      signed_qty: qty,
      value,
      unit_cost: absQty > 0 ? round2(value / absQty) : 0,
      warehouse_id: r.warehouse_id, warehouse: r.warehouse,
      date: r.reg_date && r.reg_date < today ? r.reg_date : today,
      first_movement_date: r.first_movement_date,
    };
  });
}

async function batches(tenantId) {
  return sequelize.query(`
    SELECT m.reference_id AS batch_id, MAX(m.reference_number) AS reference, MIN(m.created_at) AS created_at,
      COUNT(*)::int AS products,
      SUM(CASE WHEN m.direction = 'in' THEN m.quantity ELSE -m.quantity END) AS net_qty,
      SUM(CASE WHEN m.direction = 'in' THEN m.total_cost ELSE -m.total_cost END) AS net_value,
      MAX(TRIM(CONCAT(u.first_name, ' ', u.last_name))) AS user_name
    FROM "${schema()}"."inventory_movements" m
    LEFT JOIN public.users u ON u.id = m.user_id
    WHERE m.tenant_id = :tenantId AND m.reference_type = :refType
    GROUP BY m.reference_id
    ORDER BY MIN(m.created_at) DESC`, { replacements: { tenantId, refType: REF_TYPE }, type: QueryTypes.SELECT })
    .then((rows) => rows.map((r) => ({ ...r, net_qty: round4(r.net_qty), net_value: round2(r.net_value) })));
}

function totalsOf(rows) {
  const ins = rows.filter((r) => r.direction === 'in');
  const outs = rows.filter((r) => r.direction === 'out');
  return {
    products: rows.length,
    in_products: ins.length, in_qty: round4(ins.reduce((s, r) => s + r.quantity, 0)), in_value: round2(ins.reduce((s, r) => s + r.value, 0)),
    out_products: outs.length, out_qty: round4(outs.reduce((s, r) => s + r.quantity, 0)), out_value: round2(outs.reduce((s, r) => s + r.value, 0)),
    without_warehouse: rows.filter((r) => !r.warehouse_id).length,
  };
}

async function preview(tenantId, { limit = 200 } = {}) {
  const rows = await pendingRows(tenantId);
  return {
    totals: totalsOf(rows),
    rows: rows.slice(0, Math.min(Math.max(Number(limit) || 200, 1), 1000)),
    batches: await batches(tenantId),
  };
}

async function apply(tenantId, userId) {
  return sequelize.transaction(async (transaction) => {
    // Una regularización a la vez por empresa.
    await sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:key))', { replacements: { key: `stock_regularization:${tenantId}` }, transaction });
    const all = await pendingRows(tenantId, { transaction });
    const rows = all.filter((r) => r.warehouse_id);
    if (!rows.length) {
      const e = new Error(all.length ? 'No hay bodega para ubicar los saldos: crea una bodega primero' : 'No hay saldos por regularizar');
      e.statusCode = 400;
      throw e;
    }
    const batchId = crypto.randomUUID();
    const reference = `REG-${localDate(new Date()).replace(/-/g, '')}`;
    const numbers = await nextMovementNumbers(rows.length, { transaction });
    const CHUNK = 1000;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const payload = rows.slice(i, i + CHUNK).map((r, j) => ({
        movement_number: numbers[i + j],
        reason: r.direction === 'in' ? 'initial_stock' : 'adjustment_out',
        direction: r.direction,
        product_id: r.product_id,
        warehouse_id: r.warehouse_id,
        quantity: r.quantity,
        unit_cost: r.unit_cost,
        total_cost: r.value,
        new_stock: r.direction === 'in' ? r.quantity : -r.quantity,
        movement_date: r.date,
      }));
      await sequelize.query(`
        INSERT INTO "${schema()}"."inventory_movements"
          (tenant_id, movement_number, movement_type, movement_reason, direction, reference_type, reference_id, reference_number,
           product_id, warehouse_id, quantity, unit_cost, total_cost, previous_stock, new_stock, stock_before, stock_after,
           notes, status, user_id, created_by, movement_date, created_at, updated_at)
        SELECT :tenantId, x.movement_number, x.reason, x.reason, x.direction, :refType, :batchId, :reference,
           x.product_id, x.warehouse_id, x.quantity, x.unit_cost, x.total_cost, 0, x.new_stock, 0, x.new_stock,
           'Regularización de saldo sin movimiento de soporte (no modifica existencias ni contabilidad)', 'completed',
           :userId, :userId, x.movement_date::date, NOW(), NOW()
        FROM json_to_recordset(:payload) AS x(movement_number text, reason text, direction text, product_id uuid, warehouse_id uuid,
          quantity numeric, unit_cost numeric, total_cost numeric, new_stock numeric, movement_date text)`, {
        replacements: { tenantId, refType: REF_TYPE, batchId, reference, userId: userId || null, payload: JSON.stringify(payload) },
        transaction,
      });
    }
    return { batch_id: batchId, reference, totals: totalsOf(rows), skipped_without_warehouse: all.length - rows.length };
  });
}

async function undo(tenantId, batchId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(batchId || ''))) {
    throw Object.assign(new Error('Lote inválido'), { statusCode: 400 });
  }
  const [, meta] = await sequelize.query(`
    DELETE FROM "${schema()}"."inventory_movements"
    WHERE tenant_id = :tenantId AND reference_type = :refType AND reference_id = :batchId`, {
    replacements: { tenantId, refType: REF_TYPE, batchId },
  });
  const deleted = meta?.rowCount ?? 0;
  if (!deleted) throw Object.assign(new Error('Lote no encontrado'), { statusCode: 404 });
  return { deleted };
}

module.exports = { preview, apply, undo, pendingRows, REF_TYPE };
