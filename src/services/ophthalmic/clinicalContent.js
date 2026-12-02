// backend/src/services/ophthalmic/clinicalContent.js
// Validación del contenido de la historia clínica contra su plantilla
// (data/ophthalmic/clinicalTemplates.js), validación de los datos RIPS de la
// consulta y hash canónico para el encadenamiento de versiones firmadas.
const crypto = require('crypto');
const rips = require('../../data/ophthalmic/ripsCatalogs');

const httpError = (status, message) => Object.assign(new Error(message), { status });

// Agudeza visual: Snellen (20/20, 6/6), decimal (0,8 / 1.0), logMAR (-0.1 a 1.3
// con signo), cuenta dedos, movimiento de manos, percibe luz, no percibe luz.
const VA_RE = /^(\d{1,3}\/\d{1,3}(\s*[+-]\d)?|[01]([.,]\d{1,2})?|-?0?[.,]\d{1,2}|CD\s*\d+(\s*(m|cm|mts?))?|CD|MM|PL|NPL|PPL)$/i;

const isEmpty = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

function checkScalar(field, raw, label) {
  if (isEmpty(raw)) return null;
  switch (field.type) {
    case 'text':
      return String(raw).trim().slice(0, 500);
    case 'textarea':
      return String(raw).trim().slice(0, 10000);
    case 'select': {
      const v = String(raw);
      if (!field.options.includes(v)) throw httpError(400, `${label}: opción inválida`);
      return v;
    }
    case 'va': {
      const v = String(raw).trim().toUpperCase();
      if (!VA_RE.test(v)) throw httpError(400, `${label}: agudeza visual inválida (ej. 20/20, 0,8, CD 1 m, MM, PL, NPL)`);
      return v;
    }
    case 'diopter': {
      const n = Number(String(raw).replace(',', '.'));
      const min = field.min ?? -30;
      const max = field.max ?? 30;
      if (!Number.isFinite(n) || n < min || n > max) throw httpError(400, `${label}: debe estar entre ${min} y ${max}`);
      if (Math.abs(n * 4 - Math.round(n * 4)) > 1e-9) throw httpError(400, `${label}: debe ir en pasos de 0,25`);
      return Math.round(n * 100) / 100;
    }
    case 'date': {
      const v = String(raw).trim().slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) throw httpError(400, `${label}: fecha inválida`);
      return v;
    }
    case 'axis': {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0 || n > 180) throw httpError(400, `${label}: eje entero entre 0 y 180`);
      return n;
    }
    case 'number': {
      const n = Number(String(raw).replace(',', '.'));
      if (!Number.isFinite(n)) throw httpError(400, `${label}: número inválido`);
      if (field.min !== undefined && n < field.min) throw httpError(400, `${label}: mínimo ${field.min}`);
      if (field.max !== undefined && n > field.max) throw httpError(400, `${label}: máximo ${field.max}`);
      return n;
    }
    default:
      throw httpError(500, `Tipo de campo desconocido: ${field.type}`);
  }
}

/**
 * Normaliza el contenido según la plantilla: descarta claves que no son de la
 * plantilla y valida tipos. Con `forSign`, exige los obligatorios.
 */
function validateContent(template, content, { forSign = false } = {}) {
  const src = content && typeof content === 'object' ? content : {};
  const out = {};
  const missing = [];
  for (const section of template.sections) {
    for (const field of section.fields) {
      const raw = src[field.key];
      if (field.eyes) {
        const od = checkScalar(field, raw?.od, `${field.label} OD`);
        const oi = checkScalar(field, raw?.oi, `${field.label} OI`);
        if (od !== null || oi !== null) out[field.key] = { od, oi };
        if (forSign && field.required && (od === null || oi === null)) missing.push(`${field.label} (ambos ojos)`);
      } else {
        const v = checkScalar(field, raw, field.label);
        if (v !== null) out[field.key] = v;
        if (forSign && field.required && v === null) missing.push(field.label);
      }
    }
  }
  if (missing.length) throw httpError(400, `Para firmar falta: ${missing.join(', ')}`);
  return out;
}

// CIE-10: letra + 2 dígitos + opcional 1-2 caracteres (H521, H52.1, H5210, Z010).
const CIE10_RE = /^[A-Z]\d{2}(\.?[0-9A-Z]{1,2})?$/;
// CUPS: 6 caracteres alfanuméricos (890207, 95A001...).
const CUPS_RE = /^[0-9A-Z]{6}$/;

/** Datos RIPS de la consulta. Con `forSign` exige los que el RIPS pide. */
function validateRips(input, { forSign = false } = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const out = {};
  const missing = [];

  const cups = String(src.cups_code || '').trim().toUpperCase();
  if (cups && !CUPS_RE.test(cups)) throw httpError(400, 'Código CUPS inválido (6 caracteres)');
  out.cups_code = cups || null;
  out.authorization_number = String(src.authorization_number || '').trim().slice(0, 30) || null;

  const purpose = src.purpose_code ? String(src.purpose_code) : null;
  if (purpose && !rips.codes(rips.CONSULT_PURPOSES).includes(purpose)) throw httpError(400, 'Finalidad de la consulta inválida');
  out.purpose_code = purpose;
  const cause = src.cause_code ? String(src.cause_code) : null;
  if (cause && !rips.codes(rips.CONSULT_CAUSES).includes(cause)) throw httpError(400, 'Causa de la atención inválida');
  out.cause_code = cause;
  const dxType = src.diagnosis_type ? String(src.diagnosis_type) : null;
  if (dxType && !rips.codes(rips.DIAGNOSIS_TYPES).includes(dxType)) throw httpError(400, 'Tipo de diagnóstico inválido');
  out.diagnosis_type = dxType;

  const list = Array.isArray(src.diagnoses) ? src.diagnoses : [];
  out.diagnoses = [];
  for (const d of list.slice(0, 4)) {
    const code = String(d?.code || '').trim().toUpperCase().replace('.', '');
    if (!code) continue;
    if (!CIE10_RE.test(code)) throw httpError(400, `Código CIE-10 inválido: ${d.code}`);
    if (out.diagnoses.some((x) => x.code === code)) continue;
    out.diagnoses.push({ code, description: String(d?.description || '').trim().slice(0, 250) || null });
  }

  if (forSign) {
    if (!out.cups_code) missing.push('código CUPS de la consulta');
    if (!out.purpose_code) missing.push('finalidad');
    if (!out.cause_code) missing.push('causa de la atención');
    if (!out.diagnoses.length) missing.push('diagnóstico principal (CIE-10)');
    if (!out.diagnosis_type) missing.push('tipo de diagnóstico principal');
    if (missing.length) throw httpError(400, `Para firmar falta (RIPS): ${missing.join(', ')}`);
  }
  return out;
}

/** JSON con claves ordenadas: el mismo objeto da siempre el mismo hash. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value instanceof Date ? value.toISOString() : value);
}

const sha256 = (value) => crypto.createHash('sha256').update(canonical(value)).digest('hex');

module.exports = { validateContent, validateRips, canonical, sha256, VA_RE, CIE10_RE, CUPS_RE };
