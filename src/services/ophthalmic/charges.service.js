// backend/src/services/ophthalmic/charges.service.js
// Consultorio oftálmico, Fase 3: cobro de la consulta.
//
// Tarifas: cada tipo de cita factura un producto de servicio con IVA EXCLUIDO
// (la consulta de optometría u oftalmología es servicio de salud excluido de
// IVA). El producto trae el precio y la cuenta de ingreso.
//
// Cobro de una cita (en sala o atendida), una sola vez:
//   - Particular: factura al paciente (su cliente de Ventas) por la tarifa y
//     se paga en el momento (contado; caja de la sede).
//   - Con pagador (EPS, plan, póliza): factura al pagador por la tarifa, a
//     crédito (entra a cartera). El copago o la cuota moderadora que paga el
//     paciente se registra como pago de esa factura: reduce lo que se le
//     cobra al pagador. En la factura en salud (Fase 6) ese valor va en el
//     objeto de pagos prepagados y en el RIPS (conceptoRecaudo).
// La venta se crea y se confirma con los MISMOS controladores de Ventas
// (impuestos, numeración DIAN, asiento, caja, cartera, correo): aquí no se
// duplica nada. Si la confirmación falla (cliente sin datos DIAN, caja
// cerrada…), el cobro queda 'fallido' con el motivo y se reintenta sobre la
// misma venta en borrador.
const { Op } = require('sequelize');
const logger = require('../../config/logger');
const { OcTariff, OcCharge, OcAppointment, OcPatient, OcEncounter, OcSettings, APPOINTMENT_TYPES, COPAY_CONCEPTS } = require('../../models/ophthalmic/OphthalmicModels');
const hb = require('../../data/ophthalmic/healthBilling');
const { localDayRange } = require('../../utils/tenantTime');
const { invoke } = require('./invokeController');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const TYPE_LABELS = {
  consulta_optometria: 'Consulta de optometría',
  consulta_oftalmologia: 'Consulta de oftalmología',
  control: 'Consulta de control',
  ayuda_diagnostica: 'Ayuda diagnóstica',
  adaptacion_lentes_contacto: 'Adaptación de lentes de contacto',
};
const COPAY_LABELS = { '01': 'Copago', '02': 'Cuota moderadora', '03': 'Pago compartido (plan voluntario)', '05': 'No aplica' };

const priceOf = (p) => Number(p?.sale_price || p?.base_price || 0);
const ivaStatusOf = (p) => (p?.has_tax === false || p?.tax_config?.iva_status === 'excluido' ? 'excluido' : p?.tax_config?.iva_status || 'gravado');
const productDto = (p) => (p ? { id: p.id, name: p.name, sku: p.sku, price: priceOf(p), iva_status: ivaStatusOf(p), is_active: p.is_active } : null);

// ── Tarifas ──────────────────────────────────────────────────────────────────

async function listTariffs(tenantId) {
  const { Product } = require('../../models');
  const rows = await OcTariff.findAll({ where: { tenant_id: tenantId } });
  const ids = rows.map((r) => r.product_id);
  const products = ids.length ? await Product.findAll({ where: { id: ids, tenant_id: tenantId } }) : [];
  const byId = new Map(products.map((p) => [p.id, p]));
  const byType = new Map(rows.map((r) => [r.appointment_type, byId.get(r.product_id) || null]));
  return APPOINTMENT_TYPES.map((t) => ({ appointment_type: t, label: TYPE_LABELS[t], product: productDto(byType.get(t)) }));
}

async function assertServiceProduct(tenantId, productId) {
  const { Product } = require('../../models');
  const p = productId && await Product.findOne({ where: { id: productId, tenant_id: tenantId } });
  if (!p) throw httpError(400, 'Producto no encontrado');
  if (p.product_type !== 'service') throw httpError(400, 'La tarifa debe ser un producto de tipo servicio');
  if (!p.is_active) throw httpError(400, 'El producto está inactivo');
  return p;
}

