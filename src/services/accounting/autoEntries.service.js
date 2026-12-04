// backend/src/services/accounting/autoEntries.service.js
const { sequelize } = require('../../config/database');
const { createDraftEntry, getMappedAccountId, safeAutoGenerate, reverseEntry } = require('./journalEntry.service');

// Impuestos de un documento de venta: IVA a sale_tax_iva (240805) e INC
// (impoconsumo) a sale_tax_inc (249505). Antes todo el impuesto, INC
// incluido, iba a la cuenta de IVA. Si el tenant no tiene el mapeo del INC
// (plan de cuentas atípico), se usa el de IVA como antes en vez de tumbar el
// asiento. side: 'credit' (venta / nota débito) o 'debit' (reversiones).
async function pushSaleTaxLines(lines, tenantId, t, { iva, inc }, side, labels) {
  const round2 = (v) => Math.round(v * 100) / 100;
  const push = (account_id, amount, description) => lines.push(
    side === 'credit' ? { account_id, debit: 0, credit: amount, description } : { account_id, debit: amount, credit: 0, description }
  );
  if (round2(iva) > 0) push(await getMappedAccountId(tenantId, 'sale_tax_iva', t), round2(iva), labels.iva);
  if (round2(inc) > 0) {
    let account_id;
    try { account_id = await getMappedAccountId(tenantId, 'sale_tax_inc', t); }
    catch { account_id = await getMappedAccountId(tenantId, 'sale_tax_iva', t); }
    push(account_id, round2(inc), labels.inc);
  }
}

// ¿El IVA de compras y gastos es descontable? Solo si el tenant es
// responsable de IVA: tax_config.fiscal_profile.is_iva_responsible o, si no
// se ha marcado, su responsabilidad fiscal DIAN (R-99-PN = no responsable).
// Un no responsable no descuenta IVA: el IVA pagado es mayor valor del costo
// o del gasto. Antes siempre se llevaba a IVA descontable (240805 -> 135515).
async function isIvaDeductible(tenantId, t) {
  const { Tenant } = require('../../models');
  const tenant = await Tenant.findByPk(tenantId, { attributes: ['tax_config', 'dian_config'], transaction: t });
  const flag = tenant?.tax_config?.fiscal_profile?.is_iva_responsible;
  if (flag === true || flag === false) return flag;
  // Misma regla de siempre (R-99-PN = no responsable), ahora con varias
  // responsabilidades separadas por ';' en tax_level_code.
  return require('../../utils/fiscalResponsibilities').isIvaResponsibleForAccounting(tenant?.dian_config);
}

// ¿El IVA de ESTA compra va al costo? Sí cuando la empresa no es responsable
// de IVA, o cuando la compra se registró con IVA no discriminado
// (purchase.iva_to_cost, fijado al crearla por features.purchase_iva_to_cost).
async function purchaseIvaToCost(purchase, tenantId, t) {
  if (purchase?.iva_to_cost === true) return true;
  return !(await isIvaDeductible(tenantId, t));
}

// Asignación directa (art. 490 E.T.): el IVA pagado en la compra de bienes
// que el negocio vende como EXCLUIDOS no es descontable y va al costo.
// Devuelve la fracción del IVA de la compra que corresponde a esas líneas
// (0 si no hay ninguna); el resto sigue siendo descontable. itemIds limita
// el cálculo a esas líneas (devolución a proveedor).
async function purchaseExcludedIvaShare(purchaseId, t, itemIds = null) {
  if (!purchaseId) return 0;
  if (Array.isArray(itemIds) && itemIds.length === 0) itemIds = null;
  const schema = require('../../config/tenantContext').getCurrentSchema() || 'public';
  const rows = await sequelize.query(
    `SELECT COALESCE(SUM(pi.tax_amount), 0) AS total,
            COALESCE(SUM(pi.tax_amount) FILTER (WHERE p.tax_config->>'iva_status' = 'excluido'), 0) AS excluded
       FROM "${schema}"."purchase_items" pi LEFT JOIN "${schema}"."products" p ON p.id = pi.product_id
      WHERE pi.purchase_id = :purchaseId${itemIds ? ' AND pi.id IN (:itemIds)' : ''}`,
    { replacements: { purchaseId, itemIds }, type: sequelize.QueryTypes.SELECT, transaction: t }
  );
  const total = Number(rows[0]?.total || 0);
  return total > 0 ? Math.min(1, Number(rows[0].excluded || 0) / total) : 0;
}

// INC de las líneas de un documento (AIU no lleva INC aparte: su impuesto
// es el IVA sobre la utilidad).
const itemsInc = (doc, items) => (doc.aiu_enabled ? 0
  : (items || []).filter((i) => i.approval_status !== 'rechazado').reduce((s, i) => s + Number(i.inc_amount || 0), 0));

/**
 * Busca el (los) JournalEntry vigentes de un movimiento origen (venta, compra,
 * gasto, cierre de caja) y los reversa. "Vigente" = no voided y sin
 * reversed_by_entry_id todavía (evita reversar dos veces si se llama más de
 * una vez por error, ej. doble clic en cancelar).
 *
 * Es el contrapunto de generateSaleEntry/generatePurchaseEntry/etc.: se debe
 * llamar cuando el movimiento origen deja de ser válido (venta cancelada,
 * devolución de cliente/proveedor). Igual que los generadores, es
 * fire-and-forget seguro — un problema acá no debe bloquear la cancelación
 * ni la devolución real.
 *
 * @param {string} sourceType 'sale' | 'purchase' | 'expense' | 'cash_session'
 * @param {string} sourceId
 * @param {string} tenantId
 * @param {string} userId
 * @param {string} reason
 */
async function reverseSourceEntries(sourceType, sourceId, tenantId, userId, reason) {
  return safeAutoGenerate(async () => {
    const { JournalEntry } = require('../../models');
    const { Op } = require('sequelize');

    const entries = await JournalEntry.findAll({
      where: {
        tenant_id: tenantId,
        source_type: sourceType,
        source_id: sourceId,
        status: { [Op.ne]: 'voided' },
        reversed_by_entry_id: null,
      },
    });

    if (entries.length === 0) return null; // nunca tuvo asiento (mapeo no configurado) — nada que reversar

    const results = [];
    for (const entry of entries) {
      const t = await sequelize.transaction();
      try {
        const result = await reverseEntry(entry.id, tenantId, userId, reason, t);
        await t.commit();
        results.push(result);
      } catch (error) {
        await t.rollback();
        throw error;
      }
    }
    return results;
  }, `reversión ${sourceType} ${sourceId}`);
}

/**
 * Genera el asiento en borrador de una venta completada.
 * Separa ingreso/costo de producto vs servicio (taller) usando SaleItem.item_type,
 * y el medio de pago (caja/bancos/cartera) usando Sale.payment_method y paid_amount.
 *
 * Las líneas libres ('free_line') se agrupan con 'service': no tienen
 * producto de catálogo ni costo asociado (unit_cost siempre 0), así que su
 * naturaleza contable es la misma que un servicio — ingreso puro, sin COGS.
 * Antes se quedaban fuera de ambos grupos y su ingreso nunca se registraba
 * en el Haber, dejando el asiento desbalanceado frente al Debe (que sí toma
 * el total completo de la venta vía sale.total_amount).
 *
 * Limitación conocida: si el mapeo contable del tenant no está configurado
 * para algún evento, el asiento no se genera (se loguea el warning) — no
 * bloquea la venta. Revisar logs periódicamente mientras se afina el mapeo.
 */
// ── Dimensión de proyecto (módulo Proyectos) ──
// Lo que sale de la bodega de una obra ya se llevó a costo de obra cuando
// entró a esa bodega (asiento de consumo, projectAccounting.service.js): la
// venta desde ahí no vuelve a registrar costo de venta, ni su devolución lo
// reversa.
async function isProjectWarehouse(tenantId, warehouseId, t) {
  if (!warehouseId) return false;
  const { Warehouse } = require('../../models');
  const w = await Warehouse.findOne({ where: { id: warehouseId, tenant_id: tenantId }, attributes: ['project_id'], transaction: t });
  return Boolean(w?.project_id);
}

// Proyecto de una nota crédito/débito: el suyo o el de la venta que afecta.
async function projectOfNote(noteSale, tenantId, t) {
  if (noteSale.project_id) return noteSale.project_id;
  if (!noteSale.reference_sale_id) return null;
  const { Sale } = require('../../models');
  const ref = await Sale.findOne({ where: { id: noteSale.reference_sale_id, tenant_id: tenantId }, attributes: ['project_id'], transaction: t });
  return ref?.project_id || null;
}

const LEGACY_CONFIRM_NOTE = 'Pago registrado al confirmar la venta';

/**
 * Pagos de payment_history que se contabilizan dentro del asiento de la
 * venta (no tienen asiento propio):
 *  - los marcados `in_sale_entry` (pagos al confirmar, incluido cada medio
 *    de un pago mixto, y abonos de OT trasladados al facturarla);
 *  - si no hay marcados, los pagos al confirmar de antes de la marca
 *    (reconocibles por su nota);
 *  - y si tampoco, el paid_amount de la venta como un solo pago con su
 *    payment_method (ventas muy viejas), descontando lo que vino de
 *    anticipos o retenciones, que tienen su propio asiento.
 */
function salePaymentsForEntry(sale) {
  const history = sale.payment_history || [];
  const flagged = history.filter((p) => p.in_sale_entry);
  if (flagged.length) return flagged;
  const legacyConfirm = history.filter((p) => p.notes === LEGACY_CONFIRM_NOTE);
  if (legacyConfirm.length) return legacyConfirm;
  const ownEntries = history
    .filter((p) => p.source === 'advance' || p.source === 'retention')
    .reduce((s, p) => s + Number(p.amount || 0), 0);
  const legacyPaid = Number(sale.paid_amount || 0) - ownEntries;
  return legacyPaid > 0 ? [{ amount: legacyPaid, method: sale.payment_method }] : [];
}

/**
 * Líneas débito que reversan ingreso (nota crédito, devolución): cada producto
 * a su cuenta de ingreso; lo de ingreso diferido, primero contra el pasivo que
 * aún no se ha causado (el diferido de la venta original baja) y el resto
 * contra el ingreso ya causado.
 */
async function pushRevenueReversal(lines, tenantId, items, totals, originalSaleId, description, t) {
  const { splitRevenue, reverseDeferredBucket } = require('./deferredRevenue.service');
  for (const b of await splitRevenue(tenantId, items, totals, t)) {
    if (!b.deferred) {
      lines.push({ account_id: b.account_id, debit: b.amount, credit: 0, description });
      continue;
    }
    for (const r of await reverseDeferredBucket(tenantId, originalSaleId, b, t)) {
      lines.push({ account_id: r.account_id, debit: r.amount, credit: 0, description: r.description });
    }
  }
}

