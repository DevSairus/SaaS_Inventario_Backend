// backend/src/services/accounting/trialBalanceDetail.service.js
//
// Balance de comprobación con detalle (contabilidad → reportes):
//  - por cuenta: saldo anterior (antes de `from`), débitos y créditos del
//    rango y nuevo saldo. Los saldos van en débito − crédito (los de
//    naturaleza crédito salen negativos), así la columna suma cero cuando
//    los libros cuadran;
//  - totales por nivel del PUC (clase, grupo, cuenta, subcuenta) sumando
//    hacia arriba por el código;
//  - chequeos de cuadre: débitos = créditos del rango, saldos que suman cero
//    y los asientos contabilizados del rango que no cuadran (con su número);
//  - detalle de una cuenta por tercero (saldo anterior, movimiento, saldo).
// Solo cuenta asientos contabilizados (posted), igual que el resto de reportes.
const { QueryTypes } = require('sequelize');
const { sequelize } = require('../../config/database');
const { getCurrentSchema } = require('../../config/tenantContext');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
// Niveles del PUC por largo del código.
const LEVEL_BY_LENGTH = { 1: 1, 2: 2, 4: 3, 6: 4 };
const levelOf = (code) => LEVEL_BY_LENGTH[String(code).length] || 5;

async function trialBalanceDetail(tenantId, { from, to, branchId, thirdPartyId }) {
  const schema = getCurrentSchema() || 'public';
  const repl = { tenantId, from, to, branchId: branchId || null, thirdPartyId: thirdPartyId || null };

  const sums = await sequelize.query(
    `SELECT l.account_id,
            COALESCE(SUM(CASE WHEN e.entry_date < :from THEN l.debit - l.credit ELSE 0 END), 0) AS opening,
            COALESCE(SUM(CASE WHEN e.entry_date >= :from THEN l.debit ELSE 0 END), 0) AS debit,
            COALESCE(SUM(CASE WHEN e.entry_date >= :from THEN l.credit ELSE 0 END), 0) AS credit
     FROM "${schema}"."journal_entry_lines" l
     JOIN "${schema}"."journal_entries" e ON e.id = l.entry_id
     WHERE e.tenant_id = :tenantId AND e.status = 'posted' AND e.entry_date <= :to
       AND (:branchId::uuid IS NULL OR e.branch_id = :branchId::uuid)
       AND (:thirdPartyId::uuid IS NULL OR l.third_party_id = :thirdPartyId::uuid)
     GROUP BY l.account_id`,
    { replacements: repl, type: QueryTypes.SELECT }
  );

  const chart = await sequelize.query(
    `SELECT id, code, name, account_type, parent_id, accepts_entries
     FROM "${schema}"."chart_of_accounts" WHERE tenant_id = :tenantId`,
    { replacements: repl, type: QueryTypes.SELECT }
  );
  const byId = new Map(chart.map((a) => [a.id, a]));
  const byCode = new Map(chart.map((a) => [String(a.code), a]));

  // Acumula en la cuenta y en todos sus padres (por parent_id o, si falta,
  // por el prefijo del código).
  const rows = new Map();
  const add = (acc, s) => {
    if (!rows.has(acc.id)) {
      rows.set(acc.id, {
        id: acc.id, code: acc.code, name: acc.name, account_type: acc.account_type,
        level: levelOf(acc.code), is_detail: false, opening: 0, debit: 0, credit: 0,
      });
    }
    const row = rows.get(acc.id);
    row.opening += s.opening; row.debit += s.debit; row.credit += s.credit;
  };
  const parentOf = (acc) => {
    if (acc.parent_id && byId.has(acc.parent_id)) return byId.get(acc.parent_id);
    const code = String(acc.code);
    for (const len of [6, 4, 2, 1]) {
      if (len < code.length && byCode.has(code.slice(0, len))) return byCode.get(code.slice(0, len));
    }
    return null;
  };

  let totals = { opening: 0, debit: 0, credit: 0 };
  for (const s of sums) {
    const acc = byId.get(s.account_id);
    if (!acc) continue;
    const v = { opening: Number(s.opening), debit: Number(s.debit), credit: Number(s.credit) };
    if (Math.abs(v.opening) < 0.005 && v.debit === 0 && v.credit === 0) continue;
    totals = { opening: totals.opening + v.opening, debit: totals.debit + v.debit, credit: totals.credit + v.credit };
    add(acc, v);
    rows.get(acc.id).is_detail = true;
    const seen = new Set([acc.id]);
    let p = parentOf(acc);
    while (p && !seen.has(p.id)) { seen.add(p.id); add(p, v); p = parentOf(p); }
  }

  const list = [...rows.values()]
    .map((r) => ({ ...r, opening: r2(r.opening), debit: r2(r.debit), credit: r2(r.credit), closing: r2(r.opening + r.debit - r.credit) }))
    .sort((a, b) => String(a.code).localeCompare(String(b.code)));

  // Asientos contabilizados del rango que no cuadran (no debería haber: el
  // contabilizar lo valida, pero datos migrados o cambios directos pueden dejarlos).
  const unbalanced = await sequelize.query(
    `SELECT e.id, e.entry_number, e.entry_date, e.source_type,
            SUM(l.debit) AS debit, SUM(l.credit) AS credit
     FROM "${schema}"."journal_entries" e
     JOIN "${schema}"."journal_entry_lines" l ON l.entry_id = e.id
     WHERE e.tenant_id = :tenantId AND e.status = 'posted' AND e.entry_date <= :to
       AND (:branchId::uuid IS NULL OR e.branch_id = :branchId::uuid)
     GROUP BY e.id, e.entry_number, e.entry_date, e.source_type
     HAVING ABS(SUM(l.debit) - SUM(l.credit)) >= 0.01
     ORDER BY e.entry_date, e.entry_number
     LIMIT 50`,
    { replacements: repl, type: QueryTypes.SELECT }
  );

  const t = { opening: r2(totals.opening), debit: r2(totals.debit), credit: r2(totals.credit) };
  t.closing = r2(t.opening + t.debit - t.credit);
  // Con filtro de tercero los saldos no tienen por qué sumar cero (es solo una parte).
  const checks = {
    period_difference: r2(t.debit - t.credit),
    opening_difference: thirdPartyId ? null : t.opening,
    closing_difference: thirdPartyId ? null : t.closing,
    unbalanced_entries: unbalanced.map((u) => ({ ...u, debit: r2(u.debit), credit: r2(u.credit), difference: r2(Number(u.debit) - Number(u.credit)) })),
  };
  checks.balanced = Math.abs(checks.period_difference) < 0.01
    && (checks.opening_difference === null || Math.abs(checks.opening_difference) < 0.01)
    && (checks.closing_difference === null || Math.abs(checks.closing_difference) < 0.01)
    && checks.unbalanced_entries.length === 0;

  return { from, to, branch_id: branchId || null, third_party_id: thirdPartyId || null, rows: list, totals: t, checks };
}

