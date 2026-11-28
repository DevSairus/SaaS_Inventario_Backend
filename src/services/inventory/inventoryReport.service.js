// backend/src/services/inventory/inventoryReport.service.js
//
// Kardex general de inventario (todas las referencias):
//
//  1. Resumen por producto en un periodo: saldo inicial, entradas, salidas,
//     traslados y saldo final, en cantidad y valor (costo promedio ponderado),
//     con totales por tipo de movimiento.
//  2. Detalle de movimientos de todas las referencias, con su documento.
//  Ambos con filtros y exportación a Excel.
//
// Cálculo del saldo:
//  - Sin bodega: anclado al inventario actual del producto (current_stock ×
//    average_cost) y reconstruido hacia atrás con los movimientos posteriores
//    a cada fecha. Así el saldo final a hoy es exactamente el stock real, y el
//    resultado coincide con el de las mediciones NIIF (niifMeasurements).
//    Los traslados entre bodegas van en su propia columna (neto): no son
//    compras ni ventas de la empresa.
//  - Con bodega: con los movimientos de esa bodega, más el "saldo sin
//    documento" del producto si esa es su bodega (ver abajo).
//    product_warehouse_stock no se mantiene en todas las empresas.
//
// Saldo sin documento: existencia que ningún movimiento explica
// (current_stock − neto de todos los movimientos), típico de datos migrados o
// cargados sin kardex. Se toma como saldo anterior a todo movimiento y se
// ubica en la bodega del producto (products.warehouse_id) o, si no tiene, en
// la bodega por defecto. Así la suma de las bodegas da el stock real, sin
// escribir movimientos retroactivos.
const ExcelJS = require('exceljs');
const { sequelize } = require('../../config/database');
const { QueryTypes } = require('sequelize');
const { getCurrentSchema } = require('../../config/tenantContext');

const schema = () => getCurrentSchema() || 'public';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f-]{36}$/i;
// `+ 0` convierte -0 en 0 (si no, se muestra "-$ 0").
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100 + 0;
const round4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000 + 0;
const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

// Grupos de movimiento (por movement_reason, o movement_type si falta).
const GROUPS = {
  purchases: { label: 'Compras', reasons: ['purchase_receipt'] },
  sales: { label: 'Ventas y taller', reasons: ['sale', 'sale_reversal', 'taller_repuesto'] },
  returns: { label: 'Devoluciones', reasons: ['customer_return', 'customer_return_reversal', 'supplier_return', 'supplier_return_reversal'] },
  adjustments: { label: 'Ajustes e inventario inicial', reasons: ['adjustment_in', 'adjustment_out', 'initial_stock'] },
  consumption: { label: 'Consumo interno', reasons: ['internal_consumption'] },
  transfers: { label: 'Traslados entre bodegas', reasons: ['transfer_send', 'transfer_receive', 'transfer_cancel'] },
};
const REASON_LABELS = {
  sale: 'Venta', sale_reversal: 'Reversión venta', purchase_receipt: 'Recepción compra',
  adjustment_in: 'Ajuste entrada', adjustment_out: 'Ajuste salida', transfer_send: 'Traslado salida',
  transfer_receive: 'Traslado entrada', transfer_cancel: 'Traslado cancelado', internal_consumption: 'Consumo interno',
  initial_stock: 'Inventario inicial', customer_return: 'Devolución cliente', customer_return_reversal: 'Reversión dev. cliente',
  supplier_return: 'Devolución proveedor', supplier_return_reversal: 'Reversión dev. proveedor', taller_repuesto: 'Repuesto taller',
};
const TRANSFER_REASONS = GROUPS.transfers.reasons;
const reasonSql = (alias = 'm') => `COALESCE(NULLIF(${alias}.movement_reason, ''), ${alias}.movement_type)`;
const groupCaseSql = (alias = 'm') => `CASE ${Object.entries(GROUPS)
  .map(([k, g]) => `WHEN ${reasonSql(alias)} IN (${g.reasons.map((r) => `'${r}'`).join(',')}) THEN '${k}'`).join(' ')} ELSE 'other' END`;
const signedQty = (alias = 'm') => `CASE ${alias}.direction WHEN 'in' THEN ${alias}.quantity WHEN 'out' THEN -${alias}.quantity ELSE 0 END`;
// Costo del movimiento: total_cost o, si falta, cantidad × costo unitario.
const costSql = (alias = 'm') => `COALESCE(NULLIF(${alias}.total_cost, 0), ${alias}.quantity * COALESCE(${alias}.unit_cost, 0))`;
const signedCost = (alias = 'm') => `CASE ${alias}.direction WHEN 'in' THEN ${costSql(alias)} WHEN 'out' THEN -${costSql(alias)} ELSE 0 END`;

const localToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date());

function parseFilters(q = {}) {
  const today = localToday();
  const from = q.from || `${today.slice(0, 7)}-01`;
  const to = q.to || today;
  if (!DATE_RE.test(from) || !DATE_RE.test(to)) throw httpError(400, 'Fechas inválidas (YYYY-MM-DD)');
  if (from > to) throw httpError(400, 'La fecha inicial no puede ser posterior a la final');
  const uuid = (v, label) => {
    if (!v) return null;
    if (!UUID_RE.test(String(v))) throw httpError(400, `${label} inválido`);
    return String(v);
  };
  return {
    from,
    to,
    warehouse_id: uuid(q.warehouse_id, 'Bodega'),
    category_id: uuid(q.category_id, 'Categoría'),
    product_id: uuid(q.product_id, 'Producto'),
    brand: q.brand ? String(q.brand).trim().slice(0, 100) : null,
    search: q.search ? String(q.search).trim().slice(0, 100) : null,
    status: ['active', 'inactive', 'all'].includes(q.status) ? q.status : 'active',
    only_moved: q.only_moved === 'true' || q.only_moved === true,
    stock: ['positive', 'zero', 'negative', 'all'].includes(q.stock) ? q.stock : 'all',
    group: Object.keys(GROUPS).concat('other').includes(q.group) ? q.group : null,
    reason: q.reason ? String(q.reason).slice(0, 50) : null,
    direction: ['in', 'out'].includes(q.direction) ? q.direction : null,
  };
}

// Filtros de producto comunes (resumen y detalle).
function productWhere(f, alias = 'p') {
  const parts = [`${alias}.tenant_id = :tenantId`, `${alias}.product_type <> 'service'`];
  if (f.status === 'active') parts.push(`${alias}.is_active = true`);
  else if (f.status === 'inactive') parts.push(`${alias}.is_active = false`);
  if (f.category_id) parts.push(`${alias}.category_id = :category_id`);
  if (f.product_id) parts.push(`${alias}.id = :product_id`);
  if (f.brand) parts.push(`${alias}.brand ILIKE :brand`);
  if (f.search) {
    f.search.split(/\s+/).filter(Boolean).slice(0, 6).forEach((w, i) => {
      parts.push(`(${alias}.name ILIKE :w${i} OR ${alias}.sku ILIKE :w${i} OR COALESCE(${alias}.barcode, '') ILIKE :w${i})`);
    });
  }
  return parts.join(' AND ');
}

function replacementsOf(tenantId, f) {
  const r = { tenantId, from: f.from, to: f.to, warehouse_id: f.warehouse_id, category_id: f.category_id, product_id: f.product_id, brand: f.brand ? `%${f.brand}%` : null, reason: f.reason, direction: f.direction };
  if (f.search) f.search.split(/\s+/).filter(Boolean).slice(0, 6).forEach((w, i) => { r[`w${i}`] = `%${w}%`; });
  return r;
}

const SORTS = {
  name: 'p.name', sku: 'p.sku', closing_qty: 'closing_qty', closing_value: 'closing_value',
  in_qty: 'in_qty', out_qty: 'out_qty', out_value: 'out_value', in_value: 'in_value', category: 'c.name',
};

// Bodega por defecto del tenant (mismo orden que createProduct).
const defaultWarehouseSql = () => `(SELECT dw.id FROM "${schema()}"."warehouses" dw WHERE dw.tenant_id = :tenantId
  ORDER BY dw.is_default DESC NULLS LAST, dw.is_main DESC NULLS LAST, dw.created_at ASC LIMIT 1)`;

// Saldo sin documento de un producto (cantidad y valor) y la bodega donde se ubica.
async function undocumentedBalance(tenantId, product) {
  // Servicios: no llevan existencia, no hay saldo que explicar.
  if (product.product_type === 'service') return { qty: 0, value: 0, warehouse_id: product.warehouse_id || null };
  const [row] = await sequelize.query(`
    SELECT COALESCE(SUM(${signedQty()}), 0) AS qty, COALESCE(SUM(${signedCost()}), 0) AS val,
      ${defaultWarehouseSql()} AS default_warehouse_id
    FROM "${schema()}"."inventory_movements" m
    WHERE m.tenant_id = :tenantId AND m.product_id = :productId`, {
    replacements: { tenantId, productId: product.id }, type: QueryTypes.SELECT,
  });
  const stock = Number(product.current_stock) || 0;
  const qty = round4(stock - (Number(row?.qty) || 0));
  const value = round2(stock * (Number(product.average_cost) || 0) - (Number(row?.val) || 0));
  return {
    qty: Math.abs(qty) > 0.0001 ? qty : 0,
    value: Math.abs(qty) > 0.0001 ? value : 0,
    warehouse_id: product.warehouse_id || row?.default_warehouse_id || null,
  };
}