async function generateSaleEntry(sale, items, tenantId, userId, options = {}) {
  // Una nota crédito/débito también es un Sale, pero su asiento es otro (la
  // NC reversa ingreso e IVA): Salud Contable llegó a generarle a una NC el
  // asiento de una venta (ingreso al haber), justo al revés.
  if (sale?.document_type === 'nota_credito') return generateCreditNoteEntry(sale, items, tenantId, userId, options);
  if (sale?.document_type === 'nota_debito') return generateDebitNoteEntry(sale, items, tenantId, userId, options);
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      // Ítems rechazados al aprobar una cotización parcial (approval_status
      // 'rechazado') nunca se cobran ni descuentan inventario (ver confirm()
      // en sales.controller.js) -- si entraran aquí, el asiento reconocería
      // ingreso/CMV de algo que la venta real nunca incluyó.
      const validItems = (items || []).filter((i) => i.approval_status !== 'rechazado');
      const productItems = validItems.filter((i) => i.item_type === 'product');
      const serviceItems = validItems.filter((i) => i.item_type === 'service' || i.item_type === 'free_line');

      let productRevenue = productItems.reduce((s, i) => s + Number(i.subtotal || 0), 0);
      let serviceRevenue = serviceItems.reduce((s, i) => s + Number(i.subtotal || 0), 0);
      // Factura AIU: Administración, Imprevistos y Utilidad también son
      // ingreso del contrato de servicios (el IVA, solo sobre la U, ya viene
      // en sale.tax_amount).
      if (sale.aiu_enabled) {
        serviceRevenue += Number(sale.aiu_admin_amount || 0) + Number(sale.aiu_unforeseen_amount || 0) + Number(sale.aiu_profit_amount || 0);
      }

      // CMV solo de productos con control de inventario (track_inventory):
      // uno sin control nunca tuvo una salida real de kardex que respalde el
      // crédito a 143501, aunque tenga un average_cost > 0 heredado. La
      // devolución (generateCustomerReturnEntry) ya aplicaba este mismo
      // filtro; acá faltaba.
      const { Op } = require('sequelize');
      const { Product } = require('../../models');
      const productIds = [...new Set(productItems.map((i) => i.product_id).filter(Boolean))];
      const trackedProducts = productIds.length
        ? await Product.findAll({ where: { id: { [Op.in]: productIds }, tenant_id: tenantId }, attributes: ['id', 'track_inventory'], transaction: t })
        : [];
      const trackInventoryMap = new Map(trackedProducts.map((p) => [p.id, p.track_inventory]));
      const productCogs = productItems
        .filter((i) => trackInventoryMap.get(i.product_id))
        .reduce((s, i) => s + Number(i.quantity || 0) * Number(i.unit_cost || 0), 0);
      const totalTax = Number(sale.tax_amount || 0);

      // Descuento GLOBAL de la venta/cotización (resolveGlobalDiscount en
      // sales.controller.js): se resta de sale.total_amount DESPUÉS de
      // impuestos, así que el IVA por línea no cambia -- reduce el ingreso
      // reconocido. Se prorratea entre producto y servicio según su peso para
      // no desbalancear el asiento frente a sale.total_amount, que ya lo trae
      // descontado (antes, generateSaleEntry ni lo leía y el asiento quedaba
      // descuadrado, así que createDraftEntry lo rechazaba y la venta se
      // quedaba sin CMV/ingreso contabilizados).
      const globalDiscount = Number(sale.global_discount_amount || 0);
      if (globalDiscount > 0) {
        const revenueBase = productRevenue + serviceRevenue;
        if (revenueBase > 0) {
          const productDiscount = Math.round(globalDiscount * (productRevenue / revenueBase));
          productRevenue -= productDiscount;
          serviceRevenue -= (globalDiscount - productDiscount);
        }
      }

      const total = Number(sale.total_amount || 0);
      const lines = [];

      // Debe: una línea por cada pago que entra en ESTE asiento (cada uno a
      // su caja/banco, o a Anticipos si era un abono de OT ya contabilizado)
      // + cartera por lo pendiente. Los abonos posteriores tienen su propio
      // asiento (generatePaymentEntry) y no entran acá.
      let paid = 0;
      for (const p of salePaymentsForEntry(sale)) {
        const amount = Math.round(Math.min(Number(p.amount || 0), total - paid) * 100) / 100;
        if (amount <= 0) continue;
        const fromWorkOrderAdvance = p.source === 'work_order' && p.advance_accounted;
        const account_id = fromWorkOrderAdvance
          ? await getMappedAccountId(tenantId, 'customer_advance_liability', t)
          : await resolvePaymentAccount(tenantId, p, t, SALE_ACCOUNTS);
        lines.push({
          account_id, debit: amount, credit: 0,
          description: fromWorkOrderAdvance ? 'Abono recibido en la OT' : 'Cobro de la venta',
          third_party_id: fromWorkOrderAdvance ? (sale.customer_id || null) : undefined,
        });
        paid += amount;
      }
      const pending = Math.round((total - paid) * 100) / 100;
      if (pending > 0) {
        const account_id = await getMappedAccountId(tenantId, 'sale_receivable', t);
        // third_party_id solo en la línea de cartera: es lo que alimenta el
        // Libro Auxiliar por cliente (conciliar cuentas por cobrar uno a uno).
        lines.push({ account_id, debit: pending, credit: 0, description: 'Saldo pendiente por cobrar', third_party_id: sale.customer_id || null });
      }

      // Haber: ingresos, cada producto a su cuenta (revenue_account_id) o al
      // mapeo de siempre; los de ingreso diferido (anualidades...) a su
      // cuenta de pasivo, y se amortizan mes a mes (deferredRevenue.service).
      const { splitRevenue, createDeferrals } = require('./deferredRevenue.service');
      const revenueBuckets = await splitRevenue(tenantId, validItems, { product: productRevenue, service: serviceRevenue }, t);
      for (const b of revenueBuckets) {
        lines.push({
          account_id: b.account_id, debit: 0, credit: b.amount,
          description: b.deferred
            ? `Ingreso recibido por anticipado (${b.deferred.months} meses)`
            : (b.kind === 'product' ? 'Ingreso por venta de mercancía' : 'Ingreso por servicios'),
          third_party_id: b.deferred ? (sale.customer_id || null) : undefined,
        });
      }
      const saleInc = itemsInc(sale, validItems);
      await pushSaleTaxLines(lines, tenantId, t, { iva: totalTax - saleInc, inc: saleInc }, 'credit',
        { iva: 'IVA generado', inc: 'Impuesto nacional al consumo (INC) generado' });

      // Costo de venta / inventario (solo productos, requiere unit_cost en los items)
      if (productCogs > 0 && !(await isProjectWarehouse(tenantId, sale.warehouse_id, t))) {
        const cogsAccount = await getMappedAccountId(tenantId, 'sale_cogs_product', t);
        const inventoryAccount = await getMappedAccountId(tenantId, 'purchase_inventory', t);
        lines.push({ account_id: cogsAccount, debit: productCogs, credit: 0, description: 'Costo de mercancía vendida' });
        lines.push({ account_id: inventoryAccount, debit: 0, credit: productCogs, description: 'Salida de inventario por venta' });
      }

      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: sale.branch_id,
          entryDate: sale.sale_date || sale.createdAt || new Date(),
          sourceType: 'sale',
          sourceId: sale.id,
          projectId: sale.project_id || null,
          description: `Venta ${sale.sale_number || sale.id}`,
          lines,
          createdBy: userId,
        },
        t
      );
      const deferrals = await createDeferrals(tenantId, sale, revenueBuckets, userId, t);

      await t.commit();
      // Ponerse al día si la factura es de un mes ya cerrado (factura con fecha
      // atrasada); las cuotas de meses en curso las genera el job al cierre.
      if (deferrals.length) {
        try {
          await require('./deferredRevenue.service').amortizeDue(tenantId, { saleId: sale.id, userId });
        } catch (err) {
          require('../../config/logger').warn(`[accounting] Amortización inicial de la venta ${sale.id}: ${err.message}`);
        }
      }
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `venta ${sale.id}`, options);
}

/**
 * Genera el asiento en borrador de UN abono/pago puntual sobre una venta ya
 * existente (venta manual confirmada o remisión/factura generada desde una
 * OT de Taller). Es el contrapunto del hueco donde `registerPayment` solo
 * actualizaba `Sale.payment_history` sin mover nunca caja/bancos vs cartera.
 *
 * A diferencia de `generateSaleEntry` (un asiento por venta, con el reparto
 * pagado/pendiente de ESE momento), este genera un asiento nuevo por CADA
 * abono, así cada uno es reversable individualmente (ej. si se cancela la
 * venta después de varios abonos) sin tocar el asiento original de la venta.
 *
 * @param {object} payment - { payment_id, amount, method, date, bank_account_id? }
 * @param {object} sale - venta (para customer_id, branch_id, sale_number)
 */
// Fecha del asiento de un pago. payment.date llega como string ISO (leído de
// payment_history) o como objeto Date (pago recién creado con `new Date()`):
// String(date).slice(0, 10) daba "Fri Oct 09", que se interpreta como 2001.
function paymentEntryDate(value) {
  if (!value) return new Date();
  if (value instanceof Date) return isNaN(value.getTime()) ? new Date() : value;
  return String(value).slice(0, 10);
}

async function generatePaymentEntry(payment, sale, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const amount = Number(payment.amount || 0);
      if (amount <= 0) return null;

      const debitAccount = await resolvePaymentAccount(tenantId, payment, t, SALE_ACCOUNTS);
      const receivableAccount = await getMappedAccountId(tenantId, 'sale_receivable', t);

      const lines = [
        { account_id: debitAccount, debit: amount, credit: 0, description: 'Cobro de abono' },
        {
          account_id: receivableAccount, debit: 0, credit: amount,
          description: 'Reducción de cartera por abono',
          third_party_id: sale.customer_id || null,
        },
      ];

      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: sale.branch_id,
          entryDate: payment.date || new Date(),
          sourceType: 'payment',
          sourceId: payment.payment_id,
          description: `Abono a venta ${sale.sale_number || sale.id}`,
          lines,
          createdBy: userId,
        },
        t
      );

      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `abono ${payment.payment_id} (venta ${sale.id})`, options);
}

/**
 * Asiento de un abono cobrado en una OT antes de facturarla. Todavía no hay
 * venta ni cartera, así que se reconoce como anticipo del cliente:
 *   Débito  1105 Caja / 1110 Bancos (o la subcuenta de la cuenta bancaria)
 *   Crédito 2805 Anticipos de clientes (tercero = cliente)
 * Al facturar la OT, el asiento de la venta debita 2805 por estos abonos
 * (ver salePaymentsForEntry / generateSale en workOrders.controller.js).
 *
 * @param {object} payment - { payment_id, amount, method, date, bank_account_id?, branch_id? }
 * @param {object} order - OT (para customer_id, order_number)
 */
async function generateWorkOrderPaymentEntry(payment, order, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const amount = Math.round(Number(payment.amount || 0) * 100) / 100;
      if (amount <= 0) return null;
      const debitAccount = await resolvePaymentAccount(tenantId, payment, t, SALE_ACCOUNTS);
      const liabilityAccount = await getMappedAccountId(tenantId, 'customer_advance_liability', t);
      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: payment.branch_id || null,
          entryDate: paymentEntryDate(payment.date),
          sourceType: 'work_order_payment',
          sourceId: payment.payment_id,
          description: `Abono a OT ${order.order_number || order.id}${payment.method ? ` (${payment.method})` : ''}`,
          lines: [
            { account_id: debitAccount, debit: amount, credit: 0, description: 'Cobro de abono a OT' },
            { account_id: liabilityAccount, debit: 0, credit: amount, description: 'Abono recibido antes de facturar la OT', third_party_id: order.customer_id || null },
          ],
          createdBy: userId,
        },
        t
      );
      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `abono ${payment.payment_id} (OT ${order.id})`, options);
}

/**
 * Reapertura de un abono de OT cuya factura se anuló con nota crédito al
 * reversar la OT (revertStatus). El asiento de la venta había cruzado el
 * abono (D 2805, o D Caja si no tenía asiento propio) y la nota crédito,
 * con el abono ya sacado de la venta, acredita toda la cartera; este ajuste
 * deja la cartera en cero y el abono otra vez como anticipo de la OT:
 *   Débito  1305 Clientes (tercero = cliente)
 *   Crédito 2805 Anticipos de clientes
 * Usa source 'work_order_payment' con el payment_id del abono: al volver a
 * facturar la OT, generateSale lo reconoce como abono ya contabilizado.
 */
async function generateWorkOrderPaymentReopenEntry(payment, order, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const amount = Math.round(Number(payment.amount || 0) * 100) / 100;
      if (amount <= 0) return null;
      const receivableAccount = await getMappedAccountId(tenantId, 'sale_receivable', t);
      const liabilityAccount = await getMappedAccountId(tenantId, 'customer_advance_liability', t);
      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: payment.branch_id || null,
          entryDate: new Date(),
          sourceType: 'work_order_payment',
          sourceId: payment.payment_id,
          description: `Reapertura de abono a OT ${order.order_number || order.id} (factura anulada)`,
          lines: [
            { account_id: receivableAccount, debit: amount, credit: 0, description: 'Abono de OT sacado de la factura anulada', third_party_id: order.customer_id || null },
            { account_id: liabilityAccount, debit: 0, credit: amount, description: 'Abono vuelve a quedar como anticipo de la OT', third_party_id: order.customer_id || null },
          ],
          createdBy: userId,
        },
        t
      );
      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `reapertura de abono ${payment.payment_id} (OT ${order.id})`, options);
}

/**
 * Valores de una compra (o de una recepción parcial de ella) para su asiento.
 * Sin `portion` → la compra completa (comportamiento de siempre).
 */
function purchaseEntryAmounts(purchase, portion) {
  if (portion) return portion;
  const total = Number(purchase.total_amount || 0);
  const tax = Number(purchase.tax_amount || 0);
  return {
    // Simplificación MVP: todo lo que no es IVA (subtotal, descuento, flete,
    // otros costos) se lleva a inventario como costo.
    inventory: total - tax,
    tax,
    retefuente: Number(purchase.retefuente_amount || 0),
    reteiva: Number(purchase.reteiva_amount || 0),
    reteica: Number(purchase.reteica_amount || 0),
    retention_lines: Array.isArray(purchase.applied_retentions) ? purchase.applied_retentions : [],
  };
}