// Saldo de una cuenta (y sus subcuentas, si es de agrupación) por tercero.
async function accountByThirdParty(tenantId, { accountId, from, to, branchId }) {
  const schema = getCurrentSchema() || 'public';
  const [acc] = await sequelize.query(
    `SELECT id, code, name, account_type FROM "${schema}"."chart_of_accounts" WHERE tenant_id = :tenantId AND id = :accountId`,
    { replacements: { tenantId, accountId }, type: QueryTypes.SELECT }
  );
  if (!acc) {
    const err = new Error('Cuenta no encontrada');
    err.statusCode = 404;
    throw err;
  }
  const rows = await sequelize.query(
    `SELECT l.third_party_id,
            COALESCE(SUM(CASE WHEN e.entry_date < :from THEN l.debit - l.credit ELSE 0 END), 0) AS opening,
            COALESCE(SUM(CASE WHEN e.entry_date >= :from THEN l.debit ELSE 0 END), 0) AS debit,
            COALESCE(SUM(CASE WHEN e.entry_date >= :from THEN l.credit ELSE 0 END), 0) AS credit,
            COUNT(*) FILTER (WHERE e.entry_date >= :from) AS movements
     FROM "${schema}"."journal_entry_lines" l
     JOIN "${schema}"."journal_entries" e ON e.id = l.entry_id
     JOIN "${schema}"."chart_of_accounts" a ON a.id = l.account_id
     WHERE e.tenant_id = :tenantId AND e.status = 'posted' AND e.entry_date <= :to
       AND (a.id = :accountId OR a.code LIKE :prefix)
       AND (:branchId::uuid IS NULL OR e.branch_id = :branchId::uuid)
     GROUP BY l.third_party_id`,
    { replacements: { tenantId, accountId, from, to, branchId: branchId || null, prefix: `${acc.code}%` }, type: QueryTypes.SELECT }
  );
  const { resolveThirdParties } = require('./thirdParty.service');
  const tp = await resolveThirdParties(rows.map((r) => r.third_party_id).filter(Boolean));
  const list = rows
    .map((r) => {
      const opening = r2(r.opening); const debit = r2(r.debit); const credit = r2(r.credit);
      const t = r.third_party_id ? tp.get(r.third_party_id) : null;
      return {
        third_party_id: r.third_party_id || null,
        name: t?.name || (r.third_party_id ? 'Tercero no encontrado' : 'Sin tercero'),
        tax_id: t?.tax_id || null, type: t?.type || null,
        opening, debit, credit, closing: r2(opening + debit - credit), movements: Number(r.movements),
      };
    })
    .filter((r) => Math.abs(r.opening) >= 0.005 || r.debit || r.credit)
    .sort((a, b) => Math.abs(b.closing) - Math.abs(a.closing));
  const sum = (k) => r2(list.reduce((s, r) => s + r[k], 0));
  return { account: acc, rows: list, totals: { opening: sum('opening'), debit: sum('debit'), credit: sum('credit'), closing: sum('closing') } };
}

module.exports = { trialBalanceDetail, accountByThirdParty, levelOf };
