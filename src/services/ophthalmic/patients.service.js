// backend/src/services/ophthalmic/patients.service.js
// Consultorio oftálmico, Fase 1: pacientes (oc_patients, migración 2026113002).
//
// El paciente guarda los datos del objeto "usuarios" del RIPS (códigos en
// data/ophthalmic/ripsCatalogs.js) y queda ligado a un cliente de Ventas
// (customers) cuando su documento tiene equivalente DIAN: ese cliente es el
// que se factura en la Fase 3 y el que firma el habeas data con el flujo de
// consentimientos que ya existe (services/legal/consent.service.js). Si ya
// hay un cliente con ese documento se liga a él sin tocar sus datos.
const { Op } = require('sequelize');
const { sequelize } = require('../../config/database');
const { OcPatient, OcAppointment, associateCore } = require('../../models/ophthalmic/OphthalmicModels');
const rips = require('../../data/ophthalmic/ripsCatalogs');
const rda = require('../../data/ophthalmic/rdaCatalogs');
const { DIVIPOLA_CITIES_BY_CODE, DIVIPOLA_DEPARTMENTS_BY_CODE } = require('../../data/divipola-colombia');

const httpError = (status, message) => Object.assign(new Error(message), { status });

const text = (v, max) => {
  const s = String(v ?? '').trim().replace(/\s+/g, ' ');
  return s ? s.slice(0, max) : null;
};
const upper = (v, max) => text(v, max)?.toUpperCase() || null;
const DOCUMENT_CODES = rips.codes(rips.DOCUMENT_TYPES);
const USER_TYPE_CODES = rips.codes(rips.USER_TYPES);
const SEX_CODES = rips.codes(rips.SEXES);
const ZONE_CODES = rips.codes(rips.ZONES);

/** Edad cumplida en años a la fecha `on` ('YYYY-MM-DD'). */
function ageOn(birthDate, on = new Date().toISOString().slice(0, 10)) {
  const [by, bm, bd] = String(birthDate).split('-').map(Number);
  const [y, m, d] = String(on).split('-').map(Number);
  return y - by - ((m < bm || (m === bm && d < bd)) ? 1 : 0);
}

const fullName = (p) => [p.first_name, p.second_name, p.first_last_name, p.second_last_name].filter(Boolean).join(' ');

/** Normaliza y valida la ficha. `partial` = actualización (solo lo que llega). */
function parse(body, { partial = false } = {}) {
  const has = (k) => !partial || body[k] !== undefined;
  const v = {};

  if (has('document_type')) {
    if (!DOCUMENT_CODES.includes(body.document_type)) throw httpError(400, 'Tipo de documento inválido');
    v.document_type = body.document_type;
  }
  if (has('document_number')) {
    const n = String(body.document_number ?? '').replace(/[\s.-]/g, '').toUpperCase();
    if (!/^[A-Z0-9]{3,20}$/.test(n)) throw httpError(400, 'Número de documento inválido (3 a 20 letras o dígitos)');
    v.document_number = n;
  }
  for (const [k, label] of [['first_name', 'El primer nombre'], ['first_last_name', 'El primer apellido']]) {
    if (has(k)) {
      v[k] = upper(body[k], 60);
      if (!v[k]) throw httpError(400, `${label} es obligatorio`);
    }
  }
  if (has('second_name')) v.second_name = upper(body.second_name, 60);
  if (has('second_last_name')) v.second_last_name = upper(body.second_last_name, 60);

  if (has('birth_date')) {
    const b = text(body.birth_date, 10);
    if (!b || !/^\d{4}-\d{2}-\d{2}$/.test(b) || Number.isNaN(Date.parse(b))) throw httpError(400, 'Fecha de nacimiento inválida');
    if (b > new Date().toISOString().slice(0, 10)) throw httpError(400, 'La fecha de nacimiento no puede ser futura');
    if (b < '1900-01-01') throw httpError(400, 'Fecha de nacimiento inválida');
    v.birth_date = b;
  }
  if (has('sex')) {
    if (!SEX_CODES.includes(body.sex)) throw httpError(400, 'Sexo inválido');
    v.sex = body.sex;
  }
  if (has('user_type')) {
    const t = body.user_type || '12';
    if (!USER_TYPE_CODES.includes(t)) throw httpError(400, 'Tipo de usuario inválido');
    v.user_type = t;
  }
  for (const k of ['residence_country', 'origin_country']) {
    if (has(k)) {
      const c = String(body[k] || 'CO').toUpperCase();
      if (!/^[A-Z]{2}$/.test(c)) throw httpError(400, 'País inválido');
      v[k] = c;
    }
  }
  if (has('residence_city_code')) {
    const c = text(body.residence_city_code, 5);
    if (c && !DIVIPOLA_CITIES_BY_CODE[c]) throw httpError(400, 'Municipio de residencia inválido');
    v.residence_city_code = c;
  }
  if (has('residence_zone')) {
    const z = text(body.residence_zone, 2);
    if (z && !ZONE_CODES.includes(z)) throw httpError(400, 'Zona de residencia inválida');
    v.residence_zone = z;
  }
  if (has('disability')) v.disability = body.disability === true || body.disability === 'true';
  // RDA: pertenencia étnica y tipo de discapacidad con los códigos del Ministerio.
  if (has('ethnicity')) {
    const e = String(body.ethnicity || '99');
    if (!rda.codes(rda.ETHNIC_GROUPS).includes(e)) throw httpError(400, 'Pertenencia étnica inválida');
    v.ethnicity = e;
  }
  if (has('disability_type')) {
    const d = body.disability_type ? String(body.disability_type) : null;
    if (d && !rda.codes(rda.DISABILITY_TYPES).includes(d)) throw httpError(400, 'Tipo de discapacidad inválido');
    v.disability_type = d;
    v.disability = Boolean(d && d !== '08');
  }

  if (has('email')) {
    const e = text(body.email, 150)?.toLowerCase() || null;
    if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw httpError(400, 'Correo inválido');
    v.email = e;
  }
  for (const [k, max] of [['phone', 30], ['mobile', 30], ['address', 250], ['occupation', 100], ['insurer_name', 150],
    ['guardian_name', 150], ['guardian_document', 30], ['guardian_relationship', 50], ['guardian_phone', 30]]) {
    if (has(k)) v[k] = text(body[k], max);
  }
  if (has('notes')) v.notes = text(body.notes, 2000);

  // Residente en Colombia: el municipio es obligatorio en el RIPS.
  const country = v.residence_country ?? body.residence_country;
  if (!partial && (country || 'CO') === 'CO' && !v.residence_city_code) {
    throw httpError(400, 'El municipio de residencia es obligatorio para residentes en Colombia');
  }
  return v;
}

