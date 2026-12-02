// backend/src/services/ophthalmic/opticalOrders.service.js
// Óptica, Fase 4: pedido de gafas (OO-000001) desde la fórmula.
//
//   cotizado    montura (del stock o del paciente), especificación de los
//               lentes, laboratorio, costo y precio, adicionales. Editable.
//   aprobado    el cliente aprueba; el abono queda como ANTICIPO del cliente
//               ligado al pedido (cuenta 2805, controlador de anticipos de
//               siempre). Si el pedido se cancela, el dinero sigue siendo
//               anticipo del cliente (como los abonos de una OT cancelada).
//   pedido_lab  orden de compra al laboratorio (Compras, purchase_kind
//               'order', en borrador) con el producto "lentes formulados", el
//               costo y la especificación + fórmula en las notas. Solo a un
//               laboratorio con certificado vigente. La recepción y la factura
//               del laboratorio se hacen en Compras, como cualquier compra.
//   recibido    llegaron los lentes (documento del laboratorio).
//   calidad_ok  control de calidad en lensómetro dentro de tolerancias. Un
//               rechazo devuelve el pedido a pedido_lab (reproceso).
//   entregado   acta de entrega (profesional que supervisa, instrucciones,
//               confrontación fórmula vs dispensado) + factura de venta con
//               IVA por línea (montura gravada, lentes excluidos) emitida por
//               los controladores de Ventas, con los anticipos aplicados.
//   cancelado   con motivo, antes de entregar.
const { Op } = require('sequelize');
const { sequelize } = require('../../config/database');
const { OoOrder, OoQcInspection, OoDelivery, OoProductProfile, ORDER_KINDS } = require('../../models/ophthalmic/OpticalModels');
const { OcPrescription, OcPatient, OcDocumentAnnulment } = require('../../models/ophthalmic/OphthalmicModels');
const tolerances = require('../../data/ophthalmic/opticalTolerances');
const catalog = require('./opticalCatalog.service');
const { invoke, baseRequest } = require('./invokeController');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const text = (v, max) => { const s = String(v ?? '').trim(); return s ? s.slice(0, max) : null; };
const todayStr = () => new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
const num = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : Number(String(v).replace(',', '.')));

const STATUS_LABELS = {
  cotizado: 'Cotizado', aprobado: 'Aprobado', pedido_lab: 'Pedido al laboratorio', recibido: 'Recibido',
  calidad_ok: 'Listo para entregar', entregado: 'Entregado', cancelado: 'Cancelado',
};
const needsLenses = (kind) => kind !== 'solo_montura';
const needsFrameLine = (o) => o.kind !== 'solo_lentes' && o.frame_source === 'stock';

// ── Control de calidad (puro, se prueba sin base de datos) ───────────────────

const axisDiff = (a, b) => { const d = Math.abs(a - b) % 180; return Math.min(d, 180 - d); };

/**
 * Compara lo medido en el lensómetro con lo prescrito. rx: { od, oi, dp } de
 * la fórmula; measured: { od: { esfera, cilindro, eje, adicion, prisma }, oi, dp }.
 * Los cilindros se comparan en la misma forma (negativa o positiva) que la fórmula.
 */
function evaluateQc(rx, measured) {
  const deviations = [];
  const add = (eye, param, prescribed, got, tol, diff) => {
    deviations.push({ eye, param, prescribed, measured: got, tolerance: round2(tol), deviation: round2(diff), ok: diff <= tol + 1e-9 });
  };
  for (const eye of ['od', 'oi']) {
    const p = rx?.[eye] || {};
    const m = measured?.[eye] || {};
    const sph = num(m.esfera);
    if (sph === null) throw httpError(400, `Falta la esfera medida en ${eye.toUpperCase()}`);
    add(eye, 'esfera', p.esfera ?? 0, sph, tolerances.sphere(p.esfera ?? 0), Math.abs(sph - (p.esfera ?? 0)));
    const pc = p.cilindro ?? 0;
    const mc = num(m.cilindro) ?? 0;
    add(eye, 'cilindro', pc, mc, tolerances.cylinder(pc), Math.abs(mc - pc));
    const axTol = tolerances.axis(pc);
    if (axTol !== null) {
      const me = num(m.eje);
      if (me === null) throw httpError(400, `Falta el eje medido en ${eye.toUpperCase()}`);
      add(eye, 'eje', p.eje, me, axTol, axisDiff(me, p.eje ?? 0));
    }
    if (p.adicion) {
      const ma = num(m.adicion);
      if (ma === null) throw httpError(400, `Falta la adición medida en ${eye.toUpperCase()}`);
      add(eye, 'adicion', p.adicion, ma, tolerances.ADDITION, Math.abs(ma - p.adicion));
    }
    if (p.prisma) {
      const mp = num(m.prisma) ?? 0;
      add(eye, 'prisma', p.prisma, mp, tolerances.PRISM, Math.abs(mp - p.prisma));
    }
  }
  const rxDp = rx?.dp ?? (rx?.od?.dnp && rx?.oi?.dnp ? rx.od.dnp + rx.oi.dnp : null);
  const mdp = num(measured?.dp);
  if (rxDp && mdp !== null) add('ao', 'dp', rxDp, mdp, tolerances.PUPILLARY_DISTANCE, Math.abs(mdp - rxDp));
  return { deviations, result: deviations.every((d) => d.ok) ? 'aprobado' : 'rechazado' };
}

