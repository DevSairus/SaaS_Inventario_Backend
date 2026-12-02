// backend/src/services/ophthalmic/glosas.service.js
//
// Consultorio, Fase 6 — glosas y devoluciones del pagador sobre una factura
// en salud (Res. 2284 de 2023, anexo 3: código de 6 caracteres = concepto
// general + específico + aplicación) y su respuesta (códigos RE).
//
// Si la glosa es de calidad del dato y no cambia el valor, se responde con
// una nota de ajuste del RIPS (rips.service generate kind 'nota_ajuste').
// Si se acepta con valor, la nota crédito se hace en Ventas (como siempre).

const { OcGlosa, OcCharge } = require('../../models/ophthalmic/OphthalmicModels');
const hb = require('../../data/ophthalmic/healthBilling');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const todayStr = () => new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);

async function create(tenantId, saleId, body, userId) {
  const { Sale } = require('../../models');
  const { addBusinessDays } = require('../radian/businessDays');
  const charge = await OcCharge.findOne({ where: { tenant_id: tenantId, sale_id: saleId } });
  if (!charge?.health_snapshot) throw httpError(404, 'Factura en salud no encontrada');
  if (charge.billed_to !== 'payer') throw httpError(400, 'Las glosas son de facturas a un pagador');
  const sale = await Sale.findOne({ where: { id: saleId, tenant_id: tenantId }, attributes: ['id', 'total_amount'] });
  const code = String(body?.causal_code || '').trim().toUpperCase();
  if (!hb.GLOSA_CODE_RE.test(code)) throw httpError(400, 'Código de glosa inválido: 2 letras del concepto (FA, TA, SO, AU, CO, CL, SA, DE) y 4 dígitos, p. ej. FA0101');
  const description = String(body?.description || '').trim().slice(0, 4000);
  if (description.length < 5) throw httpError(400, 'Describe la glosa');
  const received = isDate(body?.received_at) ? body.received_at : todayStr();
  if (received > todayStr()) throw httpError(400, 'La fecha de la glosa no puede ser futura');
  const amount = round2(body?.amount || 0);
  if (amount < 0 || amount > Number(sale.total_amount)) throw httpError(400, 'El valor glosado no puede superar el de la factura');
  // Devolución (DE): 5 días hábiles para responder; glosa: 15 (Ley 1438, art. 57; por confirmar).
  const days = code.startsWith('DE') ? 5 : hb.GLOSA_RESPONSE_BUSINESS_DAYS;
  return OcGlosa.create({
    tenant_id: tenantId,
    sale_id: saleId,
    received_at: received,
    reference: String(body?.reference || '').trim().slice(0, 80) || null,
    causal_code: code,
    description,
    amount,
    response_deadline: addBusinessDays(new Date(`${received}T12:00:00-05:00`), days),
    created_by: userId,
  });
}

async function respond(tenantId, id, body) {
  const g = await OcGlosa.findOne({ where: { id, tenant_id: tenantId } });
  if (!g) throw httpError(404, 'Glosa no encontrada');
  if (!['recibida', 'parcial'].includes(g.status)) throw httpError(409, 'La glosa ya fue respondida');
  const code = String(body?.response_code || '').trim().toUpperCase();
  if (!hb.RESPONSE_CODE_RE.test(code)) throw httpError(400, 'Código de respuesta inválido (RE y 4 dígitos, p. ej. RE9701)');
  const text = String(body?.response_text || '').trim().slice(0, 4000);
  if (text.length < 5) throw httpError(400, 'Escribe la respuesta');
  const accepted = round2(body?.accepted_amount || 0);
  if (accepted < 0 || accepted > Number(g.amount)) throw httpError(400, 'El valor aceptado no puede superar el glosado');
  let status = 'respondida';
  if (Number(g.amount) > 0 && accepted === round2(g.amount)) status = 'aceptada';
  else if (accepted > 0) status = 'parcial';
  else if (code.startsWith('RE97') || code.startsWith('RE96')) status = 'levantada';
  await g.update({
    response_code: code, response_text: text, accepted_amount: accepted, status,
    responded_at: isDate(body?.responded_at) ? body.responded_at : todayStr(),
    adjustment_rips_id: body?.adjustment_rips_id || g.adjustment_rips_id,
  });
  return g;
}

module.exports = { create, respond };