// SQL del resumen por producto (sin paginar).
function summarySql(f) {
  const wh = Boolean(f.warehouse_id);
  const transferAsMove = wh; // con bodega, los traslados SÍ entran y salen de ella
  const notTransfer = `${reasonSql('m')} NOT IN (${TRANSFER_REASONS.map((r) => `'${r}'`).join(',')})`;
  const inRange = 'm.movement_date::date BETWEEN :from AND :to';
  const counted = transferAsMove ? 'true' : notTransfer;
  const stockFilter = {
    positive: 'AND x.closing_qty > 0.0001', zero: 'AND ABS(x.closing_qty) <= 0.0001', negative: 'AND x.closing_qty < -0.0001', all: '',
  }[f.stock];
  // Saldo sin documento ubicado en la bodega filtrada (solo con bodega).
  const undocQty = wh
    ? `CASE WHEN COALESCE(p.warehouse_id, (SELECT id FROM dw)) = :warehouse_id
         THEN COALESCE(p.current_stock, 0) - COALESCE(allmv.qty, 0) ELSE 0 END`
    : '0';
  const undocVal = wh
    ? `CASE WHEN COALESCE(p.warehouse_id, (SELECT id FROM dw)) = :warehouse_id
         THEN COALESCE(p.current_stock, 0) * COALESCE(p.average_cost, 0) - COALESCE(allmv.val, 0) ELSE 0 END`
    : '0';
  return `
    WITH ${wh ? `dw AS (SELECT ${defaultWarehouseSql()} AS id),
    allmv AS (
      SELECT m.product_id, SUM(${signedQty()}) AS qty, SUM(${signedCost()}) AS val
      FROM "${schema()}"."inventory_movements" m
      WHERE m.tenant_id = :tenantId
      GROUP BY m.product_id
    ),` : ''}
    mv AS (
      SELECT m.product_id,
        SUM(CASE WHEN m.movement_date::date >= :from THEN ${signedQty()} ELSE 0 END) AS after_from_qty,
        SUM(CASE WHEN m.movement_date::date >= :from THEN ${signedCost()} ELSE 0 END) AS after_from_val,
        SUM(CASE WHEN m.movement_date::date > :to THEN ${signedQty()} ELSE 0 END) AS after_to_qty,
        SUM(CASE WHEN m.movement_date::date > :to THEN ${signedCost()} ELSE 0 END) AS after_to_val,
        SUM(CASE WHEN m.movement_date::date < :from THEN ${signedQty()} ELSE 0 END) AS before_qty,
        SUM(CASE WHEN m.movement_date::date < :from THEN ${signedCost()} ELSE 0 END) AS before_val,
        SUM(CASE WHEN ${inRange} AND m.direction = 'in' AND ${counted} THEN m.quantity ELSE 0 END) AS in_qty,
        SUM(CASE WHEN ${inRange} AND m.direction = 'in' AND ${counted} THEN ${costSql()} ELSE 0 END) AS in_value,
        SUM(CASE WHEN ${inRange} AND m.direction = 'out' AND ${counted} THEN m.quantity ELSE 0 END) AS out_qty,
        SUM(CASE WHEN ${inRange} AND m.direction = 'out' AND ${counted} THEN ${costSql()} ELSE 0 END) AS out_value,
        SUM(CASE WHEN ${inRange} AND NOT (${counted}) THEN ${signedQty()} ELSE 0 END) AS transfer_qty,
        SUM(CASE WHEN ${inRange} AND NOT (${counted}) THEN ${signedCost()} ELSE 0 END) AS transfer_value,
        COUNT(*) FILTER (WHERE ${inRange}) AS moves_in_range,
        MAX(CASE WHEN m.direction = 'in' AND m.movement_date::date <= :to AND ${counted} THEN m.movement_date END)::date AS last_in,
        MAX(CASE WHEN m.direction = 'out' AND m.movement_date::date <= :to AND ${counted} THEN m.movement_date END)::date AS last_out
      FROM "${schema()}"."inventory_movements" m
      WHERE m.tenant_id = :tenantId ${wh ? 'AND m.warehouse_id = :warehouse_id' : ''}
      GROUP BY m.product_id
    ),
    x AS (
      SELECT p.id, p.sku, p.name, p.brand, p.unit_of_measure, p.is_active, p.base_price,
        c.name AS category,
        ${wh
    ? `(${undocQty}) AS undoc_qty,
           (${undocQty}) + COALESCE(mv.before_qty, 0) AS opening_qty,
           (${undocVal}) + COALESCE(mv.before_val, 0) AS opening_value,
           (${undocQty}) + COALESCE(mv.before_qty, 0) + COALESCE(mv.after_from_qty, 0) - COALESCE(mv.after_to_qty, 0) AS closing_qty,
           (${undocVal}) + COALESCE(mv.before_val, 0) + COALESCE(mv.after_from_val, 0) - COALESCE(mv.after_to_val, 0) AS closing_value,`
    : `0 AS undoc_qty,
           COALESCE(p.current_stock, 0) - COALESCE(mv.after_from_qty, 0) AS opening_qty,
           COALESCE(p.current_stock, 0) * COALESCE(p.average_cost, 0) - COALESCE(mv.after_from_val, 0) AS opening_value,
           COALESCE(p.current_stock, 0) - COALESCE(mv.after_to_qty, 0) AS closing_qty,
           COALESCE(p.current_stock, 0) * COALESCE(p.average_cost, 0) - COALESCE(mv.after_to_val, 0) AS closing_value,`}
        COALESCE(mv.in_qty, 0) AS in_qty, COALESCE(mv.in_value, 0) AS in_value,
        COALESCE(mv.out_qty, 0) AS out_qty, COALESCE(mv.out_value, 0) AS out_value,
        COALESCE(mv.transfer_qty, 0) AS transfer_qty, COALESCE(mv.transfer_value, 0) AS transfer_value,
        COALESCE(mv.moves_in_range, 0) AS moves_in_range, mv.last_in, mv.last_out
      FROM "${schema()}"."products" p
      LEFT JOIN "${schema()}"."categories" c ON c.id = p.category_id
      LEFT JOIN mv ON mv.product_id = p.id
      ${wh ? 'LEFT JOIN allmv ON allmv.product_id = p.id' : ''}
      WHERE ${productWhere(f)} ${wh ? `AND (mv.product_id IS NOT NULL OR ABS(${undocQty}) > 0.0001)` : ''}
    )
    SELECT * FROM x WHERE true
      ${f.only_moved ? 'AND x.moves_in_range > 0' : ''}
      ${stockFilter}`;
}

