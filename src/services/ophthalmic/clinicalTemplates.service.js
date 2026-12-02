// backend/src/services/ophthalmic/clinicalTemplates.service.js
// Plantillas de historia clínica: las de fábrica (data/ophthalmic/clinicalTemplates.js)
// más las personalizadas de cada empresa (oc_clinical_templates).
//
// Reglas:
// - Una plantilla de la empresa tiene clave c_… y versiones inmutables: guardar
//   cambios inserta la versión siguiente. Los registros firmados guardan clave +
//   versión, así que se siguen mostrando con la plantilla con que se llenaron.
// - Parte de una plantilla de fábrica (base_key) o de cero. De la base se puede
//   ocultar cualquier campo salvo los obligatorios, renombrar etiquetas y
//   reordenar; los campos propios llevan clave x_… para no chocar nunca con los
//   de fábrica (ni con los que agreguen versiones futuras).
// - replaces_base: la plantilla reemplaza a la de fábrica en las atenciones
//   nuevas (la cita de optometría abre la personalizada).
const { Op } = require('sequelize');
const { OcClinicalTemplate } = require('../../models/ophthalmic/OphthalmicModels');
const builtins = require('../../data/ophthalmic/clinicalTemplates');
const { canonical } = require('./clinicalContent');

const httpError = (status, message) => Object.assign(new Error(message), { status });

const CUSTOM_TYPES = ['text', 'textarea', 'number', 'select', 'date', 'diopter', 'axis', 'va'];
const SECTION_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
const CUSTOM_FIELD_RE = /^x_[a-z0-9_]{1,38}$/;
const MAX_SECTIONS = 40;
const MAX_FIELDS = 60;

const isCustomKey = (key) => typeof key === 'string' && key.startsWith('c_');

