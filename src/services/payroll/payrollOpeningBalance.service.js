// backend/src/services/payroll/payrollOpeningBalance.service.js
// Saldo inicial de nómina por empleado y año: lo acumulado en el sistema
// anterior hasta la fecha de corte. Ver la migración 2026120207 y los usos:
//   - payrollAccountingService.baseCesantiasDelAnio / cierre anual;
//   - payrollTerminationService.obtenerPrimaYaPagada;
//   - payrollCertificateService (formulario 220).
// Asiento opcional: Db cuenta puente de saldos iniciales / Cr provisión de
// cesantías e intereses por empleado (tercero), para que el pasivo quede por
// empleado y el cierre anual lo pueda cruzar.
const { Op } = require('sequelize');
const { sequelize } = require('../../config/database');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const round2 = (n) => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;
const models = () => require('../../models');

const MONEY_FIELDS = [
  'base_prestacional', 'cesantias', 'intereses_cesantias', 'prima_pagada_semestre',
  'ingresos_gravados', 'auxilio_transporte', 'cesantias_pagadas', 'aportes_salud', 'aportes_pension',
  'pension_voluntaria', 'aportes_afc', 'retencion_fuente',
];

const employeeName = (e) => [e?.first_name, e?.other_names, e?.first_surname, e?.second_surname].filter(Boolean).join(' ');

function dto(row) {
  const x = row.get ? row.get({ plain: true }) : row;
  const out = { ...x };
  for (const k of MONEY_FIELDS) out[k] = Number(x[k]) || 0;
  if (x.employee) out.employee_name = employeeName(x.employee);
  return out;
}

async function list(tenantId, year) {
  const { PayrollOpeningBalance, Employee } = models();
  const rows = await PayrollOpeningBalance.findAll({
    where: { tenant_id: tenantId, year: Number(year) },
    include: [{ model: Employee, as: 'employee', attributes: ['id', 'first_name', 'other_names', 'first_surname', 'second_surname', 'document_type', 'document_number'] }],
    order: [['created_at', 'ASC']],
  });
  return rows.map(dto);
}

/** Crea o actualiza el saldo inicial de un empleado en un año. */
async function save(tenantId, body, userId) {
  const { PayrollOpeningBalance, Employee } = models();
  const year = Number(body.year);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw httpError(400, 'Año inválido');
  const cutoff = String(body.cutoff_date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cutoff) || !cutoff.startsWith(String(year))) throw httpError(400, `La fecha de corte debe estar dentro de ${year}`);
  const employee = await Employee.findOne({ where: { id: body.employee_id, tenant_id: tenantId } });
  if (!employee) throw httpError(404, 'Empleado no encontrado');
  if (employee.hire_date && cutoff < String(employee.hire_date).slice(0, 10)) throw httpError(400, 'La fecha de corte es anterior al ingreso del empleado');

  const v = { cutoff_date: cutoff, notes: String(body.notes || '').trim().slice(0, 1000) || null };
  for (const k of MONEY_FIELDS) {
    const n = Number(String(body[k] ?? 0).replace(',', '.'));
    if (!Number.isFinite(n) || n < 0) throw httpError(400, `Valor inválido en ${k}`);
    v[k] = round2(n);
  }
  const dias = Number(body.dias_trabajados || 0);
  if (!Number.isInteger(dias) || dias < 0 || dias > 360) throw httpError(400, 'Días trabajados: entre 0 y 360');
  v.dias_trabajados = dias;

  const existing = await PayrollOpeningBalance.findOne({ where: { tenant_id: tenantId, employee_id: employee.id, year } });
  if (existing?.journal_entry_id && (round2(existing.cesantias) !== v.cesantias || round2(existing.intereses_cesantias) !== v.intereses_cesantias)) {
    throw httpError(409, 'Ya se generó el asiento de este saldo inicial: anúlalo antes de cambiar las cesantías o los intereses');
  }
  const row = existing
    ? await existing.update(v)
    : await PayrollOpeningBalance.create({ tenant_id: tenantId, employee_id: employee.id, year, created_by: userId || null, ...v });
  return dto(row);
}