/**
 * Genera el asiento en borrador de una compra recibida, o de una recepción
 * parcial (options.portion = valores de lo recibido, ver
 * purchases.controller.buildReceiptPortion).
 *
 * La contrapartida es SIEMPRE la cuenta por pagar al proveedor (neto de
 * retenciones). Los pagos —de contado al confirmar o abonos después—
 * generan su propio asiento (generatePurchasePaymentEntry: débito
 * proveedores / crédito caja-bancos). Antes, una compra ya pagada al
 * recibirse acreditaba Caja directo y los abonos no generaban asiento: la
 * 2205 nunca bajaba y caja/bancos no reflejaban los pagos a proveedores.
 */
async function generatePurchaseEntry(purchase, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const amounts = purchaseEntryAmounts(purchase, options.portion);
      let inventory = Number(amounts.inventory || 0);
      let tax = Number(amounts.tax || 0);
      // No responsable de IVA: el IVA pagado va al costo del inventario.
      if (tax > 0 && (await purchaseIvaToCost(purchase, tenantId, t))) {
        inventory += tax;
        tax = 0;
      }
      // Responsable: el IVA de las líneas de productos excluidos también va al costo.
      if (tax > 0) {
        const share = await purchaseExcludedIvaShare(purchase.id, t);
        const toCost = Math.round(tax * share * 100) / 100;
        inventory += toCost;
        tax -= toCost;
      }

      // Retenciones PRACTICADAS al proveedor (Fase 0 de Declaraciones
      // Periódicas / Formulario 350): cada una va a su cuenta de pasivo y
      // SOLO se resta de lo que se le debe al proveedor.
      const retefuente = Number(amounts.retefuente || 0);
      const reteiva = Number(amounts.reteiva || 0);
      const reteica = Number(amounts.reteica || 0);
      const totalRetentions = retefuente + reteiva + reteica;
      const netPayable = inventory + tax - totalRetentions;

      const inventoryAccount = await getMappedAccountId(tenantId, 'purchase_inventory', t);
      let lines = [{ account_id: inventoryAccount, debit: inventory, credit: 0, description: 'Ingreso de mercancía a inventario' }];

      if (tax > 0) {
        const ivaAccount = await getMappedAccountId(tenantId, 'purchase_iva_descontable', t);
        lines.push({ account_id: ivaAccount, debit: tax, credit: 0, description: 'IVA descontable de la compra' });
      }

      const payableAccount = await getMappedAccountId(tenantId, 'purchase_payable', t);
      // third_party_id: alimenta el Libro Auxiliar por proveedor.
      lines.push({
        account_id: payableAccount,
        debit: 0,
        credit: netPayable,
        description: 'Cuenta por pagar a proveedor',
        third_party_id: purchase.supplier_id || null,
      });

      // Con detalle por concepto (applied_retentions), cada línea va a la
      // subcuenta que el proveedor tenga configurada para ese concepto
      // (ej. 236525 servicios vs 236540 compras); sin cuenta propia, a la
      // del mapeo por tipo. Solo se usa el detalle si cuadra con los totales
      // por tipo — si no (datos viejos/manuales), se cae al comportamiento
      // por tipo para no descuadrar el asiento.
      const detail = Array.isArray(amounts.retention_lines) ? amounts.retention_lines : [];
      const detailTotal = detail.reduce((sum, l) => sum + Number(l.amount || 0), 0);
      const useDetail = detail.length > 0 && Math.abs(detailTotal - totalRetentions) < 0.01;
      const RETENTION_EVENT = { '07': 'purchase_retefuente_payable', '05': 'purchase_reteiva_payable', '06': 'purchase_reteica_payable' };
      // Las cuentas 2365/2367/2368 se llevan por tercero: es el soporte del
      // certificado de retención y de Exógena (1001) por proveedor.
      const retentionThirdParty = purchase.supplier_id || null;

      if (useDetail) {
        const { ChartOfAccount } = require('../../models');
        for (const l of detail) {
          const amount = Number(l.amount || 0);
          if (amount <= 0 || !RETENTION_EVENT[l.code]) continue;
          let account_id = null;
          if (l.account_id) {
            const acc = await ChartOfAccount.findOne({
              where: { id: l.account_id, tenant_id: tenantId, accepts_entries: true },
              attributes: ['id'],
              transaction: t,
            });
            account_id = acc?.id || null;
          }
          if (!account_id) account_id = await getMappedAccountId(tenantId, RETENTION_EVENT[l.code], t);
          lines.push({ account_id, debit: 0, credit: amount, description: `${l.concept || 'Retención'} (${l.rate}${l.code === '06' ? '‰' : '%'}) practicada al proveedor`, third_party_id: retentionThirdParty });
        }
      } else {
        if (retefuente > 0) {
          const account_id = await getMappedAccountId(tenantId, 'purchase_retefuente_payable', t);
          lines.push({ account_id, debit: 0, credit: retefuente, description: 'Retención en la fuente practicada al proveedor', third_party_id: retentionThirdParty });
        }
        if (reteiva > 0) {
          const account_id = await getMappedAccountId(tenantId, 'purchase_reteiva_payable', t);
          lines.push({ account_id, debit: 0, credit: reteiva, description: 'IVA retenido al proveedor', third_party_id: retentionThirdParty });
        }
        if (reteica > 0) {
          const account_id = await getMappedAccountId(tenantId, 'purchase_reteica_payable', t);
          lines.push({ account_id, debit: 0, credit: reteica, description: 'ICA retenido al proveedor', third_party_id: retentionThirdParty });
        }
      }

      // Orden de compra (sin factura del proveedor):
      //  - receipt_only: al recibir, inventario contra la transitoria
      //    "mercancía recibida por facturar" (sin IVA ni retenciones: aún no
      //    hay factura que los soporte).
      //  - invoice_only: al registrar la factura, la transitoria se cruza
      //    contra proveedores, con su IVA descontable y sus retenciones.
      // Las dos partes juntas suman exactamente el asiento normal.
      if (options.mode === 'receipt_only' || options.mode === 'invoice_only') {
        const transitAccount = await getMappedAccountId(tenantId, 'purchase_goods_received_not_invoiced', t);
        if (options.mode === 'receipt_only') {
          lines = [
            lines[0],
            { account_id: transitAccount, debit: 0, credit: inventory, description: 'Mercancía recibida pendiente de factura del proveedor', third_party_id: purchase.supplier_id || null },
          ];
        } else {
          lines[0] = { account_id: transitAccount, debit: inventory, credit: 0, description: 'Cruce de mercancía recibida por facturar', third_party_id: purchase.supplier_id || null };
        }
      }

      const label = options.portion?.label ? ` — ${options.portion.label}` : '';
      const modeLabel = options.mode === 'receipt_only' ? ' — recibida sin factura'
        : options.mode === 'invoice_only' ? ` — factura proveedor ${purchase.invoice_number || ''}`.trimEnd() : '';
      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: purchase.branch_id,
          entryDate: options.entry_date || options.portion?.entry_date || purchase.purchase_date || purchase.createdAt || new Date(),
          sourceType: 'purchase',
          sourceId: purchase.id,
          projectId: purchase.project_id || null,
          description: `Compra ${purchase.purchase_number || purchase.id}${label}${modeLabel}`,
          lines,
          createdBy: userId,
        },
        t
      );

      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `compra ${purchase.id}`, options);
}

/**
 * Cuenta de caja o bancos para un cobro o pago: la subcuenta de la cuenta
 * bancaria elegida (bank_account_id) si viene; si no, Caja para efectivo y
 * Bancos para lo demás (transferencia, tarjeta, cheque...).
 *
 * `cashEvent` / `bankEvents` eligen el mapeo según el flujo (compras por
 * defecto; ventas y gastos pasan los suyos). Los bankEvents se prueban en
 * orden: no todos los flujos tienen mapeo propio de bancos.
 */
async function resolvePaymentAccount(tenantId, payment, t, {
  cashEvent = 'purchase_cash_account',
  bankEvents = ['purchase_bank_account', 'expense_bank_account', 'sale_bank_account'],
} = {}) {
  if (payment.bank_account_id) {
    const { BankAccount } = require('../../models');
    const bank = await BankAccount.findOne({ where: { id: payment.bank_account_id, tenant_id: tenantId }, attributes: ['chart_of_account_id'], transaction: t });
    if (bank?.chart_of_account_id) return bank.chart_of_account_id;
  }
  const pm = String(payment.method || '').toLowerCase();
  if (pm.includes('efectivo') || pm.includes('cash')) {
    return getMappedAccountId(tenantId, cashEvent, t);
  }
  for (const event of bankEvents) {
    try { return await getMappedAccountId(tenantId, event, t); } catch (e) { /* siguiente */ }
  }
  throw new Error(`No hay cuenta de bancos mapeada (${bankEvents.join(' / ')})`);
}

const SALE_ACCOUNTS = { cashEvent: 'sale_cash_account', bankEvents: ['sale_bank_account'] };
const EXPENSE_ACCOUNTS = { cashEvent: 'expense_cash_account', bankEvents: ['expense_bank_account', 'sale_bank_account'] };

/**
 * Asiento de un pago (o abono) a proveedor sobre una compra:
 *   Débito  2205 Proveedores (tercero = proveedor)
 *   Crédito 1105 Caja / 1110 Bancos
 * payment = { amount, date, method, bank_account_id?, notes? }
 */
async function generatePurchasePaymentEntry(purchase, payment, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const amount = Math.round(Number(payment.amount || 0) * 100) / 100;
      if (amount <= 0) throw new Error('Pago sin monto');
      const payableAccount = await getMappedAccountId(tenantId, 'purchase_payable', t);
      const creditAccount = await resolvePaymentAccount(tenantId, payment, t);
      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: purchase.branch_id,
          entryDate: paymentEntryDate(payment.date),
          sourceType: 'purchase_payment',
          sourceId: purchase.id,
          description: `Pago a proveedor — Compra ${purchase.purchase_number || purchase.id}${payment.method ? ` (${payment.method})` : ''}`,
          lines: [
            { account_id: payableAccount, debit: amount, credit: 0, description: 'Pago a proveedor', third_party_id: purchase.supplier_id || null },
            { account_id: creditAccount, debit: 0, credit: amount, description: payment.notes || 'Salida por pago a proveedor' },
          ],
          createdBy: userId,
        },
        t
      );
      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `pago a proveedor (compra ${purchase.id})`, options);
}

/**
 * Genera el asiento en borrador de un gasto.
 */
async function generateExpenseEntry(expense, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const total = Number(expense.total_amount || 0);
      // "Pagado" aquí = pagado AL REGISTRARLO (ese pago va en este asiento).
      // Los abonos posteriores tienen su propio asiento (expense_payment): si
      // este asiento se genera tarde (Salud Contable) sobre un gasto que se
      // pagó después, debe ir contra cuentas por pagar, o la caja sale doble.
      const history = Array.isArray(expense.payment_history) ? expense.payment_history : [];
      const { isInitialPayment } = require('../finance/expensePayments.service');
      const isPaid = history.length ? history.some(isInitialPayment) : expense.payment_status === 'paid';

      // Mismo caso que en generatePurchaseEntry: Expense también calcula
      // retefuente/reteiva/reteica (Fase C de impuestos) y hasta ahora no se
      // contabilizaban -- ver Fase 0 de Declaraciones Periódicas.
      const retefuente = Number(expense.retefuente_amount || 0);
      const reteiva = Number(expense.reteiva_amount || 0);
      const reteica = Number(expense.reteica_amount || 0);
      const totalRetentions = retefuente + reteiva + reteica;
      const netPayable = total - totalRetentions;

      // Flete de una compra cobrado por la transportadora: es costo del
      // inventario (se repartió en el costo de los productos), no gasto.
      const expenseAccount = expense.purchase_id
        ? await getMappedAccountId(tenantId, 'purchase_inventory', t)
        : await getMappedAccountId(tenantId, `expense_category:${expense.category}`, t);
      // Responsable de IVA: el IVA del gasto es descontable (antes todo el
      // total iba al gasto y ese IVA se perdía). No responsable: queda en el gasto.
      const expenseTax = Number(expense.tax_amount || 0);
      const deductibleTax = expenseTax > 0 && (await isIvaDeductible(tenantId, t)) ? expenseTax : 0;
      const creditAccount = isPaid
        ? await resolvePaymentAccount(tenantId, { method: expense.payment_method, bank_account_id: expense.bank_account_id }, t, EXPENSE_ACCOUNTS)
        : await getMappedAccountId(tenantId, 'expense_payable', t);

      const lines = [
        { account_id: expenseAccount, debit: total - deductibleTax, credit: 0, description: expense.description },
        ...(deductibleTax > 0
          ? [{ account_id: await getMappedAccountId(tenantId, 'purchase_iva_descontable', t), debit: deductibleTax, credit: 0, description: 'IVA descontable del gasto' }]
          : []),
        { account_id: creditAccount, debit: 0, credit: netPayable, description: isPaid ? 'Pago del gasto' : 'Gasto pendiente de pago', third_party_id: expense.supplier_id || null },
      ];

      if (retefuente > 0) {
        const account_id = await getMappedAccountId(tenantId, 'expense_retefuente_payable', t);
        lines.push({ account_id, debit: 0, credit: retefuente, description: 'Retención en la fuente practicada', third_party_id: expense.supplier_id || null });
      }
      if (reteiva > 0) {
        const account_id = await getMappedAccountId(tenantId, 'expense_reteiva_payable', t);
        lines.push({ account_id, debit: 0, credit: reteiva, description: 'IVA retenido', third_party_id: expense.supplier_id || null });
      }
      if (reteica > 0) {
        const account_id = await getMappedAccountId(tenantId, 'expense_reteica_payable', t);
        lines.push({ account_id, debit: 0, credit: reteica, description: 'ICA retenido', third_party_id: expense.supplier_id || null });
      }

      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: expense.branch_id,
          entryDate: expense.expense_date || expense.createdAt || new Date(),
          sourceType: 'expense',
          sourceId: expense.id,
          projectId: expense.project_id || null,
          description: `Gasto ${expense.expense_number || expense.id} — ${expense.description}`,
          lines,
          createdBy: userId,
        },
        t
      );

      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `gasto ${expense.id}`, options);
}

