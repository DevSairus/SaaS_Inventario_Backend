// backend/src/services/ophthalmic/professionals.service.js
// Consultorio oftálmico, Fase 2: perfil profesional (oc_professionals).
// Solo un usuario con perfil ACTIVO firma historias clínicas y fórmulas
// (art. 16 del Decreto 1030 de 2007: prescriben optómetras y oftalmólogos).
const { Op } = require('sequelize');
const { OcProfessional, PROFESSIONS } = require('../../models/ophthalmic/OphthalmicModels');
const rips = require('../../data/ophthalmic/ripsCatalogs');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const PROFESSION_LABELS = { optometrist: 'Optómetra', ophthalmologist: 'Oftalmólogo(a)' };
const fullName = (u) => (u ? `${u.first_name || ''} ${u.last_name || ''}`.trim() : null);

// Firma: imagen PNG o JPEG en data URL, hasta ~300 KB.
const SIGNATURE_RE = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/;
const MAX_SIGNATURE = 400 * 1024;

// RDA: cualificación RETHUS (P10 optometría, Q06 oftalmología…). Vacío = la de la profesión.
function rethusCode(body) {
  const code = String(body.rethus_code || '').trim().toUpperCase();
  if (!code) return null;
  if (!/^[A-Z0-9]{2,10}$/.test(code)) throw httpError(400, 'Código RETHUS inválido');
  return code;
}

function toDto(p, user = null, { withSignature = false } = {}) {
  return {
    user_id: p?.user_id || user?.id,
    name: fullName(user),
    role: user?.role || null,
    has_profile: Boolean(p),
    profession: p?.profession || null,
    profession_label: p ? PROFESSION_LABELS[p.profession] : null,
    document_type: p?.document_type || null,
    document_number: p?.document_number || null,
    registration_number: p?.registration_number || null,
    specialty: p?.specialty || null,
    rethus_code: p?.rethus_code || null,
    has_signature: Boolean(p?.signature_image),
    ...(withSignature ? { signature_image: p?.signature_image || null } : {}),
    is_active: p ? p.is_active : false,
  };
}

/** Usuarios activos de la empresa con su perfil (o sin él). */
async function list(tenantId) {
  const { User } = require('../../models');
  const [users, profiles] = await Promise.all([
    User.findAll({
      where: { tenant_id: tenantId, is_active: true, role: { [Op.ne]: 'viewer' } },
      attributes: ['id', 'first_name', 'last_name', 'role'],
      order: [['first_name', 'ASC'], ['last_name', 'ASC']],
    }),
    OcProfessional.findAll({ where: { tenant_id: tenantId } }),
  ]);
  const byUser = new Map(profiles.map((p) => [p.user_id, p]));
  return users.map((u) => toDto(byUser.get(u.id) || null, u));
}

async function get(tenantId, userId, opts = {}) {
  const { User } = require('../../models');
  const user = await User.findOne({ where: { id: userId, tenant_id: tenantId }, attributes: ['id', 'first_name', 'last_name', 'role'] });
  if (!user) throw httpError(404, 'Usuario no encontrado');
  const p = await OcProfessional.findOne({ where: { tenant_id: tenantId, user_id: userId } });
  return toDto(p, user, opts);
}

async function save(tenantId, userId, body) {
  const { User } = require('../../models');
  const user = await User.findOne({ where: { id: userId, tenant_id: tenantId, is_active: true }, attributes: ['id', 'first_name', 'last_name', 'role'] });
  if (!user) throw httpError(404, 'Usuario no encontrado o inactivo');

  if (!PROFESSIONS.includes(body.profession)) throw httpError(400, 'Elige la profesión');
  if (!rips.codes(rips.DOCUMENT_TYPES).includes(body.document_type)) throw httpError(400, 'Tipo de documento inválido');
  const docNumber = String(body.document_number || '').replace(/[\s.-]/g, '').toUpperCase();
  if (!/^[A-Z0-9]{3,20}$/.test(docNumber)) throw httpError(400, 'Número de documento inválido');
  const registration = String(body.registration_number || '').trim().slice(0, 50);
  if (!registration) throw httpError(400, 'El registro profesional es obligatorio');

  const values = {
    profession: body.profession,
    document_type: body.document_type,
    document_number: docNumber,
    registration_number: registration,
    specialty: String(body.specialty || '').trim().slice(0, 100) || null,
    rethus_code: rethusCode(body),
    is_active: body.is_active === undefined ? true : body.is_active === true || body.is_active === 'true',
  };
  // signature_image: undefined = no tocar, null/'' = quitar, data URL = reemplazar.
  if (body.signature_image !== undefined) {
    const sig = body.signature_image ? String(body.signature_image) : null;
    if (sig && (!SIGNATURE_RE.test(sig) || sig.length > MAX_SIGNATURE)) throw httpError(400, 'La firma debe ser una imagen PNG o JPG de máximo 300 KB');
    values.signature_image = sig;
  }

  const existing = await OcProfessional.findOne({ where: { tenant_id: tenantId, user_id: userId } });
  const row = existing ? await existing.update(values) : await OcProfessional.create({ tenant_id: tenantId, user_id: userId, ...values });
  return toDto(row, user);
}

/**
 * Perfil activo de quien firma, o 403. Devuelve también la foto que queda
 * guardada en el registro firmado (nombre, profesión, documento, registro).
 */
async function requireSigner(tenantId, userId) {
  const { User } = require('../../models');
  const [p, user] = await Promise.all([
    OcProfessional.findOne({ where: { tenant_id: tenantId, user_id: userId, is_active: true } }),
    User.findOne({ where: { id: userId, tenant_id: tenantId }, attributes: ['id', 'first_name', 'last_name'] }),
  ]);
  if (!p || !user) throw httpError(403, 'Solo un optómetra u oftalmólogo con perfil profesional activo puede firmar. Configúralo en Consultorio → Configuración → Profesionales.');
  return {
    profile: p,
    snapshot: {
      user_id: user.id,
      name: fullName(user),
      profession: p.profession,
      profession_label: PROFESSION_LABELS[p.profession],
      document_type: p.document_type,
      document_number: p.document_number,
      registration_number: p.registration_number,
      specialty: p.specialty || null,
    },
  };
}

module.exports = { list, get, save, requireSigner, PROFESSION_LABELS };