// ── Carga y numeración ───────────────────────────────────────────────────────

async function load(tenantId, id, branchId = null, transaction = null) {
  const o = await OoOrder.findOne({ where: { id, tenant_id: tenantId }, ...(transaction ? { transaction, lock: transaction.LOCK.UPDATE } : {}) });
  if (!o || (branchId && o.branch_id !== branchId)) throw httpError(404, 'Pedido no encontrado');
  return o;
}

async function nextNumber(tenantId, transaction) {
  await sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:k))', { replacements: { k: `oo_order:${tenantId}` }, transaction });
  const last = await OoOrder.findOne({ where: { tenant_id: tenantId }, order: [['created_at', 'DESC']], attributes: ['number'], transaction });
  const n = last ? parseInt(String(last.number).replace(/\D/g, ''), 10) || 0 : 0;
  return `OO-${String(n + 1).padStart(6, '0')}`;
}

async function prescriptionOf(tenantId, id) {
  const rx = await OcPrescription.findOne({ where: { id, tenant_id: tenantId } });
  if (!rx) throw httpError(404, 'Fórmula no encontrada');
  const annulled = await OcDocumentAnnulment.findOne({ where: { tenant_id: tenantId, entity_type: 'oc_prescription', entity_id: id } });
  return { rx, annulled: Boolean(annulled), expired: rx.valid_until < todayStr() };
}

// ── Crear y cotizar ──────────────────────────────────────────────────────────

/** body: { prescription_id } (con lentes) o { patient_id, kind: 'solo_montura' }; allow_expired. */
async function create(tenantId, branchId, body, userId) {
  const kind = ORDER_KINDS.includes(body.kind) ? body.kind : 'gafa_completa';
  let patientId = body.patient_id;
  let rx = null;
  const notes = [];
  if (needsLenses(kind) || body.prescription_id) {
    if (!body.prescription_id) throw httpError(400, 'Elige la fórmula: el pedido de lentes nace de una fórmula');
    const r = await prescriptionOf(tenantId, body.prescription_id);
    if (r.annulled) throw httpError(409, 'La fórmula está anulada');
    if (r.rx.kind !== 'gafas') throw httpError(400, 'Es una fórmula de lentes de contacto: véndelos desde el catálogo (no se piden al laboratorio)');
    if (r.expired && body.allow_expired !== true) throw httpError(409, `La fórmula ${r.rx.number} venció el ${r.rx.valid_until}. Confirma para pedir con fórmula vencida.`);
    if (r.expired) notes.push(`Pedido con fórmula vencida (${r.rx.valid_until}), confirmado por el usuario.`);
    rx = r.rx;
    patientId = rx.patient_id;
  }
  const patient = await OcPatient.findOne({ where: { id: patientId, tenant_id: tenantId } });
  if (!patient) throw httpError(400, 'Paciente no encontrado');

  const d = rx?.data || {};
  const measurements = rx ? {
    dp: d.dp ?? null,
    dnp_od: d.od?.dnp ?? null, dnp_oi: d.oi?.dnp ?? null,
    altura_od: d.od?.altura ?? null, altura_oi: d.oi?.altura ?? null,
  } : {};
  return sequelize.transaction(async (transaction) => OoOrder.create({
    tenant_id: tenantId,
    branch_id: branchId,
    number: await nextNumber(tenantId, transaction),
    patient_id: patient.id,
    customer_id: patient.customer_id || null,
    prescription_id: rx?.id || null,
    kind,
    frame_source: kind === 'solo_lentes' ? 'paciente' : 'stock',
    lens_spec: rx ? { tipo_lente: d.tipo_lente || 'Monofocal', tratamientos: d.filtro ? [d.filtro] : [] } : {},
    measurements,
    notes: notes.join('\n') || null,
    created_by: userId,
  }, { transaction }));
}

