// backend/src/controllers/ophthalmic/clinical.controller.js
// Consultorio oftálmico, Fase 2: perfiles profesionales, atención, historia
// clínica, fórmulas y órdenes de ayudas diagnósticas.
//
// Auditoría de accesos: cada lectura de la historia clínica (listado, atención,
// PDF de fórmula) queda en audit_logs con entity 'oc_clinical_access' y el
// paciente como entity_id; GET /patients/:id/access-log la muestra.
//
// Sede: la historia clínica es una sola por paciente (se LEE desde cualquier
// sede con ophthalmic.clinical.read); lo que se ESCRIBE en una atención exige
// estar en su sede, salvo el administrador.
const logger = require('../../config/logger');
const audit = require('../../utils/audit');
const templates = require('../../services/ophthalmic/clinicalTemplates.service');
const rips = require('../../data/ophthalmic/ripsCatalogs');
const professionals = require('../../services/ophthalmic/professionals.service');
const encounters = require('../../services/ophthalmic/encounters.service');
const prescriptions = require('../../services/ophthalmic/prescriptions.service');
const rda = require('../../services/ophthalmic/rda.service');
const encounterPdf = require('../../services/ophthalmic/encounterPdf.service');

const fail = (res, error, fallback) => {
  if (error.status) return res.status(error.status).json({ success: false, message: error.message });
  // Trigger de inmutabilidad (P0001) o índice único de la cita.
  if (error.parent?.code === 'P0001') return res.status(409).json({ success: false, message: 'Los registros clínicos firmados no se pueden modificar' });
  if (error.name === 'SequelizeUniqueConstraintError') return res.status(409).json({ success: false, message: 'La cita ya tiene una atención abierta' });
  logger.error(`${fallback}:`, error);
  return res.status(500).json({ success: false, message: fallback });
};

const isAdmin = (req) => ['admin', 'super_admin'].includes(req.user?.role);
const writeScope = (req) => (isAdmin(req) ? null : req.branch_id || '00000000-0000-0000-0000-000000000000');

const logAccess = (req, patientId, resource, id) => audit({
  tenant_id: req.tenant_id, user_id: req.user?.id, action: 'read', entity: 'oc_clinical_access', entity_id: patientId,
  changes: { resource, id }, req,
});
const logChange = (req, action, entity, id, changes) => audit({
  tenant_id: req.tenant_id, user_id: req.user?.id, action, entity, entity_id: id, changes, req,
});

const handler = (fn, fallback) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    fail(res, error, fallback);
  }
};

// ── Catálogos ────────────────────────────────────────────────────────────────

// GET /clinical/catalogs
const catalogs = handler(async (req, res) => res.json({
  success: true,
  data: {
    templates: await templates.latestTemplates(req.tenant_id),
    purposes: rips.CONSULT_PURPOSES,
    causes: rips.CONSULT_CAUSES,
    diagnosis_types: rips.DIAGNOSIS_TYPES,
    exam_types: rips.EXAM_TYPES,
    document_types: rips.DOCUMENT_TYPES,
    lens_types: prescriptions.LENS_TYPES,
    contact_lens_types: prescriptions.CL_TYPES,
    uses: prescriptions.USES,
    prism_bases: prescriptions.PRISM_BASES,
  },
}), 'Error al cargar los catálogos');

// GET /clinical/templates/:key/:version -- para mostrar versiones firmadas con plantillas viejas
const getTemplate = handler(async (req, res) => {
  const t = await templates.getTemplate(req.tenant_id, req.params.key, Number(req.params.version));
  if (!t) return res.status(404).json({ success: false, message: 'Plantilla no encontrada' });
  return res.json({ success: true, data: t });
}, 'Error al cargar la plantilla');

// ── Plantillas de la empresa (configuración) ─────────────────────────────────

// GET /clinical/template-designs
const templateDesigns = handler(async (req, res) => {
  res.json({ success: true, data: await templates.designs(req.tenant_id) });
}, 'Error al listar las plantillas');

// POST /clinical/template-designs { key?, base_key?, name, replaces_base, sections }
const saveTemplateDesign = handler(async (req, res) => {
  const { template, created } = await templates.save(req.tenant_id, req.body, req.user?.id);
  if (created) logChange(req, 'create', 'oc_clinical_template', template.key, { version: template.version, name: template.name });
  res.status(created ? 201 : 200).json({
    success: true,
    message: created ? `Plantilla guardada (versión ${template.version})` : 'Sin cambios',
    data: template,
  });
}, 'Error al guardar la plantilla');

// PATCH /clinical/template-designs/:key/active { active }
const setTemplateActive = handler(async (req, res) => {
  const t = await templates.setActive(req.tenant_id, req.params.key, req.body?.active);
  logChange(req, 'update', 'oc_clinical_template', t.key, { is_active: t.is_active });
  res.json({ success: true, message: t.is_active ? 'Plantilla activada' : 'Plantilla retirada', data: t });
}, 'Error al actualizar la plantilla');

