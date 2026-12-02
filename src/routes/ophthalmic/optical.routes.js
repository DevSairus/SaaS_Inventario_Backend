// backend/src/routes/ophthalmic/optical.routes.js
// Óptica del consultorio. Base: /api/optical (server.js: auth + tenant +
// branch + requireModule('ophthalmic_optical'), que a su vez exige el consultorio).
const express = require('express');
const router = express.Router();
const { requirePermission } = require('../../middleware/requirePermission');
const c = require('../../controllers/ophthalmic/optical.controller');

const canCatalog = requirePermission('optical.catalog');
const canOrder = requirePermission('optical.orders.write');
const canLab = requirePermission('optical.lab_purchases');
const canQc = requirePermission('optical.qc');
const canDeliver = requirePermission('optical.delivery');

router.get('/settings', c.getSettings);
router.put('/settings', requirePermission('ophthalmic.settings'), c.saveSettings);

router.get('/labs', c.listLabs);
router.put('/labs/:supplierId', canLab, c.saveLab);

router.get('/catalog', c.listCatalog);
router.post('/catalog', canCatalog, c.createProduct);
router.put('/catalog/:productId/profile', canCatalog, c.saveProfile);

router.get('/orders', c.listOrders);
router.get('/orders/:id', c.getOrder);
router.post('/orders', canOrder, c.createOrder);
router.put('/orders/:id', canOrder, c.updateOrder);
router.post('/orders/:id/approve', canOrder, c.approveOrder);
router.post('/orders/:id/deposits', canOrder, c.addDeposit);
router.post('/orders/:id/lab-order', canLab, c.orderToLab);
router.post('/orders/:id/received', canLab, c.markReceived);
router.post('/orders/:id/qc', canQc, c.inspect);
router.post('/orders/:id/deliver', canDeliver, c.deliver);
router.post('/orders/:id/cancel', canOrder, c.cancelOrder);
// Fase 5: aviso "gafas listas", acta en PDF y posventa.
router.post('/orders/:id/notify-ready', canOrder, c.notifyReady);
router.get('/orders/:id/delivery-pdf', c.deliveryPdf);

const canWarranty = requirePermission('optical.warranty');
router.get('/incidents', c.listIncidents);
router.get('/incidents/:id', c.getIncident);
router.post('/incidents', canWarranty, c.createIncident);
router.put('/incidents/:id', canWarranty, c.updateIncident);
router.post('/incidents/:id/actions', canWarranty, c.incidentAction);
router.post('/incidents/:id/resolve', canWarranty, c.resolveIncident);
router.post('/incidents/:id/close', canWarranty, c.closeIncident);

module.exports = router;