/** Calcula el total y valida las líneas. Devuelve los valores a guardar. */
async function parseQuote(tenantId, o, body) {
  const { Product } = require('../../models');
  const v = {};
  if (body.customer_id !== undefined) v.customer_id = body.customer_id || null;
  if (body.frame_source !== undefined) v.frame_source = ['stock', 'paciente'].includes(body.frame_source) ? body.frame_source : null;
  const kind = o.kind;
  const frameSource = v.frame_source !== undefined ? v.frame_source : o.frame_source;

  if (body.frame_product_id !== undefined) v.frame_product_id = body.frame_product_id || null;
  const frameId = v.frame_product_id !== undefined ? v.frame_product_id : o.frame_product_id;
  if (kind !== 'solo_lentes' && frameSource === 'stock' && frameId) {
    const [p, prof] = await Promise.all([
      Product.findOne({ where: { id: frameId, tenant_id: tenantId } }),
      OoProductProfile.findOne({ where: { tenant_id: tenantId, product_id: frameId } }),
    ]);
    if (!p || prof?.kind !== 'montura') throw httpError(400, 'La montura debe ser un producto del catálogo óptico de tipo montura');
    if (body.frame_price === undefined && !Number(o.frame_price)) v.frame_price = Number(p.sale_price || p.base_price || 0);
  }
  if (frameSource !== 'stock') v.frame_product_id = null;
  if (body.frame_description !== undefined) v.frame_description = text(body.frame_description, 200);
  if (body.frame_price !== undefined) v.frame_price = round2(num(body.frame_price) || 0);
  if (frameSource !== 'stock') v.frame_price = 0;

  if (body.lens_spec !== undefined) {
    const s = body.lens_spec || {};
    v.lens_spec = {
      tipo_lente: text(s.tipo_lente, 40),
      material: text(s.material, 60),
      indice: text(s.indice, 10),
      diseno: text(s.diseno, 100),
      tratamientos: Array.isArray(s.tratamientos) ? s.tratamientos.map((t) => text(t, 60)).filter(Boolean).slice(0, 10) : [],
      color: text(s.color, 60),
      notas: text(s.notas, 1000),
    };
  }
  if (body.measurements !== undefined) {
    const m = body.measurements || {};
    const mm = (val, label, min, max) => {
      const n = num(val);
      if (n === null) return null;
      if (!Number.isFinite(n) || n < min || n > max) throw httpError(400, `${label}: entre ${min} y ${max} mm`);
      return n;
    };
    v.measurements = {
      dp: mm(m.dp, 'Distancia pupilar', 40, 85),
      dnp_od: mm(m.dnp_od, 'DNP OD', 20, 45), dnp_oi: mm(m.dnp_oi, 'DNP OI', 20, 45),
      altura_od: mm(m.altura_od, 'Altura OD', 8, 40), altura_oi: mm(m.altura_oi, 'Altura OI', 8, 40),
    };
  }
  if (body.lab_supplier_id !== undefined) v.lab_supplier_id = body.lab_supplier_id || null;
  if (body.lens_cost !== undefined) v.lens_cost = round2(num(body.lens_cost) || 0);
  if (body.lens_price !== undefined) v.lens_price = round2(num(body.lens_price) || 0);
  if (!needsLenses(kind)) { v.lens_cost = 0; v.lens_price = 0; v.lab_supplier_id = null; }

  if (body.extra_items !== undefined) {
    const items = Array.isArray(body.extra_items) ? body.extra_items.slice(0, 20) : [];
    const ids = items.map((i) => i.product_id).filter(Boolean);
    const products = ids.length ? await Product.findAll({ where: { id: ids, tenant_id: tenantId }, attributes: ['id', 'name', 'sale_price', 'base_price'] }) : [];
    const byId = new Map(products.map((p) => [p.id, p]));
    // La consulta se factura aparte (factura en salud con RIPS): sus productos
    // de tarifa no pueden entrar a la factura de la óptica.
    const { OcTariff } = require('../../models/ophthalmic/OphthalmicModels');
    const tariffIds = ids.length ? new Set((await OcTariff.findAll({ where: { tenant_id: tenantId, product_id: ids }, attributes: ['product_id'] })).map((t) => t.product_id)) : new Set();
    v.extra_items = items.map((i) => {
      if (tariffIds.has(i.product_id)) throw httpError(400, 'La consulta no va en el pedido de gafas: se cobra desde la agenda (factura en salud con RIPS)');
      const p = byId.get(i.product_id);
      if (!p) throw httpError(400, 'Producto adicional no encontrado');
      const qty = Number(i.quantity || 1);
      if (!Number.isInteger(qty) || qty < 1 || qty > 100) throw httpError(400, 'Cantidad inválida en un adicional');
      return { product_id: p.id, name: p.name, quantity: qty, unit_price: round2(num(i.unit_price) ?? Number(p.sale_price || p.base_price || 0)) };
    });
  }
  if (body.promised_date !== undefined) {
    const d = text(body.promised_date, 10);
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw httpError(400, 'Fecha prometida inválida');
    v.promised_date = d;
  }
  if (body.notes !== undefined) v.notes = text(body.notes, 2000);

  const merged = { ...o.get({ plain: true }), ...v };
  Object.assign(v, await totalsFor(tenantId, merged));
  return v;
}