// ── Profesionales ────────────────────────────────────────────────────────────

const listProfessionals = handler(async (req, res) => {
  res.json({ success: true, data: await professionals.list(req.tenant_id) });
}, 'Error al listar los profesionales');

const getProfessional = handler(async (req, res) => {
  res.json({ success: true, data: await professionals.get(req.tenant_id, req.params.userId, { withSignature: true }) });
}, 'Error al obtener el profesional');

const myProfessional = handler(async (req, res) => {
  res.json({ success: true, data: await professionals.get(req.tenant_id, req.user.id) });
}, 'Error al obtener tu perfil profesional');

const saveProfessional = handler(async (req, res) => {
  const data = await professionals.save(req.tenant_id, req.params.userId, req.body || {});
  logChange(req, 'update', 'oc_professional', req.params.userId, { profession: data.profession, registration_number: data.registration_number, is_active: data.is_active, signature_changed: req.body?.signature_image !== undefined });
  res.json({ success: true, message: 'Perfil profesional guardado', data });
}, 'Error al guardar el perfil profesional');

// ── Historia clínica ─────────────────────────────────────────────────────────

// GET /patients/:id/clinical-history
const history = handler(async (req, res) => {
  const [list, rx] = await Promise.all([
    encounters.listByPatient(req.tenant_id, req.params.id),
    prescriptions.listByPatient(req.tenant_id, req.params.id),
  ]);
  logAccess(req, req.params.id, 'history', null);
  res.json({
    success: true,
    data: {
      encounters: list,
      prescriptions: rx.map((p) => ({
        id: p.id, number: p.number, kind: p.kind, issued_at: p.issued_at, valid_until: p.valid_until, encounter_id: p.encounter_id,
        professional_name: p.professional_snapshot?.name, annulled: Boolean(p.annulment), is_valid: p.is_valid,
      })),
    },
  });
}, 'Error al obtener la historia clínica');

// GET /patients/:id/access-log
const accessLog = handler(async (req, res) => {
  const { AuditLog, User } = require('../../models');
  const rows = await AuditLog.findAll({
    where: { tenant_id: req.tenant_id, entity: 'oc_clinical_access', entity_id: req.params.id },
    order: [['created_at', 'DESC']],
    limit: 500,
  });
  const ids = [...new Set(rows.map((r) => r.user_id).filter(Boolean))];
  const users = ids.length ? await User.findAll({ where: { id: ids }, attributes: ['id', 'first_name', 'last_name', 'email'] }) : [];
  const names = new Map(users.map((u) => [u.id, `${u.first_name || ''} ${u.last_name || ''}`.trim() || u.email]));
  res.json({
    success: true,
    data: rows.map((r) => ({ at: r.created_at, user: names.get(r.user_id) || '—', resource: r.changes?.resource, id: r.changes?.id, ip: r.ip_address })),
  });
}, 'Error al obtener el registro de accesos');

// POST /encounters { appointment_id, template_key? }
const createEncounter = handler(async (req, res) => {
  const { encounter, created } = await encounters.createFromAppointment(req.tenant_id, req.body?.appointment_id, {
    templateKey: req.body?.template_key, userId: req.user?.id, branchId: writeScope(req),
  });
  if (created) logChange(req, 'create', 'oc_encounter', encounter.id, { appointment_id: encounter.appointment_id, patient_id: encounter.patient_id });
  res.status(created ? 201 : 200).json({ success: true, data: { id: encounter.id }, created });
}, 'Error al abrir la atención');

// GET /encounters/:id
const getEncounter = handler(async (req, res) => {
  const data = await encounters.get(req.tenant_id, req.params.id);
  logAccess(req, data.patient_id, 'encounter', data.id);
  res.json({ success: true, data });
}, 'Error al obtener la atención');

// PUT /encounters/:id/draft { content, rips, template_key? }
const saveDraft = handler(async (req, res) => {
  const enc = await encounters.saveDraft(req.tenant_id, req.params.id, writeScope(req), req.body || {});
  res.json({ success: true, message: 'Borrador guardado', data: { id: enc.id, updated_at: enc.updated_at, template_key: enc.template_key } });
}, 'Error al guardar el borrador');

// POST /encounters/:id/sign
const sign = handler(async (req, res) => {
  const { encounter, record } = await encounters.sign(req.tenant_id, req.params.id, writeScope(req), req.user.id);
  logChange(req, 'sign', 'oc_encounter', encounter.id, { version: record.version, hash: record.content_hash });
  // RDA al Ministerio: se genera (y envía si la sede lo tiene automático) en segundo plano.
  setImmediate(() => rda.autoAfterSign(req.tenant_id, encounter.id, req.user.id));
  res.json({ success: true, message: 'Historia clínica firmada', data: { id: encounter.id, version: record.version } });
}, 'Error al firmar la historia clínica');

