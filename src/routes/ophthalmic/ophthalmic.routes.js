// backend/src/routes/ophthalmic/ophthalmic.routes.js
// Consultorio oftálmico. Base: /api/ophthalmic (server.js: auth + tenant +
// branch + requireModule('ophthalmic_clinic')).
//
// Fase 0: configuración por sede. Fase 1: pacientes, agenda y admisión.
// Fase 2: atención, historia clínica, fórmulas y ayudas diagnósticas.
// Fase 3: tarifas y cobro de la consulta. Las fases siguientes (RIPS) se montan aquí.
// La óptica irá en su propio router con requireModule('ophthalmic_optical').
const express = require('express');
const router = express.Router();
const { requirePermission } = require('../../middleware/requirePermission');
const settings = require('../../controllers/ophthalmic/clinicSettings.controller');

// Leer la configuración de la sede: cualquier usuario del módulo (las fases
// siguientes la necesitan para la fórmula y la factura).
router.get('/settings', settings.getSettings);
router.get('/settings/options', settings.getOptions);
router.get('/settings/branches', settings.listBranches);
router.put('/settings', requirePermission('ophthalmic.settings'), settings.saveSettings);
// Agendamiento en línea (enlace público /citas/:slug)
const onlineBooking = require('../../controllers/ophthalmic/onlineBooking.controller');
router.get('/online-booking', requirePermission('ophthalmic.settings'), onlineBooking.getConfig);
router.put('/online-booking', requirePermission('ophthalmic.settings'), onlineBooking.saveConfig);
router.get('/online-booking/qr.png', requirePermission('ophthalmic.settings'), onlineBooking.qr);

// ── Fase 1: pacientes ──
// Ver la ficha (datos demográficos, no la historia clínica): cualquier
// usuario del módulo. Crear y editar: ophthalmic.patients.write.
const patients = require('../../controllers/ophthalmic/patients.controller');
router.get('/patients/catalogs', patients.catalogs);
router.get('/patients', patients.list);
router.get('/patients/:id', patients.get);
router.post('/patients', requirePermission('ophthalmic.patients.write'), patients.create);
router.put('/patients/:id', requirePermission('ophthalmic.patients.write'), patients.update);

// ── Fase 1: agenda y admisión ──
const appts = require('../../controllers/ophthalmic/appointments.controller');
const canSchedule = requirePermission('ophthalmic.appointments.write');
router.get('/appointments/professionals', appts.professionals);
router.get('/appointments', appts.list);
router.post('/appointments', canSchedule, appts.create);
router.patch('/appointments/:id/confirm', canSchedule, appts.confirm);
router.patch('/appointments/:id/reschedule', canSchedule, appts.reschedule);
router.patch('/appointments/:id/cancel', canSchedule, appts.cancel);
router.patch('/appointments/:id/no-show', canSchedule, appts.noShow);
router.patch('/appointments/:id/admit', canSchedule, appts.admit);
router.post('/appointments/:id/whatsapp', canSchedule, appts.whatsapp);

// ── Fase 5: controles por vencer (recordatorio por WhatsApp o tarea en CRM) ──
const rxReminders = require('../../controllers/ophthalmic/rxReminders.controller');
router.get('/rx-reminders', rxReminders.list);
router.post('/rx-reminders/:prescriptionId', canSchedule, rxReminders.send);
// Cierre manual (sin historia clínica en Pitbox); con la Fase 2 la firma de la atención la cierra sola.
router.patch('/appointments/:id/attend', requirePermission('ophthalmic.clinical.write'), appts.attend);

// ── Fase 2: atención clínica, historia clínica, fórmulas y ayudas diagnósticas ──
const clinical = require('../../controllers/ophthalmic/clinical.controller');
const canRead = requirePermission('ophthalmic.clinical.read');
const canWrite = requirePermission('ophthalmic.clinical.write');
router.get('/clinical/catalogs', clinical.catalogs);
router.get('/clinical/templates/:key/:version', clinical.getTemplate);
router.get('/clinical/template-designs', requirePermission('ophthalmic.settings'), clinical.templateDesigns);
router.post('/clinical/template-designs', requirePermission('ophthalmic.settings'), clinical.saveTemplateDesign);
router.patch('/clinical/template-designs/:key/active', requirePermission('ophthalmic.settings'), clinical.setTemplateActive);

router.get('/professionals/me', clinical.myProfessional);
router.get('/professionals', requirePermission('ophthalmic.settings'), clinical.listProfessionals);
router.get('/professionals/:userId', requirePermission('ophthalmic.settings'), clinical.getProfessional);
router.put('/professionals/:userId', requirePermission('ophthalmic.settings'), clinical.saveProfessional);