function shapeRow(r) {
  const closingQty = round4(r.closing_qty);
  const closingValue = round2(r.closing_value);
  return {
    id: r.id, sku: r.sku, name: r.name, brand: r.brand, category: r.category, unit: r.unit_of_measure, is_active: r.is_active,
    sale_price: round2(r.base_price),
    opening_qty: round4(r.opening_qty), opening_value: round2(r.opening_value),
    in_qty: round4(r.in_qty), in_value: round2(r.in_value),
    out_qty: round4(r.out_qty), out_value: round2(r.out_value),
    transfer_qty: round4(r.transfer_qty), transfer_value: round2(r.transfer_value),
    closing_qty: closingQty, closing_value: closingValue,
    closing_avg_cost: closingQty > 0.0001 ? round2(closingValue / closingQty) : null,
    moves: Number(r.moves_in_range) || 0,
    undocumented_qty: round4(r.undoc_qty),
    last_in: r.last_in, last_out: r.last_out,
  };
}

async function summary(tenantId, query = {}, { all = false } = {}) {
  const f = parseFilters(query);
  const sortKey = SORTS[query.sort_by] ? query.sort_by : 'name';
  const dir = String(query.sort_order).toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 500);
  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  const repl = { ...replacementsOf(tenantId, f), limit, offset: (page - 1) * limit };
  const base = summarySql(f);
  const orderCol = SORTS[sortKey].replace(/^p\./, '').replace(/^c\.name$/, 'category');

  const [rows, [totals]] = await Promise.all([
    sequelize.query(`${base} ORDER BY ${orderCol} ${dir} NULLS LAST, name ASC ${all ? 'LIMIT 200000' : 'LIMIT :limit OFFSET :offset'}`, { replacements: repl, type: QueryTypes.SELECT }),
    sequelize.query(`SELECT COUNT(*)::int AS count,
        SUM(opening_qty) AS opening_qty, SUM(opening_value) AS opening_value,
        SUM(in_qty) AS in_qty, SUM(in_value) AS in_value, SUM(out_qty) AS out_qty, SUM(out_value) AS out_value,
        SUM(transfer_qty) AS transfer_qty, SUM(transfer_value) AS transfer_value,
        SUM(closing_qty) AS closing_qty, SUM(closing_value) AS closing_value,
        COUNT(*) FILTER (WHERE moves_in_range > 0)::int AS moved,
        COUNT(*) FILTER (WHERE closing_qty < -0.0001)::int AS negative,
        COUNT(*) FILTER (WHERE ABS(undoc_qty) > 0.0001)::int AS undocumented,
        SUM(undoc_qty) AS undocumented_qty
      FROM (${base}) t`, { replacements: repl, type: QueryTypes.SELECT }),
  ]);

  // Totales del periodo por tipo de movimiento (mismos filtros de producto).
  const byGroup = await sequelize.query(`
    SELECT ${groupCaseSql('m')} AS grp,
      SUM(CASE WHEN m.direction = 'in' THEN m.quantity ELSE 0 END) AS in_qty,
      SUM(CASE WHEN m.direction = 'in' THEN ${costSql()} ELSE 0 END) AS in_value,
      SUM(CASE WHEN m.direction = 'out' THEN m.quantity ELSE 0 END) AS out_qty,
      SUM(CASE WHEN m.direction = 'out' THEN ${costSql()} ELSE 0 END) AS out_value,
      COUNT(*)::int AS moves
    FROM "${schema()}"."inventory_movements" m
    JOIN "${schema()}"."products" p ON p.id = m.product_id
    WHERE m.tenant_id = :tenantId AND m.movement_date::date BETWEEN :from AND :to
      ${f.warehouse_id ? 'AND m.warehouse_id = :warehouse_id' : ''}
      AND ${productWhere(f)}
    GROUP BY 1`, { replacements: repl, type: QueryTypes.SELECT });

  const t = totals || {};
  return {
    filters: f,
    mode: f.warehouse_id ? 'warehouse' : 'global',
    rows: rows.map(shapeRow),
    totals: {
      products: t.count || 0, moved: t.moved || 0, negative: t.negative || 0,
      undocumented: t.undocumented || 0, undocumented_qty: round4(t.undocumented_qty),
      opening_qty: round4(t.opening_qty), opening_value: round2(t.opening_value),
      in_qty: round4(t.in_qty), in_value: round2(t.in_value),
      out_qty: round4(t.out_qty), out_value: round2(t.out_value),
      transfer_qty: round4(t.transfer_qty), transfer_value: round2(t.transfer_value),
      closing_qty: round4(t.closing_qty), closing_value: round2(t.closing_value),
    },
    by_group: [...Object.entries(GROUPS), ['other', { label: 'Otros' }]].map(([key, g]) => {
      const r = byGroup.find((x) => x.grp === key) || {};
      return { key, label: g.label, moves: r.moves || 0, in_qty: round4(r.in_qty), in_value: round2(r.in_value), out_qty: round4(r.out_qty), out_value: round2(r.out_value) };
    }).filter((g) => g.moves > 0),
    pagination: { page, limit, total: t.count || 0, pages: Math.ceil((t.count || 0) / limit) },
  };
}

