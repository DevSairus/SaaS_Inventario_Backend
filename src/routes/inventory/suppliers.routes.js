const express = require('express');
const router = express.Router();
const suppliersController = require('../../controllers/inventory/suppliers.controller');
const { checkRole } = require('../../middleware/auth');
const thirdPartyImport = require('../../controllers/thirdPartyImport.controller');
const uploadExcel = require('../../middleware/uploadProductsExcel');
const { keepTenantContext } = require('../../middleware/keepTenantContext');

// INV-4: altas/bajas de proveedores. Contador incluido porque gestiona CxP.
const SUPPLIERS_WRITE_ROLES = ['admin', 'manager', 'warehouse_keeper', 'accountant', 'accounting_assistant', 'super_admin'];

// Rutas de proveedores (autenticación aplicada en index.js principal)
router.get('/import/template', thirdPartyImport.template('suppliers'));
router.post('/import', checkRole(...SUPPLIERS_WRITE_ROLES), keepTenantContext(uploadExcel.single('archivo')), thirdPartyImport.importFile('suppliers'));
// Leer el RUT (PDF o foto) para llenar el formulario de proveedor
// (services/suppliers/rutReader.service.js). No guarda nada.
const uploadRut = require('../../middleware/uploadAttachment');
router.post('/read-rut', checkRole(...SUPPLIERS_WRITE_ROLES), keepTenantContext(uploadRut.single('archivo')), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'Adjunte el RUT (PDF o imagen)' });
    const { readRut } = require('../../services/suppliers/rutReader.service');
    const { Supplier } = require('../../models/inventory');
    const data = await readRut(req.file.buffer, req.file.mimetype, req.file.originalname);
    if (data.supplier.tax_id) {
      const existing = await Supplier.findOne({ where: { tenant_id: req.tenant_id, tax_id: data.supplier.tax_id }, attributes: ['id', 'name', 'is_active'] });
      if (existing) { data.existing_supplier = existing; data.existing = { id: existing.id, name: existing.name, is_active: existing.is_active }; }
    }
    res.json({ success: true, data });
  } catch (error) {
    if (!error.statusCode) require('../../config/logger').error('[read-rut]', error);
    res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : 'No se pudo leer el RUT' });
  }
});
router.get('/', suppliersController.getSuppliers);
router.get('/stats', suppliersController.getSupplierStats);
router.get('/:id', suppliersController.getSupplierById);
router.post('/', checkRole(...SUPPLIERS_WRITE_ROLES), suppliersController.createSupplier);
router.put('/:id', checkRole(...SUPPLIERS_WRITE_ROLES), suppliersController.updateSupplier);
router.patch('/:id/deactivate', checkRole(...SUPPLIERS_WRITE_ROLES), suppliersController.deactivateSupplier);
router.patch('/:id/activate', checkRole(...SUPPLIERS_WRITE_ROLES), suppliersController.activateSupplier);
router.delete('/:id', checkRole(...SUPPLIERS_WRITE_ROLES), suppliersController.deleteSupplier);

module.exports = router;