/**
 * Asiento de un abono sobre un gasto que se registró pendiente (el asiento
 * del gasto acreditó expense_payable). Mismo esquema que el pago a proveedor:
 *   Débito  2335 Costos y gastos por pagar (tercero = proveedor)
 *   Crédito 1105 Caja / 1110 Bancos (o la subcuenta de la cuenta bancaria)
 * payment = { amount, date, method, bank_account_id?, notes? }
 */
async function generateExpensePaymentEntry(expense, payment, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const amount = Math.round(Number(payment.amount || 0) * 100) / 100;
      if (amount <= 0) throw new Error('Pago sin monto');
      const payableAccount = await getMappedAccountId(tenantId, 'expense_payable', t);
      const creditAccount = await resolvePaymentAccount(tenantId, payment, t, EXPENSE_ACCOUNTS);
      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: expense.branch_id,
          entryDate: paymentEntryDate(payment.date),
          sourceType: 'expense_payment',
          sourceId: expense.id,
          description: `Pago de gasto ${expense.expense_number || expense.id}${payment.method ? ` (${payment.method})` : ''}`,
          lines: [
            { account_id: payableAccount, debit: amount, credit: 0, description: 'Pago de gasto', third_party_id: expense.supplier_id || null },
            { account_id: creditAccount, debit: 0, credit: amount, description: payment.notes || 'Salida por pago de gasto' },
          ],
          createdBy: userId,
        },
        t
      );
      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `pago de gasto ${expense.id}`, options);
}

/**
 * Genera el asiento en borrador del cierre de una caja, si hubo diferencias
 * (sobrante o faltante) entre lo esperado y lo contado. Si la caja cuadró
 * exacto en todos los métodos, no genera nada (no hay nada que contabilizar).
 *
 * Reutiliza sale_cash_account (efectivo) y sale_bank_account (tarjeta,
 * transferencia, otro) como la cuenta que se ajusta — son las mismas cuentas
 * que ya se usan para registrar el cobro de ventas por esos medios de pago,
 * así que el saldo contable de "caja"/"bancos" queda consistente con lo que
 * físicamente se contó al cerrar.
 */
async function generateCashSessionEntry(session, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const differences = session.differences || {};
    const nonZero = Object.entries(differences).filter(([, v]) => Math.abs(Number(v || 0)) > 0.01);
    if (nonZero.length === 0) return null; // caja cuadrada, nada que contabilizar

    const t = await sequelize.transaction();
    try {
      const lines = [];

      for (const [bucket, rawDiff] of nonZero) {
        const diff = Number(rawDiff);
        const baseEvent = bucket === 'efectivo' ? 'sale_cash_account' : 'sale_bank_account';
        const baseAccount = await getMappedAccountId(tenantId, baseEvent, t);

        if (diff > 0) {
          // Sobrante: contado > esperado
          const surplusAccount = await getMappedAccountId(tenantId, 'cash_session_surplus', t);
          lines.push({ account_id: baseAccount, debit: diff, credit: 0, description: `Sobrante en caja — ${bucket}` });
          lines.push({ account_id: surplusAccount, debit: 0, credit: diff, description: `Sobrante en caja — ${bucket}` });
        } else {
          // Faltante: contado < esperado. A cargo del cajero = cuenta por
          // cobrar al trabajador; si no, pérdida (gasto diverso).
          const toEmployee = session.shortage_treatment === 'employee';
          const shortageAccount = await getMappedAccountId(tenantId, toEmployee ? 'cash_session_shortage_employee' : 'cash_session_shortage', t);
          const amount = Math.abs(diff);
          lines.push({ account_id: shortageAccount, debit: amount, credit: 0, description: `Faltante en caja — ${bucket}${toEmployee ? ' (a cargo del cajero)' : ''}` });
          lines.push({ account_id: baseAccount, debit: 0, credit: amount, description: `Faltante en caja — ${bucket}` });
        }
      }

      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: session.branch_id,
          entryDate: session.session_date || session.closed_at || new Date(),
          sourceType: 'cash_session',
          sourceId: session.id,
          description: `Cierre de caja ${session.session_date} — ajuste por diferencias`,
          lines,
          createdBy: userId,
        },
        t
      );

      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `cierre de caja ${session.id}`, options);
}

/**
 * Corrección de un faltante de caja ya cerrada: el dinero vuelve a caja (o
 * bancos) contra la cuenta donde se cargó el faltante — la CxC del cajero
 * o el gasto diverso.
 */
async function generateCashShortageAdjustmentEntry(session, adjustment, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const amount = Number(adjustment.amount || 0);
      const cashAccount = await getMappedAccountId(tenantId, adjustment.method === 'transferencia' ? 'sale_bank_account' : 'sale_cash_account', t);
      const counterAccount = await getMappedAccountId(tenantId, session.shortage_treatment === 'employee' ? 'cash_session_shortage_employee' : 'cash_session_shortage', t);
      const what = adjustment.type === 'repaid' ? 'Reposición del cajero' : 'Dinero encontrado';
      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: session.branch_id,
          entryDate: adjustment.date || new Date(),
          sourceType: 'cash_session',
          sourceId: session.id,
          description: `${what} — faltante del cierre de caja ${session.session_date}`,
          lines: [
            { account_id: cashAccount, debit: amount, credit: 0, description: what },
            { account_id: counterAccount, debit: 0, credit: amount, description: `${what} (corrige faltante)` },
          ],
          createdBy: userId,
        },
        t
      );
      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `corrección de caja ${session.id}`, options);
}

/**
 * Genera el asiento en borrador de una devolución de cliente (nota crédito),
 * aprobada parcial o totalmente sobre una venta ya contabilizada.
 *
 * Es el contrapunto de generateSaleEntry, pero NO es una reversión total del
 * asiento de la venta (reverseSourceEntries) porque una devolución casi
 * siempre es parcial (algunos ítems, no toda la venta). En cambio, genera un
 * asiento nuevo con las mismas cuentas que usó la venta original, en la
 * proporción de lo devuelto:
 *
 *  - Debe: ingreso por producto/servicio devuelto + IVA devuelto (reversan
 *    ingreso e impuesto generado).
 *  - Haber: efectivo/bancos (si la venta ya estaba cobrada) y/o cartera (si
 *    aún tenía saldo pendiente), repartido en la MISMA proporción pagado/
 *    pendiente que tenía la venta original — evita asumir que la devolución
 *    siempre se paga en efectivo o siempre se descuenta de cartera.
 *  - Si el producto vuelve a inventario vendible (mismo criterio que ya usa
 *    el controller para el movimiento físico: track_inventory + destino
 *    'inventory'), se revierte también el costo de venta (COGS) de esos
 *    ítems específicos.
 *
 * @param {object} customerReturn - instancia de CustomerReturn
 * @param {Array} items - CustomerReturnItem[] con `product` y `saleItem` (item_type) incluidos
 * @param {object} sale - venta original (para conocer payment_method, paid_amount, total_amount, customer_id, branch_id)
 */
async function generateCustomerReturnEntry(customerReturn, items, sale, tenantId, userId) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      // free_line se agrupa con 'service' — mismo criterio que generateSaleEntry
      // (sin producto de catálogo ni costo, es ingreso puro igual que un servicio).
      const grossProductRevenue = (items || [])
        .filter((i) => (i.saleItem?.item_type || 'product') === 'product')
        .reduce((s, i) => s + Number(i.subtotal || 0), 0);
      let grossServiceRevenue = (items || [])
        .filter((i) => i.saleItem?.item_type === 'service' || i.saleItem?.item_type === 'free_line')
        .reduce((s, i) => s + Number(i.subtotal || 0), 0);
      // Venta AIU: el subtotal de la devolución incluye A + I + U prorrateados
      // (customerReturns.controller.js); van a ingreso por servicios, como en
      // generateSaleEntry.
      if (sale.aiu_enabled) {
        const itemsSubtotal = (items || []).reduce((s, i) => s + Number(i.subtotal || 0), 0);
        grossServiceRevenue += Math.max(Number(customerReturn.subtotal || 0) - itemsSubtotal, 0);
      }
      // Descuento global: la venta reconoció el ingreso ya descontado
      // (generateSaleEntry); la devolución reversa la misma proporción, no el
      // valor de lista. total_amount de la devolución ya viene neto.
      const { productRevenue, serviceRevenue } = require('../sales/globalDiscount.service')
        .splitRevenueDiscount(grossProductRevenue, grossServiceRevenue, Number(customerReturn.discount_amount || 0));
      const totalTax = Number(customerReturn.tax || 0);
      const totalReturned = Number(customerReturn.total_amount || 0);

      // COGS solo de ítems que sí vuelven a inventario vendible — mismo
      // criterio que ya usa approveCustomerReturn para el movimiento físico.
      const cogsReturned = (items || [])
        .filter((i) => i.product?.track_inventory && i.destination === 'inventory')
        .reduce((s, i) => s + Number(i.quantity || 0) * Number(i.unit_cost || 0), 0);

      // Liquidación fijada al aprobar (services/returns/returnSettlement.js):
      // cartera que baja, retenciones del cliente que se reversan y dinero del
      // cliente (excedente). Devoluciones anteriores a esos campos: reparto en
      // la proporción pagada de la venta, como antes.
      let moneyBackPending; // baja la cartera
      let moneyBackPaid;    // dinero del cliente (caja/banco o saldo a favor)
      let retentionReversal = null;
      if (customerReturn.receivable_reduction != null) {
        moneyBackPending = Number(customerReturn.receivable_reduction || 0);
        moneyBackPaid = Number(customerReturn.money_back_amount || 0);
        retentionReversal = customerReturn.retention_reversal || null;
      } else {
        const saleTotal = Number(sale.total_amount || 0);
        const salePaid = Math.min(Number(sale.paid_amount || 0), saleTotal);
        const paidRatio = saleTotal > 0 ? salePaid / saleTotal : 0;
        moneyBackPaid = Math.round(totalReturned * paidRatio * 100) / 100;
        moneyBackPending = Math.round((totalReturned - moneyBackPaid) * 100) / 100;
      }

      const lines = [];

      // Debe: reversa de ingreso (por cuenta de producto; lo diferido aún no
      // causado, al pasivo) e IVA
      // Las líneas de la devolución traen el tipo y el producto en su línea de venta.
      const returnLines = (items || []).map((i) => {
        const si = i.saleItem || i._saleItem || {};
        return { product_id: i.product_id || si.product_id, item_type: si.item_type || i.item_type, subtotal: i.subtotal };
      });
      await pushRevenueReversal(lines, tenantId, returnLines,
        { product: productRevenue, service: serviceRevenue }, sale.id, 'Reversión de ingreso por devolución', t);
      // INC devuelto: proporción del INC de cada línea original (customerReturn.tax = IVA + INC).
      const returnInc = sale.aiu_enabled ? 0 : (items || []).reduce((s, i) => {
        const si = i.saleItem || i._saleItem;
        const soldQty = Number(si?.quantity || 0);
        return soldQty > 0 ? s + Number(si.inc_amount || 0) * Number(i.quantity || 0) / soldQty : s;
      }, 0);
      await pushSaleTaxLines(lines, tenantId, t, { iva: totalTax - returnInc, inc: returnInc }, 'debit',
        { iva: 'Reversión de IVA generado por devolución', inc: 'Reversión de INC generado por devolución' });

      // Haber: sale efectivo/bancos (reintegro) y/o se reduce cartera
      if (moneyBackPaid > 0) {
        // settlement_type (approveCustomerReturn): 'credit' = queda como saldo
        // a favor (anticipo, sin salida de dinero); 'refund' = se devolvió por
        // el medio/cuenta elegidos al aprobar. Devoluciones anteriores a ese
        // campo: medio de pago de la venta, como antes.
        if (customerReturn.settlement_type === 'credit') {
          const account_id = await getMappedAccountId(tenantId, 'customer_advance_liability', t);
          lines.push({ account_id, debit: 0, credit: moneyBackPaid, description: 'Saldo a favor del cliente por devolución (parte ya cobrada)', third_party_id: sale.customer_id || null });
        } else {
          const account_id = await resolvePaymentAccount(tenantId, {
            method: customerReturn.refund_method || sale.payment_method,
            bank_account_id: customerReturn.refund_bank_account_id || null,
          }, t, SALE_ACCOUNTS);
          lines.push({ account_id, debit: 0, credit: moneyBackPaid, description: 'Reintegro por devolución (parte ya cobrada)' });
        }
      }
      if (moneyBackPending > 0) {
        const account_id = await getMappedAccountId(tenantId, 'sale_receivable', t);
        lines.push({ account_id, debit: 0, credit: moneyBackPending, description: 'Reducción de cartera por devolución', third_party_id: sale.customer_id || null });
      }
      // Retenciones que el cliente practicó sobre lo devuelto: se reversa la
      // retención a favor (1355), no se devuelve dinero que nunca entró.
      if (retentionReversal) {
        await require('./accountingSeed.service').ensureIcaMappings(tenantId, t); // ver generateSaleRetentionEntry
        const RETENTION_EVENTS = { retefuente: 'sale_retefuente_receivable', reteiva: 'sale_reteiva_receivable', reteica: 'sale_reteica_receivable' };
        for (const [key, event] of Object.entries(RETENTION_EVENTS)) {
          const value = Math.round(Number(retentionReversal[key] || 0) * 100) / 100;
          if (value <= 0) continue;
          const account_id = await getMappedAccountId(tenantId, event, t);
          lines.push({ account_id, debit: 0, credit: value, description: `Reversión de ${key === 'retefuente' ? 'ReteFuente' : key === 'reteiva' ? 'ReteIVA' : 'ReteICA'} practicada por el cliente (devolución)`, third_party_id: sale.customer_id || null });
        }
      }

      // Reversión de costo de venta / inventario, solo lo que vuelve a stock
      if (cogsReturned > 0 && !(await isProjectWarehouse(tenantId, sale.warehouse_id, t))) {
        const inventoryAccount = await getMappedAccountId(tenantId, 'purchase_inventory', t);
        const cogsAccount = await getMappedAccountId(tenantId, 'sale_cogs_product', t);
        lines.push({ account_id: inventoryAccount, debit: cogsReturned, credit: 0, description: 'Reingreso a inventario por devolución' });
        lines.push({ account_id: cogsAccount, debit: 0, credit: cogsReturned, description: 'Reversión de costo de venta por devolución' });
      }

      if (lines.length === 0) return null; // nada que contabilizar (devolución de $0, caso raro pero posible)

      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: sale.branch_id,
          // Fecha de APROBACIÓN (cuando ocurre el hecho económico): la de
          // creación podía caer en un período ya cerrado y el asiento fallaba
          // en silencio, dejando la devolución sin contabilidad.
          entryDate: customerReturn.approved_at || new Date(),
          sourceType: 'customer_return',
          sourceId: customerReturn.id,
          projectId: sale.project_id || null,
          description: `Devolución de cliente ${customerReturn.return_number} — venta ${sale.sale_number || sale.id}`,
          lines,
          createdBy: userId,
        },
        t
      );

      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `devolución de cliente ${customerReturn.id}`);
}

