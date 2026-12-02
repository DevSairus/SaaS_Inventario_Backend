// backend/src/controllers/ophthalmic/rda.controller.js
// RDA (Resumen Digital de Atención) ante el Ministerio: configuración por sede,
// bandeja, generación y envío. Lo que expone datos clínicos (el Bundle) queda
// en la auditoría de accesos a la historia clínica.
const logger = require('../../config/logger');
const audit = require('../../utils/audit');
const rda = require('../../services/ophthalmic/rda.service');
const cat = require('../../data/ophthalmic/rdaCatalogs');
const statements = require('../../services/ophthalmic/patientStatements.service');

const isAdmin = (req) => ['admin', 'super_admin'].includes(req.user?.role);
const scope = (req) => (isAdmin(req) ? null : req.branch_id || '00000000-0000-0000-0000-000000000000');
const configBranch = (req) => (isAdmin(req) && (req.query.branch_id || req.body?.branch_id)) || req.branch_id || null;

const handler = (fn, fallback) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ success: false, message: error.message });
    logger.error(`${fallback}:`, error);
    return res.status(500).json({ success: false, message: fallback });
  }
};

const catalogs = (req, res) => res.json({
  success: true,
  data: {
    version: cat.VERSION,
    ethnic_groups: cat.ETHNIC_GROUPS,
    disability_types: cat.DISABILITY_TYPES,
    tech_modalities: cat.TECH_MODALITIES,
    care_environments: cat.CARE_ENVIRONMENTS,
    rethus_qualifications: cat.RETHUS_QUALIFICATIONS,
    allergy_types: cat.ALLERGY_TYPES,
    family_relationships: cat.FAMILY_RELATIONSHIPS,
  },
});

const getConfig = handler(async (req, res) => {
  const branchId = configBranch(req);
  if (!branchId) return res.status(400).json({ success: false, message: 'Elige la sede' });
  return res.json({ success: true, data: await rda.getConfig(req.tenant_id, branchId) });
}, 'Error al cargar la configuración del RDA');

const saveConfig = handler(async (req, res) => {
  const branchId = configBranch(req);
  if (!branchId) return res.status(400).json({ success: false, message: 'Elige la sede' });
  const data = await rda.saveConfig(req.tenant_id, branchId, req.body || {}, req.user?.id);
  audit({ tenant_id: req.tenant_id, user_id: req.user?.id, action: 'update', entity: 'oc_rda_config', entity_id: branchId, changes: { enabled: data.enabled, environment: data.environment }, req });
  return res.json({ success: true, message: 'Configuración del RDA guardada', data });
}, 'Error al guardar la configuración del RDA');

const testConnection = handler(async (req, res) => {
  const branchId = configBranch(req);
  const r = await rda.testConnection(req.tenant_id, branchId);
  res.json({ success: r.ok, message: r.message, data: r });
}, 'Error al probar la conexión');

const list = handler(async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  const r = await rda.list(req.tenant_id, { status: req.query.status || null, branchId: scope(req), page, limit });
  res.json({ success: true, data: r.data, pagination: r.pagination });
}, 'Error al listar los RDA');

const forEncounter = handler(async (req, res) => {
  res.json({ success: true, data: await rda.forEncounter(req.tenant_id, req.params.id) });
}, 'Error al cargar el RDA');

const generate = handler(async (req, res) => {
  const doc = await rda.generate(req.tenant_id, req.params.id, req.user?.id, scope(req), { kind: req.body?.kind === 'paciente' ? 'paciente' : 'consulta' });
  const d = rda.docDto(doc);
  res.status(201).json({ success: true, message: d.status === 'con_errores' ? `RDA generado con ${d.errors} error(es)` : 'RDA generado', data: d });
}, 'Error al generar el RDA');

const send = handler(async (req, res) => {
  const doc = await rda.send(req.tenant_id, req.params.docId, scope(req));
  const d = rda.docDto(doc);
  const ok = ['aceptado', 'duplicado'].includes(d.status);
  audit({ tenant_id: req.tenant_id, user_id: req.user?.id, action: 'send', entity: 'oc_rda_document', entity_id: d.id, changes: { status: d.status, http: d.http_status }, req });
  res.json({
    success: ok,
    message: ok ? (d.simulated ? 'RDA aceptado (simulación)' : d.status === 'duplicado' ? 'El Ministerio ya tenía este encuentro' : 'RDA aceptado por el Ministerio') : `No se pudo enviar: ${d.last_error || d.status}`,
    data: d,
  });
}, 'Error al enviar el RDA');

const downloadJson = handler(async (req, res) => {
  const doc = await rda.loadDoc(req.tenant_id, req.params.docId, scope(req));
  audit({ tenant_id: req.tenant_id, user_id: req.user?.id, action: 'read', entity: 'oc_clinical_access', entity_id: doc.patient_id, changes: { resource: 'rda_bundle', id: doc.id }, req });
  res.setHeader('Content-Type', 'application/fhir+json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="RDA-${doc.id.slice(0, 8)}.json"`);
  res.send(JSON.stringify(doc.bundle, null, 2));
}, 'Error al descargar el RDA');

// ── Antecedentes manifestados por el paciente (RDA paciente) ────────────────

// GET /patients/:id/statement
const getStatement = handler(async (req, res) => {
  const st = await statements.latest(req.tenant_id, req.params.id);
  audit({ tenant_id: req.tenant_id, user_id: req.user?.id, action: 'read', entity: 'oc_clinical_access', entity_id: req.params.id, changes: { resource: 'patient_statement' }, req });
  res.json({ success: true, data: statements.dto(st) });
}, 'Error al cargar los antecedentes');

// PUT /encounters/:id/statement { problems, allergies, medications, family }
const saveStatement = handler(async (req, res) => {
  const encounters = require('../../services/ophthalmic/encounters.service');
  const enc = await encounters.load(req.tenant_id, req.params.id, scope(req));
  if (enc.status === 'anulada') return res.status(409).json({ success: false, message: 'La atención está anulada' });
  const { statement, created } = await statements.save(req.tenant_id, enc.patient_id, req.body || {}, { encounterId: enc.id, userId: req.user?.id });
  if (created) {
    audit({ tenant_id: req.tenant_id, user_id: req.user?.id, action: 'create', entity: 'oc_patient_statement', entity_id: statement.id, changes: { patient_id: enc.patient_id, version: statement.version }, req });
    // Atención ya firmada: el RDA paciente sale ya; si no, sale al firmar.
    if (enc.status === 'firmada') setImmediate(() => rda.autoPatientStatement(req.tenant_id, enc.id, req.user?.id));
  }
  return res.json({ success: true, message: created ? `Antecedentes guardados (versión ${statement.version})` : 'Sin cambios', data: statements.dto(statement) });
}, 'Error al guardar los antecedentes');

module.exports = { getStatement, saveStatement, catalogs, getConfig, saveConfig, testConnection, list, forEncounter, generate, send, downloadJson };
