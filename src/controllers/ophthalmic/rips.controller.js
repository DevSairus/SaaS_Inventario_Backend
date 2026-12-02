// backend/src/controllers/ophthalmic/rips.controller.js
// Consultorio, Fase 6: factura en salud, RIPS, MUV, contratos, radicación y glosas.
// Ver services/ophthalmic/{healthInvoice,rips,muv,payerContracts,glosas}.service.js.
const logger = require('../../config/logger');
const audit = require('../../utils/audit');
const hb = require('../../data/ophthalmic/healthBilling');
const contracts = require('../../services/ophthalmic/payerContracts.service');
const rips = require('../../services/ophthalmic/rips.service');
const muv = require('../../services/ophthalmic/muv.service');
const glosas = require('../../services/ophthalmic/glosas.service');

const fail = (res, error, fallback) => {
  if (error.status) return res.status(error.status).json({ success: false, message: error.message });
  logger.error(`${fallback}:`, error);
  return res.status(500).json({ success: false, message: fallback });
};
const handler = (fn, fallback) => async (req, res) => {
  try { await fn(req, res); } catch (error) { fail(res, error, fallback); }
};
const isAdmin = (req) => ['admin', 'super_admin'].includes(req.user?.role);
const scope = (req) => (isAdmin(req) ? null : req.branch_id || '00000000-0000-0000-0000-000000000000');
const log = (req, action, entity, id, changes = null) => audit({ tenant_id: req.tenant_id, user_id: req.user?.id, action, entity, entity_id: id, changes, req });

/** Una factura en salud solo la ve el administrador o la sede que la cobró. */
async function assertSaleScope(req, saleId) {
  if (isAdmin(req)) return;
  const { OcCharge } = require('../../models/ophthalmic/OphthalmicModels');
  const c = await OcCharge.findOne({ where: { tenant_id: req.tenant_id, sale_id: saleId }, attributes: ['branch_id'] });
  if (!c || c.branch_id !== req.branch_id) throw Object.assign(new Error('Factura no encontrada'), { status: 404 });
}

const catalogs = handler(async (req, res) => res.json({
  success: true,
  data: {
    spec_version: hb.SPEC_VERSION,
    payment_modalities: hb.PAYMENT_MODALITIES,
    coverages: hb.COVERAGES.map(({ code, label }) => ({ code, label })),
    no_contract_reasons: hb.NO_CONTRACT_REASONS,
    collection_concepts: hb.COLLECTION_CONCEPTS,
    consult_cups: hb.CONSULT_CUPS,
    glosa_concepts: hb.GLOSA_CONCEPTS,
    response_codes: hb.RESPONSE_CODES,
    filing_business_days: hb.FILING_BUSINESS_DAYS,
  },
}), 'Error al obtener los catálogos');

const listContracts = handler(async (req, res) => {
  res.json({ success: true, data: await contracts.list(req.tenant_id, { customerId: req.query.customer_id || null, activeOnly: req.query.active === 'true' }) });
}, 'Error al listar los contratos');
const saveContract = handler(async (req, res) => {
  const data = await contracts.save(req.tenant_id, req.params.id || null, req.body || {}, req.user.id);
  log(req, req.params.id ? 'update' : 'create', 'oc_payer_contract', data.id, { cucon: data.cucon, coverage: data.coverage, modality: data.payment_modality });
  res.status(req.params.id ? 200 : 201).json({ success: true, message: 'Contrato guardado', data });
}, 'Error al guardar el contrato');

const getConfig = handler(async (req, res) => res.json({ success: true, data: await muv.getConfig(req.tenant_id) }), 'Error al obtener la configuración del MUV');
const saveConfig = handler(async (req, res) => {
  const data = await muv.saveConfig(req.tenant_id, req.body || {}, req.user.id);
  log(req, 'update', 'oc_rips_config', data.id, { muv_base_url: data.muv_base_url, user: data.sispro_document_number, password_changed: Boolean(req.body?.sispro_password), auto_send: data.auto_send });
  res.json({ success: true, message: 'Configuración guardada', data });
}, 'Error al guardar la configuración del MUV');
const testConfig = handler(async (req, res) => res.json({ success: true, data: await muv.testConnection(req.tenant_id) }), 'Error al probar la conexión con el MUV');