/**
 * Genera el asiento en borrador de una nota crédito emitida a un cliente
 * (NC contra una factura ya aceptada por la DIAN, creada desde
 * `createAndSendCreditNote`). Simétrico a generateCustomerReturnEntry pero
 * a partir del propio `Sale` de la nota (document_type: 'nota_credito'),
 * que ya trae subtotal/tax_amount/total_amount calculados.
 *
 * `createAndSendCreditNote` siempre deja la NC con `payment_status: 'paid'`
 * y `paid_amount = total_amount`, así que en la práctica todo el
 * contravalor se acredita a caja/bancos (mismo medio de pago de la factura
 * original) — no hay reparto contra cartera hoy en ese flujo.
 *
 * No reversa costo de venta/inventario: los ítems de la NC se crean con
 * `unit_cost: 0` (no hay dato de costo que reversar en este flujo).
 *
 * @param {object} noteSale - instancia de Sale con document_type: 'nota_credito'
 * @param {Array} items - ítems de la nota (con item_type, subtotal)
 */
async function generateCreditNoteEntry(noteSale, items, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      let productRevenue = (items || [])
        .filter((i) => (i.item_type || 'product') === 'product')
        .reduce((s, i) => s + Number(i.subtotal || 0), 0);
      let serviceRevenue = (items || [])
        .filter((i) => i.item_type === 'service' || i.item_type === 'free_line')
        .reduce((s, i) => s + Number(i.subtotal || 0), 0);
      // Nota sobre factura AIU: también se reversa el ingreso de A + I + U.
      if (noteSale.aiu_enabled) {
        serviceRevenue += Number(noteSale.aiu_admin_amount || 0) + Number(noteSale.aiu_unforeseen_amount || 0) + Number(noteSale.aiu_profit_amount || 0);
      }
      // Parte del descuento global de la factura (la nota ya trae el total
      // neto): se reversa el ingreso descontado, igual que se reconoció.
      ({ productRevenue, serviceRevenue } = require('../sales/globalDiscount.service')
        .splitRevenueDiscount(productRevenue, serviceRevenue, Number(noteSale.global_discount_amount || 0)));
      const totalTax = Number(noteSale.tax_amount || 0);
      const total = Number(noteSale.total_amount || 0);
      const paid = Math.min(Number(noteSale.paid_amount || 0), total);
      const pending = total - paid;

      const lines = [];

      // Debe: reversa de ingreso (cada producto a su cuenta; lo diferido aún
      // no causado, al pasivo) e IVA
      await pushRevenueReversal(lines, tenantId, items, { product: productRevenue, service: serviceRevenue },
        noteSale.reference_sale_id, 'Reversión de ingreso por nota crédito', t);
      const creditInc = itemsInc(noteSale, items);
      await pushSaleTaxLines(lines, tenantId, t, { iva: totalTax - creditInc, inc: creditInc }, 'debit',
        { iva: 'Reversión de IVA por nota crédito', inc: 'Reversión de INC por nota crédito' });

      // Haber: reintegro de caja/bancos y/o reducción de cartera
      if (paid > 0) {
        const pm = (noteSale.payment_method || '').toLowerCase();
        const isCash = pm.includes('efectivo') || pm.includes('cash');
        const account_id = await getMappedAccountId(tenantId, isCash ? 'sale_cash_account' : 'sale_bank_account', t);
        lines.push({ account_id, debit: 0, credit: paid, description: 'Reintegro por nota crédito' });
      }
      if (pending > 0) {
        const account_id = await getMappedAccountId(tenantId, 'sale_receivable', t);
        lines.push({ account_id, debit: 0, credit: pending, description: 'Reducción de cartera por nota crédito', third_party_id: noteSale.customer_id || null });
      }

      if (lines.length === 0) return null;

      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: noteSale.branch_id,
          entryDate: noteSale.sale_date || noteSale.createdAt || new Date(),
          sourceType: 'credit_note',
          sourceId: noteSale.id,
          projectId: await projectOfNote(noteSale, tenantId, t),
          description: `Nota crédito ${noteSale.sale_number || noteSale.id}`,
          lines,
          createdBy: userId,
        },
        t
      );

      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `nota crédito ${noteSale.id}`, options);
}

/**
 * Genera el asiento en borrador de una nota débito (cargo adicional sobre
 * una factura ya aceptada por la DIAN, creada desde
 * `createAndSendDebitNote`). Es un cargo nuevo, mismo signo que una venta
 * (Debe cartera/caja, Haber ingreso + IVA).
 *
 * `createAndSendDebitNote` siempre deja la ND con `payment_status: 'pending'`
 * y `paid_amount: 0`, así que en la práctica todo el monto queda en cartera.
 *
 * @param {object} noteSale - instancia de Sale con document_type: 'nota_debito'
 * @param {Array} items - ítems de la nota (con item_type, subtotal)
 */
async function generateDebitNoteEntry(noteSale, items, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const productRevenue = (items || [])
        .filter((i) => (i.item_type || 'product') === 'product')
        .reduce((s, i) => s + Number(i.subtotal || 0), 0);
      const serviceRevenue = (items || [])
        .filter((i) => i.item_type === 'service' || i.item_type === 'free_line')
        .reduce((s, i) => s + Number(i.subtotal || 0), 0);
      const totalTax = Number(noteSale.tax_amount || 0);
      const total = Number(noteSale.total_amount || 0);
      const paid = Math.min(Number(noteSale.paid_amount || 0), total);
      const pending = total - paid;

      const lines = [];

      // Debe: cobro (si ya se pagó) y/o cartera nueva
      if (paid > 0) {
        const pm = (noteSale.payment_method || '').toLowerCase();
        const isCash = pm.includes('efectivo') || pm.includes('cash');
        const account_id = await getMappedAccountId(tenantId, isCash ? 'sale_cash_account' : 'sale_bank_account', t);
        lines.push({ account_id, debit: paid, credit: 0, description: 'Cobro de nota débito' });
      }
      if (pending > 0) {
        const account_id = await getMappedAccountId(tenantId, 'sale_receivable', t);
        lines.push({ account_id, debit: pending, credit: 0, description: 'Cartera por nota débito', third_party_id: noteSale.customer_id || null });
      }

      // Haber: ingreso (cada producto a su cuenta; un cargo adicional se causa
      // de una vez, aunque el producto sea de ingreso diferido) e IVA
      for (const b of await require('./deferredRevenue.service').splitRevenue(tenantId, items, { product: productRevenue, service: serviceRevenue }, t)) {
        lines.push({ account_id: b.deferred ? b.deferred.revenue_account_id : b.account_id, debit: 0, credit: b.amount, description: 'Ingreso por nota débito' });
      }
      const debitInc = itemsInc(noteSale, items);
      await pushSaleTaxLines(lines, tenantId, t, { iva: totalTax - debitInc, inc: debitInc }, 'credit',
        { iva: 'IVA generado por nota débito', inc: 'INC generado por nota débito' });

      if (lines.length === 0) return null;

      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: noteSale.branch_id,
          entryDate: noteSale.sale_date || noteSale.createdAt || new Date(),
          sourceType: 'debit_note',
          sourceId: noteSale.id,
          projectId: await projectOfNote(noteSale, tenantId, t),
          description: `Nota débito ${noteSale.sale_number || noteSale.id}`,
          lines,
          createdBy: userId,
        },
        t
      );

      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `nota débito ${noteSale.id}`, options);
}

/**
 * Genera el asiento en borrador de una devolución a proveedor (nota crédito
 * recibida), simétrico-invertido de generatePurchaseEntry.
 *
 * A diferencia de la venta, la compra no distingue pagado/pendiente en
 * proporción — generatePurchaseEntry usa un booleano (`payment_status ===
 * 'paid'`), así que acá se replica esa misma simplificación: si la compra
 * original quedó pagada, el dinero "vuelve" a caja/bancos; si no, se reduce
 * la cuenta por pagar al proveedor.
 *
 * @param {object} supplierReturn - instancia de SupplierReturn
 * @param {Array} items - SupplierReturnItem[]
 * @param {object} purchase - compra original (para payment_status, branch_id, supplier_id)
 */
