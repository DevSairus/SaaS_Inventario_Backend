// backend/src/services/payroll/payrollOpeningBalanceImport.service.js
//
// Saldos iniciales de nómina desde Excel (Nómina → Saldos iniciales →
// Importar desde Excel). La plantilla viene con los empleados del año (y sus
// saldos, si ya existen): basta llenar los valores. Mismas reglas que el
// formulario (payrollOpeningBalance.service.js#save):
//   - empleado por número de documento;
//   - fecha de corte dentro del año y no antes del ingreso;
//   - valores no negativos; días trabajados entre 0 y 360;
//   - si ya se generó el asiento, no se pueden cambiar cesantías ni intereses.
// Primero se valida todo; con un solo error no se importa nada. Las filas sin
// fecha de corte ni valores se omiten (empleados que no traen saldo).
const ExcelJS = require('exceljs');
const { Op } = require('sequelize');
const { sequelize } = require('../../config/database');

const SHEET = 'Saldos iniciales';
const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, statusCode: status, ...extra });
const round2 = (n) => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\*/g, '').replace(/\s+/g, ' ').trim();
const cellValue = (v) => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v;
  if (typeof v === 'object') {
    if (v.richText) return v.richText.map((r) => r.text).join('');
    if (v.result !== undefined) return v.result;
    if (v.text !== undefined) return String(v.text);
  }
  return v;
};

// Columnas: clave del saldo inicial, encabezado, ancho y ayuda.
const COLUMNS = [
  { key: 'document_number', header: 'Documento', width: 16, required: true, help: 'Número de documento del empleado (como está en Nómina → Empleados).' },
  { key: 'employee_name', header: 'Empleado', width: 32, help: 'Solo informativo: el empleado se identifica por el documento.' },
  { key: 'cutoff_date', header: 'Fecha de corte', width: 15, required: true, help: 'Último día liquidado en el sistema anterior, dentro del año (AAAA-MM-DD o DD/MM/AAAA).' },
  { key: 'base_prestacional', header: 'Base prestacional', width: 18, money: true, help: 'Salario + factores prestacionales devengados en el año antes de Pitbox (base de cesantías).' },
  { key: 'dias_trabajados', header: 'Días trabajados', width: 14, help: 'Días del año antes de Pitbox (0 a 360).' },
  { key: 'cesantias', header: 'Cesantías provisionadas', width: 18, money: true },
  { key: 'intereses_cesantias', header: 'Intereses de cesantías', width: 18, money: true },
  { key: 'prima_pagada_semestre', header: 'Prima pagada en el semestre', width: 18, money: true, help: 'Prima ya pagada en el semestre de la fecha de corte (la liquidación de retiro la descuenta).' },
  { key: 'ingresos_gravados', header: 'Ingresos gravados (220)', width: 18, money: true, help: 'Para el certificado de ingresos y retenciones (formulario 220).' },
  { key: 'auxilio_transporte', header: 'Auxilio de transporte', width: 16, money: true },
  { key: 'cesantias_pagadas', header: 'Cesantías pagadas', width: 16, money: true },
  { key: 'aportes_salud', header: 'Aportes salud', width: 14, money: true },
  { key: 'aportes_pension', header: 'Aportes pensión', width: 14, money: true },
  { key: 'pension_voluntaria', header: 'Pensión voluntaria', width: 16, money: true },
  { key: 'aportes_afc', header: 'Aportes AFC', width: 14, money: true },
  { key: 'retencion_fuente', header: 'Retención en la fuente', width: 16, money: true },
  { key: 'notes', header: 'Notas', width: 30 },
];
const MONEY_KEYS = COLUMNS.filter((c) => c.money).map((c) => c.key);
const VALUE_KEYS = [...MONEY_KEYS, 'dias_trabajados'];

const employeeName = (e) => [e?.first_name, e?.other_names, e?.first_surname, e?.second_surname].filter(Boolean).join(' ');
const docKey = (s) => String(s ?? '').replace(/[\s.,-]/g, '').toUpperCase();
const pad = (n) => String(n).padStart(2, '0');