/** Avisos que no bloquean: menor sin acompañante, sin celular, etc. */
function warningsFor(p) {
  const w = [];
  if (p.birth_date && ageOn(p.birth_date) < 18 && !p.guardian_name) w.push('Paciente menor de edad sin acompañante o responsable registrado.');
  if (!p.mobile && !p.phone) w.push('Sin teléfono: no se le podrán enviar recordatorios.');
  if (!p.customer_id) w.push('Sin cliente para facturar: el tipo de documento no tiene equivalente DIAN. Se elige el cliente al cobrar.');
  return w;
}

function toDto(p) {
  const plain = p.get ? p.get({ plain: true }) : p;
  const city = plain.residence_city_code ? DIVIPOLA_CITIES_BY_CODE[plain.residence_city_code] : null;
  return {
    ...plain,
    full_name: fullName(plain),
    age: plain.birth_date ? ageOn(plain.birth_date) : null,
    residence_city_name: city?.name || null,
    residence_department_code: city?.department_code || null,
    residence_department_name: city ? DIVIPOLA_DEPARTMENTS_BY_CODE[city.department_code]?.name || null : null,
    warnings: warningsFor(plain),
  };
}

/**
 * Cliente que se factura: el que ya tenga ese documento o uno nuevo con los
 * datos del paciente. null si el documento no tiene equivalente DIAN.
 */
async function findOrCreateCustomer(tenantId, p, transaction) {
  const dian = rips.DIAN_BY_DOCUMENT[p.document_type];
  if (!dian) return { customer: null, created: false };
  const { Customer } = require('../../models');
  const existing = await Customer.findOne({ where: { tenant_id: tenantId, tax_id: p.document_number }, transaction });
  if (existing) return { customer: existing, created: false };

  const { pendingFields } = require('../accounting/thirdPartySetup.service');
  const city = p.residence_city_code ? DIVIPOLA_CITIES_BY_CODE[p.residence_city_code] : null;
  const customer = await Customer.create({
    tenant_id: tenantId,
    customer_type: 'individual',
    first_name: [p.first_name, p.second_name].filter(Boolean).join(' '),
    last_name: [p.first_last_name, p.second_last_name].filter(Boolean).join(' ') || null,
    tax_id: p.document_number,
    document_type: dian,
    email: p.email || null,
    phone: p.phone || null,
    mobile: p.mobile || null,
    address: p.address || null,
    city_code: city?.code || null,
    city: city?.name || null,
    state: city ? DIVIPOLA_DEPARTMENTS_BY_CODE[city.department_code]?.name || null : null,
    ...pendingFields(),
  }, { transaction });
  return { customer, created: true };
}