async function generateSupplierReturnEntry(supplierReturn, items, purchase, tenantId, userId) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const totalReturned = Number(supplierReturn.total_amount || 0);
      let taxReturned = Number(supplierReturn.tax || 0);
      let inventoryReturned = totalReturned - taxReturned; // mismo criterio que generatePurchaseEntry: todo lo no-IVA es inventario
      // No responsable de IVA: el IVA estaba en el costo, sale con el inventario.
      if (taxReturned > 0 && (await purchaseIvaToCost(purchase, tenantId, t))) {
        inventoryReturned += taxReturned;
        taxReturned = 0;
      }
      // IVA de productos excluidos: también estaba en el costo (ver generatePurchaseEntry).
      if (taxReturned > 0) {
        const itemIds = (items || []).map((i) => i.purchase_item_id).filter(Boolean);
        const toCost = Math.round(taxReturned * (await purchaseExcludedIvaShare(purchase?.id, t, itemIds)) * 100) / 100;
        inventoryReturned += toCost;
        taxReturned -= toCost;
      }

      const lines = [];

      // Haber: sale de inventario (activo baja) y se revierte el IVA descontable ya tomado
      if (inventoryReturned > 0) {
        const inventoryAccount = await getMappedAccountId(tenantId, 'purchase_inventory', t);
        lines.push({ account_id: inventoryAccount, debit: 0, credit: inventoryReturned, description: 'Salida de inventario por devolución a proveedor' });
      }
      if (taxReturned > 0) {
        const ivaAccount = await getMappedAccountId(tenantId, 'purchase_iva_descontable', t);
        lines.push({ account_id: ivaAccount, debit: 0, credit: taxReturned, description: 'Reversión de IVA descontable por devolución' });
      }

      // Debe. Con settlement_type (approveSupplierReturn): la parte no pagada
      // y el saldo a favor reducen Proveedores; el reintegro entra por el
      // medio/cuenta elegidos al aprobar. Mismo reparto que el controlador
      // (purchaseReturnSplit). Devoluciones anteriores: todo o nada según si
      // la compra estaba pagada, como antes.
      if (supplierReturn.payable_reduction != null) {
        // Liquidación fijada al aprobar (services/returns/returnSettlement.js).
        const reduction = Number(supplierReturn.payable_reduction || 0);
        const moneyBack = Number(supplierReturn.money_back_amount || 0);
        const toPayable = Math.round((reduction + (supplierReturn.settlement_type === 'credit' ? moneyBack : 0)) * 100) / 100;
        if (toPayable > 0) {
          const account_id = await getMappedAccountId(tenantId, 'purchase_payable', t);
          lines.push({
            account_id, debit: toPayable, credit: 0,
            description: supplierReturn.settlement_type === 'credit' && moneyBack > 0
              ? 'Reducción de cuenta por pagar y saldo a favor por devolución'
              : 'Reducción de cuenta por pagar por devolución',
            third_party_id: purchase.supplier_id || null,
          });
        }
        if (moneyBack > 0 && supplierReturn.settlement_type !== 'credit') {
          const account_id = await resolvePaymentAccount(tenantId, {
            method: supplierReturn.refund_method || purchase.payment_method,
            bank_account_id: supplierReturn.refund_bank_account_id || null,
          }, t);
          lines.push({ account_id, debit: moneyBack, credit: 0, description: 'Reintegro del proveedor por devolución' });
        }
        // Retenciones practicadas sobre lo devuelto: ya no se le deben a la DIAN.
        const reversal = supplierReturn.retention_reversal || {};
        const RETENTION_EVENTS = { retefuente: 'purchase_retefuente_payable', reteiva: 'purchase_reteiva_payable', reteica: 'purchase_reteica_payable' };
        for (const [key, event] of Object.entries(RETENTION_EVENTS)) {
          const value = Math.round(Number(reversal[key] || 0) * 100) / 100;
          if (value <= 0) continue;
          const account_id = await getMappedAccountId(tenantId, event, t);
          lines.push({ account_id, debit: value, credit: 0, description: `Reversión de ${key === 'retefuente' ? 'ReteFuente' : key === 'reteiva' ? 'ReteIVA' : 'ReteICA'} practicada (devolución a proveedor)`, third_party_id: purchase.supplier_id || null });
        }
      } else if (supplierReturn.settlement_type || purchase.paid_amount !== undefined) {
        const { purchaseReturnSplit } = require('../../utils/purchaseAmounts');
        const { paid, pending } = purchaseReturnSplit(purchase, totalReturned);
        const toPayable = Math.round((pending + (supplierReturn.settlement_type === 'credit' ? paid : 0)) * 100) / 100;
        if (toPayable > 0) {
          const account_id = await getMappedAccountId(tenantId, 'purchase_payable', t);
          lines.push({
            account_id, debit: toPayable, credit: 0,
            description: supplierReturn.settlement_type === 'credit' && paid > 0
              ? 'Reducción de cuenta por pagar y saldo a favor por devolución'
              : 'Reducción de cuenta por pagar por devolución',
            third_party_id: purchase.supplier_id || null,
          });
        }
        if (paid > 0 && supplierReturn.settlement_type !== 'credit') {
          const account_id = await resolvePaymentAccount(tenantId, {
            method: supplierReturn.refund_method || purchase.payment_method,
            bank_account_id: supplierReturn.refund_bank_account_id || null,
          }, t);
          lines.push({ account_id, debit: paid, credit: 0, description: 'Reintegro del proveedor por devolución' });
        }
      } else {
        const isCash = purchase.payment_status === 'paid';
        const debitAccount = await getMappedAccountId(tenantId, isCash ? 'purchase_cash_account' : 'purchase_payable', t);
        lines.push({
          account_id: debitAccount,
          debit: totalReturned,
          credit: 0,
          description: isCash ? 'Reintegro por devolución a proveedor' : 'Reducción de cuenta por pagar por devolución',
          third_party_id: isCash ? null : (purchase.supplier_id || null),
        });
      }

      if (lines.length === 0) return null;

      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: purchase.branch_id,
          entryDate: supplierReturn.approved_at || new Date(), // fecha de aprobación (ver devolución de cliente)
          sourceType: 'supplier_return',
          sourceId: supplierReturn.id,
          projectId: purchase.project_id || null,
          description: `Devolución a proveedor ${supplierReturn.return_number} — compra ${purchase.purchase_number || purchase.id}`,
          lines,
          createdBy: userId,
        },
        t
      );

      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `devolución a proveedor ${supplierReturn.id}`);
}

/**
 * Genera el asiento en borrador al RECIBIR un anticipo de cliente
 * (`source_type: 'customer_advance'`). Ver Anticipos-Clientes-Analisis-y-Plan.md §7.2.a.
 *
 * Caja/Bancos (débito) vs 280505 Anticipos de Clientes (crédito) — no toca
 * ingresos ni IVA. La excepción de IVA en anticipos de servicio no
 * terminado (Art. 429 lit. c ET, ver §7.3 del análisis) se deja marcada en
 * `advance.triggers_iva` como dato informativo para el informe y para que
 * el usuario decida con su contador cómo tratarla — automatizar aquí el
 * prorrateo de IVA asumiría una tarifa que este módulo no conoce (el
 * anticipo no está itemizado), así que el asiento siempre sale "limpio".
 *
 * @param {object} advance - instancia de CustomerAdvance ya creada
 */
async function generateAdvanceEntry(advance, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const amount = Number(advance.amount || 0);
      if (amount <= 0) return null;

      const debitAccount = await resolvePaymentAccount(tenantId, advance, t, SALE_ACCOUNTS);
      const liabilityAccount = await getMappedAccountId(tenantId, 'customer_advance_liability', t);

      const lines = [
        { account_id: debitAccount, debit: amount, credit: 0, description: 'Recepción de anticipo de cliente' },
        {
          account_id: liabilityAccount, debit: 0, credit: amount,
          description: 'Anticipo recibido — pasivo con el cliente',
          third_party_id: advance.customer_id || null,
        },
      ];

      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: advance.branch_id,
          entryDate: advance.received_date || new Date(),
          sourceType: 'customer_advance',
          sourceId: advance.id,
          description: `Anticipo ${advance.advance_number || advance.id}`,
          lines,
          createdBy: userId,
        },
        t
      );

      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `anticipo ${advance.id}`, options);
}

/**
 * Genera el asiento en borrador al APLICAR un anticipo (o parte de él) a
 * una factura (`source_type: 'customer_advance_application'`). Ver §7.2.b.
 *
 * 280505 Anticipos de Clientes (débito) vs 130505 Clientes/cartera
 * (crédito) — el efectivo ya se reconoció al recibir el anticipo
 * (generateAdvanceEntry), así que este asiento no vuelve a tocar caja; solo
 * "paga" la cartera que generó la venta, igual que un abono en efectivo.
 *
 * @param {object} application - { id, amount, application_date }
 * @param {object} sale - venta a la que se aplicó (para customer_id, branch_id, sale_number)
 */
async function generateAdvanceApplicationEntry(application, sale, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const amount = Number(application.amount || 0);
      if (amount <= 0) return null;

      const liabilityAccount = await getMappedAccountId(tenantId, 'customer_advance_liability', t);
      const receivableAccount = await getMappedAccountId(tenantId, 'sale_receivable', t);

      const lines = [
        { account_id: liabilityAccount, debit: amount, credit: 0, description: 'Aplicación de anticipo a factura', third_party_id: sale.customer_id || null },
        {
          account_id: receivableAccount, debit: 0, credit: amount,
          description: 'Reducción de cartera por anticipo aplicado',
          third_party_id: sale.customer_id || null,
        },
      ];

      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: sale.branch_id,
          entryDate: application.application_date || new Date(),
          sourceType: 'customer_advance_application',
          sourceId: application.id,
          description: `Aplicación de anticipo a venta ${sale.sale_number || sale.id}`,
          lines,
          createdBy: userId,
        },
        t
      );

      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `aplicación de anticipo ${application.id} (venta ${sale.id})`, options);
}

/**
 * Genera el asiento en borrador al DEVOLVER un anticipo (total o parcial)
 * a un cliente (`source_type: 'customer_advance_refund'`). Ver §7.2.c.
 *
 * 280505 Anticipos de Clientes (débito) vs Caja/Bancos (crédito) — sale
 * dinero de caja, no hay factura de por medio.
 *
 * @param {object} refund - { id, amount, method, bank_account_id?, refund_date }
 * @param {object} advance - anticipo original (para customer_id, branch_id, advance_number)
 */
async function generateAdvanceRefundEntry(refund, advance, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const amount = Number(refund.amount || 0);
      if (amount <= 0) return null;

      const creditAccount = await resolvePaymentAccount(tenantId, {
        method: refund.method || advance.method,
        bank_account_id: refund.bank_account_id,
      }, t, SALE_ACCOUNTS);
      const liabilityAccount = await getMappedAccountId(tenantId, 'customer_advance_liability', t);

      const lines = [
        {
          account_id: liabilityAccount, debit: amount, credit: 0,
          description: 'Devolución de anticipo a cliente',
          third_party_id: advance.customer_id || null,
        },
        { account_id: creditAccount, debit: 0, credit: amount, description: 'Salida de caja/bancos por devolución de anticipo' },
      ];

      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: advance.branch_id,
          entryDate: refund.refund_date || new Date(),
          sourceType: 'customer_advance_refund',
          sourceId: refund.id,
          description: `Devolución de anticipo ${advance.advance_number || advance.id}`,
          lines,
          createdBy: userId,
        },
        t
      );

      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `devolución de anticipo ${refund.id} (anticipo ${advance.id})`, options);
}

/**
 * Asiento de las retenciones que el CLIENTE le practicó a una venta
 * (ReteFuente / ReteIVA / ReteICA), registradas desde cartera como un abono
 * sin movimiento de caja (sales.controller.js#registerRetentions).
 * source_type 'payment' con el payment_id del abono: así la cancelación de la
 * venta lo reversa igual que cualquier otro abono.
 *
 *   D sale_retefuente_receivable / sale_reteiva_receivable / sale_reteica_receivable
 *   C sale_receivable (cartera del cliente)
 *
 * La ReteICA queda en 135518 hasta que se cruza en la causación del ICA del
 * municipio (services/tax/ica.service.js).
 *
 * @param {object} payment - { payment_id, date, retentions: { retefuente, reteiva, reteica } }
 */
async function generateSaleRetentionEntry(payment, sale, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      // Cuentas 135520/135517/135518 y sus mapeos: solo los creaba la
      // configuración de ICA (o el script de reconciliación), así que en los
      // tenants sin ICA este asiento fallaba en silencio y la contabilidad
      // quedaba con más cartera que la real. Idempotente.
      await require('./accountingSeed.service').ensureIcaMappings(tenantId, t);
      const r = payment.retentions || {};
      const parts = [
        { key: 'retefuente', event: 'sale_retefuente_receivable', label: 'ReteFuente practicada por el cliente' },
        { key: 'reteiva', event: 'sale_reteiva_receivable', label: 'ReteIVA practicada por el cliente' },
        { key: 'reteica', event: 'sale_reteica_receivable', label: 'ReteICA practicada por el cliente' },
      ].filter((p) => Number(r[p.key] || 0) > 0);
      if (!parts.length) return null;

      const lines = [];
      let total = 0;
      for (const p of parts) {
        const amount = Number(r[p.key]);
        total += amount;
        lines.push({ account_id: await getMappedAccountId(tenantId, p.event, t), debit: amount, credit: 0, description: p.label, third_party_id: sale.customer_id || null });
      }
      lines.push({
        account_id: await getMappedAccountId(tenantId, 'sale_receivable', t), debit: 0, credit: total,
        description: 'Retenciones aplicadas a la cartera', third_party_id: sale.customer_id || null,
      });

      const entry = await createDraftEntry(tenantId, {
        branchId: sale.branch_id,
        entryDate: payment.date || new Date(),
        sourceType: 'payment',
        sourceId: payment.payment_id,
        description: `Retenciones de la venta ${sale.sale_number || sale.id}`,
        lines,
        createdBy: userId,
      }, t);

      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `retenciones de venta ${sale.id}`, options);
}

