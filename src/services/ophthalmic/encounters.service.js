// backend/src/services/ophthalmic/encounters.service.js
// Consultorio oftálmico, Fase 2: atención clínica e historia clínica.
//
// Flujo: cita admitida (en_sala) → atención en borrador (se guarda las veces
// que haga falta) → firma del profesional (versión 1 de la historia clínica,
// inmutable; la cita pasa a atendida) → correcciones como versiones nuevas
// con motivo → anulación con motivo (no se borra nada).
//
// Res. 1995 de 1999: la historia clínica no se edita ni se destruye; las
// correcciones dejan rastro. Por eso lo firmado vive en oc_clinical_records,
// de solo inserción (trigger en la base de datos), con el hash de cada
// versión encadenado al de la anterior.
const { Op } = require('sequelize');
const { sequelize } = require('../../config/database');
const {
  OcEncounter, OcClinicalRecord, OcPrescription, OcExamOrder, OcDocumentAnnulment, OcAppointment, OcPatient, associateCore,
} = require('../../models/ophthalmic/OphthalmicModels');
const templates = require('./clinicalTemplates.service');
const rips = require('../../data/ophthalmic/ripsCatalogs');
const { validateContent, validateRips, sha256 } = require('./clinicalContent');
const professionals = require('./professionals.service');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const fullName = (u) => (u ? `${u.first_name || ''} ${u.last_name || ''}`.trim() : null);
const patientName = (p) => (p ? [p.first_name, p.second_name, p.first_last_name, p.second_last_name].filter(Boolean).join(' ') : null);

async function templateOf(enc) {
  const t = await templates.getTemplate(enc.tenant_id, enc.template_key, enc.template_version);
  if (!t) throw httpError(500, `Plantilla ${enc.template_key} v${enc.template_version} no encontrada`);
  return t;
}

async function load(tenantId, id, branchId = null, { lock = null } = {}) {
  const where = { id, tenant_id: tenantId };
  const enc = await OcEncounter.findOne({ where, ...(lock ? { transaction: lock, lock: lock.LOCK.UPDATE } : {}) });
  if (!enc || (branchId && enc.branch_id !== branchId)) throw httpError(404, 'Atención no encontrada');
  return enc;
}

/** Abre la atención de una cita admitida (o devuelve la que ya existe). */
async function createFromAppointment(tenantId, appointmentId, { templateKey = null, userId, branchId = null } = {}) {
  const a = await OcAppointment.findOne({ where: { id: appointmentId, tenant_id: tenantId } });
  if (!a || (branchId && a.branch_id !== branchId)) throw httpError(404, 'Cita no encontrada');
  const existing = await OcEncounter.findOne({ where: { tenant_id: tenantId, appointment_id: a.id, status: { [Op.ne]: 'anulada' } } });
  if (existing) return { encounter: existing, created: false };
  if (a.status !== 'en_sala') {
    throw httpError(409, a.status === 'atendida'
      ? 'La cita ya fue atendida'
      : 'Primero admite al paciente (queda en sala con el consentimiento informado)');
  }
  const t = templateKey
    ? await templates.latestTemplate(tenantId, templateKey)
    : await templates.defaultTemplateFor(tenantId, a.appointment_type);
  if (!t) throw httpError(400, 'Plantilla de historia clínica inválida');

  const enc = await OcEncounter.create({
    tenant_id: tenantId,
    branch_id: a.branch_id,
    patient_id: a.patient_id,
    appointment_id: a.id,
    professional_id: a.professional_id,
    encounter_type: a.appointment_type,
    template_key: t.key,
    template_version: t.version,
    started_at: new Date(),
    draft_content: {},
    // Valores habituales de una consulta de salud visual; el profesional los cambia.
    draft_rips: { purpose_code: '15', cause_code: '38', diagnosis_type: '01', diagnoses: [] },
    user_type: a.user_type,
    payer_type: a.payer_type,
    payer_name: a.payer_name,
    created_by: userId || null,
  });
  return { encounter: enc, created: true };
}

async function annulmentsFor(tenantId, type, ids) {
  if (!ids.length) return new Map();
  const rows = await OcDocumentAnnulment.findAll({ where: { tenant_id: tenantId, entity_type: type, entity_id: ids } });
  return new Map(rows.map((r) => [r.entity_id, r.get({ plain: true })]));
}