router.get('/patients/:id/clinical-history', canRead, clinical.history);
router.get('/patients/:id/access-log', requirePermission('ophthalmic.settings'), clinical.accessLog);

router.post('/encounters', canWrite, clinical.createEncounter);
router.get('/encounters/:id', canRead, clinical.getEncounter);
router.put('/encounters/:id/draft', canWrite, clinical.saveDraft);
router.post('/encounters/:id/sign', canWrite, clinical.sign);
router.get('/encounters/:id/pdf', canRead, clinical.encounterSummaryPdf);

// RDA (Resumen Digital de Atención, Res. 1888 de 2025)
const rdaCtl = require('../../controllers/ophthalmic/rda.controller');
router.get('/rda/catalogs', rdaCtl.catalogs);
router.get('/rda/config', requirePermission('ophthalmic.settings'), rdaCtl.getConfig);
router.put('/rda/config', requirePermission('ophthalmic.settings'), rdaCtl.saveConfig);
router.post('/rda/config/test', requirePermission('ophthalmic.settings'), rdaCtl.testConnection);
router.get('/rda/documents', canRead, rdaCtl.list);
router.get('/rda/documents/:docId/json', canRead, rdaCtl.downloadJson);
router.post('/rda/documents/:docId/send', canWrite, rdaCtl.send);
router.get('/encounters/:id/rda', canRead, rdaCtl.forEncounter);
router.post('/encounters/:id/rda', canWrite, rdaCtl.generate);
router.get('/patients/:id/statement', canRead, rdaCtl.getStatement);
router.put('/encounters/:id/statement', canWrite, rdaCtl.saveStatement);
router.post('/encounters/:id/corrections', canWrite, clinical.correct);
router.post('/encounters/:id/annul', requirePermission('ophthalmic.clinical.annul'), clinical.annulEncounter);

router.post('/encounters/:id/prescriptions', requirePermission('ophthalmic.prescriptions.write'), clinical.issuePrescription);
router.get('/prescriptions/:id/pdf', canRead, clinical.prescriptionPdf);
router.post('/prescriptions/:id/annul', requirePermission('ophthalmic.clinical.annul'), clinical.annulPrescription);

router.post('/encounters/:id/exam-orders', canWrite, clinical.addExam);
router.patch('/exam-orders/:id/result', canWrite, clinical.examResult);
router.patch('/exam-orders/:id/cancel', canWrite, clinical.cancelExam);

// ── Fase 3: tarifas y cobro de la consulta ──
const charges = require('../../controllers/ophthalmic/charges.controller');
const canBill = requirePermission('ophthalmic.billing');
router.get('/tariffs', charges.listTariffs);
router.get('/tariffs/products', requirePermission('ophthalmic.settings'), charges.serviceProducts);
router.post('/tariffs/defaults', requirePermission('ophthalmic.settings'), charges.createDefaults);
router.put('/tariffs/:type', requirePermission('ophthalmic.settings'), charges.setTariff);
router.get('/appointments/:id/charge', canBill, charges.preview);
router.post('/appointments/:id/charge', canBill, charges.charge);
router.get('/charges', canBill, charges.list);

// ── Fase 6: RIPS, factura en salud, pagadores, radicación y glosas ──
const ripsCtrl = require('../../controllers/ophthalmic/rips.controller');
const canRips = requirePermission('ophthalmic.rips');
router.get('/rips/catalogs', ripsCtrl.catalogs);
router.get('/contracts', ripsCtrl.listContracts);
router.post('/contracts', canRips, ripsCtrl.saveContract);
router.put('/contracts/:id', canRips, ripsCtrl.saveContract);
router.get('/rips/config', canRips, ripsCtrl.getConfig);
router.put('/rips/config', canRips, ripsCtrl.saveConfig);
router.post('/rips/config/test', canRips, ripsCtrl.testConfig);
router.get('/rips/invoices', canRips, ripsCtrl.listInvoices);
router.get('/rips/invoices/:saleId', canRips, ripsCtrl.getInvoice);
router.post('/rips/invoices/:saleId/generate', canRips, ripsCtrl.generate);
router.post('/rips/invoices/:saleId/adjustment', canRips, ripsCtrl.adjustment);
router.post('/rips/invoices/:saleId/glosas', canRips, ripsCtrl.createGlosa);
router.post('/rips/glosas/:id/respond', canRips, ripsCtrl.respondGlosa);
router.get('/rips/documents/:id/json', canRips, ripsCtrl.downloadJson);
router.post('/rips/documents/:id/send', canRips, ripsCtrl.send);
router.post('/rips/documents/:id/filing', canRips, ripsCtrl.filing);
router.get('/rips/cuv/:cuv', canRips, ripsCtrl.lookupCuv);

module.exports = router;