/**
 * Genera el asiento en borrador al REASIGNAR saldo de un anticipo a otro
 * cliente (`source_type: 'customer_advance_reassignment'`, source = anticipo
 * nuevo del cliente destino). No toca caja: solo cambia el tercero del
 * pasivo 280505.
 *
 * @param {object} newAdvance - anticipo creado para el cliente destino
 * @param {object} original - anticipo de origen (customer_id del tercero que sale)
 */
async function generateAdvanceReassignmentEntry(newAdvance, original, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const amount = Number(newAdvance.amount || 0);
      if (amount <= 0) return null;

      const liabilityAccount = await getMappedAccountId(tenantId, 'customer_advance_liability', t);
      const lines = [
        {
          account_id: liabilityAccount, debit: amount, credit: 0,
          description: `Reasignación de anticipo ${original.advance_number} — sale del cliente`,
          third_party_id: original.customer_id || null,
        },
        {
          account_id: liabilityAccount, debit: 0, credit: amount,
          description: `Reasignación de anticipo — entra como ${newAdvance.advance_number}`,
          third_party_id: newAdvance.customer_id || null,
        },
      ];

      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: newAdvance.branch_id,
          entryDate: new Date(),
          sourceType: 'customer_advance_reassignment',
          sourceId: newAdvance.id,
          description: `Reasignación de anticipo ${original.advance_number} → ${newAdvance.advance_number}`,
          lines,
          createdBy: userId,
        },
        t
      );

      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `reasignación de anticipo ${original.id} → ${newAdvance.id}`, options);
}

/**
 * Última fecha calendario de un período 'YYYY-MM' (fecha del asiento de
 * depreciación -- se contabiliza al cierre del mes, no al día 1). Cálculo
 * duplicado a propósito frente a periodEndDate en fixedAssetDepreciation.service.js
 * para no crear un require circular entre ambos servicios (ese servicio ya
 * requiere generateDepreciationEntry desde acá).
 */
function lastDayOfPeriod(period) {
  const [year, month] = period.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
}

/**
 * Genera el asiento en borrador de la depreciación mensual de UN activo fijo
 * en UN período (`source_type: 'fixed_asset_depreciation'`). Ver
 * Contabilidad-Plan-Ejecucion-Fases-1-4.md — Fase 1.
 *
 * Débito: gasto de depreciación, mapeado por categoría del activo (evento
 * `fixed_asset_depreciation_expense:<category>`) -- una camioneta y un
 * computador no deberían caer en la misma cuenta de gasto, mismo criterio
 * que ya usa `expense_category:*` para gastos operativos.
 *
 * Crédito: depreciación acumulada -- NO se resuelve vía AccountMapping
 * porque cada activo ya trae su propia cuenta
 * (`accumulated_depreciation_account_id`, elegida al darlo de alta; ver
 * FixedAsset.js), necesaria para poder tener más de una subcuenta 1592 por
 * categoría/activo si el plan de cuentas del tenant así lo requiere.
 *
 * @param {object} asset - instancia de FixedAsset (status 'activo')
 * @param {string} period - 'YYYY-MM'
 * @param {number} amount - monto a depreciar en este período
 */
async function generateDepreciationEntry(asset, period, amount, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    if (!(amount > 0)) return null;

    const t = await sequelize.transaction();
    try {
      const expenseAccount = await getMappedAccountId(tenantId, `fixed_asset_depreciation_expense:${asset.category}`, t);

      const lines = [
        { account_id: expenseAccount, debit: amount, credit: 0, description: `Depreciación ${period} — ${asset.name}` },
        { account_id: asset.accumulated_depreciation_account_id, debit: 0, credit: amount, description: `Depreciación acumulada — ${asset.name}` },
      ];

      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: asset.branch_id,
          entryDate: lastDayOfPeriod(period),
          sourceType: 'fixed_asset_depreciation',
          sourceId: asset.id,
          projectId: asset.project_id || null,
          description: `Depreciación ${period} — ${asset.name}`,
          lines,
          createdBy: userId,
        },
        t
      );

      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `depreciación ${asset.id} (${period})`, options);
}

/**
 * Asiento de baja de un activo fijo (`source_type: 'fixed_asset_disposal'`),
 * por retiro o por venta:
 *   Débito  depreciación acumulada (lo depreciado hasta la baja)
 *   Débito  cuenta de la venta (caja, bancos o cuenta por cobrar), si se vendió
 *   Crédito cuenta del activo (costo de compra)
 *   Diferencia → utilidad (crédito) o pérdida (débito) en venta y retiro de
 *   propiedades, planta y equipo (mapeos fixed_asset_disposal_gain/_loss).
 * El IVA de la venta, si aplica, va en la factura de venta, no aquí.
 */
async function generateFixedAssetDisposalEntry(asset, { date, accumulated, impaired = 0, saleAmount = 0, saleAccountId = null }, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const r2 = (n) => Math.round(Number(n) * 100) / 100;
      const cost = r2(asset.acquisition_cost);
      const acc = r2(accumulated);
      const sale = r2(saleAmount);
      const imp = r2(impaired);
      const result = r2(sale + acc + imp - cost); // > 0 utilidad, < 0 pérdida
      const kind = sale > 0 ? 'Venta' : 'Retiro';
      const lines = [];
      if (acc > 0) lines.push({ account_id: asset.accumulated_depreciation_account_id, debit: acc, credit: 0, description: `Depreciación acumulada — ${asset.name}` });
      if (imp > 0) {
        const impAccount = await getMappedAccountId(tenantId, 'fixed_asset_impairment_accumulated', t);
        lines.push({ account_id: impAccount, debit: imp, credit: 0, description: `Deterioro acumulado — ${asset.name}` });
      }
      if (sale > 0) lines.push({ account_id: saleAccountId, debit: sale, credit: 0, description: `${kind} de ${asset.name}` });
      if (result < 0) {
        const lossAccount = await getMappedAccountId(tenantId, 'fixed_asset_disposal_loss', t);
        lines.push({ account_id: lossAccount, debit: -result, credit: 0, description: `Pérdida en ${kind.toLowerCase()} — ${asset.name}` });
      }
      lines.push({ account_id: asset.asset_account_id, debit: 0, credit: cost, description: `${kind} — ${asset.name}` });
      if (result > 0) {
        const gainAccount = await getMappedAccountId(tenantId, 'fixed_asset_disposal_gain', t);
        lines.push({ account_id: gainAccount, debit: 0, credit: result, description: `Utilidad en venta — ${asset.name}` });
      }

      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: asset.branch_id,
          entryDate: date,
          sourceType: 'fixed_asset_disposal',
          sourceId: asset.id,
          description: `${kind} del activo fijo — ${asset.name}`,
          lines,
          createdBy: userId,
        },
        t
      );
      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `baja de activo ${asset.id}`, options);
}

/**
 * Asiento de deterioro de un activo fijo (`source_type: 'fixed_asset_impairment'`):
 * gasto por deterioro contra deterioro acumulado (mapeos
 * fixed_asset_impairment_expense / fixed_asset_impairment_accumulated).
 */
async function generateImpairmentEntry(asset, { date, amount, reason }, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const expense = await getMappedAccountId(tenantId, 'fixed_asset_impairment_expense', t);
      const accumulatedImp = await getMappedAccountId(tenantId, 'fixed_asset_impairment_accumulated', t);
      const desc = `Deterioro — ${asset.name}${reason ? ` (${reason})` : ''}`;
      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: asset.branch_id,
          entryDate: date,
          sourceType: 'fixed_asset_impairment',
          sourceId: asset.id,
          description: desc,
          projectId: asset.project_id || null,
          lines: [
            { account_id: expense, debit: amount, credit: 0, description: desc },
            { account_id: accumulatedImp, debit: 0, credit: amount, description: `Deterioro acumulado — ${asset.name}` },
          ],
          createdBy: userId,
        },
        t
      );
      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `deterioro de activo ${asset.id}`, options);
}

/**
 * Asiento de reversión de deterioro (`source_type: 'fixed_asset_impairment'`):
 * deterioro acumulado contra ingreso por recuperación (mapeo
 * fixed_asset_impairment_recovery).
 */
async function generateImpairmentReversalEntry(asset, { date, amount, reason }, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const accumulatedImp = await getMappedAccountId(tenantId, 'fixed_asset_impairment_accumulated', t);
      const recovery = await getMappedAccountId(tenantId, 'fixed_asset_impairment_recovery', t);
      const desc = `Reversión de deterioro — ${asset.name}${reason ? ` (${reason})` : ''}`;
      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: asset.branch_id,
          entryDate: date,
          sourceType: 'fixed_asset_impairment',
          sourceId: asset.id,
          description: desc,
          projectId: asset.project_id || null,
          lines: [
            { account_id: accumulatedImp, debit: amount, credit: 0, description: `Deterioro acumulado — ${asset.name}` },
            { account_id: recovery, debit: 0, credit: amount, description: desc },
          ],
          createdBy: userId,
        },
        t
      );
      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `reversión de deterioro ${asset.id}`, options);
}

/**
 * Genera el asiento en borrador del pago de UNA cuota de un crédito
 * (`source_type: 'loan_payment'`). Ver
 * Contabilidad-Plan-Ejecucion-Fases-1-4.md — Fase 2.
 *
 * Débito: pasivo financiero (por `principal_amount`) + gasto financiero
 * (por `interest_amount`, si aplica) -- ambas cuentas propias del crédito
 * (`liability_account_id`/`interest_expense_account_id`, elegidas al darlo
 * de alta; ver Loan.js), NO vía AccountMapping.
 *
 * Crédito: caja/bancos -- reutiliza `expense_cash_account`/
 * `expense_bank_account` (las mismas cuentas que ya usan los pagos de
 * gastos): pagar una cuota de crédito es una salida de caja/banco como
 * cualquier otra, no hace falta un mapeo nuevo por esto.
 *
 * @param {object} installment - instancia de LoanInstallment
 * @param {object} loan - instancia de Loan (dueña de la cuota)
 * @param {string} paymentMethod - texto libre, ej. 'Efectivo'/'Transferencia' (mismo criterio que Expense.payment_method)
 */
async function generateLoanPaymentEntry(installment, loan, paymentMethod, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const principal = Number(installment.principal_amount);
      const interest = Number(installment.interest_amount);

      const pm = (paymentMethod || '').toLowerCase();
      const isCash = pm.includes('efectivo') || pm.includes('cash');
      const creditAccount = await getMappedAccountId(tenantId, isCash ? 'expense_cash_account' : 'expense_bank_account', t);

      // Cuota de gracia total (interés capitalizado): principal negativo y
      // total 0 -- el interés va al gasto contra el pasivo, sin salida de caja.
      const lines = [];
      if (principal > 0) {
        lines.push({ account_id: loan.liability_account_id, debit: principal, credit: 0, description: `Abono a capital cuota ${installment.installment_number} — ${loan.lender_name}` });
      } else if (principal < 0) {
        lines.push({ account_id: loan.liability_account_id, debit: 0, credit: -principal, description: `Intereses capitalizados cuota ${installment.installment_number} — ${loan.lender_name}` });
      }
      if (interest > 0) {
        lines.push({ account_id: loan.interest_expense_account_id, debit: interest, credit: 0, description: `Intereses cuota ${installment.installment_number} — ${loan.lender_name}` });
      }
      const cash = Math.round((principal + interest) * 100) / 100;
      if (cash > 0) {
        lines.push({ account_id: creditAccount, debit: 0, credit: cash, description: `Pago cuota ${installment.installment_number} — ${loan.lender_name}` });
      }
      if (!lines.length) { await t.rollback(); return null; }

      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: loan.branch_id,
          entryDate: installment.paid_date || new Date(),
          sourceType: 'loan_payment',
          sourceId: installment.id,
          description: `${principal < 0 ? 'Intereses capitalizados' : 'Pago'} cuota ${installment.installment_number}/${Math.round(loan.term_months / (loan.payment_frequency_months || 1))} — ${loan.lender_name}`,
          lines,
          createdBy: userId,
        },
        t
      );

      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `pago cuota ${installment.id}`, options);
}