/** Atención completa: borrador o versiones firmadas, fórmulas y órdenes. */
async function get(tenantId, id, branchId = null) {
  associateCore();
  const { User, Branch } = require('../../models');
  const enc = await load(tenantId, id, branchId);
  const [patient, professional, branch, records, prescriptions, exams] = await Promise.all([
    OcPatient.findOne({ where: { id: enc.patient_id, tenant_id: tenantId } }),
    User.findOne({ where: { id: enc.professional_id }, attributes: ['id', 'first_name', 'last_name'] }),
    Branch.findOne({ where: { id: enc.branch_id }, attributes: ['id', 'name'] }),
    OcClinicalRecord.findAll({ where: { tenant_id: tenantId, encounter_id: id }, order: [['version', 'ASC']] }),
    OcPrescription.findAll({ where: { tenant_id: tenantId, encounter_id: id }, order: [['issued_at', 'ASC']] }),
    OcExamOrder.findAll({ where: { tenant_id: tenantId, encounter_id: id }, order: [['created_at', 'ASC']] }),
  ]);
  const annulled = await annulmentsFor(tenantId, 'oc_prescription', prescriptions.map((p) => p.id));
  const plain = enc.get({ plain: true });
  return {
    ...plain,
    template: await templateOf(enc),
    patient: patient ? { ...patient.get({ plain: true }), full_name: patientName(patient) } : null,
    professional_name: fullName(professional),
    branch_name: branch?.name || null,
    records: records.map((r) => recordDto(r)),
    prescriptions: prescriptions.map((p) => {
      const { digital_signature: _s, signature_certificate: _c, ...x } = p.get({ plain: true });
      return { ...x, annulment: annulled.get(p.id) || null, digital_signature_info: require('./digitalSignature.service').summary(p.get({ plain: true })) };
    }),
    exam_orders: exams.map((e) => e.get({ plain: true })),
  };
}

/**
 * Versión firmada para mostrar: integridad (la huella coincide con el
 * contenido y con la versión anterior) y firma digital verificada. Sin el
 * PEM ni la firma en bruto.
 */
function recordDto(r) {
  const x = r.get({ plain: true });
  const payload = {
    encounter_id: x.encounter_id, patient_id: x.patient_id, version: x.version, template_key: x.template_key, template_version: x.template_version,
    content: x.content, rips: x.rips, correction_reason: x.correction_reason, signed_by: x.signed_by, signed_at: new Date(x.signed_at),
    professional_snapshot: x.professional_snapshot, previous_hash: x.previous_hash,
  };
  const intact = sha256(payload) === x.content_hash;
  const { digital_signature: _sig, signature_certificate: _cert, ...rest } = x;
  return { ...rest, integrity_ok: intact, digital_signature_info: require('./digitalSignature.service').summary(x, intact) };
}

/** Historia clínica del paciente: atenciones con su última versión. */
async function listByPatient(tenantId, patientId) {
  const { User } = require('../../models');
  const encs = await OcEncounter.findAll({ where: { tenant_id: tenantId, patient_id: patientId }, order: [['started_at', 'DESC']], limit: 200 });
  const userIds = [...new Set(encs.map((e) => e.professional_id))];
  const users = userIds.length ? await User.findAll({ where: { id: userIds }, attributes: ['id', 'first_name', 'last_name'] }) : [];
  const names = new Map(users.map((u) => [u.id, fullName(u)]));
  const ids = encs.map((e) => e.id);
  const templateNames = new Map();
  for (const e of encs) {
    const k = `${e.template_key}@${e.template_version}`;
    if (!templateNames.has(k)) templateNames.set(k, (await templates.getTemplate(tenantId, e.template_key, e.template_version))?.name || e.template_key);
  }
  const [rxCounts, lastRecords] = ids.length ? await Promise.all([
    OcPrescription.count({ where: { tenant_id: tenantId, encounter_id: ids }, group: ['encounter_id'] }),
    OcClinicalRecord.findAll({ where: { tenant_id: tenantId, encounter_id: ids }, attributes: ['encounter_id', 'version', 'rips'], order: [['version', 'DESC']] }),
  ]) : [[], []];
  const rxBy = new Map((rxCounts || []).map((r) => [r.encounter_id, Number(r.count)]));
  const dxBy = new Map();
  for (const r of lastRecords) if (!dxBy.has(r.encounter_id)) dxBy.set(r.encounter_id, r.rips?.diagnoses?.[0] || null);
  return encs.map((e) => ({
    id: e.id,
    started_at: e.started_at,
    signed_at: e.signed_at,
    status: e.status,
    encounter_type: e.encounter_type,
    template_name: templateNames.get(`${e.template_key}@${e.template_version}`),
    professional_name: names.get(e.professional_id) || null,
    current_version: e.current_version,
    main_diagnosis: dxBy.get(e.id) || e.draft_rips?.diagnoses?.[0] || null,
    prescriptions: rxBy.get(e.id) || 0,
  }));
}