async function remove(tenantId, id) {
  const { PayrollOpeningBalance, JournalEntry } = models();
  const row = await PayrollOpeningBalance.findOne({ where: { id, tenant_id: tenantId } });
  if (!row) throw httpError(404, 'Saldo inicial no encontrado');
  if (row.journal_entry_id) {
    const entry = await JournalEntry.findOne({ where: { id: row.journal_entry_id, tenant_id: tenantId }, attributes: ['status'] });
    if (entry && entry.status !== 'voided') throw httpError(409, 'Tiene asiento contable: anúlalo antes de borrar el saldo inicial');
  }
  await row.destroy();
}

/**
 * Asiento del pasivo de cesantías e intereses de los saldos del año que aún
 * no lo tienen: uno solo, una línea por empleado, contra la cuenta puente.
 */
async function generateEntry(tenantId, year, userId, { entryDate = null } = {}) {
  const { PayrollOpeningBalance, Employee } = models();
  const { createDraftEntry, getMappedAccountId } = require('../accounting/journalEntry.service');
  const rows = await PayrollOpeningBalance.findAll({
    where: { tenant_id: tenantId, year: Number(year), journal_entry_id: null, [Op.or]: [{ cesantias: { [Op.gt]: 0 } }, { intereses_cesantias: { [Op.gt]: 0 } }] },
    include: [{ model: Employee, as: 'employee', attributes: ['id', 'first_name', 'other_names', 'first_surname', 'second_surname'] }],
  });
  if (!rows.length) throw httpError(400, 'No hay saldos iniciales con cesantías o intereses pendientes de asiento');
  return sequelize.transaction(async (t) => {
    const cesAcc = await getMappedAccountId(tenantId, 'payroll_provision:cesantias', t);
    const intAcc = await getMappedAccountId(tenantId, 'payroll_provision:intereses_cesantias', t);
    const bridge = await getMappedAccountId(tenantId, 'opening_balance_suspense', t);
    const lines = [];
    let total = 0;
    for (const r of rows) {
      const name = employeeName(r.employee);
      if (Number(r.cesantias) > 0) {
        lines.push({ account_id: cesAcc, debit: 0, credit: round2(r.cesantias), description: `Saldo inicial cesantías ${year} — ${name}`, third_party_id: r.employee_id });
        total += Number(r.cesantias);
      }
      if (Number(r.intereses_cesantias) > 0) {
        lines.push({ account_id: intAcc, debit: 0, credit: round2(r.intereses_cesantias), description: `Saldo inicial intereses sobre cesantías ${year} — ${name}`, third_party_id: r.employee_id });
        total += Number(r.intereses_cesantias);
      }
    }
    lines.unshift({ account_id: bridge, debit: round2(total), credit: 0, description: `Contrapartida saldos iniciales de nómina ${year}` });
    const cutoff = entryDate || rows.map((r) => r.cutoff_date).sort().pop();
    const entry = await createDraftEntry(tenantId, {
      entryDate: cutoff,
      sourceType: 'opening_balance',
      description: `Saldo inicial de cesantías e intereses ${year} (${rows.length} empleado(s))`,
      lines,
      createdBy: userId,
    }, t);
    await PayrollOpeningBalance.update({ journal_entry_id: entry.id }, { where: { id: rows.map((r) => r.id), tenant_id: tenantId }, transaction: t });
    return { entry_id: entry.id, entry_number: entry.entry_number, employees: rows.length, total: round2(total) };
  });
}

/** Saldos del año por empleado (para los cálculos de nómina). */
async function mapForYear(tenantId, year, t = null) {
  const { PayrollOpeningBalance } = models();
  if (!PayrollOpeningBalance?.findAll) return new Map();
  let rows = [];
  try {
    rows = await PayrollOpeningBalance.findAll({ where: { tenant_id: tenantId, year: Number(year) }, transaction: t });
  } catch (e) {
    if (e?.parent?.code === '42P01') return new Map(); // migración aún no corrida
    throw e;
  }
  return new Map(rows.map((r) => [r.employee_id, dto(r)]));
}

module.exports = { list, save, remove, generateEntry, mapForYear, MONEY_FIELDS };