/* ═════════════════════ Detalle de movimientos ═════════════════════ */

// Número del documento que originó el movimiento, por tipo de referencia.
const DOC_JOINS = [
  ['sale', 'sales', "COALESCE(d_sale.dian_invoice_number, d_sale.sale_number)"],
  ['purchase', 'purchases', "COALESCE(d_purchase.purchase_number, '') || CASE WHEN d_purchase.invoice_number IS NOT NULL THEN ' · Fact. ' || d_purchase.invoice_number ELSE '' END"],
  ['work_order', 'work_orders', 'd_work_order.order_number'],
  ['transfer', 'transfers', 'd_transfer.transfer_number'],
  ['adjustment', 'inventory_adjustments', 'd_adjustment.adjustment_number'],
  ['price_adjustment', 'price_adjustments', 'd_price_adjustment.adjustment_number'],
  ['customer_return', 'customer_returns', 'd_customer_return.return_number'],
  ['supplier_return', 'supplier_returns', 'd_supplier_return.return_number'],
  ['internal_consumption', 'internal_consumptions', 'd_internal_consumption.consumption_number'],
];

async function existingTables(names) {
  const rows = await sequelize.query(
    `SELECT table_name::text AS name FROM information_schema.tables WHERE table_schema = :schema AND table_name IN (:names)`,
    { replacements: { schema: schema(), names }, type: QueryTypes.SELECT },
  );
  // information_schema puede llegar como filas-arreglo según el driver.
  return new Set(rows.map((r) => (Array.isArray(r) ? r[0] : r.name)));
}