async function saveDraft(tenantId, id, branchId, body) {
  const enc = await load(tenantId, id, branchId);
  if (enc.status !== 'borrador') throw httpError(409, 'La atención ya está firmada: los cambios se hacen como corrección');
  const values = {};
  if (body.content !== undefined) values.draft_content = validateContent(await templateOf(enc), body.content);
  if (body.rips !== undefined) values.draft_rips = validateRips(body.rips);
  if (body.template_key && body.template_key !== enc.template_key) {
    // Cambiar de plantilla antes de firmar: lo diligenciado que no exista en la nueva se pierde.
    const t = await templates.latestTemplate(tenantId, body.template_key);
    if (!t) throw httpError(400, 'Plantilla inválida');
    values.template_key = t.key;
    values.template_version = t.version;
    values.draft_content = validateContent(t, values.draft_content ?? enc.draft_content);
  }
  await enc.update(values);
  return enc;
}

async function insertVersion({ enc, content, ripsData, reason, signer, previous, transaction }) {
  const version = (previous?.version || 0) + 1;
  const signedAt = new Date();
  const payload = {
    encounter_id: enc.id,
    patient_id: enc.patient_id,
    version,
    template_key: enc.template_key,
    template_version: enc.template_version,
    content,
    rips: ripsData,
    correction_reason: reason || null,
    signed_by: signer.snapshot.user_id,
    signed_at: signedAt,
    professional_snapshot: signer.snapshot,
    previous_hash: previous?.content_hash || null,
  };
  // Firma digital de la versión con el certificado de FE de la empresa.
  const hash = sha256(payload);
  const sig = await require('./digitalSignature.service').signHash(enc.tenant_id, hash, signedAt);
  const record = await OcClinicalRecord.create({ tenant_id: enc.tenant_id, ...payload, content_hash: hash, ...sig }, { transaction });
  return record;
}

/** Firma: versión 1 de la historia clínica. Cierra la cita. */
async function sign(tenantId, id, branchId, userId) {
  const signer = await professionals.requireSigner(tenantId, userId);
  return sequelize.transaction(async (transaction) => {
    const enc = await load(tenantId, id, branchId, { lock: transaction });
    if (enc.status !== 'borrador') throw httpError(409, 'La atención ya está firmada o anulada');
    const content = validateContent(await templateOf(enc), enc.draft_content, { forSign: true });
    const ripsData = { ...validateRips(enc.draft_rips, { forSign: true }), user_type: enc.user_type, payer_type: enc.payer_type, payer_name: enc.payer_name };
    const record = await insertVersion({ enc, content, ripsData, signer, previous: null, transaction });
    await enc.update({
      status: 'firmada',
      current_version: 1,
      signed_at: record.signed_at,
      // Quien firma es el profesional de la atención (puede no ser el de la cita).
      professional_id: userId,
      draft_content: content,
      draft_rips: validateRips(enc.draft_rips),
    }, { transaction });
    if (enc.appointment_id) {
      await OcAppointment.update(
        { status: 'atendida', attended_at: record.signed_at },
        { where: { id: enc.appointment_id, tenant_id: tenantId, status: 'en_sala' }, transaction },
      );
    }
    return { encounter: enc, record };
  });
}

/** Corrección: versión nueva con motivo, firmada por un profesional. */
async function correct(tenantId, id, branchId, body, userId) {
  const reason = String(body.reason || '').trim();
  if (reason.length < 5) throw httpError(400, 'Escribe el motivo de la corrección');
  const signer = await professionals.requireSigner(tenantId, userId);
  return sequelize.transaction(async (transaction) => {
    const enc = await load(tenantId, id, branchId, { lock: transaction });
    if (enc.status !== 'firmada') throw httpError(409, enc.status === 'borrador' ? 'La atención aún no está firmada: edita el borrador' : 'La atención está anulada');
    const previous = await OcClinicalRecord.findOne({ where: { tenant_id: tenantId, encounter_id: id }, order: [['version', 'DESC']], transaction });
    const content = validateContent(await templateOf(enc), body.content ?? previous.content, { forSign: true });
    const ripsData = { ...previous.rips, ...validateRips(body.rips ?? previous.rips, { forSign: true }) };
    const record = await insertVersion({ enc, content, ripsData, reason: reason.slice(0, 500), signer, previous, transaction });
    await enc.update({ current_version: record.version, draft_content: content }, { transaction });
    return { encounter: enc, record };
  });
}