async function setTariff(tenantId, appointmentType, productId) {
  if (!APPOINTMENT_TYPES.includes(appointmentType)) throw httpError(400, 'Tipo de cita inválido');
  if (!productId) {
    await OcTariff.destroy({ where: { tenant_id: tenantId, appointment_type: appointmentType } });
    return null;
  }
  const p = await assertServiceProduct(tenantId, productId);
  const existing = await OcTariff.findOne({ where: { tenant_id: tenantId, appointment_type: appointmentType } });
  if (existing) await existing.update({ product_id: p.id });
  else await OcTariff.create({ tenant_id: tenantId, appointment_type: appointmentType, product_id: p.id });
  return {
    product: productDto(p),
    warning: ivaStatusOf(p) !== 'excluido' ? 'Ese producto no está marcado como excluido de IVA: la consulta de salud es excluida. Revísalo en Inventario.' : null,
  };
}

/**
 * Crea los productos de consulta que falten (servicio, IVA excluido) y los
 * asigna como tarifa. prices: { [appointment_type]: precio }.
 */
async function createDefaultTariffs(tenantId, prices = {}) {
  const { Product } = require('../../models');
  const { sequelize } = require('../../config/database');
  const current = await OcTariff.findAll({ where: { tenant_id: tenantId } });
  const have = new Set(current.map((t) => t.appointment_type));
  const created = [];
  const revenueAccount = await healthRevenueAccount(tenantId);
  await sequelize.transaction(async (transaction) => {
    for (const type of APPOINTMENT_TYPES) {
      if (have.has(type)) continue;
      const price = round2(prices[type] || 0);
      if (!(price > 0)) continue; // sin precio no se crea
      let sku = `CONS-${type.toUpperCase().replace(/_/g, '-')}`.slice(0, 46);
      for (let i = 2; await Product.findOne({ where: { sku }, attributes: ['id'], transaction }); i++) sku = `${sku.slice(0, 44)}-${i}`;
      const p = await Product.create({
        tenant_id: tenantId,
        sku,
        name: TYPE_LABELS[type],
        description: 'Servicio de salud visual (excluido de IVA). Creado desde Consultorio → Configuración.',
        product_type: 'service',
        unit_of_measure: 'unit',
        track_inventory: false,
        allow_negative_stock: false,
        current_stock: 0,
        reserved_stock: 0,
        available_stock: 0,
        average_cost: 0,
        min_stock: 0,
        is_active: true,
        price_includes_tax: false,
        has_tax: false,
        tax_percentage: 0,
        tax_config: { iva_status: 'excluido', iva: { enabled: false, rate: 0 }, inc: { enabled: false, rate: 0 }, ica: { enabled: false, rate: 0 } },
        base_price: price,
        sale_price: price,
        revenue_account_id: revenueAccount?.id || null,
      }, { transaction });
      await OcTariff.create({ tenant_id: tenantId, appointment_type: type, product_id: p.id }, { transaction });
      created.push({ appointment_type: type, product: productDto(p) });
    }
  });
  return { created, revenue_account: revenueAccount ? { code: revenueAccount.code, name: revenueAccount.name } : null };
}

// ── Pago moderador (Res. 948 de 2026, DT2 §9) ───────────────────────────────
// El copago, la cuota moderadora o el pago compartido se facturan aparte al
// paciente con tipo de operación SS-Recaudo: es un recurso recibido a favor de
// la EPS (281505), no un ingreso del consultorio. Un producto por concepto,
// con el nombre que exige el DT2 como descripción del ítem.
const COPAY_PRODUCTS = {
  '01': { sku: 'RECAUDO-COPAGO', name: 'Copago' },
  '02': { sku: 'RECAUDO-CUOTA-MODERADORA', name: 'Cuota moderadora' },
  '03': { sku: 'RECAUDO-PAGOS-COMPARTIDOS', name: 'Pagos compartidos en planes voluntarios de salud' },
};

/** Producto del recaudo del concepto (lo crea si falta), con cuenta 281505. */
async function copayProduct(tenantId, concept) {
  const { Product } = require('../../models');
  const def = COPAY_PRODUCTS[concept];
  if (!def) throw httpError(400, 'Concepto de pago moderador inválido');
  const found = await Product.findOne({ where: { tenant_id: tenantId, sku: def.sku } });
  if (found) return found;
  let accountId;
  try {
    accountId = await require('../accounting/journalEntry.service').getMappedAccountId(tenantId, 'health_copay_third_party');
  } catch {
    throw httpError(409, 'Falta la cuenta de valores recibidos para terceros (281505) en Contabilidad → Mapeos contables («Copagos y cuotas moderadoras recaudados para la EPS»).');
  }
  return Product.create({
    tenant_id: tenantId,
    sku: def.sku,
    name: def.name,
    description: 'Pago moderador recaudado a favor de la EPS (recurso de terceros, Res. 948 de 2026). Creado por el Consultorio; no es ingreso.',
    product_type: 'service',
    unit_of_measure: 'unit',
    track_inventory: false,
    allow_negative_stock: false,
    current_stock: 0,
    reserved_stock: 0,
    available_stock: 0,
    average_cost: 0,
    min_stock: 0,
    is_active: true,
    price_includes_tax: false,
    has_tax: false,
    tax_percentage: 0,
    tax_config: { iva_status: 'excluido', iva: { enabled: false, rate: 0 }, inc: { enabled: false, rate: 0 }, ica: { enabled: false, rate: 0 } },
    base_price: 0,
    sale_price: 0,
    revenue_account_id: accountId,
  });
}