const slug = (text) => String(text || '')
  .normalize('NFD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  .slice(0, 30);

const toDef = (row) => ({
  key: row.key,
  version: row.version,
  name: row.name,
  base_key: row.base_key,
  replaces_base: row.replaces_base,
  is_active: row.is_active,
  custom: true,
  sections: row.sections,
});

/** Plantilla exacta (fábrica o empresa) para mostrar o validar un registro. */
async function getTemplate(tenantId, key, version) {
  if (!isCustomKey(key)) return builtins.getTemplate(key, version);
  const row = await OcClinicalTemplate.findOne({ where: { tenant_id: tenantId, key, version } });
  return row ? toDef(row) : null;
}

/** Última versión de cada plantilla de la empresa (activas o todas). */
async function latestCustom(tenantId, { includeInactive = false } = {}) {
  let rows;
  try {
    rows = await OcClinicalTemplate.findAll({ where: { tenant_id: tenantId }, order: [['key', 'ASC'], ['version', 'DESC']] });
  } catch (e) {
    if (e.parent?.code === '42P01') return []; // migración aún no corrida en este schema
    throw e;
  }
  const latest = new Map();
  for (const r of rows) if (!latest.has(r.key)) latest.set(r.key, r);
  return [...latest.values()].filter((r) => includeInactive || r.is_active).map(toDef);
}

/** Plantillas disponibles para una atención nueva. */
async function latestTemplates(tenantId) {
  const custom = await latestCustom(tenantId);
  const replaced = new Set(custom.filter((t) => t.replaces_base && t.base_key).map((t) => t.base_key));
  return [...builtins.latestTemplates().filter((t) => !replaced.has(t.key)), ...custom];
}

async function latestTemplate(tenantId, key) {
  if (!isCustomKey(key)) return builtins.latestTemplate(key);
  const row = await OcClinicalTemplate.findOne({ where: { tenant_id: tenantId, key }, order: [['version', 'DESC']] });
  return row && row.is_active ? toDef(row) : null;
}

/** Plantilla por defecto para un tipo de cita, con el reemplazo de la empresa. */
async function defaultTemplateFor(tenantId, appointmentType) {
  const baseKey = builtins.DEFAULT_BY_APPOINTMENT_TYPE[appointmentType] || 'optometria';
  const custom = await latestCustom(tenantId);
  const replacement = custom.find((t) => t.replaces_base && t.base_key === baseKey);
  return replacement || builtins.latestTemplate(baseKey);
}

// ── Diseño de plantillas (configuración) ────────────────────────────────────

const cleanText = (v, max) => String(v ?? '').trim().slice(0, max);

function customField(input, label) {
  const key = String(input.key || '');
  if (!CUSTOM_FIELD_RE.test(key)) throw httpError(400, `${label}: clave inválida (x_ y minúsculas, números o _)`);
  const type = String(input.type || '');
  if (!CUSTOM_TYPES.includes(type)) throw httpError(400, `${label}: tipo de campo inválido`);
  const name = cleanText(input.label, 120);
  if (!name) throw httpError(400, `${label}: escribe el nombre del campo`);
  const field = { key, label: name, type, custom: true };
  if (input.eyes) field.eyes = true;
  if (input.required) field.required = true;
  if (type === 'select') {
    const options = [...new Set((Array.isArray(input.options) ? input.options : []).map((o) => cleanText(o, 80)).filter(Boolean))];
    if (options.length < 2 || options.length > 30) throw httpError(400, `${name}: una lista necesita entre 2 y 30 opciones`);
    field.options = options;
  }
  if (type === 'number') {
    for (const k of ['min', 'max', 'step']) {
      if (input[k] === undefined || input[k] === null || input[k] === '') continue;
      const n = Number(String(input[k]).replace(',', '.'));
      if (!Number.isFinite(n)) throw httpError(400, `${name}: ${k} inválido`);
      field[k] = n;
    }
    if (field.min !== undefined && field.max !== undefined && field.min > field.max) throw httpError(400, `${name}: el mínimo es mayor que el máximo`);
    if (field.step !== undefined && field.step <= 0) throw httpError(400, `${name}: el paso debe ser mayor que cero`);
    const unit = cleanText(input.unit, 20);
    if (unit) field.unit = unit;
  }
  return field;
}

/**
 * Arma la definición a partir de lo que manda el editor. Los campos de la base
 * se copian de la base (solo cambia la etiqueta si se renombró); los propios se
 * validan. Los obligatorios de la base no se pueden quitar.
 */
function buildSections(base, inputSections) {
  if (!Array.isArray(inputSections) || !inputSections.length) throw httpError(400, 'La plantilla necesita al menos una sección');
  if (inputSections.length > MAX_SECTIONS) throw httpError(400, `Máximo ${MAX_SECTIONS} secciones`);
  const baseFields = new Map();
  for (const s of base?.sections || []) for (const f of s.fields) baseFields.set(f.key, f);

  const seenSections = new Set();
  const seenFields = new Set();
  const sections = inputSections.map((sec, i) => {
    const key = String(sec?.key || '');
    if (!SECTION_KEY_RE.test(key)) throw httpError(400, `Sección ${i + 1}: clave inválida`);
    if (seenSections.has(key)) throw httpError(400, `Sección repetida: ${key}`);
    seenSections.add(key);
    const title = cleanText(sec.title, 100);
    if (!title) throw httpError(400, `Sección ${i + 1}: escribe el título`);
    const list = Array.isArray(sec.fields) ? sec.fields : [];
    if (list.length > MAX_FIELDS) throw httpError(400, `${title}: máximo ${MAX_FIELDS} campos`);
    const fields = list.map((f, j) => {
      const fk = String(f?.key || '');
      if (seenFields.has(fk)) throw httpError(400, `Campo repetido: ${fk}`);
      seenFields.add(fk);
      if (baseFields.has(fk)) {
        const copy = { ...baseFields.get(fk) };
        const renamed = cleanText(f.label, 120);
        if (renamed && renamed !== copy.label) copy.label = renamed;
        return copy;
      }
      return customField(f, `${title}, campo ${j + 1}`);
    });
    if (!fields.length) throw httpError(400, `${title}: la sección no tiene campos`);
    return { key, title, fields };
  });

  const missing = [...baseFields.values()].filter((f) => f.required && !seenFields.has(f.key)).map((f) => f.label);
  if (missing.length) throw httpError(400, `No se pueden quitar los campos obligatorios: ${missing.join(', ')}`);
  return sections;
}

/** Lista para la configuración: fábrica + empresa (con inactivas). */
async function designs(tenantId) {
  const custom = await latestCustom(tenantId, { includeInactive: true });
  const counts = custom.length
    ? await OcClinicalTemplate.count({ where: { tenant_id: tenantId, key: { [Op.in]: custom.map((t) => t.key) } }, group: ['key'] })
    : [];
  const versions = new Map((counts || []).map((c) => [c.key, Number(c.count)]));
  return {
    builtin: builtins.latestTemplates().map((t) => ({
      ...t,
      replaced_by: custom.find((c) => c.is_active && c.replaces_base && c.base_key === t.key)?.key || null,
    })),
    custom: custom.map((t) => ({ ...t, versions: versions.get(t.key) || 1 })),
    field_types: CUSTOM_TYPES,
  };
}

// jsonb reordena las claves: se compara en forma canónica.
const sameDefinition = (a, b) => canonical(a) === canonical(b);

/**
 * Guarda una plantilla de la empresa: crea la clave (nueva) o inserta la
 * versión siguiente (existente). Si nada cambió, devuelve la vigente.
 */
async function save(tenantId, body, userId) {
  const name = cleanText(body?.name, 120);
  if (!name) throw httpError(400, 'Escribe el nombre de la plantilla');
  let key = body?.key ? String(body.key) : null;
  let previous = null;
  if (key) {
    if (!isCustomKey(key)) throw httpError(400, 'Las plantillas de fábrica no se editan: personalízala para crear una copia de la empresa');
    previous = await OcClinicalTemplate.findOne({ where: { tenant_id: tenantId, key }, order: [['version', 'DESC']] });
    if (!previous) throw httpError(404, 'Plantilla no encontrada');
  }
  const baseKey = previous ? previous.base_key : (body?.base_key || null);
  const base = baseKey ? builtins.latestTemplate(baseKey) : null;
  if (baseKey && !base) throw httpError(400, 'Plantilla base inválida');
  const sections = buildSections(base, body?.sections);
  const replacesBase = Boolean(base && body?.replaces_base);

  if (previous) {
    const unchanged = sameDefinition(previous.sections, sections) && previous.name === name && previous.replaces_base === replacesBase;
    if (unchanged) return { template: toDef(previous), created: false };
  } else {
    const root = `c_${slug(baseKey && replacesBase ? baseKey : name) || 'plantilla'}`.slice(0, 34);
    key = root;
    for (let i = 2; await OcClinicalTemplate.count({ where: { tenant_id: tenantId, key } }); i += 1) key = `${root}_${i}`;
  }

  if (replacesBase) {
    // Una sola plantilla de la empresa reemplaza a cada base.
    const others = await latestCustom(tenantId);
    const clash = others.find((t) => t.key !== key && t.replaces_base && t.base_key === baseKey);
    if (clash) throw httpError(409, `«${clash.name}» ya reemplaza a esa plantilla de fábrica. Quítale el reemplazo primero.`);
  }

  const row = await OcClinicalTemplate.create({
    tenant_id: tenantId,
    key,
    version: (previous?.version || 0) + 1,
    base_key: baseKey,
    replaces_base: replacesBase,
    name,
    sections,
    is_active: true,
    created_by: userId || null,
  });
  if (previous) await OcClinicalTemplate.update({ is_active: true }, { where: { tenant_id: tenantId, key } });
  return { template: toDef(row), created: true };
}

/** Activa o retira una plantilla de la empresa para atenciones nuevas. */
async function setActive(tenantId, key, active) {
  if (!isCustomKey(key)) throw httpError(400, 'Plantilla inválida');
  const latest = await OcClinicalTemplate.findOne({ where: { tenant_id: tenantId, key }, order: [['version', 'DESC']] });
  if (!latest) throw httpError(404, 'Plantilla no encontrada');
  if (active && latest.replaces_base) {
    const others = await latestCustom(tenantId);
    const clash = others.find((t) => t.key !== key && t.replaces_base && t.base_key === latest.base_key);
    if (clash) throw httpError(409, `«${clash.name}» ya reemplaza a esa plantilla de fábrica`);
  }
  await OcClinicalTemplate.update({ is_active: Boolean(active) }, { where: { tenant_id: tenantId, key } });
  return toDef({ ...latest.get({ plain: true }), is_active: Boolean(active) });
}

module.exports = {
  getTemplate, latestTemplates, latestTemplate, defaultTemplateFor, designs, save, setActive,
  buildSections, isCustomKey, CUSTOM_TYPES,
};