/**
 * Subtotal, impuestos y total del pedido con las MISMAS reglas que la factura
 * (taxService.calculateItemTaxes sobre cada producto): montura gravada,
 * lentes formulados excluidos, adicionales según su producto.
 */
async function totalsFor(tenantId, o) {
  const { Product, Tenant } = require('../../models');
  const taxService = require('../taxService');
  const settings = await catalog.getSettings(tenantId);
  const lines = [];
  if (needsFrameLine(o) && o.frame_product_id) lines.push({ product_id: o.frame_product_id, quantity: 1, unit_price: Number(o.frame_price || 0) });
  if (needsLenses(o.kind)) lines.push({ product_id: settings.lens_product_id, quantity: 1, unit_price: Number(o.lens_price || 0) });
  for (const i of o.extra_items || []) lines.push({ product_id: i.product_id, quantity: i.quantity, unit_price: i.unit_price });
  const ids = [...new Set(lines.map((l) => l.product_id))];
  const [products, tenant] = await Promise.all([
    ids.length ? Product.findAll({ where: { id: ids, tenant_id: tenantId }, attributes: ['id', 'has_tax', 'tax_percentage', 'price_includes_tax', 'tax_config'] }) : [],
    Tenant.findByPk(tenantId, { attributes: ['id', 'tax_config'] }),
  ]);
  const byId = new Map(products.map((p) => [p.id, p]));
  let subtotal = 0;
  let taxes = 0;
  for (const l of lines) {
    const t = taxService.calculateItemTaxes(l, byId.get(l.product_id), 'sale', tenant?.tax_config || {});
    subtotal += t.base;
    taxes += t.total_taxes;
  }
  return { subtotal: round2(subtotal), tax_amount: round2(taxes), total: round2(subtotal + taxes) };
}

async function update(tenantId, id, branchId, body) {
  const o = await load(tenantId, id, branchId);
  if (o.status !== 'cotizado') throw httpError(409, 'Solo se edita un pedido cotizado');
  await o.update(await parseQuote(tenantId, o, body || {}));
  return o;
}

function assertComplete(o) {
  const missing = [];
  if (!o.customer_id) missing.push('cliente a facturar');
  if (needsLenses(o.kind)) {
    if (!o.prescription_id) missing.push('fórmula');
    if (!o.lab_supplier_id) missing.push('laboratorio');
    if (!(Number(o.lens_price) > 0)) missing.push('precio de los lentes');
    if (!o.lens_spec?.material) missing.push('material de los lentes');
  }
  if (o.kind !== 'solo_lentes' && o.frame_source === 'stock' && !o.frame_product_id) missing.push('montura del catálogo');
  if (o.frame_source === 'paciente' && !o.frame_description) missing.push('descripción de la montura del paciente');
  if (!(Number(o.total) > 0)) missing.push('valor del pedido');
  if (missing.length) throw httpError(400, `Para aprobar falta: ${missing.join(', ')}`);
}

// ── Abonos (anticipos del cliente ligados al pedido) ─────────────────────────

async function registerDeposit(tenantId, o, deposit, user) {
  const amount = round2(num(deposit?.amount) || 0);
  if (!(amount > 0)) return null;
  if (round2(Number(o.deposit_total) + amount) > Number(o.total) + 0.009) throw httpError(400, 'Los abonos no pueden superar el valor del pedido');
  const ctrl = require('../../controllers/finance/customerAdvances.controller');
  const r = await invoke(ctrl.createAdvance, {
    ...baseRequest({ tenantId, user, branchId: o.branch_id }),
    body: {
      customer_id: o.customer_id,
      amount,
      method: deposit.method || 'Efectivo',
      bank_account_id: deposit.bank_account_id || undefined,
      reference_note: `Abono pedido de gafas ${o.number}`,
    },
  });
  if (!r.body?.success) throw httpError(r.statusCode >= 500 ? 500 : 422, r.body?.message || 'No se pudo registrar el abono');
  const adv = r.body.data;
  await o.update({ advance_ids: [...(o.advance_ids || []), adv.id], deposit_total: round2(Number(o.deposit_total) + amount) });
  return adv;
}

async function approve(tenantId, id, branchId, body, user) {
  const o = await load(tenantId, id, branchId);
  if (o.status !== 'cotizado') throw httpError(409, 'El pedido ya fue aprobado o está cancelado');
  assertComplete(o);
  const settings = await catalog.getSettings(tenantId);
  const amount = round2(num(body?.deposit?.amount) || 0);
  const min = round2(Number(o.total) * settings.min_deposit_percent / 100);
  if (amount + 0.009 < min) throw httpError(400, `El abono mínimo es el ${settings.min_deposit_percent} % del pedido (${min})`);
  const adv = await registerDeposit(tenantId, o, body?.deposit, user);
  await o.update({ status: 'aprobado', approved_at: new Date(), approved_by: user.id });
  return { order: o, advance: adv };
}