/**
 * Genera el asiento en borrador de un ajuste de inventario CONFIRMADO
 * (entrada o salida manual, incluida la toma física — ver physicalCounts.controller.js,
 * que crea sus ajustes de entrada/salida vía createAdjustmentCore/confirmAdjustmentCore).
 * Antes, confirmAdjustmentCore movía stock y average_cost vía createMovement
 * pero nunca tocaba el libro diario -- una merma o un sobrante de conteo
 * cambiaba el valor del inventario sin que ese cambio llegara jamás a
 * resultados (ni gasto por faltante, ni ingreso por sobrante).
 *
 * MVP: se usan las cuentas genéricas de "diferencia no explicada" que ya
 * existen para el cierre de caja (Ingresos/Gastos Diversos) -- mismo criterio
 * que cash_session_surplus/shortage. Si se necesita separar mermas de
 * sobrantes por motivo (robo, vencimiento, daño) en cuentas distintas, es un
 * ajuste puntual a futuro sobre este mismo servicio.
 *
 * @param {object} adjustment - InventoryAdjustment (adjustment_type, adjustment_date, adjustment_number)
 * @param {Array} items - InventoryAdjustmentItem[] (quantity, unit_cost)
 */
async function generateAdjustmentEntry(adjustment, items, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const totalValue = (items || []).reduce((s, i) => s + Number(i.quantity || 0) * Number(i.unit_cost || 0), 0);
      if (totalValue <= 0) return null; // ajuste sin costo (ej. producto con average_cost=0) -- nada que contabilizar

      const inventoryAccount = await getMappedAccountId(tenantId, 'purchase_inventory', t);
      const lines = adjustment.adjustment_type === 'entrada'
        ? [
            { account_id: inventoryAccount, debit: totalValue, credit: 0, description: 'Sobrante de inventario' },
            { account_id: await getMappedAccountId(tenantId, 'inventory_adjustment_surplus', t), debit: 0, credit: totalValue, description: 'Sobrante de inventario' },
          ]
        : [
            { account_id: await getMappedAccountId(tenantId, 'inventory_adjustment_shortage', t), debit: totalValue, credit: 0, description: 'Faltante/merma de inventario' },
            { account_id: inventoryAccount, debit: 0, credit: totalValue, description: 'Faltante/merma de inventario' },
          ];

      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: adjustment.branch_id,
          entryDate: adjustment.adjustment_date || adjustment.createdAt || new Date(),
          sourceType: 'inventory_adjustment',
          sourceId: adjustment.id,
          description: `Ajuste de inventario ${adjustment.adjustment_number || adjustment.id} (${adjustment.reason || adjustment.adjustment_type})`,
          lines,
          createdBy: userId,
        },
        t
      );

      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `ajuste de inventario ${adjustment.id}`, options);
}

/**
 * Asiento de la corrección de costo hecha desde un ajuste de precio (AJP-con
 * "Corregir también el costo", priceAdjustment.service.js). Por cada producto
 * con existencias, el inventario sube o baja en existencias × (costo nuevo −
 * costo anterior): la subida va contra el sobrante de inventario y la bajada
 * contra el faltante (mismos mapeos que los ajustes de inventario). Corre en
 * la transacción del ajuste: si no se puede contabilizar (período cerrado,
 * mapeo faltante), no cambia ni el costo ni el kárdex.
 *
 * @param {Array<{ sku, cost_correction_value }>} rows - valor firmado por producto
 */
async function generateCostCorrectionEntry(adjustment, rows, tenantId, userId, transaction) {
  const up = rows.filter((r) => r.cost_correction_value > 0);
  const down = rows.filter((r) => r.cost_correction_value < 0);
  const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
  const sumUp = r2(up.reduce((s, r) => s + r.cost_correction_value, 0));
  const sumDown = r2(down.reduce((s, r) => s - r.cost_correction_value, 0));
  if (sumUp <= 0 && sumDown <= 0) return null;

  const inventoryAccount = await getMappedAccountId(tenantId, 'purchase_inventory', transaction);
  const skus = (list) => list.map((r) => r.sku).filter(Boolean).slice(0, 8).join(', ') + (list.length > 8 ? '…' : '');
  const lines = [];
  if (sumUp > 0) {
    const desc = `Mayor costo de inventario (${skus(up)})`;
    lines.push({ account_id: inventoryAccount, debit: sumUp, credit: 0, description: desc });
    lines.push({ account_id: await getMappedAccountId(tenantId, 'inventory_adjustment_surplus', transaction), debit: 0, credit: sumUp, description: desc });
  }
  if (sumDown > 0) {
    const desc = `Menor costo de inventario (${skus(down)})`;
    lines.push({ account_id: await getMappedAccountId(tenantId, 'inventory_adjustment_shortage', transaction), debit: sumDown, credit: 0, description: desc });
    lines.push({ account_id: inventoryAccount, debit: 0, credit: sumDown, description: desc });
  }
  return createDraftEntry(tenantId, {
    branchId: null,
    entryDate: new Date(),
    sourceType: 'product_cost_correction',
    sourceId: adjustment.id,
    description: `Corrección de costo ${adjustment.adjustment_number} (${adjustment.reason})`.slice(0, 500),
    lines,
    createdBy: userId,
  }, transaction);
}

/**
 * Genera el asiento en borrador de un consumo interno APROBADO (repuestos o
 * insumos que la propia empresa consume, no un cliente -- ej. aceite para el
 * vehículo de la empresa). Antes, approveInternalConsumption sacaba stock vía
 * createMovement pero el gasto correspondiente nunca se reconocía: el
 * inventario bajaba de valor sin ningún gasto que lo explique en el Estado de
 * Resultados.
 *
 * @param {object} consumption - InternalConsumption (total_cost, consumption_date, consumption_number)
 */
async function generateInternalConsumptionEntry(consumption, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const totalCost = Number(consumption.total_cost || 0);
      if (totalCost <= 0) { await t.rollback(); return null; }
      // Material de la bodega de una obra: ya se llevó a costo de obra cuando
      // entró a esa bodega (asiento de consumo, projectAccounting.service.js).
      // Registrarlo como instalado/consumido solo mueve el kárdex.
      if (await isProjectWarehouse(tenantId, consumption.warehouse_id, t)) { await t.rollback(); return null; }

      const inventoryAccount = await getMappedAccountId(tenantId, 'purchase_inventory', t);
      const expenseAccount = await getMappedAccountId(tenantId, 'internal_consumption_expense', t);

      const lines = [
        { account_id: expenseAccount, debit: totalCost, credit: 0, description: `Consumo interno — ${consumption.department || 'sin depto.'}` },
        { account_id: inventoryAccount, debit: 0, credit: totalCost, description: 'Salida de inventario por consumo interno' },
      ];

      const entry = await createDraftEntry(
        tenantId,
        {
          branchId: consumption.branch_id,
          entryDate: consumption.consumption_date || consumption.createdAt || new Date(),
          sourceType: 'internal_consumption',
          sourceId: consumption.id,
          description: `Consumo interno ${consumption.consumption_number || consumption.id}`,
          lines,
          createdBy: userId,
        },
        t
      );

      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `consumo interno ${consumption.id}`, options);
}

/**
 * Genera los comprobantes contables en borrador de un periodo de nómina ya
 * emitido (todos los Documentos Soporte de Pago de Nómina Electrónica
 * aceptados por la DIAN -- ver submitPayrollPeriod en
 * payrollPeriodEmissionService.js y la liquidación definitiva en
 * payrollTerminationService.js).
 *
 * La lógica vive en services/payroll/payrollAccountingService.js:
 * comprobante de nómina por empleado y concepto (cédula como tercero),
 * aportes del empleador y provisiones por fondo de destino, en el mismo
 * asiento o en uno aparte según la configuración de nómina del tenant.
 *
 * Mantiene el contrato anterior (devuelve un asiento o null, nunca lanza
 * salvo `options.rethrow`) para los dos llamadores existentes.
 *
 * @param {object} period - PayrollPeriod
 * @param {Array} liquidations - [{ employee, liquidation }] (ver payrollService.js#liquidarEmpleado)
 */
async function generatePayrollEntry(period, liquidations, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const { generarComprobantesNomina } = require('../payroll/payrollAccountingService');
    const { entries } = await generarComprobantesNomina(period, liquidations, tenantId, userId);
    return entries[0] || null;
  }, `nómina periodo ${period.id}`, options);
}

/**
 * Genera el asiento en borrador del stock inicial de un producto NUEVO (ver
 * createProduct en products.controller.js). Antes, un producto creado con
 * current_stock/average_cost > 0 escribía esos valores directo en la fila,
 * sin ningún movimiento ni asiento -- al venderlo, se acreditaba 143501 por
 * algo que nunca se había debitado, y el saldo terminaba negativo.
 *
 * Mismo criterio contable que createInventoryOpeningBalance (saldo inicial
 * de un tenant que migra a Pitbox): débito a inventario, crédito a la cuenta
 * puente de saldos iniciales -- un producto nuevo con stock de arranque es,
 * en el fondo, el mismo caso (inventario que entra sin una compra real
 * registrada en el sistema). A diferencia de esa función (que postea de una
 * vez, en un flujo explícito de apertura contable), este queda en borrador y
 * no bloquea la creación del producto si el mapeo no está configurado.
 */
async function generateInitialStockEntry(product, quantity, unitCost, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      const totalValue = Number(quantity || 0) * Number(unitCost || 0);
      if (totalValue <= 0) return null;

      const inventoryAccount = await getMappedAccountId(tenantId, 'purchase_inventory', t);
      const suspenseAccount = await getMappedAccountId(tenantId, 'opening_balance_suspense', t);

      const lines = [
        { account_id: inventoryAccount, debit: totalValue, credit: 0, description: 'Stock inicial al crear el producto' },
        { account_id: suspenseAccount, debit: 0, credit: totalValue, description: 'Contrapartida stock inicial' },
      ];

      const entry = await createDraftEntry(
        tenantId,
        {
          entryDate: new Date(),
          sourceType: 'product_initial_stock',
          sourceId: product.id,
          description: `Stock inicial — ${product.name} (${product.sku})`,
          lines,
          createdBy: userId,
        },
        t
      );

      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `stock inicial producto ${product.id}`, options);
}

/**
 * Igual que generateInitialStockEntry pero consolidado en UN asiento para
 * toda una importación masiva de productos (ver productsBulkImport.controller.js)
 * -- llamar al generador por producto ahí adentro (miles de filas) abriría
 * miles de transacciones/asientos, lo mismo que bulkCreate evita para la
 * escritura de los productos.
 *
 * @param {object} params - { description, totalValue }
 */
async function generateBulkInventoryEntry({ description, totalValue }, tenantId, userId, options = {}) {
  return safeAutoGenerate(async () => {
    const t = await sequelize.transaction();
    try {
      if (!(Number(totalValue) > 0)) return null;

      const inventoryAccount = await getMappedAccountId(tenantId, 'purchase_inventory', t);
      const suspenseAccount = await getMappedAccountId(tenantId, 'opening_balance_suspense', t);

      const lines = [
        { account_id: inventoryAccount, debit: totalValue, credit: 0, description },
        { account_id: suspenseAccount, debit: 0, credit: totalValue, description: 'Contrapartida stock inicial' },
      ];

      const entry = await createDraftEntry(
        tenantId,
        {
          entryDate: new Date(),
          sourceType: 'product_bulk_import',
          description,
          lines,
          createdBy: userId,
        },
        t
      );

      await t.commit();
      return entry;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }, `importación masiva de inventario (tenant ${tenantId})`, options);
}

module.exports = {
  isIvaDeductible,
  purchaseIvaToCost,
  generateSaleEntry,
  salePaymentsForEntry,
  generatePaymentEntry,
  generateWorkOrderPaymentEntry,
  generateWorkOrderPaymentReopenEntry,
  generatePurchaseEntry,
  generatePurchasePaymentEntry,
  generateExpenseEntry,
  generateExpensePaymentEntry,
  purchaseExcludedIvaShare,
  generateCashSessionEntry,
  generateCashShortageAdjustmentEntry,
  generateCustomerReturnEntry,
  generateCreditNoteEntry,
  generateDebitNoteEntry,
  generateSupplierReturnEntry,
  generateAdvanceEntry,
  generateAdvanceApplicationEntry,
  generateAdvanceRefundEntry,
  generateAdvanceReassignmentEntry,
  generateSaleRetentionEntry,
  generateDepreciationEntry,
  generateFixedAssetDisposalEntry,
  generateImpairmentEntry,
  generateImpairmentReversalEntry,
  generateLoanPaymentEntry,
  generateAdjustmentEntry,
  generateCostCorrectionEntry,
  generateInternalConsumptionEntry,
  generateInitialStockEntry,
  generateBulkInventoryEntry,
  generatePayrollEntry,
  reverseSourceEntries,
};