/** Montos: número de Excel, "1.234.567,50", "1,234,567.50", "$ 1.234.567". */
function parseMoney(v) {
  if (v === '' || v === null || v === undefined) return 0;
  if (typeof v === 'number') return v;
  let s = String(v).replace(/[$\s]/g, '');
  if (!s) return 0;
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    // El separador que va de último es el decimal.
    s = lastComma > lastDot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (lastComma >= 0) {
    s = /,\d{1,2}$/.test(s) && (s.match(/,/g) || []).length === 1 ? s.replace(',', '.') : s.replace(/,/g, '');
  } else if (lastDot >= 0 && (s.match(/\./g) || []).length > 1) {
    s = s.replace(/\./g, '');
  } else if (lastDot >= 0 && /\.\d{3}$/.test(s)) {
    s = s.replace('.', ''); // "1.500" = mil quinientos
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

/** Fecha: Date de Excel, "2026-06-30", "30/06/2026". Devuelve AAAA-MM-DD o null. */
function parseDate(v) {
  if (v === '' || v === null || v === undefined) return null;
  if (v instanceof Date && !Number.isNaN(v.getTime())) return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
  const s = String(v).trim();
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (m) return `${m[3]}-${pad(m[2])}-${pad(m[1])}`;
  return 'invalid';
}

const validDate = (iso) => {
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
};

async function employeesForYear(tenantId, year) {
  const { Employee } = require('../../models');
  return Employee.findAll({
    where: {
      tenant_id: tenantId,
      [Op.or]: [{ is_active: true }, { termination_date: { [Op.gte]: `${year}-01-01` } }],
    },
    attributes: ['id', 'document_number', 'first_name', 'other_names', 'first_surname', 'second_surname', 'hire_date', 'is_active'],
    order: [['first_surname', 'ASC'], ['first_name', 'ASC']],
  });
}

/** Plantilla con los empleados del año y sus saldos (si ya existen). */
async function buildTemplate(tenantId, year) {
  const { PayrollOpeningBalance } = require('../../models');
  const [employees, existing] = await Promise.all([
    employeesForYear(tenantId, year),
    PayrollOpeningBalance.findAll({ where: { tenant_id: tenantId, year } }),
  ]);
  const byEmployee = new Map(existing.map((r) => [r.employee_id, r]));

  const wb = new ExcelJS.Workbook();
  wb.creator = 'Pitbox';
  const ws = wb.addWorksheet(SHEET, { views: [{ state: 'frozen', xSplit: 2, ySplit: 1 }] });
  ws.columns = COLUMNS.map((c) => ({ header: c.required ? `${c.header}*` : c.header, key: c.key, width: c.width }));
  const head = ws.getRow(1);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.alignment = { wrapText: true, vertical: 'middle' };
  head.height = 34;
  COLUMNS.forEach((c, i) => {
    head.getCell(i + 1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: c.required ? 'FFC2410C' : 'FF475569' } };
    if (c.help) head.getCell(i + 1).note = c.help;
    if (c.money) ws.getColumn(i + 1).numFmt = '#,##0.00';
    if (c.key === 'document_number' || c.key === 'cutoff_date') ws.getColumn(i + 1).numFmt = '@';
  });
  for (const e of employees) {
    const ob = byEmployee.get(e.id);
    const row = { document_number: String(e.document_number), employee_name: employeeName(e) };
    if (ob) {
      row.cutoff_date = String(ob.cutoff_date).slice(0, 10);
      for (const k of VALUE_KEYS) row[k] = Number(ob[k]) || 0;
      row.notes = ob.notes || '';
    }
    ws.addRow(row);
  }

  const help = wb.addWorksheet('Instrucciones');
  help.columns = [{ header: 'Columna', width: 28 }, { header: 'Obligatoria', width: 12 }, { header: 'Qué escribir', width: 90 }];
  help.getRow(1).font = { bold: true };
  help.addRow([`Saldos iniciales de nómina del año ${year}: lo acumulado en el sistema anterior hasta la fecha de corte. Un empleado por fila; vienen los empleados del año. Deje sin fecha y sin valores a quien no trae saldo (esa fila se omite). Si un empleado ya tiene saldo, la fila lo actualiza.`]);
  help.mergeCells('A2:C2');
  help.getRow(2).alignment = { wrapText: true };
  help.getRow(2).height = 45;
  for (const c of COLUMNS) help.addRow([c.header, c.required ? 'Sí' : '', c.help || (c.money ? 'Valor en pesos (sin negativos).' : '')]);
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
  [['cedula', 'document_number'], ['numero de documento', 'document_number'], ['identificacion', 'document_number'], ['fecha corte', 'cutoff_date'], ['dias', 'dias_trabajados']]
    .forEach(([h, k]) => byHeader.set(h, k));
  const colKey = [];
  ws.getRow(1).eachCell({ includeEmpty: false }, (cell, col) => {
    const k = byHeader.get(norm(cellValue(cell.value)));
    if (k) colKey[col] = k;
  });
  if (!colKey.includes('document_number') || !colKey.includes('cutoff_date')) {
    throw httpError(400, 'La hoja debe tener las columnas Documento y Fecha de corte (use la plantilla)');
  }
  const rows = [];
  ws.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const data = {};
    row.eachCell({ includeEmpty: false }, (cell, col) => {
      const k = colKey[col];
      if (k) data[k] = cellValue(cell.value);
    });
    if (Object.values(data).some((v) => v !== '' && v !== null && v !== undefined)) rows.push({ rowNumber, data });
  });
  return rows;
}

/**
 * Valida (dryRun) o importa. Devuelve { summary, rows: [{ row, document, employee, action, message }] }.
 * action: create | update | unchanged | skip | error
 */