async function addDeposit(tenantId, id, branchId, deposit, user) {
  const o = await load(tenantId, id, branchId);
  if (['cotizado', 'entregado', 'cancelado'].includes(o.status)) throw httpError(409, 'Solo se abona a un pedido aprobado y sin entregar');
  const adv = await registerDeposit(tenantId, o, deposit, user);
  if (!adv) throw httpError(400, 'Escribe el valor del abono');
  return { order: o, advance: adv };
}

// ── Laboratorio ──────────────────────────────────────────────────────────────

const fmtD = (n) => (n === null || n === undefined ? '' : `${n > 0 ? '+' : ''}${Number(n).toFixed(2)}`);
function labNotes(o, rx, patient) {
  const d = rx?.data || {};
  const eye = (k) => {
    const e = d[k] || {};
    return `${k.toUpperCase()}: esf ${fmtD(e.esfera)} cil ${fmtD(e.cilindro)}${e.eje != null ? ` x ${e.eje}°` : ''}${e.adicion ? ` add ${fmtD(e.adicion)}` : ''}${e.prisma ? ` prisma ${e.prisma}Δ ${e.base_prisma}` : ''}`;
  };
  const s = o.lens_spec || {};
  const m = o.measurements || {};
  return [
    `Pedido ${o.number} — paciente ${[patient.first_name, patient.first_last_name].join(' ')} (${patient.document_type} ${patient.document_number}) — fórmula ${rx?.number || ''}`,
    eye('od'), eye('oi'),
    `DP ${m.dp ?? '—'} mm${m.dnp_od ? ` · DNP OD ${m.dnp_od} / OI ${m.dnp_oi}` : ''}${m.altura_od ? ` · altura OD ${m.altura_od} / OI ${m.altura_oi}` : ''}`,
    `Lente: ${[s.tipo_lente, s.material, s.indice && `índice ${s.indice}`, s.diseno, s.color].filter(Boolean).join(' · ')}`,
    s.tratamientos?.length ? `Tratamientos: ${s.tratamientos.join(', ')}` : null,
    o.frame_source === 'paciente' ? `Montura del paciente: ${o.frame_description}` : null,
    s.notas ? `Notas: ${s.notas}` : null,
  ].filter(Boolean).join('\n');
}

async function orderToLab(tenantId, id, branchId, body, user) {
  const o = await load(tenantId, id, branchId);
  if (!needsLenses(o.kind)) throw httpError(409, 'Un pedido de solo montura no va al laboratorio');
  if (!['aprobado', 'pedido_lab'].includes(o.status) || (o.status === 'pedido_lab' && o.purchase_id && !body?.reprocess)) {
    throw httpError(409, o.status === 'pedido_lab' ? 'El pedido ya se envió al laboratorio' : 'Primero aprueba el pedido');
  }
  const lab = await catalog.assertLabCanReceive(tenantId, o.lab_supplier_id);
  const settings = await catalog.getSettings(tenantId);
  const { rx } = await prescriptionOf(tenantId, o.prescription_id);
  const patient = await OcPatient.findOne({ where: { id: o.patient_id, tenant_id: tenantId } });
  const expected = o.promised_date || (lab.typical_days != null
    ? new Date(Date.now() + lab.typical_days * 86400000).toISOString().slice(0, 10) : null);

  const ctrl = require('../../controllers/inventory/purchases.controller');
  const r = await invoke(ctrl.createPurchase, {
    ...baseRequest({ tenantId, user, branchId: o.branch_id }),
    body: {
      supplier_id: o.lab_supplier_id,
      purchase_kind: 'order',
      expected_delivery_date: expected || undefined,
      reference: o.number,
      notes: labNotes(o, rx, patient),
      items: [{ product_id: settings.lens_product_id, quantity: 1, unit_cost: Number(o.lens_cost || 0), tax_rate: 0, notes: `Lentes del pedido ${o.number}` }],
    },
  });
  if (!r.body?.success) throw httpError(r.statusCode >= 500 ? 500 : 422, r.body?.message || 'No se pudo crear la orden de compra');
  await o.update({ status: 'pedido_lab', purchase_id: r.body.data.id, lab_ordered_at: new Date(), promised_date: o.promised_date || expected || null });
  return { order: o, purchase: { id: r.body.data.id, number: r.body.data.purchase_number || r.body.data.number || null } };
}

async function markReceived(tenantId, id, branchId, body) {
  const o = await load(tenantId, id, branchId);
  if (o.status !== 'pedido_lab') throw httpError(409, 'El pedido no está en el laboratorio');
  await o.update({ status: 'recibido', received_at: new Date(), lab_reference: text(body?.lab_reference, 60) || o.lab_reference });
  return o;
}

