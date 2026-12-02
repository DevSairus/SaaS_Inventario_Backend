// backend/src/controllers/ophthalmic/patients.controller.js
// Consultorio oftálmico, Fase 1: pacientes. Ver services/ophthalmic/patients.service.js.
// Los pacientes son de la empresa (no de una sede): se atienden en cualquiera.
const logger = require('../../config/logger');
const audit = require('../../utils/audit');
const service = require('../../services/ophthalmic/patients.service');
const rips = require('../../data/ophthalmic/ripsCatalogs');

const fail = (res, error, fallback) => {
  if (error.status) return res.status(error.status).json({ success: false, message: error.message });
  if (error.name === 'SequelizeUniqueConstraintError') return res.status(409).json({ success: false, message: 'Ya existe un paciente con ese documento' });
  logger.error(`${fallback}:`, error);
  return res.status(500).json({ success: false, message: fallback });
};

// GET /api/ophthalmic/patients?search=&page=&limit=&include_inactive=
const list = async (req, res) => {
  try {
    const { data, pagination } = await service.search(req.tenant_id, {
      search: req.query.search, page: req.query.page, limit: req.query.limit, includeInactive: req.query.include_inactive === 'true',
    });
    res.json({ success: true, data, pagination });
  } catch (error) {
    fail(res, error, 'Error al listar los pacientes');
  }
};

// GET /api/ophthalmic/patients/catalogs -- códigos RIPS para el formulario
const catalogs = (req, res) => {
  res.json({
    success: true,
    data: {
      version: rips.VERSION,
      document_types: rips.DOCUMENT_TYPES,
      user_types: rips.USER_TYPES,
      sexes: rips.SEXES,
      zones: rips.ZONES,
      ethnic_groups: require('../../data/ophthalmic/rdaCatalogs').ETHNIC_GROUPS,
      disability_types: require('../../data/ophthalmic/rdaCatalogs').DISABILITY_TYPES,
      payer_types: rips.PAYER_TYPES,
    },
  });
};

// GET /api/ophthalmic/patients/:id
const get = async (req, res) => {
  try {
    res.json({ success: true, data: await service.get(req.tenant_id, req.params.id) });
  } catch (error) {
    fail(res, error, 'Error al obtener el paciente');
  }
};

// POST /api/ophthalmic/patients
const create = async (req, res) => {
  try {
    const { patient, customerCreated } = await service.create(req.tenant_id, req.body, req.user?.id);
    audit({ tenant_id: req.tenant_id, user_id: req.user?.id, action: 'create', entity: 'oc_patient', entity_id: patient.id, changes: { document: `${patient.document_type} ${patient.document_number}`, customer_created: customerCreated }, req });
    res.status(201).json({ success: true, message: 'Paciente creado', data: patient, customer_created: customerCreated });
  } catch (error) {
    fail(res, error, 'Error al crear el paciente');
  }
};

// PUT /api/ophthalmic/patients/:id
const update = async (req, res) => {
  try {
    const { patient, before } = await service.update(req.tenant_id, req.params.id, req.body);
    const changed = Object.keys(req.body || {}).filter((k) => k in before && String(before[k] ?? '') !== String(patient[k] ?? ''));
    audit({ tenant_id: req.tenant_id, user_id: req.user?.id, action: 'update', entity: 'oc_patient', entity_id: patient.id, changes: { fields: changed }, req });
    res.json({ success: true, message: 'Paciente actualizado', data: patient });
  } catch (error) {
    fail(res, error, 'Error al actualizar el paciente');
  }
};

module.exports = { list, catalogs, get, create, update };