async function movements(tenantId, query = {}, { all = false } = {}) {
  const f = parseFilters(query);
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 500);
  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  const repl = { ...replacementsOf(tenantId, f), limit, offset: (page - 1) * limit };
  const tables = await existingTables(DOC_JOINS.map((d) => d[1]));
  const joins = DOC_JOINS.filter((d) => tables.has(d[1]));
  const where = [
    'm.tenant_id = :tenantId', 'm.movement_date::date BETWEEN :from AND :to', productWhere(f),
    f.warehouse_id ? 'm.warehouse_id = :warehouse_id' : null,
    f.direction ? 'm.direction = :direction' : null,
    f.reason ? `${reasonSql('m')} = :reason` : null,
    f.group ? `${groupCaseSql('m')} = '${f.group}'` : null,
  ].filter(Boolean).join(' AND ');
  const from = `
    FROM "${schema()}"."inventory_movements" m
    JOIN "${schema()}"."products" p ON p.id = m.product_id
    LEFT JOIN "${schema()}"."categories" c ON c.id = p.category_id
    LEFT JOIN "${schema()}"."warehouses" w ON w.id = m.warehouse_id
    LEFT JOIN public.users u ON u.id = m.user_id
    ${joins.map(([type, table]) => `LEFT JOIN "${schema()}"."${table}" d_${type} ON m.reference_type = '${type}' AND d_${type}.id = m.reference_id`).join('\n')}
    WHERE ${where}`;
  // Sin documento enlazado (p. ej. regularización de saldos): reference_number.
  const docExpr = `COALESCE(${joins.length ? `CASE m.reference_type ${joins.map(([type, , expr]) => `WHEN '${type}' THEN (${expr})`).join(' ')} END` : 'NULL'}, NULLIF(m.reference_number, ''))`;

  const [rows, [totals]] = await Promise.all([
    sequelize.query(`
      SELECT m.id, m.movement_number, m.movement_date, to_char(m.movement_date, 'YYYY-MM-DD') AS date, ${reasonSql('m')} AS reason, ${groupCaseSql('m')} AS grp,
        m.direction, m.quantity, m.unit_cost, ${costSql()} AS total_cost, m.previous_stock, m.new_stock,
        m.reference_type, m.reference_id, ${docExpr} AS document, m.notes,
        p.id AS product_id, p.sku, p.name AS product_name, p.unit_of_measure, c.name AS category,
        w.name AS warehouse, TRIM(CONCAT(u.first_name, ' ', u.last_name)) AS user_name
      ${from}
      ORDER BY m.movement_date ${String(query.sort_order).toUpperCase() === 'ASC' ? 'ASC' : 'DESC'}, m.created_at DESC
      ${all ? 'LIMIT 100000' : 'LIMIT :limit OFFSET :offset'}`, { replacements: repl, type: QueryTypes.SELECT }),
    sequelize.query(`
      SELECT COUNT(*)::int AS count,
        SUM(CASE WHEN m.direction = 'in' THEN m.quantity ELSE 0 END) AS in_qty,
        SUM(CASE WHEN m.direction = 'in' THEN ${costSql()} ELSE 0 END) AS in_value,
        SUM(CASE WHEN m.direction = 'out' THEN m.quantity ELSE 0 END) AS out_qty,
        SUM(CASE WHEN m.direction = 'out' THEN ${costSql()} ELSE 0 END) AS out_value
      ${from}`, { replacements: repl, type: QueryTypes.SELECT }),
  ]);
  const t = totals || {};
  return {
    filters: f,
    rows: rows.map((r) => ({
      ...r,
      reason_label: REASON_LABELS[r.reason] || r.reason,
      group_label: GROUPS[r.grp]?.label || 'Otros',
      quantity: round4(r.quantity), unit_cost: round2(r.unit_cost), total_cost: round2(r.total_cost),
      previous_stock: r.previous_stock != null ? round4(r.previous_stock) : null,
      new_stock: r.new_stock != null ? round4(r.new_stock) : null,
    })),
    totals: { count: t.count || 0, in_qty: round4(t.in_qty), in_value: round2(t.in_value), out_qty: round4(t.out_qty), out_value: round2(t.out_value) },
    pagination: { page, limit, total: t.count || 0, pages: Math.ceil((t.count || 0) / limit) },
  };
}