/**
 * Acredita el pago moderador a la factura de la EPS: baja su cartera (el
 * paciente ya lo pagó con la factura SS-Recaudo) y el asiento cruza 281505
 * contra la cuenta por cobrar de la EPS. Idempotente.
 */
async function applyCopayToPayerSale(tenantId, payerSaleId, copaySale, amount, userId) {
  const { Sale } = require('../../models');
  const { sequelize } = require('../../config/database');
  const { salePaymentStatus } = require('../../utils/saleAmounts');
  let applied = null;
  await sequelize.transaction(async (transaction) => {
    const sale = await Sale.findOne({ where: { id: payerSaleId, tenant_id: tenantId }, lock: transaction.LOCK.UPDATE, transaction });
    if (!sale) throw httpError(404, 'Factura de la EPS no encontrada');
    const history = [...(sale.payment_history || [])];
    if (history.some((h) => h.source === 'oc_copay' && h.copay_sale_id === copaySale.id)) return;
    const entry = {
      payment_id: `oc-copay-${copaySale.id}`,
      date: new Date(),
      amount: round2(amount),
      method: 'Pago moderador recaudado',
      source: 'oc_copay',
      copay_sale_id: copaySale.id,
      copay_sale_number: copaySale.sale_number || null,
      user_id: userId || null,
      branch_id: sale.branch_id,
    };
    history.push(entry);
    const paid = round2(Number(sale.paid_amount || 0) + amount);
    await sale.update({ paid_amount: paid, payment_status: salePaymentStatus(sale, paid), payment_history: history }, { transaction });
    applied = { sale, entry };
  });
  if (applied) {
    setImmediate(() => generateCopayCrossEntry(tenantId, applied.sale, applied.entry, userId).catch((e) => logger.warn(`[oc-charges] asiento del pago moderador (venta ${payerSaleId}): ${e.message}`)));
  }
  return applied;
}

/** Asiento en borrador: Db 281505 (EPS) / Cr cartera de la EPS. */
async function generateCopayCrossEntry(tenantId, sale, entry, userId) {
  const { sequelize } = require('../../config/database');
  const { createDraftEntry, getMappedAccountId } = require('../accounting/journalEntry.service');
  const t = await sequelize.transaction();
  try {
    const third = await getMappedAccountId(tenantId, 'health_copay_third_party', t);
    const receivable = await getMappedAccountId(tenantId, 'sale_receivable', t);
    const result = await createDraftEntry(tenantId, {
      branchId: sale.branch_id,
      entryDate: entry.date,
      sourceType: 'oc_copay_application',
      sourceId: entry.copay_sale_id,
      description: `Pago moderador acreditado a la factura ${sale.sale_number || sale.id} de la EPS`,
      lines: [
        { account_id: third, debit: entry.amount, credit: 0, description: 'Pago moderador recaudado para la EPS', third_party_id: sale.customer_id || null },
        { account_id: receivable, debit: 0, credit: entry.amount, description: 'Pago moderador acreditado a la factura en salud', third_party_id: sale.customer_id || null },
      ],
      createdBy: userId || null,
    }, t);
    await t.commit();
    return result;
  } catch (e) {
    await t.rollback();
    throw e;
  }
}

/**
 * Cuenta de ingreso para la consulta: la primera subcuenta 4165 (servicios de
 * salud, PUC) que acepte movimientos. Si el plan no la tiene, null: el
 * producto usa la cuenta de servicios por defecto y el contador la ajusta.
 */