async function importOpeningBalances({ tenantId, year, buffer, dryRun = true, userId }) {
  const { PayrollOpeningBalance } = require('../../models');
  year = Number(year);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw httpError(400, 'Año inválido');
  const raw = await readRows(buffer);
  if (!raw.length) throw httpError(400, 'El archivo no trae filas');
  if (raw.length > 3000) throw httpError(400, 'Máximo 3.000 empleados por archivo');

  const { Employee } = require('../../models');
  const employees = await Employee.findAll({
    where: { tenant_id: tenantId },
    attributes: ['id', 'document_number', 'first_name', 'other_names', 'first_surname', 'second_surname', 'hire_date'],
  });
  const byDoc = new Map(employees.map((e) => [docKey(e.document_number), e]));
  const existing = await PayrollOpeningBalance.findAll({ where: { tenant_id: tenantId, year } });
  const byEmployee = new Map(existing.map((r) => [r.employee_id, r]));

  const results = [];
  const toWrite = [];
  const seen = new Set();
  for (const { rowNumber, data } of raw) {
    const doc = docKey(data.document_number);
    const r = { row: rowNumber, document: doc, employee: String(data.employee_name || ''), action: null, message: null };
    const fail = (m) => { r.action = 'error'; r.message = m; results.push(r); };

    const hasValues = VALUE_KEYS.some((k) => data[k] !== undefined && data[k] !== '' && Number(parseMoney(data[k])) !== 0);
    const cutoffRaw = parseDate(data.cutoff_date);
    if (!doc && !cutoffRaw && !hasValues) continue;
    if (!doc) { fail('Falta el documento del empleado'); continue; }
    if (!cutoffRaw && !hasValues) { r.action = 'skip'; r.message = 'Sin saldo (fila vacía)'; results.push(r); continue; }
    if (seen.has(doc)) { fail('Empleado repetido en el archivo'); continue; }
    seen.add(doc);

    const employee = byDoc.get(doc);
    if (!employee) { fail(`No hay un empleado con documento ${doc}`); continue; }
    r.employee = employeeName(employee);
    if (!cutoffRaw) { fail('Falta la fecha de corte'); continue; }
    if (cutoffRaw === 'invalid' || !validDate(cutoffRaw)) { fail(`Fecha de corte inválida: ${data.cutoff_date}`); continue; }
    if (!cutoffRaw.startsWith(String(year))) { fail(`La fecha de corte (${cutoffRaw}) debe estar dentro de ${year}`); continue; }
    if (employee.hire_date && cutoffRaw < String(employee.hire_date).slice(0, 10)) { fail(`La fecha de corte es anterior al ingreso (${String(employee.hire_date).slice(0, 10)})`); continue; }

    const v = { cutoff_date: cutoffRaw, notes: String(data.notes || '').trim().slice(0, 1000) || null };
    let bad = null;
    for (const k of MONEY_KEYS) {
      const n = parseMoney(data[k]);
      if (!Number.isFinite(n) || n < 0) { bad = `Valor inválido en ${COLUMNS.find((c) => c.key === k).header}: ${data[k]}`; break; }
      v[k] = round2(n);
    }
    if (bad) { fail(bad); continue; }
    const dias = parseMoney(data.dias_trabajados);
    if (!Number.isInteger(dias) || dias < 0 || dias > 360) { fail('Días trabajados: número entero entre 0 y 360'); continue; }
    v.dias_trabajados = dias;

    const prev = byEmployee.get(employee.id);
    if (prev?.journal_entry_id && (round2(prev.cesantias) !== v.cesantias || round2(prev.intereses_cesantias) !== v.intereses_cesantias)) {
      fail('Ya tiene asiento contable: anúlelo antes de cambiar cesantías o intereses');
      continue;
    }
    if (prev) {
      const same = String(prev.cutoff_date).slice(0, 10) === v.cutoff_date
        && VALUE_KEYS.every((k) => round2(prev[k]) === round2(v[k]))
        && (prev.notes || null) === v.notes;
      r.action = same ? 'unchanged' : 'update';
    } else {
      r.action = 'create';
    }
    results.push(r);
    if (r.action !== 'unchanged') toWrite.push({ employee, prev, v });
  }

  const count = (a) => results.filter((x) => x.action === a).length;
  const summary = { create: count('create'), update: count('update'), unchanged: count('unchanged'), skip: count('skip'), error: count('error') };
  if (summary.error) {
    if (dryRun) return { dry_run: true, summary, rows: results };
    throw httpError(400, `Hay ${summary.error} fila(s) con error: no se importó nada`, { results });
  }
  if (dryRun) return { dry_run: true, summary, rows: results };

  await sequelize.transaction(async (transaction) => {
    for (const { employee, prev, v } of toWrite) {
      if (prev) await prev.update(v, { transaction });
      else await PayrollOpeningBalance.create({ tenant_id: tenantId, employee_id: employee.id, year, created_by: userId || null, ...v }, { transaction });
    }
  });
  return { dry_run: false, summary, rows: results };
}

module.exports = { buildTemplate, importOpeningBalances, parseMoney, parseDate, COLUMNS };
