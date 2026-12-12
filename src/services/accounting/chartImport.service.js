// backend/src/services/accounting/chartImport.service.js
// Importación del plan de cuentas desde Excel (plantilla, validación sin
// guardar e importación). Pensado para la puesta en marcha de una empresa que
// trae su plan de su sistema anterior.
//
// Reglas:
// - El tipo y la cuenta padre salen del código según el PUC si no se indican:
//   1 activo, 2 pasivo, 3 patrimonio, 4 ingreso, 5 gasto, 6 y 7 costo; la
//   padre es la cuenta existente (o del archivo) con el prefijo más largo.
// - Cuentas que ya existen: no se cambia el código ni el tipo. Con
//   "actualizar existentes" se actualizan el nombre, el rubro NIIF, si acepta
//   movimientos y si está activa.
// - Traslados (crear → mover → actualizar, todo en una transacción): si una
//   cuenta que ya existe tiene movimientos o está en la configuración contable
//   (account_mappings) y el archivo le agrega subcuentas o la pasa a "no
//   acepta movimientos", o si su fila trae "Mover movimientos a", sus movimientos y sus mapeos pasan a la cuenta
//   destino. Destino: el de la pantalla, si no el de la columna, si no la
//   primera subcuenta de movimiento. Los movimientos se mueven con
//   accountMigration.service y quedan en su bitácora: directo si ninguno
//   contabilizado está en un período cerrado; si no, reclasificación con
//   asiento nuevo (lo contabilizado no se toca) + los borradores directo.
// - Sin traslado, una cuenta con movimientos no puede pasar a "no acepta
//   movimientos" ni recibir subcuentas.
// - Clases 8 y 9 (cuentas de orden) no se importan: Pitbox no las maneja.
const ExcelJS = require('exceljs');
const { QueryTypes } = require('sequelize');
const { sequelize } = require('../../config/database');
const { getCurrentSchema } = require('../../config/tenantContext');
const { coDateStr } = require('../../utils/colombiaTime');

const SHEET = 'Plan de cuentas';
const TYPES = { activo: 'activo', pasivo: 'pasivo', patrimonio: 'patrimonio', ingreso: 'ingreso', ingresos: 'ingreso', gasto: 'gasto', gastos: 'gasto', costo: 'costo', costos: 'costo' };
const TYPE_BY_CLASS = { 1: 'activo', 2: 'pasivo', 3: 'patrimonio', 4: 'ingreso', 5: 'gasto', 6: 'costo', 7: 'costo' };
const COLUMNS = [
  { key: 'code', header: 'Código', required: true, width: 14, help: 'Solo dígitos, según el PUC (1, 11, 1105, 110505…).' },
  { key: 'name', header: 'Nombre', required: true, width: 46 },
  { key: 'account_type', header: 'Tipo', width: 14, options: ['Activo', 'Pasivo', 'Patrimonio', 'Ingreso', 'Gasto', 'Costo'], help: 'Opcional: si se deja vacío sale del primer dígito del código.' },
  { key: 'accepts_entries', header: 'Acepta movimientos', width: 14, options: ['Sí', 'No'], help: 'Opcional: vacío = Sí si no tiene subcuentas en el archivo, No si las tiene.' },
  { key: 'niif_rubro', header: 'Rubro NIIF', width: 16, help: 'Opcional: código del rubro NIIF (ver Plan de cuentas en Pitbox).' },
  { key: 'is_active', header: 'Activa', width: 10, options: ['Sí', 'No'], help: 'Opcional: vacío = Sí.' },
  { key: 'move_to', header: 'Mover movimientos a', width: 18, help: 'Opcional, para cuentas que ya existen en Pitbox: código de la cuenta (nueva o existente) a la que pasan sus movimientos y su uso en la configuración contable. Si a una cuenta con movimientos le agregas subcuentas y lo dejas vacío, Pitbox propone la primera subcuenta.' },
];

const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const yesNo = (v) => {
  const t = norm(v);
  if (!t) return null;
  if (['si', 's', 'yes', 'y', 'true', '1', 'x'].includes(t)) return true;
  if (['no', 'n', 'false', '0'].includes(t)) return false;
  return undefined;
};
const cellText = (v) => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    if (v.richText) return v.richText.map((r) => r.text).join('');
    if (v.text !== undefined) return String(v.text);
    if (v.result !== undefined) return String(v.result);
  }
  return String(v);
};