async function healthRevenueAccount(tenantId) {
  const { ChartOfAccount } = require('../../models');
  if (!ChartOfAccount) return null;
  return ChartOfAccount.findOne({
    where: { tenant_id: tenantId, code: { [Op.like]: '4165%' }, accepts_entries: true, is_active: true },
    order: [['code', 'ASC']],
    attributes: ['id', 'code', 'name'],
  });
}

// ── Cobro ────────────────────────────────────────────────────────────────────

async function loadAppointment(tenantId, id, branchId) {
  const a = await OcAppointment.findOne({ where: { id, tenant_id: tenantId } });
  if (!a || (branchId && a.branch_id !== branchId)) throw httpError(404, 'Cita no encontrada');
  return a;
}

const activeCharge = (tenantId, appointmentId) => OcCharge.findOne({ where: { tenant_id: tenantId, appointment_id: appointmentId, status: { [Op.ne]: 'anulado' } } });

/** Lo que la pantalla de cobro necesita: tarifa sugerida, a quién facturar y si ya se cobró. */
async function preview(tenantId, appointmentId, branchId) {
  const { Product, Customer } = require('../../models');
  const a = await loadAppointment(tenantId, appointmentId, branchId);
  const [patient, tariff, charge] = await Promise.all([
    OcPatient.findOne({ where: { id: a.patient_id, tenant_id: tenantId } }),
    OcTariff.findOne({ where: { tenant_id: tenantId, appointment_type: a.appointment_type } }),
    activeCharge(tenantId, a.id),
  ]);
  const [product, patientCustomer] = await Promise.all([
    tariff ? Product.findOne({ where: { id: tariff.product_id, tenant_id: tenantId } }) : null,
    patient?.customer_id ? Customer.findOne({ where: { id: patient.customer_id, tenant_id: tenantId }, attributes: ['id', 'first_name', 'last_name', 'tax_id', 'city_code'] }) : null,
  ]);
  return {
    appointment: { id: a.id, status: a.status, appointment_type: a.appointment_type, type_label: TYPE_LABELS[a.appointment_type], payer_type: a.payer_type, payer_name: a.payer_name, user_type: a.user_type },
    billed_to: a.payer_type === 'particular' ? 'patient' : 'payer',
    product: productDto(product),
    patient_customer: patientCustomer ? { id: patientCustomer.id, name: [patientCustomer.first_name, patientCustomer.last_name].filter(Boolean).join(' '), tax_id: patientCustomer.tax_id } : null,
    charge: charge ? charge.get({ plain: true }) : null,
    copay_concepts: COPAY_CONCEPTS.map((c) => ({ code: c, label: COPAY_LABELS[c] })),
    // Fase 6: factura en salud (contrato o motivo sin contrato, modalidad, cobertura).
    health_billing: Boolean((await OcSettings.findOne({ where: { tenant_id: tenantId, branch_id: a.branch_id }, attributes: ['health_billing_enabled'] }))?.health_billing_enabled ?? true),
    health_catalogs: {
      no_contract_reasons: hb.NO_CONTRACT_REASONS.filter((r) => r.code !== '07'),
      payment_modalities: hb.PAYMENT_MODALITIES,
      coverages: hb.COVERAGES.filter((c) => c.code !== '15').map(({ code, label }) => ({ code, label })),
    },
  };
}

/**
 * Cobra la cita. body: {
 *   product_id?, amount?,                          tarifa (por defecto la del tipo de cita)
 *   customer_id?,                                  particular: cliente a facturar (por defecto el del paciente)
 *   payer_customer_id,                             con pagador: cliente del pagador (EPS…)
 *   copay_concept ('01'|'02'|'03'|'05'), copay_amount,
 *   payment_method, bank_account_id?, payment_splits?, credit_days?
 * }
 */
