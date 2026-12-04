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
// - Una cuenta padre que tiene movimientos no puede recibir subcuentas (hay
//   que migrar sus movimientos primero); si no tiene, pasa a agrupadora.
// - Una cuenta con movimientos no puede pasar a "no acepta movimientos".
// - Clases 8 y 9 (cuentas de orden) no se importan: Pitbox no las maneja.
const ExcelJS = require('exceljs');
const { sequelize } = require('../../config/database');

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
    if (c.key === 'code') ws.getColumn(i + 1).numFmt = '@';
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
  [['codigo cuenta', 'code'], ['cuenta', 'code'], ['descripcion', 'name'], ['nombre cuenta', 'name'], ['naturaleza', 'account_type'], ['movimiento', 'accepts_entries'], ['auxiliar', 'accepts_entries']]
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
 * Valida (dryRun) o importa. Devuelve { summary, rows: [{ row, code, name, action, message }] }.
 * action: create | update | unchanged | error
 */
async function importChart({ tenantId, buffer, dryRun = true, updateExisting = false }) {
  const { ChartOfAccount, JournalEntryLine } = require('../../models');
  const raw = await readRows(buffer);
  if (!raw.length) throw httpError(400, 'El archivo no trae cuentas');
  if (raw.length > 5000) throw httpError(400, 'Máximo 5.000 cuentas por archivo');

  const existing = await ChartOfAccount.findAll({ where: { tenant_id: tenantId } });
  const byCode = new Map(existing.map((a) => [a.code, a]));
  const results = [];
  const seen = new Set();
  const parsed = [];

  for (const { rowNumber, data } of raw) {
    const r = { row: rowNumber, code: String(data.code || '').replace(/[\s.-]/g, ''), name: String(data.name || '').trim().slice(0, 255), action: null, message: null };
    const fail = (m) => { r.action = 'error'; r.message = m; results.push(r); };
    if (!/^\d{1,12}$/.test(r.code)) { fail('Código inválido: solo dígitos (máximo 12)'); continue; }
    if (!r.name) { fail('Falta el nombre'); continue; }
    if (seen.has(r.code)) { fail('Código repetido en el archivo'); continue; }
    seen.add(r.code);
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
    parsed.push({ ...r, type, accepts, active, niif_rubro: data.niif_rubro ? String(data.niif_rubro).trim().slice(0, 20) : null });
  }

  // Más cortos primero: la padre se crea antes que sus hijas.
  parsed.sort((a, b) => a.code.length - b.code.length || a.code.localeCompare(b.code));
  const fileCodes = new Set(parsed.map((p) => p.code));
  const hasChildIn = (code) => [...fileCodes].some((c) => c !== code && c.startsWith(code)) || existing.some((a) => a.code !== code && a.code.startsWith(code));
  const movementCache = new Map();
  const hasMovements = async (account) => {
    if (!account?.id) return false;
    if (!movementCache.has(account.id)) movementCache.set(account.id, (await JournalEntryLine.count({ where: { account_id: account.id } })) > 0);
    return movementCache.get(account.id);
  };

  const run = async (transaction, write) => {
    const planned = new Map(); // código → { type, level, accepts, id? }
    for (const a of existing) planned.set(a.code, { id: a.id, type: a.account_type, level: a.level, accepts: a.accepts_entries, existing: a });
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
            if (!p.accepts && await hasMovements(current)) { fail('Tiene movimientos: no puede pasar a "no acepta movimientos"'); continue; }
            changes.accepts_entries = p.accepts;
          }
        }
        if (!Object.keys(changes).length) { p.action = 'unchanged'; p.message = updateExisting ? 'Ya existe, sin cambios' : 'Ya existe (no se actualiza)'; results.push(p); continue; }
        if (write) await current.update(changes, { transaction });
        p.action = 'update';
        p.message = `Se actualiza: ${Object.keys(changes).join(', ')}`;
        results.push(p);
        continue;
      }

      if (parent && parent.type !== p.type) { fail(`La cuenta padre ${parentCode} es de tipo ${parent.type}`); continue; }
      if (parent && parent.accepts) {
        if (parent.existing && await hasMovements(parent.existing)) { fail(`La cuenta padre ${parentCode} tiene movimientos: migra sus movimientos a una subcuenta antes de agregarle subcuentas`); continue; }
        parent.accepts = false;
        if (write && parent.id) await ChartOfAccount.update({ accepts_entries: false }, { where: { id: parent.id, tenant_id: tenantId }, transaction });
      }
      const accepts = p.accepts !== null ? p.accepts : !hasChildIn(p.code);
      const level = parent ? parent.level + 1 : 1;
      let id = null;
      if (write) {
        const created = await ChartOfAccount.create({
          tenant_id: tenantId, code: p.code, name: p.name, account_type: p.type, parent_id: parent?.id || null, level,
          accepts_entries: accepts, is_active: p.active !== null ? p.active : true, niif_rubro: p.niif_rubro || null,
        }, { transaction });
        id = created.id;
      }
      planned.set(p.code, { id, type: p.type, level, accepts });
      p.action = 'create';
      p.message = parentCode ? `Nueva, bajo ${parentCode}` : 'Nueva, de primer nivel';
      results.push(p);
    }
  };

  // Primero se valida todo sin escribir; si no hay errores (y no es solo
  // validación) se vuelve a correr escribiendo dentro de una transacción.
  await run(null, false);
  if (!dryRun) {
    const errorsFirst = results.filter((x) => x.action === 'error').length;
    if (errorsFirst) {
      // Con errores no se importa nada: se corrige el archivo y se vuelve a subir.
      throw Object.assign(httpError(400, `El archivo tiene ${errorsFirst} fila(s) con error: corrígelas y vuelve a importar`), { results: results.sort((a, b) => a.row - b.row) });
    }
    results.length = 0;
    for (const p of parsed) { p.action = null; p.message = null; }
    await sequelize.transaction(async (t) => run(t, true));
  }

  const out = results.sort((a, b) => a.row - b.row).map(({ row, code, name, action, message }) => ({ row, code, name, action, message }));
  const count = (a) => out.filter((x) => x.action === a).length;
  return { summary: { total: out.length, create: count('create'), update: count('update'), unchanged: count('unchanged'), error: count('error') }, rows: out, dry_run: dryRun };
}

module.exports = { buildTemplate, importChart, COLUMNS };