const listInvoices = handler(async (req, res) => {
  const branchId = isAdmin(req) ? (req.query.branch_id || null) : req.branch_id;
  res.json({ success: true, data: await rips.listInvoices(req.tenant_id, { branchId, status: req.query.status || null, from: req.query.from || null, to: req.query.to || null }) });
}, 'Error al listar las facturas en salud');
const getInvoice = handler(async (req, res) => {
  await assertSaleScope(req, req.params.saleId);
  res.json({ success: true, data: await rips.getInvoice(req.tenant_id, req.params.saleId) });
}, 'Error al obtener la factura en salud');
const generate = handler(async (req, res) => {
  await assertSaleScope(req, req.params.saleId);
  const d = await rips.generate(req.tenant_id, req.params.saleId, req.user.id);
  log(req, 'create', 'oc_rips_document', d.id, { kind: d.kind, revision: d.revision, status: d.status });
  res.status(201).json({ success: true, message: d.status === 'validado' ? 'RIPS generado y validado' : 'RIPS generado con errores: revísalos', data: d });
}, 'Error al generar el RIPS');
const adjustment = handler(async (req, res) => {
  await assertSaleScope(req, req.params.saleId);
  const d = await rips.generate(req.tenant_id, req.params.saleId, req.user.id, { kind: 'nota_ajuste' });
  log(req, 'create', 'oc_rips_document', d.id, { kind: d.kind, revision: d.revision, status: d.status });
  res.status(201).json({ success: true, message: d.status === 'validado' ? 'Nota de ajuste generada' : 'Nota de ajuste con errores: revísalos', data: d });
}, 'Error al generar la nota de ajuste');
const send = handler(async (req, res) => {
  const d = await muv.send(req.tenant_id, req.params.id, scope(req), req.user.id);
  log(req, 'update', 'oc_rips_document', d.id, { status: d.status, cuv: d.cuv, simulated: d.simulated });
  res.json({ success: true, message: d.status === 'aceptado' ? `RIPS aceptado. CUV ${d.cuv.slice(0, 12)}…` : 'El MUV rechazó el RIPS: revisa los errores', data: d });
}, 'Error al enviar al MUV');
const filing = handler(async (req, res) => {
  const d = await rips.registerFiling(req.tenant_id, req.params.id, scope(req), req.body || {});
  log(req, 'update', 'oc_rips_document', d.id, { filed_at: d.filed_at, filing_reference: d.filing_reference });
  res.json({ success: true, message: 'Radicación registrada', data: d });
}, 'Error al registrar la radicación');
const downloadJson = handler(async (req, res) => {
  const d = await rips.loadDoc(req.tenant_id, req.params.id, scope(req));
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="RIPS_${d.invoice_number || d.id}${d.kind === 'nota_ajuste' ? `_NA${d.revision}` : ''}.json"`);
  res.send(JSON.stringify(d.rips_json, null, 2));
}, 'Error al descargar el RIPS');
const lookupCuv = handler(async (req, res) => res.json({ success: true, data: await muv.lookupCuv(req.tenant_id, req.params.cuv) }), 'Error al consultar el CUV');

const createGlosa = handler(async (req, res) => {
  await assertSaleScope(req, req.params.saleId);
  const g = await glosas.create(req.tenant_id, req.params.saleId, req.body || {}, req.user.id);
  log(req, 'create', 'oc_glosa', g.id, { causal_code: g.causal_code, amount: g.amount });
  res.status(201).json({ success: true, message: 'Glosa registrada', data: g });
}, 'Error al registrar la glosa');
const respondGlosa = handler(async (req, res) => {
  const { OcGlosa } = require('../../models/ophthalmic/OphthalmicModels');
  const own = await OcGlosa.findOne({ where: { id: req.params.id, tenant_id: req.tenant_id }, attributes: ['sale_id'] });
  if (own) await assertSaleScope(req, own.sale_id);
  const g = await glosas.respond(req.tenant_id, req.params.id, req.body || {});
  log(req, 'update', 'oc_glosa', g.id, { response_code: g.response_code, accepted_amount: g.accepted_amount, status: g.status });
  res.json({ success: true, message: 'Respuesta registrada', data: g });
}, 'Error al responder la glosa');

module.exports = {
  catalogs, listContracts, saveContract, getConfig, saveConfig, testConfig,
  listInvoices, getInvoice, generate, adjustment, send, filing, downloadJson, lookupCuv, createGlosa, respondGlosa,
};
