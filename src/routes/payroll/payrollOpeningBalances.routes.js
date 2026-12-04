const express = require('express');
const router = express.Router();
const { checkRole } = require('../../middleware/auth');
const ctrl = require('../../controllers/payroll/payrollOpeningBalances.controller');

// Autenticación/tenant/módulo aplicados en server.js. Solo administración y contabilidad.
router.use(checkRole('admin', 'super_admin', 'accountant'));
router.get('/', ctrl.list);
// Importación desde Excel (plantilla con los empleados del año; con errores no importa nada).
const uploadExcel = require('../../middleware/uploadProductsExcel');
const { keepTenantContext } = require('../../middleware/keepTenantContext');
router.get('/import/template', ctrl.importTemplate);
router.post('/import', keepTenantContext(uploadExcel.single('archivo')), ctrl.importFile);
router.put('/', ctrl.save);
router.delete('/:id', ctrl.remove);
router.post('/entry', ctrl.generateEntry);

module.exports = router;
