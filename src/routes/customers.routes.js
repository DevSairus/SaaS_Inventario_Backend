// backend/src/routes/customers.routes.js
const express = require('express');
const router  = express.Router();
const customersController = require('../controllers/sales/customers.controller');
const dianLookup          = require('../controllers/customers/dianLookup.controller');
const { getAvailableAdvancesForCustomer } = require('../controllers/finance/customerAdvances.controller');
const thirdPartyImport    = require('../controllers/thirdPartyImport.controller');
const uploadExcel         = require('../middleware/uploadProductsExcel');
const { keepTenantContext } = require('../middleware/keepTenantContext');

// ── Consulta DIAN (GetAcquirer) con el certificado propio del tenant ────────
router.get('/dian-lookup/availability',          dianLookup.getAvailability);
router.get('/dian-lookup/:documentType/:number', dianLookup.lookup);

// ── Anticipos disponibles del cliente (selector al facturar) ────────────────
router.get('/:id/advances/available', getAvailableAdvancesForCustomer);

// ── Importación desde Excel (plantilla + carga) ────────────────────────────
router.get('/import/template', thirdPartyImport.template('customers'));
router.post('/import', keepTenantContext(uploadExcel.single('archivo')), thirdPartyImport.importFile('customers'));

// ── Leer el RUT (PDF o foto) para llenar el formulario (no guarda) ──────────
// Mismo lector que proveedores (services/suppliers/rutReader.service.js).
const uploadRut = require('../middleware/uploadAttachment');
router.post('/read-rut', keepTenantContext(uploadRut.single('archivo')), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'Adjunte el RUT (PDF o imagen)' });
    const { readRut } = require('../services/suppliers/rutReader.service');
    const { Customer } = require('../models');
    const data = await readRut(req.file.buffer, req.file.mimetype, req.file.originalname, 'customer');
    if (data.customer.tax_id) {
      const existing = await Customer.findOne({ where: { tenant_id: req.tenant_id, tax_id: data.customer.tax_id }, attributes: ['id', 'first_name', 'last_name', 'business_name', 'is_active'] });
      if (existing) {
        const name = existing.business_name || [existing.first_name, existing.last_name].filter(Boolean).join(' ');
        data.existing = { id: existing.id, name, is_active: existing.is_active };
      }
    }
    res.json({ success: true, data });
  } catch (error) {
    if (!error.statusCode) require('../config/logger').error('[customers/read-rut]', error);
    res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : 'No se pudo leer el RUT' });
  }
});

// ── CRUD de clientes ─────────────────────────────────────────────────────────
router.get('/',          customersController.getAll);
router.get('/search',    customersController.search);
router.get('/:id',       customersController.getById);
router.post('/',         customersController.create);
router.put('/:id',       customersController.update);
router.delete('/:id',    customersController.delete);

module.exports = router;