/** Anula la atención (borrador o firmada), sus fórmulas y órdenes pendientes. */
async function annul(tenantId, id, branchId, reason, userId) {
  const r = String(reason || '').trim();
  if (r.length < 5) throw httpError(400, 'Escribe el motivo de la anulación');
  return sequelize.transaction(async (transaction) => {
    const enc = await load(tenantId, id, branchId, { lock: transaction });
    if (enc.status === 'anulada') throw httpError(409, 'La atención ya está anulada');
    const now = new Date();
    await enc.update({ status: 'anulada', annulled_at: now, annulled_by: userId, annulled_reason: r.slice(0, 500) }, { transaction });
    const rx = await OcPrescription.findAll({ where: { tenant_id: tenantId, encounter_id: id }, attributes: ['id'], transaction });
    const already = await annulmentsFor(tenantId, 'oc_prescription', rx.map((x) => x.id));
    for (const p of rx) {
      if (already.has(p.id)) continue;
      await OcDocumentAnnulment.create({
        tenant_id: tenantId, entity_type: 'oc_prescription', entity_id: p.id, reason: `Atención anulada: ${r}`.slice(0, 500), annulled_by: userId, annulled_at: now,
      }, { transaction });
    }
    await OcExamOrder.update({ status: 'anulada' }, { where: { tenant_id: tenantId, encounter_id: id, status: 'ordenada' }, transaction });
    // Un borrador anulado deja la cita en sala: se puede abrir otra atención
    // (el índice único por cita ignora las anuladas).
    return enc;
  });
}

// ── Órdenes de ayudas diagnósticas ───────────────────────────────────────────

async function addExamOrder(tenantId, encounterId, branchId, body, userId) {
  const enc = await load(tenantId, encounterId, branchId);
  if (enc.status === 'anulada') throw httpError(409, 'La atención está anulada');
  const type = String(body.exam_type || '');
  if (!rips.codes(rips.EXAM_TYPES).includes(type)) throw httpError(400, 'Tipo de examen inválido');
  const name = String(body.exam_name || '').trim().slice(0, 150) || null;
  if (type === 'otro' && !name) throw httpError(400, 'Escribe el nombre del examen');
  const cups = String(body.cups_code || '').trim().toUpperCase();
  if (cups && !/^[0-9A-Z]{6}$/.test(cups)) throw httpError(400, 'Código CUPS inválido (6 caracteres)');
  const eye = ['OD', 'OI', 'AO'].includes(body.eye) ? body.eye : 'AO';
  return OcExamOrder.create({
    tenant_id: tenantId,
    encounter_id: enc.id,
    patient_id: enc.patient_id,
    exam_type: type,
    exam_name: name,
    cups_code: cups || null,
    eye,
    indication: String(body.indication || '').trim().slice(0, 2000) || null,
    ordered_by: userId || null,
  });
}

async function loadExam(tenantId, id, branchId) {
  const order = await OcExamOrder.findOne({ where: { id, tenant_id: tenantId } });
  if (!order) throw httpError(404, 'Orden no encontrada');
  await load(tenantId, order.encounter_id, branchId); // valida la sede
  return order;
}

async function setExamResult(tenantId, id, branchId, resultText, userId) {
  const order = await loadExam(tenantId, id, branchId);
  if (order.status === 'anulada') throw httpError(409, 'La orden está anulada');
  const text = String(resultText || '').trim();
  if (!text) throw httpError(400, 'Escribe el resultado o la interpretación');
  await order.update({ status: 'con_resultado', result_text: text.slice(0, 10000), result_at: new Date(), result_by: userId || null });
  return order;
}

async function cancelExam(tenantId, id, branchId) {
  const order = await loadExam(tenantId, id, branchId);
  if (order.status !== 'ordenada') throw httpError(409, 'Solo se anula una orden sin resultado');
  await order.update({ status: 'anulada' });
  return order;
}

module.exports = {
  createFromAppointment, get, listByPatient, saveDraft, sign, correct, annul, load,
  addExamOrder, setExamResult, cancelExam, loadExam, annulmentsFor,
};