/* ═════════════════════ Excel ═════════════════════ */

const MONEY = '#,##0;[Red]-#,##0';
const QTY = '#,##0.##;[Red]-#,##0.##';

async function filterLabels(tenantId, f) {
  const labels = [`Periodo: ${f.from} a ${f.to}`];
  const one = async (sql, id) => (id ? (await sequelize.query(sql, { replacements: { id, tenantId }, type: QueryTypes.SELECT }))[0]?.name : null);
  const wh = await one(`SELECT name FROM "${schema()}"."warehouses" WHERE id = :id`, f.warehouse_id);
  const cat = await one(`SELECT name FROM "${schema()}"."categories" WHERE id = :id`, f.category_id);
  labels.push(`Bodega: ${wh || 'Todas'}`);
  if (cat) labels.push(`Categoría: ${cat}`);
  if (f.brand) labels.push(`Marca: ${f.brand}`);
  if (f.search) labels.push(`Búsqueda: ${f.search}`);
  if (f.only_moved) labels.push('Solo con movimiento en el periodo');
  if (f.stock !== 'all') labels.push(`Existencia: ${{ positive: 'positiva', zero: 'en cero', negative: 'negativa' }[f.stock]}`);
  labels.push(`Estado: ${{ active: 'activos', inactive: 'inactivos', all: 'todos' }[f.status]}`);
  return labels;
}

function sheetHeader(ws, title, companyName, labels, colCount) {
  ws.addRow([companyName]).font = { bold: true, size: 13 };
  ws.addRow([title]).font = { bold: true, size: 12 };
  ws.addRow([labels.join(' · ')]).font = { italic: true, color: { argb: 'FF555555' } };
  ws.addRow([`Generado: ${new Date().toLocaleString('es-CO', { timeZone: 'America/Bogota' })}`]).font = { color: { argb: 'FF777777' } };
  for (let r = 1; r <= 4; r += 1) ws.mergeCells(r, 1, r, colCount);
  ws.addRow([]);
}

function styleTable(ws, headerRowNumber, columns) {
  const head = ws.getRow(headerRowNumber);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.alignment = { vertical: 'middle', wrapText: true };
  head.height = 30;
  head.eachCell((cell) => { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF334155' } }; });
  columns.forEach((c, i) => {
    const col = ws.getColumn(i + 1);
    col.width = c.width || 14;
    if (c.fmt) col.numFmt = c.fmt;
  });
  ws.views = [{ state: 'frozen', ySplit: headerRowNumber }];
  ws.autoFilter = { from: { row: headerRowNumber, column: 1 }, to: { row: headerRowNumber, column: columns.length } };
}

async function companyName(tenantId) {
  const [t] = await sequelize.query('SELECT company_name, business_name FROM public.tenants WHERE id = :tenantId', { replacements: { tenantId }, type: QueryTypes.SELECT });
  return t?.business_name || t?.company_name || 'Empresa';
}

async function exportSummary(tenantId, query = {}) {
  const data = await summary(tenantId, query, { all: true });
  const global = data.mode === 'global';
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Pitbox';
  const ws = wb.addWorksheet('Kardex general');
  const cols = [
    { h: 'Código', k: 'sku', width: 16 }, { h: 'Producto', k: 'name', width: 40 }, { h: 'Categoría', k: 'category', width: 18 },
    { h: 'Marca', k: 'brand', width: 14 }, { h: 'Unidad', k: 'unit', width: 8 },
    { h: 'Saldo inicial cant.', k: 'opening_qty', fmt: QTY }, { h: 'Saldo inicial valor', k: 'opening_value', fmt: MONEY, width: 16 },
    { h: 'Entradas cant.', k: 'in_qty', fmt: QTY }, { h: 'Entradas valor', k: 'in_value', fmt: MONEY, width: 16 },
    { h: 'Salidas cant.', k: 'out_qty', fmt: QTY }, { h: 'Salidas valor', k: 'out_value', fmt: MONEY, width: 16 },
    ...(global ? [{ h: 'Traslados neto cant.', k: 'transfer_qty', fmt: QTY }, { h: 'Traslados neto valor', k: 'transfer_value', fmt: MONEY, width: 16 }] : []),
    { h: 'Saldo final cant.', k: 'closing_qty', fmt: QTY }, { h: 'Saldo final valor', k: 'closing_value', fmt: MONEY, width: 16 },
    { h: 'Costo promedio', k: 'closing_avg_cost', fmt: MONEY }, { h: 'Precio venta', k: 'sale_price', fmt: MONEY },
    { h: 'Movimientos', k: 'moves', width: 11 }, { h: 'Última entrada', k: 'last_in', width: 13 }, { h: 'Última salida', k: 'last_out', width: 13 },
  ];
  sheetHeader(ws, 'Kardex general de inventario (costo promedio ponderado)', await companyName(tenantId), await filterLabels(tenantId, data.filters), cols.length);
  ws.addRow(cols.map((c) => c.h));
  const headerRow = ws.rowCount;
  data.rows.forEach((r) => ws.addRow(cols.map((c) => r[c.k] ?? null)));
  const totalRow = ws.addRow(cols.map((c) => (c.k === 'name' ? `TOTAL (${data.totals.products} referencias)` : (data.totals[c.k] !== undefined && c.k !== 'sale_price' ? data.totals[c.k] : null))));
  totalRow.font = { bold: true };
  totalRow.eachCell((cell) => { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } }; });
  styleTable(ws, headerRow, cols);

  // Hoja por tipo de movimiento.
  const g = wb.addWorksheet('Por tipo de movimiento');
  const gcols = [{ h: 'Tipo', k: 'label', width: 30 }, { h: 'Movimientos', k: 'moves' }, { h: 'Entradas cant.', k: 'in_qty', fmt: QTY }, { h: 'Entradas valor', k: 'in_value', fmt: MONEY, width: 16 }, { h: 'Salidas cant.', k: 'out_qty', fmt: QTY }, { h: 'Salidas valor', k: 'out_value', fmt: MONEY, width: 16 }];
  g.addRow(gcols.map((c) => c.h));
  data.by_group.forEach((r) => g.addRow(gcols.map((c) => r[c.k])));
  styleTable(g, 1, gcols);
  if (global) g.addRow(['Los traslados entre bodegas no cambian el inventario total de la empresa: en la hoja principal van como neto aparte.']);
  return wb.xlsx.writeBuffer();
}