async function buildTemplate() {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Pitbox';
  const ws = wb.addWorksheet(SHEET, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = COLUMNS.map((c) => ({ header: c.required ? `${c.header}*` : c.header, key: c.key, width: c.width }));
  const head = ws.getRow(1);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.height = 30;
  COLUMNS.forEach((c, i) => {
    head.getCell(i + 1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: c.required ? 'FFC2410C' : 'FF475569' } };
    if (c.help) head.getCell(i + 1).note = c.help;
    if (c.key === 'code' || c.key === 'move_to') ws.getColumn(i + 1).numFmt = '@';
    if (c.options) {
      const letter = ws.getColumn(i + 1).letter;
      for (let r = 2; r <= 3000; r += 1) ws.getCell(`${letter}${r}`).dataValidation = { type: 'list', allowBlank: true, formulae: [`"${c.options.join(',')}"`], showErrorMessage: false };
    }
  });
  [['1', 'Activo'], ['11', 'Disponible'], ['1105', 'Caja'], ['110505', 'Caja general'], ['110510', 'Cajas menores']].forEach(([code, name]) => ws.addRow({ code, name }));

  const help = wb.addWorksheet('Instrucciones');
  help.columns = [{ header: 'Columna', width: 22 }, { header: 'Obligatoria', width: 12 }, { header: 'Qué escribir', width: 80 }];
  help.getRow(1).font = { bold: true };
  help.addRow(['Una cuenta por fila. Puedes incluir solo las cuentas nuevas o el plan completo: las que ya existen en Pitbox se reconocen por el código. Las filas de ejemplo se pueden borrar.']);
  help.mergeCells('A2:C2');
  for (const c of COLUMNS) help.addRow([c.header, c.required ? 'Sí' : '', [c.help, c.options ? `Valores: ${c.options.join(', ')}.` : ''].filter(Boolean).join(' ')]);
  help.addRow(['', '', 'La cuenta padre se deduce del código (la de prefijo más largo). Las cuentas de orden (clases 8 y 9) no se importan.']);
  help.addRow(['', '', 'Si una cuenta que ya tiene movimientos recibe subcuentas, Pitbox mueve sus movimientos y su uso en la configuración contable a la primera subcuenta (o a la que indiques en "Mover movimientos a"). Al validar ves cada traslado y puedes cambiar el destino antes de importar.']);
  help.getColumn(3).alignment = { wrapText: true, vertical: 'top' };
  return wb.xlsx.writeBuffer();
}

async function readRows(buffer) {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer);
  } catch {
    throw httpError(400, 'El archivo no es un Excel válido (.xlsx)');
  }
  const ws = wb.getWorksheet(SHEET) || wb.worksheets[0];
  if (!ws) return [];
  const byHeader = new Map(COLUMNS.map((c) => [norm(c.header), c.key]));
  [['codigo cuenta', 'code'], ['cuenta', 'code'], ['descripcion', 'name'], ['nombre cuenta', 'name'], ['naturaleza', 'account_type'], ['movimiento', 'accepts_entries'], ['auxiliar', 'accepts_entries'], ['mover a', 'move_to'], ['trasladar a', 'move_to'], ['migrar a', 'move_to']]
    .forEach(([h, k]) => byHeader.set(h, k));
  const colKey = [];
  ws.getRow(1).eachCell({ includeEmpty: false }, (cell, col) => {
    const k = byHeader.get(norm(cellText(cell.value).replace(/\*/g, '')));
    if (k) colKey[col] = k;
  });
  if (!colKey.includes('code') || !colKey.includes('name')) throw httpError(400, 'La hoja debe tener las columnas Código y Nombre (usa la plantilla)');
  const rows = [];
  ws.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const data = {};
    row.eachCell({ includeEmpty: false }, (cell, col) => {
      const k = colKey[col];
      if (k) data[k] = cellText(cell.value).trim();
    });
    if (data.code || data.name) rows.push({ rowNumber, data });
  });
  return rows;
}

/**
 * Movimientos de una cuenta, para decidir cómo trasladarlos: cuántos, rango
 * de fechas y cuántos contabilizados/borradores caen en períodos cerrados.
 */
async function movementStats(accountId) {
  const schema = getCurrentSchema() || 'public';
  const [s] = await sequelize.query(
    `SELECT COUNT(*)::int AS n,
            COUNT(*) FILTER (WHERE e.status = 'draft')::int AS drafts,
            COUNT(*) FILTER (WHERE e.status = 'posted' AND p.status = 'closed')::int AS posted_closed,
            COUNT(*) FILTER (WHERE e.status = 'draft' AND p.status = 'closed')::int AS draft_closed,
            MIN(e.entry_date)::text AS date_from, MAX(e.entry_date)::text AS date_to
       FROM "${schema}"."journal_entry_lines" l
       JOIN "${schema}"."journal_entries" e ON e.id = l.entry_id
       LEFT JOIN "${schema}"."fiscal_periods" p ON p.id = e.period_id
      WHERE l.account_id = :accountId AND e.status IN ('draft', 'posted')`,
    { replacements: { accountId }, type: QueryTypes.SELECT }
  );
  return s;
}