async function charge(tenantId, appointmentId, branchId, body, user) {
  const { Customer } = require('../../models');
  const a = await loadAppointment(tenantId, appointmentId, branchId);
  if (!['en_sala', 'atendida'].includes(a.status)) throw httpError(409, 'Solo se cobra una cita admitida (en sala) o atendida');

  let row = await activeCharge(tenantId, a.id);
  if (row && row.status === 'facturado') throw httpError(409, 'Esta cita ya se cobró');

  const product = await assertServiceProduct(tenantId, body.product_id || (await OcTariff.findOne({ where: { tenant_id: tenantId, appointment_type: a.appointment_type } }))?.product_id);
  const amount = round2(body.amount !== undefined && body.amount !== '' ? body.amount : priceOf(product));
  if (!(amount > 0)) throw httpError(400, 'La tarifa debe ser mayor a cero');

  const billedTo = a.payer_type === 'particular' ? 'patient' : 'payer';
  const patient = await OcPatient.findOne({ where: { id: a.patient_id, tenant_id: tenantId } });
  const customerId = billedTo === 'patient' ? (body.customer_id || patient.customer_id) : body.payer_customer_id;
  if (!customerId) {
    throw httpError(400, billedTo === 'patient'
      ? 'El paciente no tiene cliente para facturar: elige el cliente (por ejemplo, el acudiente)'
      : 'Elige el cliente del pagador (EPS, plan o aseguradora) en Ventas → Clientes');
  }
  const customer = await Customer.findOne({ where: { id: customerId, tenant_id: tenantId }, attributes: ['id'] });
  if (!customer) throw httpError(400, 'Cliente no encontrado');

  let copayConcept = '05';
  let copayAmount = 0;
  if (billedTo === 'payer') {
    copayConcept = COPAY_CONCEPTS.includes(body.copay_concept) ? body.copay_concept : '05';
    copayAmount = copayConcept === '05' ? 0 : round2(body.copay_amount || 0);
    if (copayAmount < 0 || copayAmount > amount) throw httpError(400, 'El pago moderador no puede superar la tarifa');
    if (copayConcept !== '05' && !(copayAmount > 0)) throw httpError(400, 'Escribe el valor del copago o la cuota moderadora');
  }
  // Particular: paga todo ahora. Pagador: el paciente paga el moderador con
  // su propia factura (SS-Recaudo) y la de la EPS queda a crédito por la tarifa.
  const paidAmount = billedTo === 'patient' ? amount : copayAmount;
  const separateCopay = billedTo === 'payer' && copayAmount > 0;
  if (separateCopay && !patient.customer_id) {
    throw httpError(400, 'El paciente no tiene cliente para facturarle el pago moderador: complétalo en su ficha');
  }
  const paymentMethod = paidAmount > 0 ? (body.payment_method || 'Efectivo') : 'Transferencia';
  const encounter = await OcEncounter.findOne({ where: { tenant_id: tenantId, appointment_id: a.id, status: { [Op.ne]: 'anulada' } }, attributes: ['id', 'started_at'] });

  // Fase 6: factura electrónica en salud (Res. 948 de 2026). Contrato con el
  // pagador (CUCON, modalidad, cobertura) o motivo de la factura sin contrato;
  // los datos quedan congelados en el cobro y dianService los pone en el XML.
  const settings = await OcSettings.findOne({ where: { tenant_id: tenantId, branch_id: a.branch_id } });
  const contract = billedTo === 'payer' && body.contract_id
    ? await require('./payerContracts.service').resolveForCharge(tenantId, customerId, body.contract_id)
    : null;
  const { tenantTimeZone, localDateStr } = require('../../utils/tenantTime');
  const { Tenant } = require('../../models');
  const tz = tenantTimeZone(await Tenant.findByPk(tenantId, { attributes: ['id', 'business_config'] }));
  const healthSnapshot = require('./healthInvoice.service').snapshotFor({
    // Sin fila de configuración la sede usa los valores por defecto (salud encendida).
    settings: settings || { health_billing_enabled: true, reps_code: null },
    billedTo,
    contract,
    body,
    userType: a.user_type,
    concept: copayConcept,
    copayAmount,
    serviceDate: localDateStr(encounter?.started_at || a.scheduled_at || new Date(), tz),
  });
  const creditDays = billedTo === 'payer'
    ? Math.min(Math.max(parseInt(body.credit_days, 10) || contract?.credit_days || 30, 0), 365)
    : 0;

  const values = {
    branch_id: a.branch_id,
    encounter_id: encounter?.id || null,
    patient_id: a.patient_id,
    billed_to: billedTo,
    payer_type: a.payer_type,
    customer_id: customerId,
    product_id: product.id,
    tariff_amount: amount,
    copay_concept: copayConcept,
    copay_amount: copayAmount,
    paid_amount: paidAmount,
    payment_method: paidAmount > 0 ? paymentMethod : null,
    status: 'pendiente',
    message: null,
    contract_id: contract?.id || null,
    authorization_number: healthSnapshot?.authorization_number || null,
    health_snapshot: healthSnapshot,
  };
  // Reintento de un cobro fallido: misma fila (y, si existe, la misma venta en borrador).
  if (row) {
    if (row.sale_id && row.customer_id !== customerId) {
      throw httpError(409, 'El intento anterior ya creó una venta en borrador para otro cliente: anúlala en Ventas y vuelve a cobrar');
    }
    await row.update(values);
  } else {
    row = await OcCharge.create({ tenant_id: tenantId, appointment_id: a.id, created_by: user.id, ...values });
  }

  const salesController = require('../../controllers/sales/sales.controller');
  const baseReq = {
    tenant_id: tenantId, user: { id: user.id, role: user.role, tenant_id: tenantId }, user_id: user.id,
    branch_id: a.branch_id, params: {}, query: {}, headers: {}, ip: user.ip || null,
  };
  const fail = async (message) => {
    await row.update({ status: 'fallido', message: String(message).slice(0, 500) });
    throw httpError(422, message);
  };

  try {
    // 1) Pago moderador: factura SS-Recaudo al paciente, pagada ya.
    let copaySale = null;
    if (separateCopay) {
      if (!row.copay_sale_id) {
        const product = await copayProduct(tenantId, copayConcept);
        const payerCustomer = await Customer.findOne({ where: { id: customerId }, attributes: ['business_name', 'first_name', 'last_name', 'tax_id'] });
        const payerName = payerCustomer ? (payerCustomer.business_name || [payerCustomer.first_name, payerCustomer.last_name].filter(Boolean).join(' ')) : '';
        const created = await invoke(salesController.create, {
          ...baseReq,
          body: {
            customer_id: patient.customer_id,
            items: [{ product_id: product.id, item_type: 'service', quantity: 1, unit_price: copayAmount, discount_percentage: 0 }],
            notes: `${COPAY_LABELS[copayConcept]} recaudado a favor de ${payerName}${payerCustomer?.tax_id ? ` (NIT ${payerCustomer.tax_id})` : ''} — ${TYPE_LABELS[a.appointment_type]}. Recurso de terceros (Res. 948 de 2026, SS-Recaudo).`,
            document_type: 'factura',
            payment_terms: 0,
          },
        });
        if (!created.body?.success) return fail(created.body?.message || `No se pudo crear la factura del pago moderador (${created.statusCode})`);
        await row.update({ copay_sale_id: created.body.data.id });
      }
      const { Sale } = require('../../models');
      copaySale = await Sale.findOne({ where: { id: row.copay_sale_id, tenant_id: tenantId } });
      if (copaySale.status === 'draft') {
        const confirmedCopay = await invoke(salesController.confirm, {
          ...baseReq,
          params: { id: copaySale.id },
          body: {
            payment_method: paymentMethod,
            paid_amount: copayAmount,
            document_type: 'factura',
            credit_days: 0,
            bank_account_id: body.bank_account_id || undefined,
            payment_splits: paymentMethod === 'mixed' ? body.payment_splits : undefined,
          },
        });
        if (!confirmedCopay.body?.success) return fail(confirmedCopay.body?.message || `No se pudo confirmar la factura del pago moderador (${confirmedCopay.statusCode})`);
        await copaySale.reload();
      }
    }

    // 2) Factura de la consulta (al paciente particular o a la EPS).
    if (!row.sale_id) {
      const pname = [patient.first_name, patient.second_name, patient.first_last_name, patient.second_last_name].filter(Boolean).join(' ');
      const notes = [
        `${TYPE_LABELS[a.appointment_type]} — paciente ${pname} (${patient.document_type} ${patient.document_number})`,
        separateCopay ? `${COPAY_LABELS[copayConcept]} recaudado con la factura ${copaySale?.sale_number || ''} del paciente: ${copayAmount}` : null,
      ].filter(Boolean).join('\n');
      const created = await invoke(salesController.create, {
        ...baseReq,
        body: {
          customer_id: customerId,
          items: [{ product_id: product.id, item_type: 'service', quantity: 1, unit_price: amount, discount_percentage: 0 }],
          notes,
          document_type: 'factura',
          payment_terms: creditDays,
        },
      });
      if (!created.body?.success) return fail(created.body?.message || `No se pudo crear la factura (${created.statusCode})`);
      await row.update({ sale_id: created.body.data.id });
    }
    const { Sale: SaleModel } = require('../../models');
    const mainSale = await SaleModel.findOne({ where: { id: row.sale_id, tenant_id: tenantId }, attributes: ['id', 'status'] });
    const confirmed = mainSale && mainSale.status !== 'draft' ? { body: { success: true, data: mainSale } } : await invoke(salesController.confirm, {
      ...baseReq,
      params: { id: row.sale_id },
      body: {
        // Con pago moderador aparte, la factura de la EPS queda toda a crédito.
        payment_method: separateCopay ? 'Transferencia' : paymentMethod,
        paid_amount: separateCopay ? 0 : paidAmount,
        document_type: 'factura',
        credit_days: creditDays,
        bank_account_id: body.bank_account_id || undefined,
        payment_splits: !separateCopay && paymentMethod === 'mixed' ? body.payment_splits : undefined,
      },
    });
    if (!confirmed.body?.success) return fail(confirmed.body?.message || `No se pudo confirmar la factura (${confirmed.statusCode})`);
    // 3) Se acredita el pago moderador a la factura de la EPS (cruce con 281505).
    if (separateCopay && copaySale) await applyCopayToPayerSale(tenantId, row.sale_id, copaySale, copayAmount, user.id);
    await row.update({ status: 'facturado', message: null });
    // Fase 6: el RIPS se genera cuando la DIAN acepta la factura (dianService,
    // asíncrono); lo pendiente queda en la bandeja RIPS.
    return { charge: row, sale: confirmed.body.data };
  } catch (error) {
    if (error.status === 422) throw error;
    logger.error(`[oc-charges] cita ${a.id}: ${error.message}`);
    return fail(error.message);
  }
}

