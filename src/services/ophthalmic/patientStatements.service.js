// backend/src/services/ophthalmic/patientStatements.service.js
// Antecedentes manifestados por el paciente: problemas de salud, alergias,
// medicamentos que toma y antecedentes familiares. Son lo que reporta el RDA
// paciente ($enviar-rda-paciente). Cada cambio es una versión nueva (la tabla
// es de solo inserción, como la historia clínica firmada).
//
// "Sin antecedentes" se registra guardando la lista vacía con la casilla
// confirmada: el RDA la envía como "nilknown" (el paciente no declara).
const { OcPatientStatement, OcPatient } = require('../../models/ophthalmic/OphthalmicModels');
const cat = require('../../data/ophthalmic/rdaCatalogs');
const { sha256, CIE10_RE } = require('./clinicalContent');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const MAX_ITEMS = 30;
const txt = (v, max) => String(v ?? '').trim().slice(0, max);

function cie10(code, label) {
  const c = txt(code, 8).toUpperCase().replace('.', '');
  if (!c) return null;
  if (!CIE10_RE.test(c)) throw httpError(400, `${label}: código CIE-10 inválido (${code})`);
  return c;
}

const list = (v) => (Array.isArray(v) ? v.slice(0, MAX_ITEMS) : []);

/** Normaliza y valida lo que manda la pantalla. */
function normalize(body) {
  const src = body && typeof body === 'object' ? body : {};
  const problems = list(src.problems).map((p, i) => {
    const text = txt(p?.text, 250);
    const code = cie10(p?.code, `Problema ${i + 1}`);
    if (!text && !code) return null;
    return { code, text: text || null };
  }).filter(Boolean);
  const allergies = list(src.allergies).map((a, i) => {
    const text = txt(a?.text, 250);
    if (!text) return null;
    const type = String(a?.type || '');
    if (!cat.codes(cat.ALLERGY_TYPES).includes(type)) throw httpError(400, `Alergia ${i + 1}: elige el tipo`);
    return { type, text };
  }).filter(Boolean);
  const medications = list(src.medications).map((m) => {
    const text = txt(m?.text, 250);
    if (!text) return null;
    return { text, dosage: txt(m?.dosage, 250) || null };
  }).filter(Boolean);
  const family = list(src.family).map((f, i) => {
    const text = txt(f?.text, 250);
    const code = cie10(f?.code, `Antecedente familiar ${i + 1}`);
    if (!text && !code) return null;
    const relationship = String(f?.relationship || '');
    if (!cat.codes(cat.FAMILY_RELATIONSHIPS).includes(relationship)) throw httpError(400, `Antecedente familiar ${i + 1}: elige el parentesco`);
    return { relationship, code, text: text || null };
  }).filter(Boolean);
  return { problems, allergies, medications, family };
}

async function latest(tenantId, patientId) {
  try {
    return await OcPatientStatement.findOne({ where: { tenant_id: tenantId, patient_id: patientId }, order: [['version', 'DESC']] });
  } catch (e) {
    if (e.parent?.code === '42P01') return null;
    throw e;
  }
}

/** Guarda una versión nueva si algo cambió. Devuelve { statement, created }. */
async function save(tenantId, patientId, body, { encounterId = null, userId = null } = {}) {
  const patient = await OcPatient.findOne({ where: { id: patientId, tenant_id: tenantId }, attributes: ['id'] });
  if (!patient) throw httpError(404, 'Paciente no encontrado');
  const data = normalize(body);
  const hash = sha256(data);
  const prev = await latest(tenantId, patientId);
  if (prev && prev.content_hash === hash) return { statement: prev, created: false };
  const statement = await OcPatientStatement.create({
    tenant_id: tenantId,
    patient_id: patientId,
    encounter_id: encounterId,
    version: (prev?.version || 0) + 1,
    data,
    content_hash: hash,
    created_by: userId,
  });
  return { statement, created: true };
}

const dto = (s) => (s ? { id: s.id, version: s.version, encounter_id: s.encounter_id, created_at: s.created_at, ...s.data } : null);

module.exports = { normalize, latest, save, dto };