// ── Control de calidad ───────────────────────────────────────────────────────

async function inspect(tenantId, id, branchId, body, userId) {
  const o = await load(tenantId, id, branchId);
  if (o.status !== 'recibido') throw httpError(409, 'Solo se inspecciona un pedido recibido del laboratorio');
  const { rx } = await prescriptionOf(tenantId, o.prescription_id);
  const rxData = { ...rx.data, dp: o.measurements?.dp ?? rx.data?.dp ?? null };
  const { deviations, result } = evaluateQc(rxData, body?.measured || {});
  // El inspector puede rechazar por otras causas (rayas, centrado, montaje):
  // ese rechazo manual exige el motivo. El automático ya lo explican las desviaciones.
  const forced = body?.result === 'rechazado' ? 'rechazado' : result;
  const notes = text(body?.notes, 2000);
  if (forced === 'rechazado' && result === 'aprobado' && !notes) throw httpError(400, 'Escribe el motivo del rechazo (se envía al laboratorio)');
  const qc = await OoQcInspection.create({
    tenant_id: tenantId, order_id: o.id, measured: body.measured, deviations, tolerances_version: tolerances.VERSION,
    result: forced, notes, inspected_by: userId,
  });
  if (forced === 'aprobado') {
    await o.update({ status: 'calidad_ok', qc_passed_at: new Date() });
    // Fase 5: aviso automático "tus gafas están listas" (si la óptica lo activa).
    await require('./opticalAftersales.service').notifyReadyAuto(tenantId, o);
  }
  // Reproceso: vuelve al laboratorio; la orden de compra original sigue siendo la del pedido.
  else await o.update({ status: 'pedido_lab', reprocess_count: o.reprocess_count + 1, received_at: null });
  return { order: o, inspection: qc };
}

// ── Entrega y factura ────────────────────────────────────────────────────────

function confrontation(rx, measuredQc, o) {
  return {
    prescription_number: rx?.number || null,
    prescribed: rx ? { od: rx.data.od, oi: rx.data.oi, dp: rx.data.dp ?? null, tipo_lente: rx.data.tipo_lente, filtro: rx.data.filtro } : null,
    dispensed: measuredQc ? { ...measuredQc.measured, tipo_lente: o.lens_spec?.tipo_lente, tratamientos: o.lens_spec?.tratamientos || [] } : null,
    qc_result: measuredQc?.result || null,
    frame: o.frame_source === 'paciente' ? `Del paciente: ${o.frame_description}` : o.frame_description,
  };
}

/**
 * body: { receiver_name, receiver_document, receiver_relationship, instructions,
 *         payment_method, paid_amount, bank_account_id, credit_days }
 */