/** Cobros de un período con totales para el cierre del consultorio. */
async function list(tenantId, { branchId = null, from, to, timeZone }) {
  const { Sale, Customer } = require('../../models');
  const where = { tenant_id: tenantId, status: { [Op.ne]: 'anulado' } };
  if (branchId) where.branch_id = branchId;
  if (from && to) where.created_at = { [Op.between]: [localDayRange(from, timeZone)[0], localDayRange(to, timeZone)[1]] };
  const rows = await OcCharge.findAll({
    where,
    include: [
      { model: OcPatient, as: 'patient', attributes: ['first_name', 'second_name', 'first_last_name', 'second_last_name', 'document_type', 'document_number'] },
      { model: Sale, as: 'sale', attributes: ['id', 'sale_number', 'status', 'total_amount', 'paid_amount', 'dian_status'], required: false },
      { model: Customer, as: 'customer', attributes: ['id', 'first_name', 'last_name', 'business_name', 'tax_id'], required: false },
    ],
    order: [['created_at', 'DESC']],
    limit: 1000,
  });
  const copayIds = rows.map((r) => r.copay_sale_id).filter(Boolean);
  const copaySales = copayIds.length ? await Sale.findAll({ where: { id: copayIds, tenant_id: tenantId }, attributes: ['id', 'sale_number', 'dian_invoice_number', 'status'] }) : [];
  const copayById = new Map(copaySales.map((s) => [s.id, s.get({ plain: true })]));
  const totals = { tariffs: 0, particular: 0, copays: 0, payer_receivable: 0, failed: 0 };
  const data = rows.map((r) => {
    const x = r.get({ plain: true });
    if (x.status === 'facturado') {
      totals.tariffs += Number(x.tariff_amount);
      if (x.billed_to === 'patient') totals.particular += Number(x.paid_amount);
      else {
        totals.copays += Number(x.copay_amount);
        totals.payer_receivable += Number(x.tariff_amount) - Number(x.copay_amount);
      }
    } else if (x.status === 'fallido') totals.failed += 1;
    const c = x.customer;
    return {
      ...x,
      patient_name: x.patient ? [x.patient.first_name, x.patient.second_name, x.patient.first_last_name, x.patient.second_last_name].filter(Boolean).join(' ') : null,
      customer_name: c ? (c.business_name || [c.first_name, c.last_name].filter(Boolean).join(' ')) : null,
      copay_label: COPAY_LABELS[x.copay_concept],
      copay_sale: x.copay_sale_id ? copayById.get(x.copay_sale_id) || null : null,
    };
  });
  for (const k of ['tariffs', 'particular', 'copays', 'payer_receivable']) totals[k] = round2(totals[k]);
  return { data, totals };
}

module.exports = { listTariffs, setTariff, createDefaultTariffs, preview, charge, list, applyCopayToPayerSale, copayProduct, TYPE_LABELS, COPAY_LABELS, COPAY_PRODUCTS };
