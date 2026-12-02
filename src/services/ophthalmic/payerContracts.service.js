// backend/src/services/ophthalmic/payerContracts.service.js
//
// Consultorio, Fase 6 — contratos con pagadores (EPS, planes, aseguradoras).
// Cada contrato lleva el CUCON (código único de contrato, Res. 948 de 2026),
// la modalidad de pago y la cobertura o plan de beneficios que van en la
// factura electrónica en salud. Los códigos salen de
// data/ophthalmic/healthBilling.js (datos versionados).

const { Op } = require('sequelize');
const { OcPayerContract } = require('../../models/ophthalmic/OphthalmicModels');
const hb = require('../../data/ophthalmic/healthBilling');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const text = (v, max) => { const s = String(v ?? '').trim(); return s ? s.slice(0, max) : null; };
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const todayStr = () => new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);

function parse(body) {
  const v = {};
  v.name = text(body.name, 150);
  if (!v.name) throw httpError(400, 'Escribe el nombre del contrato');
  // CUCON: código único de contrato que genera SIIFA (SHA-256, 64 caracteres hexadecimales).
  v.cucon = text(body.cucon, 80);
  if (v.cucon) {
    v.cucon = v.cucon.toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(v.cucon)) throw httpError(400, 'El CUCON son 64 caracteres hexadecimales (0-9, a-f), como lo entrega SIIFA');
  }
  v.contract_number = text(body.contract_number, 60);
  v.payment_modality = hb.codes(hb.PAYMENT_MODALITIES).includes(body.payment_modality) ? body.payment_modality : null;
  if (!v.payment_modality) throw httpError(400, 'Elige la modalidad de pago');
  v.coverage = hb.codes(hb.COVERAGES).includes(body.coverage) ? body.coverage : null;
  if (!v.coverage) throw httpError(400, 'Elige la cobertura o plan de beneficios');
  v.policy_number = text(body.policy_number, 60);
  v.eapb_code = text(body.eapb_code, 10);
  if (v.eapb_code) {
    v.eapb_code = v.eapb_code.toUpperCase();
    if (!/^[A-Z0-9]{3,10}$/.test(v.eapb_code)) throw httpError(400, 'Código de la EAPB inválido (ej. EPS037)');
  }
  v.valid_from = isDate(body.valid_from) ? body.valid_from : null;
  v.valid_to = isDate(body.valid_to) ? body.valid_to : null;
  if (v.valid_from && v.valid_to && v.valid_to < v.valid_from) throw httpError(400, 'La vigencia termina antes de empezar');
  const days = body.credit_days === undefined || body.credit_days === '' ? 30 : Number(body.credit_days);
  if (!Number.isInteger(days) || days < 0 || days > 365) throw httpError(400, 'Plazo de pago: entre 0 y 365 días');
  v.credit_days = days;
  v.is_active = body.is_active === undefined ? true : body.is_active === true || body.is_active === 'true';
  v.notes = text(body.notes, 2000);
  return v;
}

function dto(c, customer = null) {
  const x = c.get ? c.get({ plain: true }) : c;
  const today = todayStr();
  return {
    ...x,
    payment_modality_label: hb.label(hb.PAYMENT_MODALITIES, x.payment_modality),
    coverage_label: hb.label(hb.COVERAGES, x.coverage),
    in_force: Boolean(x.is_active && (!x.valid_from || x.valid_from <= today) && (!x.valid_to || x.valid_to >= today)),
    payer: customer ? { id: customer.id, name: customer.business_name || [customer.first_name, customer.last_name].filter(Boolean).join(' '), tax_id: customer.tax_id } : undefined,
  };
}

async function list(tenantId, { customerId = null, activeOnly = false } = {}) {
  const { Customer } = require('../../models');
  const where = { tenant_id: tenantId };
  if (customerId) where.customer_id = customerId;
  if (activeOnly) where.is_active = true;
  const rows = await OcPayerContract.findAll({ where, order: [['name', 'ASC']] });
  const customers = rows.length
    ? await Customer.findAll({ where: { tenant_id: tenantId, id: [...new Set(rows.map((r) => r.customer_id))] }, attributes: ['id', 'first_name', 'last_name', 'business_name', 'tax_id'] })
    : [];
  const byId = new Map(customers.map((c) => [c.id, c]));
  const out = rows.map((r) => dto(r, byId.get(r.customer_id)));
  return activeOnly ? out.filter((c) => c.in_force) : out;
}

async function save(tenantId, id, body, userId) {
  const { Customer } = require('../../models');
  const v = parse(body || {});
  if (id) {
    const c = await OcPayerContract.findOne({ where: { id, tenant_id: tenantId } });
    if (!c) throw httpError(404, 'Contrato no encontrado');
    await c.update(v);
    return dto(c);
  }
  const customer = await Customer.findOne({ where: { id: body.customer_id, tenant_id: tenantId }, attributes: ['id'] });
  if (!customer) throw httpError(400, 'Elige el pagador (cliente en Ventas → Clientes)');
  return dto(await OcPayerContract.create({ ...v, tenant_id: tenantId, customer_id: customer.id, created_by: userId }));
}

/**
 * Contrato que aplica a un cobro a pagador. Sin contrato se exige la
 * justificación (art. 11 de la Res. 948: factura sin contrato).
 */
async function resolveForCharge(tenantId, payerCustomerId, contractId) {
  if (!contractId) return null;
  const c = await OcPayerContract.findOne({ where: { id: contractId, tenant_id: tenantId } });
  if (!c) throw httpError(400, 'Contrato no encontrado');
  if (c.customer_id !== payerCustomerId) throw httpError(400, 'El contrato es de otro pagador');
  const d = dto(c);
  if (!d.in_force) throw httpError(409, `El contrato ${c.name} no está vigente`);
  return d;
}

/** Contratos vigentes de un pagador, para el cobro. */
async function forPayer(tenantId, customerId) {
  return (await list(tenantId, { customerId, activeOnly: true }));
}

void Op;
module.exports = { list, save, resolveForCharge, forPayer, parse, dto };