// GET /encounters/:id/pdf -- resumen de la atención (epicrisis), el mismo que va en el RDA
const encounterSummaryPdf = handler(async (req, res) => {
  const { buffer, patient } = await encounterPdf.build(req.tenant_id, req.params.id);
  logAccess(req, patient.id, 'encounter_pdf', req.params.id);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="resumen-atencion-${patient.document_number}.pdf"`);
  res.send(buffer);
}, 'Error al generar el resumen de la atención');

// POST /encounters/:id/corrections { content, rips, reason }
const correct = handler(async (req, res) => {
  const { encounter, record } = await encounters.correct(req.tenant_id, req.params.id, writeScope(req), req.body || {}, req.user.id);
  logChange(req, 'correct', 'oc_encounter', encounter.id, { version: record.version, reason: record.correction_reason, hash: record.content_hash });
  res.json({ success: true, message: `Corrección firmada (versión ${record.version})`, data: { id: encounter.id, version: record.version } });
}, 'Error al firmar la corrección');

// POST /encounters/:id/annul { reason }
const annulEncounter = handler(async (req, res) => {
  const enc = await encounters.annul(req.tenant_id, req.params.id, writeScope(req), req.body?.reason, req.user.id);
  logChange(req, 'annul', 'oc_encounter', enc.id, { reason: enc.annulled_reason });
  res.json({ success: true, message: 'Atención anulada', data: { id: enc.id } });
}, 'Error al anular la atención');

// ── Fórmulas ─────────────────────────────────────────────────────────────────

// POST /encounters/:id/prescriptions { kind, od, oi, dp, ... }
const issuePrescription = handler(async (req, res) => {
  const rx = await prescriptions.issue(req.tenant_id, req.params.id, writeScope(req), req.body || {}, req.user.id);
  logChange(req, 'issue', 'oc_prescription', rx.id, { number: rx.number, encounter_id: rx.encounter_id });
  res.status(201).json({ success: true, message: `Fórmula ${rx.number} emitida`, data: { id: rx.id, number: rx.number } });
}, 'Error al emitir la fórmula');

// GET /prescriptions/:id/pdf
const prescriptionPdf = handler(async (req, res) => {
  const { buffer, rx } = await prescriptions.buildPdf(req.tenant_id, req.params.id);
  logAccess(req, rx.patient_id, 'prescription_pdf', rx.id);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${rx.number}.pdf"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(buffer);
}, 'Error al generar el PDF de la fórmula');

// POST /prescriptions/:id/annul { reason }
const annulPrescription = handler(async (req, res) => {
  const rx = await prescriptions.annul(req.tenant_id, req.params.id, writeScope(req), req.body?.reason, req.user.id);
  logChange(req, 'annul', 'oc_prescription', rx.id, { number: rx.number, reason: req.body?.reason });
  res.json({ success: true, message: `Fórmula ${rx.number} anulada` });
}, 'Error al anular la fórmula');

// ── Órdenes de ayudas diagnósticas ───────────────────────────────────────────

const addExam = handler(async (req, res) => {
  const order = await encounters.addExamOrder(req.tenant_id, req.params.id, writeScope(req), req.body || {}, req.user.id);
  logChange(req, 'create', 'oc_exam_order', order.id, { exam_type: order.exam_type, encounter_id: order.encounter_id });
  res.status(201).json({ success: true, message: 'Orden creada', data: order });
}, 'Error al crear la orden');

const examResult = handler(async (req, res) => {
  const order = await encounters.setExamResult(req.tenant_id, req.params.id, writeScope(req), req.body?.result_text, req.user.id);
  logChange(req, 'result', 'oc_exam_order', order.id, null);
  res.json({ success: true, message: 'Resultado registrado', data: order });
}, 'Error al registrar el resultado');

const cancelExam = handler(async (req, res) => {
  const order = await encounters.cancelExam(req.tenant_id, req.params.id, writeScope(req));
  logChange(req, 'cancel', 'oc_exam_order', order.id, null);
  res.json({ success: true, message: 'Orden anulada', data: order });
}, 'Error al anular la orden');

module.exports = {
  catalogs, getTemplate, encounterSummaryPdf, templateDesigns, saveTemplateDesign, setTemplateActive, listProfessionals, getProfessional, myProfessional, saveProfessional,
  history, accessLog, createEncounter, getEncounter, saveDraft, sign, correct, annulEncounter,
  issuePrescription, prescriptionPdf, annulPrescription, addExam, examResult, cancelExam,
};
