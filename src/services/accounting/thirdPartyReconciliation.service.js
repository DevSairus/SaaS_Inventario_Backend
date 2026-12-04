// backend/src/services/accounting/thirdPartyReconciliation.service.js
//
// Cuadre por tercero entre contabilidad y los módulos (contabilidad →
// reportes → "Cuadre con cartera / CxP"):
//
//  clientes:    saldo de la cuenta mapeada sale_receivable (13xx) por tercero
//               vs. Cuentas por Cobrar (facturas/remisiones con saldo +
//               saldos iniciales de cartera);
//  proveedores: saldo de las cuentas purchase_payable y expense_payable por
//               tercero vs. Cuentas por Pagar (compras con saldo + gastos a
//               crédito + saldos iniciales por pagar).
//
// De la contabilidad se separa lo contabilizado de lo que está en borrador:
// un documento recién hecho tiene su asiento en borrador, así que una
// diferencia que se cierra sumando los borradores no es un error, solo falta
// contabilizar. Lo que queda sin tercero en la cuenta se muestra aparte (es
// una causa típica de descuadre). Siempre al día de hoy: los módulos no
// guardan saldos históricos.
const { QueryTypes, Op } = require('sequelize');
const { sequelize } = require('../../config/database');
const { getCurrentSchema } = require('../../config/tenantContext');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

async function mappedAccounts(tenantId, events) {
  const { AccountMapping, ChartOfAccount } = require('../../models');
  const maps = await AccountMapping.findAll({ where: { tenant_id: tenantId, event_type: events } });
  const ids = [...new Set(maps.map((m) => m.account_id).filter(Boolean))];
  const accounts = ids.length ? await ChartOfAccount.findAll({ where: { id: ids, tenant_id: tenantId }, attributes: ['id', 'code', 'name'] }) : [];
  return { accounts: accounts.map((a) => a.toJSON()), missing: events.filter((e) => !maps.some((m) => m.event_type === e)) };
}

// Saldo de las cuentas por tercero: contabilizado y en borrador, en la
// naturaleza de la cuenta (débito para cartera, crédito para proveedores).
async function ledgerByThirdParty(accountIds, tenantId, nature) {
  if (!accountIds.length) return new Map();
  const schema = getCurrentSchema() || 'public';
  const sign = nature === 'debit' ? '(l.debit - l.credit)' : '(l.credit - l.debit)';
  const rows = await sequelize.query(
    `SELECT l.third_party_id,
            COALESCE(SUM(CASE WHEN e.status = 'posted' THEN ${sign} ELSE 0 END), 0) AS posted,
            COALESCE(SUM(CASE WHEN e.status = 'draft' THEN ${sign} ELSE 0 END), 0) AS draft
     FROM "${schema}"."journal_entry_lines" l
     JOIN "${schema}"."journal_entries" e ON e.id = l.entry_id
     WHERE e.tenant_id = :tenantId AND e.status IN ('posted', 'draft') AND l.account_id IN (:accountIds)
     GROUP BY l.third_party_id`,
    { replacements: { tenantId, accountIds }, type: QueryTypes.SELECT }
  );
  return new Map(rows.map((r) => [r.third_party_id || null, { posted: r2(r.posted), draft: r2(r.draft) }]));
}

async function moduleCustomers(req) {
  const { receivableTotalsByCustomer } = require('../../controllers/sales/accounts-receivable.controller');
  // Como administrador: todas las sedes y las remisiones visibles (la
  // factura consolidada se excluye para no contarla dos veces).
  const fakeReq = { tenant_id: req.tenant_id, tenant: req.tenant, user: { ...(req.user || {}), role: 'admin' }, query: {} };
  const { by_customer: rows } = await receivableTotalsByCustomer(fakeReq);
  const map = new Map();
  for (const r of rows) {
    const key = r.customer_id || null;
    const prev = map.get(key) || { balance: 0, docs: 0 };
    map.set(key, { balance: r2(prev.balance + r.balance), docs: prev.docs + r.invoice_count });
  }
  return map;
}