async function exportMovements(tenantId, query = {}) {
  const data = await movements(tenantId, { ...query, sort_order: 'ASC' }, { all: true });
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Pitbox';
  const ws = wb.addWorksheet('Movimientos');
  const cols = [
    { h: 'Fecha', k: 'date', width: 12 }, { h: 'Movimiento', k: 'movement_number', width: 14 }, { h: 'Tipo', k: 'reason_label', width: 20 },
    { h: 'Documento', k: 'document', width: 22 }, { h: 'Código', k: 'sku', width: 16 }, { h: 'Producto', k: 'product_name', width: 38 },
    { h: 'Categoría', k: 'category', width: 16 }, { h: 'Bodega', k: 'warehouse', width: 16 },
    { h: 'Entrada', k: 'in', fmt: QTY }, { h: 'Salida', k: 'out', fmt: QTY }, { h: 'Costo unitario', k: 'unit_cost', fmt: MONEY },
    { h: 'Valor', k: 'signed_value', fmt: MONEY, width: 15 }, { h: 'Stock anterior', k: 'previous_stock', fmt: QTY }, { h: 'Stock nuevo', k: 'new_stock', fmt: QTY },
    { h: 'Usuario', k: 'user_name', width: 18 }, { h: 'Notas', k: 'notes', width: 30 },
  ];
  const labels = await filterLabels(tenantId, data.filters);
  if (data.rows.length >= 100000) labels.push('Se exportaron los primeros 100.000 movimientos: acota el periodo');
  sheetHeader(ws, 'Detalle de movimientos de inventario', await companyName(tenantId), labels, cols.length);
  ws.addRow(cols.map((c) => c.h));
  const headerRow = ws.rowCount;
  data.rows.forEach((r) => {
    const row = {
      ...r,
      in: r.direction === 'in' ? r.quantity : null,
      out: r.direction === 'out' ? r.quantity : null,
      signed_value: r.direction === 'out' ? -r.total_cost : r.total_cost,
    };
    ws.addRow(cols.map((c) => row[c.k] ?? null));
  });
  const tr = ws.addRow(cols.map((c) => ({
    product_name: `TOTAL (${data.totals.count} movimientos)`, in: data.totals.in_qty, out: data.totals.out_qty, signed_value: round2(data.totals.in_value - data.totals.out_value),
  }[c.k] ?? null)));
  tr.font = { bold: true };
  styleTable(ws, headerRow, cols);
  return wb.xlsx.writeBuffer();
}

module.exports = { summary, movements, exportSummary, exportMovements, undocumentedBalance, GROUPS, REASON_LABELS, parseFilters };