async function deliver(tenantId, id, branchId, body, user) {
  const professionals = require('./professionals.service');
  const o = await load(tenantId, id, branchId);
  const ready = needsLenses(o.kind) ? 'calidad_ok' : 'aprobado';
  if (o.status !== ready) throw httpError(409, needsLenses(o.kind) ? 'Solo se entrega un pedido que pasó el control de calidad' : 'Primero aprueba el pedido');
  const receiver = text(body?.receiver_name, 150);
  const instructions = text(body?.instructions, 4000);
  if (!receiver) throw httpError(400, 'Escribe quién recibe');
  if (!instructions) throw httpError(400, 'Registra las instrucciones de uso y cuidado entregadas (Decreto 1030)');
  // La dispensación es bajo supervisión de un optómetra u oftalmólogo.
  const supervisorId = body?.supervisor_id || user.id;
  const supervisor = await professionals.requireSigner(tenantId, supervisorId);

  const settings = await catalog.getSettings(tenantId);
  const rx = o.prescription_id ? (await prescriptionOf(tenantId, o.prescription_id)).rx : null;
  const lastQc = await OoQcInspection.findOne({ where: { tenant_id: tenantId, order_id: o.id, result: 'aprobado' }, order: [['created_at', 'DESC']] });

  const items = [];
  if (needsFrameLine(o)) items.push({ product_id: o.frame_product_id, item_type: 'product', quantity: 1, unit_price: Number(o.frame_price), discount_percentage: 0 });
  if (needsLenses(o.kind)) items.push({ product_id: settings.lens_product_id, item_type: 'product', quantity: 1, unit_price: Number(o.lens_price), discount_percentage: 0 });
  for (const i of o.extra_items || []) items.push({ product_id: i.product_id, item_type: 'product', quantity: i.quantity, unit_price: i.unit_price, discount_percentage: 0 });

  const req = baseRequest({ tenantId, user, branchId: o.branch_id });
  const salesCtrl = require('../../controllers/sales/sales.controller');

  let saleId = o.sale_id;
  if (!saleId) {
    const created = await invoke(salesCtrl.create, {
      ...req,
      body: {
        customer_id: o.customer_id,
        items,
        document_type: 'factura',
        notes: `Pedido de gafas ${o.number}${rx ? ` — fórmula ${rx.number}` : ''}`,
        payment_terms: Number(body?.credit_days) || 0,
      },
    });
    if (!created.body?.success) throw httpError(422, created.body?.message || 'No se pudo crear la factura');
    saleId = created.body.data.id;
    await o.update({ sale_id: saleId });
  }
  // Saldo contra el total REAL de la factura (impuestos de Ventas), no el guardado.
  const { Sale } = require('../../models');
  const saleRow = await Sale.findOne({ where: { id: saleId, tenant_id: tenantId }, attributes: ['total_amount'] });
  const balance = round2(Number(saleRow?.total_amount || o.total) - Number(o.deposit_total));
  if (balance < -0.009) throw httpError(409, 'Los abonos superan el valor de la factura: revisa el pedido');
  const paidNow = Math.min(round2(num(body?.paid_amount) ?? balance), balance);
  const advances = (o.advance_ids || []).length ? Number(o.deposit_total) : 0;
  const confirmed = await invoke(salesCtrl.confirm, {
    ...req,
    params: { id: saleId },
    body: {
      payment_method: paidNow > 0 ? (body?.payment_method || 'Efectivo') : 'Transferencia',
      paid_amount: paidNow,
      advance_amount: advances,
      document_type: 'factura',
      credit_days: Number(body?.credit_days) || 0,
      bank_account_id: body?.bank_account_id || undefined,
    },
  });
  // Ya confirmada en un intento anterior: se sigue con los anticipos y el acta.
  if (!confirmed.body?.success && !/borrador/i.test(confirmed.body?.message || '')) {
    throw httpError(422, confirmed.body?.message || 'No se pudo confirmar la factura');
  }

  // Aplicar los anticipos del pedido a su factura (los que aún tengan saldo).
  if (advances > 0) {
    const { CustomerAdvance } = require('../../models');
    const rows = CustomerAdvance ? await CustomerAdvance.findAll({ where: { tenant_id: tenantId, id: o.advance_ids } }) : [];
    const applications = rows
      .map((a) => ({ advance_id: a.id, amount: round2(Number(a.remaining_amount ?? a.balance ?? a.amount)) }))
      .filter((a) => a.amount > 0);
    if (applications.length) {
      const advCtrl = require('../../controllers/finance/customerAdvances.controller');
      const applied = await invoke(advCtrl.applyAdvanceToSale, { ...req, params: { id: saleId }, body: { applications } });
      if (!applied.body?.success) throw httpError(422, `Factura emitida, pero no se aplicaron los abonos: ${applied.body?.message}. Aplícalos en Cartera → Anticipos.`);
    }
  }

  const delivery = await sequelize.transaction(async (transaction) => {
    const d = await OoDelivery.create({
      tenant_id: tenantId,
      order_id: o.id,
      supervisor_id: supervisorId,
      supervisor_snapshot: supervisor.snapshot,
      receiver_name: receiver,
      receiver_document: text(body?.receiver_document, 30),
      receiver_relationship: text(body?.receiver_relationship, 50),
      instructions,
      confrontation: confrontation(rx, lastQc, o),
      sale_id: saleId,
      delivered_by: user.id,
    }, { transaction });
    await o.update({ status: 'entregado', delivered_at: d.delivered_at }, { transaction });
    return d;
  });
  return { order: o, delivery, sale: confirmed.body?.data || { id: saleId } };
}

async function cancel(tenantId, id, branchId, reason) {
  const o = await load(tenantId, id, branchId);
  if (['entregado', 'cancelado'].includes(o.status)) throw httpError(409, 'El pedido ya está entregado o cancelado');
  const r = text(reason, 500);
  if (!r || r.length < 5) throw httpError(400, 'Escribe el motivo de la cancelación');
  await o.update({ status: 'cancelado', cancelled_reason: r });
  return o;
}

// ── Consultas ────────────────────────────────────────────────────────────────

