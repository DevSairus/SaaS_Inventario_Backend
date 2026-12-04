// backend/src/services/accounting/lineAccountChange.service.js
//
// Cambiar la cuenta de UNA línea de un asiento (borrador o contabilizado).
// Solo cambia la cuenta: valores, tercero, fecha, sede y documento de
// origen quedan igual (el asiento sigue ligado a su documento). Cada cambio
// queda en journal_line_account_changes con la cuenta anterior, la nueva, el
// documento de origen y el motivo obligatorio.
//
// No se permite:
//  - en asientos anulados ni en períodos cerrados (estados financieros ya
//    emitidos; para eso está la reclasificación con asiento nuevo);
//  - hacia una cuenta inactiva o que no recibe movimientos;
//  - en una línea conciliada con el extracto bancario (rompería la conciliación).
// El auxiliar contable no lo puede hacer (denyRoles en la ruta).
const { QueryTypes } = require('sequelize');
const { sequelize } = require('../../config/database');
const { getCurrentSchema } = require('../../config/tenantContext');

const MIN_REASON = 10;

function badRequest(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

async function changeLineAccount(tenantId, { entryId, lineId, accountId, reason }, userId) {
  const { JournalEntry, JournalEntryLine, ChartOfAccount, FiscalPeriod } = require('../../models');
  const why = String(reason || '').trim();
  if (why.length < MIN_REASON) throw badRequest(`Escriba el motivo del cambio (mínimo ${MIN_REASON} caracteres)`);
  if (!accountId) throw badRequest('Elija la cuenta nueva');

  const schema = getCurrentSchema() || 'public';
  const t = await sequelize.transaction();
  try {
    const entry = await JournalEntry.findOne({ where: { id: entryId, tenant_id: tenantId }, lock: t.LOCK.UPDATE, transaction: t });
    if (!entry) throw badRequest('Asiento no encontrado', 404);
    if (entry.status === 'voided') throw badRequest('El asiento está anulado: no se puede cambiar');

    if (entry.period_id) {
      const period = await FiscalPeriod.findOne({ where: { id: entry.period_id, tenant_id: tenantId }, transaction: t });
      if (period?.status === 'closed') {
        throw badRequest(`El período ${period.month}/${period.year} está cerrado: reábralo o haga una reclasificación con asiento nuevo`);
      }
    }

    const line = await JournalEntryLine.findOne({ where: { id: lineId, entry_id: entry.id }, lock: t.LOCK.UPDATE, transaction: t });
    if (!line) throw badRequest('Línea no encontrada en el asiento', 404);
    if (line.account_id === accountId) throw badRequest('La línea ya está en esa cuenta');

    const [from, to] = await Promise.all([
      ChartOfAccount.findOne({ where: { id: line.account_id, tenant_id: tenantId }, transaction: t }),
      ChartOfAccount.findOne({ where: { id: accountId, tenant_id: tenantId }, transaction: t }),
    ]);
    if (!to) throw badRequest('Cuenta nueva no encontrada');
    if (!to.is_active) throw badRequest(`La cuenta ${to.code} está inactiva`);
    if (!to.accepts_entries) throw badRequest(`La cuenta ${to.code} es de agrupación: no recibe movimientos`);

    const [matched] = await sequelize.query(
      `SELECT 1 FROM "${schema}"."bank_transactions" WHERE matched_journal_entry_line_id = :lineId LIMIT 1`,
      { replacements: { lineId }, type: QueryTypes.SELECT, transaction: t }
    );
    if (matched) throw badRequest('La línea está conciliada con el extracto bancario: deshaga la conciliación antes de cambiar la cuenta');

    const fromId = line.account_id;
    await line.update({ account_id: to.id }, { transaction: t });
    const [change] = await sequelize.query(
      `INSERT INTO "${schema}"."journal_line_account_changes"
         (tenant_id, entry_id, line_id, from_account_id, to_account_id, entry_status, source_type, source_id, reason, created_by)
       VALUES (:tenantId, :entryId, :lineId, :fromId, :toId, :status, :sourceType, :sourceId, :reason, :userId)
       RETURNING *`,
      {
        replacements: {
          tenantId, entryId: entry.id, lineId: line.id, fromId, toId: to.id,
          status: entry.status, sourceType: entry.source_type || null, sourceId: entry.source_id || null,
          reason: why, userId: userId || null,
        },
        type: QueryTypes.SELECT,
        transaction: t,
      }
    );
    await t.commit();
    return {
      ...change,
      from_account: from ? { id: from.id, code: from.code, name: from.name } : null,
      to_account: { id: to.id, code: to.code, name: to.name },
    };
  } catch (e) {
    await t.rollback();
    throw e;
  }
}

// Historial de cambios de cuenta de un asiento (para el detalle del asiento).
async function listChanges(tenantId, entryId) {
  const schema = getCurrentSchema() || 'public';
  try {
    return await sequelize.query(
      `SELECT c.id, c.line_id, c.reason, c.entry_status, c.source_type, c.source_id, c.created_at,
              fa.code AS from_code, fa.name AS from_name, ta.code AS to_code, ta.name AS to_name,
              u.first_name, u.last_name, u.email
       FROM "${schema}"."journal_line_account_changes" c
       LEFT JOIN "${schema}"."chart_of_accounts" fa ON fa.id = c.from_account_id
       LEFT JOIN "${schema}"."chart_of_accounts" ta ON ta.id = c.to_account_id
       LEFT JOIN "public"."users" u ON u.id = c.created_by
       WHERE c.tenant_id = :tenantId AND c.entry_id = :entryId
       ORDER BY c.created_at DESC`,
      { replacements: { tenantId, entryId }, type: QueryTypes.SELECT }
    );
  } catch (e) {
    if (e?.original?.code === '42P01') return [];
    throw e;
  }
}

module.exports = { changeLineAccount, listChanges, MIN_REASON };