/**
 * Valida (dryRun) o importa. Devuelve { summary, rows, transfers, destinations }.
 * rows[].action: create | update | unchanged | error
 * transfers: cuentas existentes cuyos movimientos/mapeos pasan a otra cuenta.
 * moveTo: { códigoOrigen: códigoDestino } elegido en la pantalla (gana a la columna).
 */
async function importChart({ tenantId, buffer, dryRun = true, updateExisting = false, moveTo = {}, userId = null }) {
  const { ChartOfAccount, AccountMapping } = require('../../models');
  const { executeMigration, previewMigration, repointMappings } = require('./accountMigration.service');
  const raw = await readRows(buffer);
  if (!raw.length) throw httpError(400, 'El archivo no trae cuentas');
  if (raw.length > 5000) throw httpError(400, 'Máximo 5.000 cuentas por archivo');

  const existing = await ChartOfAccount.findAll({ where: { tenant_id: tenantId } });
  const byCode = new Map(existing.map((a) => [a.code, a]));
  const results = [];
  const seen = new Map();
  const parsed = [];
  const cleanCode = (v) => String(v || '').replace(/[\s.-]/g, '');

  for (const { rowNumber, data } of raw) {
    const r = { row: rowNumber, code: cleanCode(data.code), name: String(data.name || '').trim().slice(0, 255), action: null, message: null };
    const fail = (m) => { r.action = 'error'; r.message = m; results.push(r); };
    if (!/^\d{1,12}$/.test(r.code)) { fail('Código inválido: solo dígitos (máximo 12)'); continue; }
    if (!r.name) { fail('Falta el nombre'); continue; }
    if (seen.has(r.code)) { fail(`Código repetido en el archivo (ya está en la fila ${seen.get(r.code)})`); continue; }
    seen.set(r.code, rowNumber);
    const cls = Number(r.code[0]);
    if (cls === 8 || cls === 9 || cls === 0) { fail('Cuentas de orden (clases 8 y 9) no se importan'); continue; }
    let type = TYPE_BY_CLASS[cls];
    if (data.account_type) {
      const t = TYPES[norm(data.account_type)];
      if (!t) { fail(`Tipo inválido: ${data.account_type}`); continue; }
      type = t;
    }
    const accepts = yesNo(data.accepts_entries);
    const active = yesNo(data.is_active);
    if (accepts === undefined || active === undefined) { fail('"Acepta movimientos" y "Activa" van con Sí o No'); continue; }
    const move = cleanCode(data.move_to);
    if (move && !/^\d{1,12}$/.test(move)) { fail('"Mover movimientos a" debe ser un código de cuenta (solo dígitos)'); continue; }
    if (move && !byCode.has(r.code)) { fail('"Mover movimientos a" es solo para cuentas que ya existen en Pitbox'); continue; }
    parsed.push({ ...r, type, accepts, active, move_to: move || null, niif_rubro: data.niif_rubro ? String(data.niif_rubro).trim().slice(0, 20) : null });
  }

  // Más cortos primero: la padre se crea antes que sus hijas.
  parsed.sort((a, b) => a.code.length - b.code.length || a.code.localeCompare(b.code));
  const fileCodes = new Set(parsed.map((p) => p.code));
  const parsedByCode = new Map(parsed.map((p) => [p.code, p]));
  const newCodes = parsed.filter((p) => !byCode.has(p.code)).map((p) => p.code);
  const hasChildIn = (code) => [...fileCodes].some((c) => c !== code && c.startsWith(code)) || existing.some((a) => a.code !== code && a.code.startsWith(code));

  // Traslados: cuentas existentes con movimientos o mapeos que reciben
  // subcuentas nuevas o que traen destino (pantalla o columna).
  const mappingsByAccount = new Map();
  for (const m of await AccountMapping.findAll({ where: { tenant_id: tenantId }, attributes: ['event_type', 'account_id'] })) {
    if (!mappingsByAccount.has(m.account_id)) mappingsByAccount.set(m.account_id, []);
    mappingsByAccount.get(m.account_id).push(m.event_type);
  }
  const transfers = new Map();
  for (const a of existing) {
    const requested = cleanCode(moveTo?.[a.code]) || parsedByCode.get(a.code)?.move_to || null;
    const getsChildren = newCodes.some((c) => c !== a.code && c.startsWith(a.code));
    // También la que el archivo pasa a "no acepta movimientos".
    const stopsAccepting = updateExisting && a.accepts_entries && parsedByCode.get(a.code)?.accepts === false;
    if (!requested && !getsChildren && !stopsAccepting) continue;
    const stats = await movementStats(a.id);
    const mappings = mappingsByAccount.get(a.id) || [];
    if (!stats.n && !mappings.length) continue;
    transfers.set(a.code, {
      from: a, requested, stats, mappings,
      // Directo si nada contabilizado está en un período cerrado.
      mode: stats.n ? (stats.posted_closed ? 'reclassification' : 'direct') : null,
      to: null, to_name: null, auto: !requested, error: null, warning: null,
    });
  }

  const run = async (transaction, write) => {
    const planned = new Map(); // código → { type, level, accepts, active, name, id? }
    for (const a of existing) planned.set(a.code, { id: a.id, type: a.account_type, level: a.level, accepts: a.accepts_entries, active: a.is_active, name: a.name, existing: a });
    for (const p of parsed) {
      const fail = (m) => { p.action = 'error'; p.message = m; results.push(p); };
      // Padre: el prefijo más largo ya planeado.
      let parentCode = null;
      for (let len = p.code.length - 1; len >= 1; len -= 1) {
        if (planned.has(p.code.slice(0, len))) { parentCode = p.code.slice(0, len); break; }
      }
      const parent = parentCode ? planned.get(parentCode) : null;
      const current = byCode.get(p.code);

      if (current) {
        if (current.account_type !== p.type) { fail(`Ya existe como ${current.account_type}: el tipo no se cambia`); continue; }
        const changes = {};
        if (updateExisting) {
          if (current.name !== p.name) changes.name = p.name;
          if (p.niif_rubro && current.niif_rubro !== p.niif_rubro) changes.niif_rubro = p.niif_rubro;
          if (p.active !== null && current.is_active !== p.active) changes.is_active = p.active;
          if (p.accepts !== null && current.accepts_entries !== p.accepts) {
            if (!p.accepts && !transfers.has(p.code) && (await movementStats(current.id)).n) { fail('Tiene movimientos: no puede pasar a "no acepta movimientos" (indica a qué cuenta moverlos en "Mover movimientos a")'); continue; }
            changes.accepts_entries = p.accepts;
          }
        }
        const plan = planned.get(p.code);
        if (changes.name) plan.name = changes.name;
        if (changes.accepts_entries !== undefined) plan.accepts = changes.accepts_entries;
        if (changes.is_active !== undefined) plan.active = changes.is_active;
        if (!Object.keys(changes).length) { p.action = 'unchanged'; p.message = updateExisting ? 'Ya existe, sin cambios' : 'Ya existe (no se actualiza)'; results.push(p); continue; }
        if (write) await current.update(changes, { transaction });
        p.action = 'update';
        p.message = `Se actualiza: ${Object.keys(changes).join(', ')}`;
        results.push(p);
        continue;
      }

      if (parent && parent.type !== p.type) { fail(`La cuenta padre ${parentCode} es de tipo ${parent.type}`); continue; }
      if (parent && parent.accepts) {
        if (parent.existing && !transfers.has(parentCode) && (await movementStats(parent.existing.id)).n) { fail(`La cuenta padre ${parentCode} tiene movimientos: indica en su fila a qué cuenta moverlos ("Mover movimientos a")`); continue; }
        parent.accepts = false;
        if (write && parent.id) await ChartOfAccount.update({ accepts_entries: false }, { where: { id: parent.id, tenant_id: tenantId }, transaction });
      }
      const accepts = p.accepts !== null ? p.accepts : !hasChildIn(p.code);
      const level = parent ? parent.level + 1 : 1;
      const active = p.active !== null ? p.active : true;
      let id = null;
      if (write) {
        const created = await ChartOfAccount.create({
          tenant_id: tenantId, code: p.code, name: p.name, account_type: p.type, parent_id: parent?.id || null, level,
          accepts_entries: accepts, is_active: active, niif_rubro: p.niif_rubro || null,
        }, { transaction });
        id = created.id;
      }
      planned.set(p.code, { id, type: p.type, level, accepts, active, name: p.name });
      p.action = 'create';
      p.message = parentCode ? `Nueva, bajo ${parentCode}` : 'Nueva, de primer nivel';
      results.push(p);
    }

    // Destino de cada traslado, con el plan ya armado.
    for (const tr of transfers.values()) {
      const code = tr.from.code;
      tr.error = null;
      tr.warning = null;
      tr.to = tr.requested || [...planned.keys()].filter((c) => c !== code && c.startsWith(code) && planned.get(c).accepts).sort()[0] || null;
      const dest = tr.to ? planned.get(tr.to) : null;
      if (!tr.to) tr.error = 'No hay una subcuenta de movimiento a la cual pasar: elige el destino';
      else if (!dest) tr.error = `La cuenta destino ${tr.to} no existe ni está en el archivo`;
      else if (tr.to === code) tr.error = 'El destino es la misma cuenta';
      else if (!dest.accepts || !dest.active) tr.error = `La cuenta destino ${tr.to} debe estar activa y aceptar movimientos`;
      else if (transfers.has(tr.to)) tr.error = `La cuenta destino ${tr.to} también se traslada: elige su destino final`;
      else if (tr.stats.draft_closed) tr.error = `Tiene ${tr.stats.draft_closed} movimiento(s) en borrador en períodos cerrados: reabre esos períodos o anula esos borradores`;
      else if (dest.type !== tr.from.account_type) tr.warning = `Cambia de naturaleza (${tr.from.account_type} → ${dest.type}): verifica que sea correcto`;
      tr.to_name = dest?.name || null;

      if (!write || tr.error) continue;
      const reason = `Importación del plan de cuentas: ${code} pasa a ${tr.to}`;
      if (!tr.stats.n) {
        await repointMappings(tenantId, tr.from.id, dest.id, userId, transaction);
        continue;
      }
      const base = { fromAccountId: tr.from.id, toAccountId: dest.id, dateFrom: tr.stats.date_from, dateTo: tr.stats.date_to, reason };
      if (tr.mode === 'direct') {
        await executeMigration(tenantId, { ...base, mode: 'direct', updateMappings: true }, userId, transaction);
        continue;
      }
      // Hay contabilizados en períodos cerrados: lo contabilizado se
      // reclasifica con un asiento nuevo de hoy y los borradores se mueven.
      const preview = await previewMigration(tenantId, { ...base, mode: 'reclassification' }, transaction);
      const hasNet = preview.rows.some((r) => Math.abs(r.net) >= 0.01);
      if (hasNet) await executeMigration(tenantId, { ...base, mode: 'reclassification', entryDate: coDateStr(new Date()), updateMappings: true }, userId, transaction);
      if (tr.stats.drafts) await executeMigration(tenantId, { ...base, mode: 'direct', onlyDraft: true, updateMappings: !hasNet }, userId, transaction);
      if (!hasNet && !tr.stats.drafts) await repointMappings(tenantId, tr.from.id, dest.id, userId, transaction);
    }
    return planned;
  };

  // Primero se valida todo sin escribir; si no hay errores (y no es solo
  // validación) se vuelve a correr escribiendo dentro de una transacción.
  let planned = await run(null, false);
  const transferErrors = () => [...transfers.values()].filter((t) => t.error).length;
  const outTransfers = () => [...transfers.values()].map((t) => ({
    from_code: t.from.code, from_name: t.from.name, movements: t.stats.n, mappings: t.mappings,
    to_code: t.to, to_name: t.to_name, auto: t.auto, mode: t.mode, error: t.error, warning: t.warning,
  })).sort((a, b) => a.from_code.localeCompare(b.from_code));
  if (!dryRun) {
    const errorsFirst = results.filter((x) => x.action === 'error').length + transferErrors();
    if (errorsFirst) {
      // Con errores no se importa nada: se corrige el archivo y se vuelve a subir.
      throw Object.assign(httpError(400, `El archivo tiene ${errorsFirst} error(es): corrígelos y vuelve a importar`), { results: results.sort((a, b) => a.row - b.row), transfers: outTransfers() });
    }
    results.length = 0;
    for (const p of parsed) { p.action = null; p.message = null; }
    planned = await sequelize.transaction(async (t) => run(t, true));
  }

  const out = results.sort((a, b) => a.row - b.row).map(({ row, code, name, action, message }) => ({ row, code, name, action, message }));
  const count = (a) => out.filter((x) => x.action === a).length;
  const destinations = [...planned.entries()].filter(([, v]) => v.accepts && v.active).map(([code, v]) => ({ code, name: v.name })).sort((a, b) => a.code.localeCompare(b.code));
  return {
    summary: { total: out.length, create: count('create'), update: count('update'), unchanged: count('unchanged'), error: count('error'), transfers: transfers.size, transfer_errors: transferErrors() },
    rows: out,
    transfers: outTransfers(),
    destinations: dryRun ? destinations : undefined,
    dry_run: dryRun,
  };
}

module.exports = { buildTemplate, importChart, COLUMNS };