async function list(tenantId, { branchId = null, status = null, patientId = null, search = '' } = {}) {
  const { Customer, Supplier } = require('../../models');
  const where = { tenant_id: tenantId };
  if (branchId) where.branch_id = branchId;
  if (status) where.status = String(status).split(',');
  if (patientId) where.patient_id = patientId;
  const q = String(search || '').trim();
  const rows = await OoOrder.findAll({
    where,
    include: [
      { model: OcPatient, as: 'patient', attributes: ['id', 'first_name', 'second_name', 'first_last_name', 'second_last_name', 'document_type', 'document_number'],
        ...(q ? { where: { [Op.or]: [{ document_number: { [Op.iLike]: `${q}%` } }, { first_last_name: { [Op.iLike]: `${q}%` } }, { first_name: { [Op.iLike]: `${q}%` } }] } } : {}) },
      { model: Supplier, as: 'lab', attributes: ['id', 'name', 'business_name'], required: false },
    ],
    order: [['created_at', 'DESC']],
    limit: 300,
  });
  void Customer;
  return rows.map((r) => {
    const x = r.get({ plain: true });
    return {
      id: x.id, number: x.number, status: x.status, status_label: STATUS_LABELS[x.status], kind: x.kind, total: x.total, deposit_total: x.deposit_total,
      promised_date: x.promised_date, created_at: x.created_at, reprocess_count: x.reprocess_count,
      patient_id: x.patient_id,
      patient_name: x.patient ? [x.patient.first_name, x.patient.second_name, x.patient.first_last_name, x.patient.second_last_name].filter(Boolean).join(' ') : null,
      patient_document: x.patient ? `${x.patient.document_type} ${x.patient.document_number}` : null,
      lab_name: x.lab ? (x.lab.business_name || x.lab.name) : null,
      overdue: Boolean(x.promised_date && x.promised_date < todayStr() && !['entregado', 'cancelado'].includes(x.status)),
    };
  });
}

async function get(tenantId, id) {
  const { Customer, Supplier, Product, Purchase, Sale } = require('../../models');
  const o = await load(tenantId, id);
  const x = o.get({ plain: true });
  const [patient, customer, lab, frame, rxInfo, inspections, delivery, purchase, sale] = await Promise.all([
    OcPatient.findOne({ where: { id: x.patient_id, tenant_id: tenantId } }),
    x.customer_id ? Customer.findOne({ where: { id: x.customer_id, tenant_id: tenantId }, attributes: ['id', 'first_name', 'last_name', 'business_name', 'tax_id'] }) : null,
    x.lab_supplier_id ? Supplier.findOne({ where: { id: x.lab_supplier_id, tenant_id: tenantId }, attributes: ['id', 'name', 'business_name', 'tax_id'] }) : null,
    x.frame_product_id ? Product.findOne({ where: { id: x.frame_product_id, tenant_id: tenantId }, attributes: ['id', 'name', 'sku', 'current_stock', 'sale_price'] }) : null,
    x.prescription_id ? prescriptionOf(tenantId, x.prescription_id) : null,
    OoQcInspection.findAll({ where: { tenant_id: tenantId, order_id: id }, order: [['created_at', 'ASC']] }),
    OoDelivery.findOne({ where: { tenant_id: tenantId, order_id: id } }),
    x.purchase_id ? Purchase.findOne({ where: { id: x.purchase_id, tenant_id: tenantId }, attributes: ['id', 'purchase_number', 'status', 'purchase_kind'] }).catch(() => null) : null,
    x.sale_id ? Sale.findOne({ where: { id: x.sale_id, tenant_id: tenantId }, attributes: ['id', 'sale_number', 'status', 'total_amount', 'paid_amount', 'dian_status'] }) : null,
  ]);
  const labProfile = lab ? (await catalog.listLabs(tenantId, { all: true, search: lab.tax_id || lab.name })).find((l) => l.supplier_id === lab.id) : null;
  return {
    ...x,
    status_label: STATUS_LABELS[x.status],
    balance: round2(Number(x.total) - Number(x.deposit_total)),
    patient: patient ? { id: patient.id, full_name: [patient.first_name, patient.second_name, patient.first_last_name, patient.second_last_name].filter(Boolean).join(' '), document: `${patient.document_type} ${patient.document_number}`, customer_id: patient.customer_id } : null,
    customer: customer ? { id: customer.id, name: customer.business_name || [customer.first_name, customer.last_name].filter(Boolean).join(' '), tax_id: customer.tax_id } : null,
    lab: lab ? { id: lab.id, name: lab.business_name || lab.name, certificate_status: labProfile?.certificate_status || null, certificate_expires_at: labProfile?.certificate_expires_at || null } : null,
    frame: frame ? { id: frame.id, name: frame.name, sku: frame.sku, stock: Number(frame.current_stock) } : null,
    prescription: rxInfo ? { id: rxInfo.rx.id, number: rxInfo.rx.number, kind: rxInfo.rx.kind, data: rxInfo.rx.data, valid_until: rxInfo.rx.valid_until, expired: rxInfo.expired, annulled: rxInfo.annulled } : null,
    inspections: inspections.map((i) => i.get({ plain: true })),
    delivery: delivery ? delivery.get({ plain: true }) : null,
    purchase: purchase ? purchase.get({ plain: true }) : null,
    sale: sale ? sale.get({ plain: true }) : null,
    tolerances_version: tolerances.VERSION,
    tracking_url: require('./opticalAftersales.service').trackingUrl(o),
  };
}

module.exports = {
  create, update, approve, addDeposit, orderToLab, markReceived, inspect, deliver, cancel, list, get,
  evaluateQc, labNotes, STATUS_LABELS,
};