async function search(tenantId, { search: q = '', page = 1, limit = 25, includeInactive = false } = {}) {
  const where = { tenant_id: tenantId };
  if (!includeInactive) where.is_active = true;
  const term = String(q || '').trim();
  if (term) {
    const words = term.split(/\s+/).slice(0, 4);
    where[Op.and] = words.map((w) => ({
      [Op.or]: [
        { document_number: { [Op.iLike]: `${w.replace(/[.\s-]/g, '')}%` } },
        { first_name: { [Op.iLike]: `${w}%` } },
        { second_name: { [Op.iLike]: `${w}%` } },
        { first_last_name: { [Op.iLike]: `${w}%` } },
        { second_last_name: { [Op.iLike]: `${w}%` } },
        { mobile: { [Op.iLike]: `%${w}%` } },
      ],
    }));
  }
  const lim = Math.min(Math.max(parseInt(limit, 10) || 25, 1), 100);
  const pg = Math.max(parseInt(page, 10) || 1, 1);
  const { rows, count } = await OcPatient.findAndCountAll({
    where,
    order: [['first_last_name', 'ASC'], ['first_name', 'ASC']],
    limit: lim,
    offset: (pg - 1) * lim,
  });
  return { data: rows.map(toDto), pagination: { page: pg, limit: lim, total: count, pages: Math.max(1, Math.ceil(count / lim)) } };
}

async function get(tenantId, id) {
  associateCore();
  const { Customer, User } = require('../../models');
  const p = await OcPatient.findOne({
    where: { id, tenant_id: tenantId },
    include: [{ model: Customer, as: 'customer', required: false, attributes: ['id', 'first_name', 'last_name', 'tax_id', 'habeas_data_status', 'habeas_data_at'] }],
  });
  if (!p) throw httpError(404, 'Paciente no encontrado');
  const appointments = await OcAppointment.findAll({
    where: { tenant_id: tenantId, patient_id: id },
    include: [{ model: User, as: 'professional', attributes: ['id', 'first_name', 'last_name'] }],
    order: [['scheduled_at', 'DESC']],
    limit: 20,
  });
  return { ...toDto(p), appointments: appointments.map((a) => a.get({ plain: true })) };
}

async function create(tenantId, body, userId) {
  const values = parse(body || {});
  const dup = await OcPatient.findOne({ where: { tenant_id: tenantId, document_type: values.document_type, document_number: values.document_number } });
  if (dup) throw httpError(409, `Ya existe un paciente con ${values.document_type} ${values.document_number}`);

  const { patient, customerCreated, customer } = await sequelize.transaction(async (transaction) => {
    const { customer: c, created } = await findOrCreateCustomer(tenantId, values, transaction);
    const row = await OcPatient.create({ tenant_id: tenantId, ...values, customer_id: c?.id || null, created_by: userId || null }, { transaction });
    return { patient: row, customerCreated: created, customer: c };
  });
  if (customerCreated) {
    const { notifyNewThirdParty } = require('../accounting/thirdPartySetup.service');
    notifyNewThirdParty(tenantId, 'customer', customer).catch(() => {});
  }
  return { patient: toDto(patient), customerCreated };
}

async function update(tenantId, id, body) {
  const p = await OcPatient.findOne({ where: { id, tenant_id: tenantId } });
  if (!p) throw httpError(404, 'Paciente no encontrado');
  const values = parse(body || {}, { partial: true });
  if (body?.is_active !== undefined) values.is_active = body.is_active === true || body.is_active === 'true';

  const docType = values.document_type ?? p.document_type;
  const docNumber = values.document_number ?? p.document_number;
  if (docType !== p.document_type || docNumber !== p.document_number) {
    const dup = await OcPatient.findOne({ where: { tenant_id: tenantId, document_type: docType, document_number: docNumber, id: { [Op.ne]: id } } });
    if (dup) throw httpError(409, `Ya existe un paciente con ${docType} ${docNumber}`);
  }
  const country = values.residence_country ?? p.residence_country;
  const city = values.residence_city_code !== undefined ? values.residence_city_code : p.residence_city_code;
  if (country === 'CO' && !city) throw httpError(400, 'El municipio de residencia es obligatorio para residentes en Colombia');

  const before = p.get({ plain: true });
  await sequelize.transaction(async (transaction) => {
    // Un paciente que no tenía cliente (p. ej. llegó con certificado de nacido
    // vivo y ya tiene registro civil) se liga al actualizar el documento.
    if (!p.customer_id) {
      const { customer } = await findOrCreateCustomer(tenantId, { ...before, ...values }, transaction);
      if (customer) values.customer_id = customer.id;
    }
    await p.update(values, { transaction });
  });
  return { patient: toDto(p), before };
}

module.exports = { search, get, create, update, ageOn, fullName, toDto };