async function moduleSuppliers(req) {
  const { payableTotalsBySupplier } = require('../../controllers/inventory/accountsPayable.controller');
  const { Expense, OpeningBalance } = require('../../models');
  const { expenseBalance } = require('../../utils/expenseAmounts');
  const fakeReq = { tenant_id: req.tenant_id, tenant: req.tenant, user: { ...(req.user || {}), tenant_id: req.tenant_id, role: 'admin' }, query: {} };
  const map = new Map();
  const add = (key, balance, docs = 1) => {
    const prev = map.get(key) || { balance: 0, docs: 0 };
    map.set(key, { balance: r2(prev.balance + balance), docs: prev.docs + docs });
  };
  const { by_supplier: rows } = await payableTotalsBySupplier(fakeReq);
  for (const r of rows) add(r.supplier_id || null, r.balance, r.purchase_count);

  const expenses = await Expense.findAll({ where: { tenant_id: req.tenant_id, payment_status: { [Op.in]: ['pending', 'partial'] } } });
  for (const e of expenses) {
    const b = expenseBalance(e);
    if (b > 0) add(e.supplier_id || null, b);
  }
  const openings = await OpeningBalance.findAll({
    where: { tenant_id: req.tenant_id, type: 'payable', status: 'active', payment_status: { [Op.in]: ['pending', 'partial'] } },
  });
  for (const o of openings) add(o.supplier_id || null, r2(Number(o.total_amount) - Number(o.paid_amount || 0)));
  return map;
}

/**
 * @param {object} req - tenant_id, tenant, user (para reutilizar los totales de los módulos)
 * @param {'customer'|'supplier'} type
 */
async function reconcile(req, type = 'customer') {
  const isCustomer = type !== 'supplier';
  const events = isCustomer ? ['sale_receivable'] : ['purchase_payable', 'expense_payable'];
  const { accounts, missing } = await mappedAccounts(req.tenant_id, events);
  const [ledger, modules] = await Promise.all([
    ledgerByThirdParty(accounts.map((a) => a.id), req.tenant_id, isCustomer ? 'debit' : 'credit'),
    isCustomer ? moduleCustomers(req) : moduleSuppliers(req),
  ]);

  const keys = new Set([...ledger.keys(), ...modules.keys()]);
  const { resolveThirdParties } = require('./thirdParty.service');
  const tp = await resolveThirdParties([...keys].filter(Boolean));

  const rows = [];
  for (const key of keys) {
    const l = ledger.get(key) || { posted: 0, draft: 0 };
    const m = modules.get(key) || { balance: 0, docs: 0 };
    const difference = r2(l.posted - m.balance);
    const withDrafts = r2(l.posted + l.draft - m.balance);
    // Cuadra solo si coincide con y sin borradores; si los borradores lo
    // descuadrarían al contabilizarlos, también es diferencia.
    let status = 'ok';
    if (Math.abs(withDrafts) >= 1) status = 'difference';
    else if (Math.abs(difference) >= 1) status = 'drafts';
    if (status === 'ok' && Math.abs(l.posted) < 0.005 && Math.abs(l.draft) < 0.005 && Math.abs(m.balance) < 0.005) continue;
    const t = key ? tp.get(key) : null;
    rows.push({
      third_party_id: key,
      name: key ? (t?.name || 'Tercero no encontrado') : 'Sin tercero',
      tax_id: t?.tax_id || null,
      type: t?.type || null,
      ledger_posted: l.posted,
      ledger_draft: l.draft,
      module_balance: m.balance,
      module_documents: m.docs,
      difference,
      difference_with_drafts: withDrafts,
      status,
    });
  }
  const order = { difference: 0, drafts: 1, ok: 2 };
  rows.sort((a, b) => order[a.status] - order[b.status] || Math.abs(b.difference) - Math.abs(a.difference));

  const sum = (k) => r2(rows.reduce((s, r) => s + r[k], 0));
  return {
    type: isCustomer ? 'customer' : 'supplier',
    accounts,
    missing_mappings: missing,
    rows,
    totals: {
      ledger_posted: sum('ledger_posted'),
      ledger_draft: sum('ledger_draft'),
      module_balance: sum('module_balance'),
      difference: sum('difference'),
      difference_with_drafts: sum('difference_with_drafts'),
    },
    counts: {
      ok: rows.filter((r) => r.status === 'ok').length,
      drafts: rows.filter((r) => r.status === 'drafts').length,
      difference: rows.filter((r) => r.status === 'difference').length,
    },
  };
}

module.exports = { reconcile };
