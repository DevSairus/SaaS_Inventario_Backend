// backend/src/routes/tenant.routes.js
const express = require('express');
const router = express.Router();
const multer = require('multer');
const {
  getTenantConfig,
  updateTenantConfig,
  uploadLogo,
  deleteLogo
} = require('../controllers/tenant.controller');
const { getLabelPrinting, updateLabelPrinting } = require('../controllers/labelPrinting.controller');
const { checkRole } = require('../middleware/auth');

// Configurar multer para subida de imágenes
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024 // 5MB máximo
  },
  fileFilter: (req, file, cb) => {
    const allowedTypes = ['image/jpeg', 'image/png', 'image/jpg', 'image/webp'];
    if (allowedTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Tipo de archivo no permitido. Solo se permiten imágenes JPG, PNG o WEBP'));
    }
  }
});

// Rutas (autenticación y tenant aplicados en server.js)

// Obtener configuración del tenant
router.get('/config', getTenantConfig);

// Actualizar configuración del tenant
// Editar la configuración de la empresa (datos, logo, impuestos, IVA,
// porcentajes de negocio): solo Administrador y Gerente. Antes cualquier
// usuario autenticado podía guardar; los demás roles la ven en solo lectura.
const CONFIG_WRITE_ROLES = ['admin', 'manager', 'super_admin'];

router.put('/config', checkRole(...CONFIG_WRITE_ROLES), updateTenantConfig);

// Leer el RUT de la empresa para su perfil tributario (Ajustes → Impuestos).
// No guarda: devuelve los campos y el usuario guarda la configuración.
const uploadRut = require('../middleware/uploadAttachment');
const { keepTenantContext } = require('../middleware/keepTenantContext');
router.post('/read-rut', checkRole(...CONFIG_WRITE_ROLES), keepTenantContext(uploadRut.single('archivo')), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'Adjunte el RUT (PDF o imagen)' });
    const { readRut } = require('../services/suppliers/rutReader.service');
    const { Tenant } = require('../models');
    const tenant = await Tenant.findByPk(req.tenant_id, { attributes: ['tax_id'] });
    const data = await readRut(req.file.buffer, req.file.mimetype, req.file.originalname, 'tenant', { tax_id: tenant?.tax_id });
    res.json({ success: true, data });
  } catch (error) {
    if (!error.statusCode) require('../config/logger').error('[tenant/read-rut]', error);
    res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : 'No se pudo leer el RUT' });
  }
});

// Perfiles de impresión de etiquetas: leerlos cualquiera (para imprimir),
// editarlos solo gestión (labelPrinting.controller.js).
router.get('/label-printing', getLabelPrinting);
router.put('/label-printing', checkRole('admin', 'manager'), updateLabelPrinting);

// Subir logo
router.post('/logo', checkRole(...CONFIG_WRITE_ROLES), upload.single('logo'), uploadLogo);

// Eliminar logo
router.delete('/logo', checkRole(...CONFIG_WRITE_ROLES), deleteLogo);

module.exports = router;