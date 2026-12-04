const express = require('express');
const router = express.Router();
const multer = require('multer');

const chartOfAccountsCtrl = require('../../controllers/accounting/chartOfAccounts.controller');
const journalEntriesCtrl = require('../../controllers/accounting/journalEntries.controller');
const accountMappingsCtrl = require('../../controllers/accounting/accountMappings.controller');
const reportsCtrl = require('../../controllers/accounting/financialReports.controller');
const libroDiarioCtrl = require('../../controllers/accounting/libroDiario.controller');
const libroMayorCtrl = require('../../controllers/accounting/libroMayor.controller');
const libroAuxiliarCtrl = require('../../controllers/accounting/libroAuxiliar.controller');
const libroIvaCtrl = require('../../controllers/accounting/libroIva.controller');
const fiscalPeriodsCtrl = require('../../controllers/accounting/fiscalPeriods.controller');
const accountingHealthCtrl = require('../../controllers/accounting/accountingHealth.controller');
const agingReportCtrl = require('../../controllers/accounting/agingReport.controller');
const withholdingReportCtrl = require('../../controllers/accounting/withholdingReport.controller');
const withholdingPracticedCtrl = require('../../controllers/accounting/withholdingPracticed.controller');
const taxClassificationCtrl = require('../../controllers/accounting/taxClassification.controller');
const cashFlowIndirectCtrl = require('../../controllers/accounting/cashFlowIndirect.controller');
const openingBalancesCtrl = require('../../controllers/accounting/openingBalances.controller');
const fixedAssetsCtrl = require('../../controllers/accounting/fixedAssets.controller');
const loansCtrl = require('../../controllers/accounting/loans.controller');
const bankAccountsCtrl = require('../../controllers/accounting/bankAccounts.controller');
const roundingAdjustmentCtrl = require('../../controllers/accounting/roundingAdjustment.controller');
const thirdPartySetupCtrl = require('../../controllers/accounting/thirdPartySetup.controller');
const bankImportCtrl = require('../../controllers/accounting/bankImport.controller');
const bankReconciliationCtrl = require('../../controllers/accounting/bankReconciliation.controller');
const exogenaCtrl = require('../../controllers/accounting/exogena.controller');
const accountMigrationsCtrl = require('../../controllers/accounting/accountMigrations.controller');
const icaCtrl = require('../../controllers/accounting/ica.controller');
const simple2593Ctrl = require('../../controllers/accounting/simple2593.controller');
const deferredRevenueCtrl = require('../../controllers/accounting/deferredRevenue.controller');
const ivaProrrateoCtrl = require('../../controllers/accounting/ivaProrrateo.controller');
const { checkRole, denyRoles } = require('../../middleware/auth');
// Acciones que el auxiliar contable no hace (contabilizar, cerrar, estructura del plan).
const notAssistant = denyRoles('accounting_assistant');

// Operaciones reservadas al personal de contabilidad (el router ya admite
// también a manager, ver server.js).
const accountingStaff = checkRole('admin', 'super_admin', 'accountant');

// Extracto bancario: mismo límite/patrón de multer que invoiceImport.routes.js.
const uploadStatement = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
});

// Plan de cuentas
router.get('/chart-of-accounts', chartOfAccountsCtrl.list);
// Importación del plan de cuentas desde Excel (services/accounting/chartImport.service.js)
const chartImportCtrl = require('../../controllers/accounting/chartImport.controller');
const { keepTenantContext } = require('../../middleware/keepTenantContext');
const uploadChartExcel = require('../../middleware/uploadProductsExcel');
router.get('/chart-of-accounts/import/template', accountingStaff, chartImportCtrl.template);
router.post('/chart-of-accounts/import', accountingStaff, notAssistant, keepTenantContext(uploadChartExcel.single('archivo')), chartImportCtrl.importFile);
router.get('/chart-of-accounts/niif-rubros', chartOfAccountsCtrl.niifRubros);
router.post('/chart-of-accounts', notAssistant, chartOfAccountsCtrl.create);
router.put('/chart-of-accounts/:id', notAssistant, chartOfAccountsCtrl.update);
router.delete('/chart-of-accounts/:id', notAssistant, chartOfAccountsCtrl.remove);

// Asientos contables
router.get('/third-parties', journalEntriesCtrl.searchThirdParties);
router.get('/journal-entries', journalEntriesCtrl.list);
router.get('/journal-entries/:id', journalEntriesCtrl.getById);
router.post('/journal-entries', journalEntriesCtrl.create);
router.put('/journal-entries/:id', journalEntriesCtrl.update);
router.patch('/journal-entries/:id/post', notAssistant, journalEntriesCtrl.post);
router.patch('/journal-entries/:id/void', notAssistant, journalEntriesCtrl.void);
router.patch('/journal-entries/:id/reverse', notAssistant, journalEntriesCtrl.reverse);
router.patch('/journal-entries/:id/lines/:lineId/account', accountingStaff, notAssistant, journalEntriesCtrl.changeLineAccount);

// Migración de movimientos de una cuenta a otra (solo contabilidad)
router.get('/account-migrations', accountingStaff, accountMigrationsCtrl.list);
router.get('/account-migrations/third-parties', accountingStaff, accountMigrationsCtrl.thirdParties);
router.post('/account-migrations/preview', accountingStaff, accountMigrationsCtrl.preview);
router.post('/account-migrations', accountingStaff, notAssistant, accountMigrationsCtrl.execute);

// ICA por municipio: configuración, pre-liquidación y causación (escritura solo contabilidad)
router.get('/ica/config', icaCtrl.getConfig);
router.post('/ica/municipalities', accountingStaff, icaCtrl.createMunicipality);
router.put('/ica/municipalities/:id', accountingStaff, icaCtrl.updateMunicipality);
router.delete('/ica/municipalities/:id', accountingStaff, icaCtrl.deleteMunicipality);
router.put('/ica/municipalities/:id/activities', accountingStaff, icaCtrl.setActivities);
router.put('/ica/branches', accountingStaff, icaCtrl.assignBranches);
router.get('/ica/report', icaCtrl.report);
router.get('/ica/settlements', icaCtrl.listSettlements);
router.post('/ica/settlements', accountingStaff, icaCtrl.createSettlement);

// Prorrateo del IVA descontable (art. 490 E.T.): cálculo y ajuste en borrador
router.get('/iva-prorrateo', ivaProrrateoCtrl.report);
router.post('/iva-prorrateo', accountingStaff, ivaProrrateoCtrl.createEntry);
router.patch('/ica/settlements/:id/void', accountingStaff, icaCtrl.voidSettlement);

// Ingresos diferidos (anualidades, semestralidades): lista y amortización manual
router.get('/deferred-revenues', deferredRevenueCtrl.list);
router.post('/deferred-revenues/amortize', accountingStaff, deferredRevenueCtrl.amortize);

// Formulario 2593 — Recibo electrónico del SIMPLE (cálculo por bimestre; escritura solo contabilidad)
router.get('/simple-2593', simple2593Ctrl.get);
router.get('/simple-2593/receipts', simple2593Ctrl.list);
router.get('/simple-2593/export', simple2593Ctrl.exportExcel);
router.put('/simple-2593', accountingStaff, simple2593Ctrl.save);
router.post('/simple-2593/present', accountingStaff, simple2593Ctrl.present);
router.post('/simple-2593/reopen', accountingStaff, notAssistant, simple2593Ctrl.reopen);

// Terceros nuevos pendientes de revisión contable (3.2)
router.get('/third-parties/pending-setup', thirdPartySetupCtrl.listPending);
router.post('/third-parties/:kind/:id/configured', accountingStaff, thirdPartySetupCtrl.markConfigured);

// Ajuste al peso (5.1): configuración y bitácora
router.get('/rounding-adjustment/config', roundingAdjustmentCtrl.getConfig);
router.put('/rounding-adjustment/config', accountingStaff, roundingAdjustmentCtrl.updateConfig);
router.get('/rounding-adjustments', roundingAdjustmentCtrl.list);

// Mapeo de eventos -> cuentas
router.get('/account-mappings', accountMappingsCtrl.list);
router.post('/account-mappings', notAssistant, accountMappingsCtrl.create);
router.put('/account-mappings/:event_type', notAssistant, accountMappingsCtrl.upsert);
router.delete('/account-mappings/:event_type', notAssistant, accountMappingsCtrl.remove);
router.get('/account-mappings/:event_type/audit', accountMappingsCtrl.auditHistory);

// Períodos fiscales (cierre/reapertura)
router.get('/fiscal-periods', fiscalPeriodsCtrl.list);
router.patch('/fiscal-periods/:id/close', notAssistant, fiscalPeriodsCtrl.close);
router.patch('/fiscal-periods/:id/reopen', notAssistant, fiscalPeriodsCtrl.reopen);

// Cierre de ejercicio (año completo, traslada resultado a patrimonio)
router.patch('/fiscal-years/:year/close', notAssistant, fiscalPeriodsCtrl.closeYear);

// Reportes financieros
router.get('/reports/trial-balance', reportsCtrl.trialBalance);
// Balance de comprobación con saldos, niveles, cuadre y detalle por tercero
// (services/accounting/trialBalanceDetail.service.js).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const tbParams = (q) => {
  if (!DATE_RE.test(String(q.from || '')) || !DATE_RE.test(String(q.to || ''))) return 'from y to son obligatorios (YYYY-MM-DD)';
  for (const k of ['branch_id', 'third_party_id', 'account_id']) if (q[k] && !UUID_RE.test(String(q[k]))) return `${k} inválido`;
  return null;
};
router.get('/reports/trial-balance/detail', async (req, res) => {
  const bad = tbParams(req.query);
  if (bad) return res.status(400).json({ success: false, message: bad });
  try {
    const { trialBalanceDetail } = require('../../services/accounting/trialBalanceDetail.service');
    const data = await trialBalanceDetail(req.tenant_id, { from: req.query.from, to: req.query.to, branchId: req.query.branch_id, thirdPartyId: req.query.third_party_id });
    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error al generar el balance de comprobación', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
});
// Cuadre por tercero: contabilidad vs. Cuentas por Cobrar / por Pagar
// (services/accounting/thirdPartyReconciliation.service.js). type=customer|supplier.
router.get('/reports/third-party-reconciliation', async (req, res) => {
  try {
    const { reconcile } = require('../../services/accounting/thirdPartyReconciliation.service');
    const data = await reconcile(req, req.query.type === 'supplier' ? 'supplier' : 'customer');
    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error al generar el cuadre por tercero', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
});
router.get('/reports/trial-balance/third-parties', async (req, res) => {
  const bad = tbParams(req.query) || (!req.query.account_id ? 'account_id es obligatorio' : null);
  if (bad) return res.status(400).json({ success: false, message: bad });
  try {
    const { accountByThirdParty } = require('../../services/accounting/trialBalanceDetail.service');
    const data = await accountByThirdParty(req.tenant_id, { accountId: req.query.account_id, from: req.query.from, to: req.query.to, branchId: req.query.branch_id });
    res.json({ success: true, data });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : 'Error al generar el detalle por tercero', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
});
router.get('/reports/balance-general', reportsCtrl.balanceGeneral);
router.get('/reports/income-statement', reportsCtrl.incomeStatement);
// Resultado contable por proyecto (dimensión de proyecto en las líneas, módulo Proyectos).
router.get('/reports/projects', async (req, res) => {
  try {
    const { projectLedgerSummary } = require('../../services/accounting/projectAccounting.service');
    const data = await projectLedgerSummary(req.tenant_id, {
      from: req.query.from, to: req.query.to, projectId: req.query.project_id, includeDrafts: req.query.include_drafts === 'true',
    });
    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error al generar el resultado por proyecto', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
});

// Exportación Excel / PDF de los reportes financieros (Fase 1 del plan de informes contables)
router.get('/reports/trial-balance/export', reportsCtrl.trialBalanceExport);
router.get('/reports/balance-general/export', reportsCtrl.balanceGeneralExport);
router.get('/reports/income-statement/export', reportsCtrl.incomeStatementExport);

// Libro Diario (Fase 2 del plan de informes contables)
router.get('/reports/libro-diario', libroDiarioCtrl.libroDiario);
router.get('/reports/libro-diario/export', libroDiarioCtrl.libroDiarioExport);

// Libro Mayor por cuenta (Fase 3 del plan de informes contables)
router.get('/reports/libro-mayor/:account_id', libroMayorCtrl.libroMayor);
router.get('/reports/libro-mayor/:account_id/export', libroMayorCtrl.libroMayorExport);

// Libro Auxiliar por tercero + Libro de IVA (Fase 4 del plan de informes contables)
router.get('/reports/libro-auxiliar', libroAuxiliarCtrl.libroAuxiliar);
router.get('/reports/libro-auxiliar/export', libroAuxiliarCtrl.libroAuxiliarExport);
router.get('/reports/libro-iva', libroIvaCtrl.libroIva);
router.get('/reports/libro-iva/export', libroIvaCtrl.libroIvaExport);

// ── Fase 5 del plan de informes contables (sección 4.2 del análisis) ──

// Salud Contable: expone journalIntegrity.service.js (huecos, borradores
// pendientes, consistencia) que antes solo consultaba el asistente de IA.
router.get('/health', accountingHealthCtrl.summary);
router.post('/health/missing-entries/generate-all', accountingHealthCtrl.generateAllMissingEntries);
router.post('/health/missing-entries/:source_type/:source_id/generate', accountingHealthCtrl.generateMissingEntry);

// Antigüedad de cartera (clientes) y cuentas por pagar (proveedores).
router.get('/reports/aging', agingReportCtrl.aging);
router.get('/reports/aging/export', agingReportCtrl.agingExport);

// Balance de comprobación comparativo (período actual vs. anterior).
router.get('/reports/trial-balance-comparativo', reportsCtrl.trialBalanceComparative);
router.get('/reports/trial-balance-comparativo/export', reportsCtrl.trialBalanceComparativeExport);

// Certificado / reporte de retenciones (ReteFuente, ReteICA) practicadas por clientes.
router.get('/reports/retenciones', withholdingReportCtrl.withholding);
router.get('/reports/retenciones/export', withholdingReportCtrl.withholdingExport);
// Retenciones practicadas por el tenant a proveedores, por concepto (soporte F350 / certificados).
// Clasificación tributaria de compras (concepto de retención por categoría /
// excepciones por producto) — pantalla del contador.
router.get('/tax-classification', taxClassificationCtrl.overview);
router.get('/tax-classification/lines', taxClassificationCtrl.lines);
router.put('/tax-classification/categories', taxClassificationCtrl.saveCategories);
router.get('/tax-classification/products', taxClassificationCtrl.products);
router.put('/tax-classification/products', taxClassificationCtrl.saveProducts);
router.get('/reports/retenciones-practicadas', withholdingPracticedCtrl.withholdingPracticed);
router.get('/reports/retenciones-practicadas/export', withholdingPracticedCtrl.withholdingPracticedExport);

// Estado de Flujo de Efectivo — método indirecto, derivado de los asientos.
router.get('/reports/cashflow-indirecto', cashFlowIndirectCtrl.cashFlowIndirect);
router.get('/reports/cashflow-indirecto/export', cashFlowIndirectCtrl.cashFlowIndirectExport);

// Estados financieros NIIF para Pymes: financial-position | comprehensive-income | equity-changes
const niifStatementsCtrl = require('../../controllers/accounting/niifStatements.controller');
router.get('/reports/niif-package/pdf', niifStatementsCtrl.packagePdf);
router.put('/reports/niif-notes/:year/:key', accountingStaff, niifStatementsCtrl.saveNoteText);
router.put('/reports/niif-signatures/:year', accountingStaff, niifStatementsCtrl.saveSignatures);
router.get('/reports/niif/:report', niifStatementsCtrl.report);
router.get('/reports/niif/:report/export', niifStatementsCtrl.export);

// Mediciones NIIF de cierre: receivable_impairment | inventory_nrv | fx_remeasurement
const niifMeasurementsCtrl = require('../../controllers/accounting/niifMeasurements.controller');
router.get('/niif-measurements', niifMeasurementsCtrl.history);
router.get('/niif-measurements/trm', niifMeasurementsCtrl.trm);
router.post('/niif-measurements/:kind/preview', niifMeasurementsCtrl.preview);
router.post('/niif-measurements/:kind/apply', accountingStaff, niifMeasurementsCtrl.apply);
router.post('/niif-measurements/:id/reverse', accountingStaff, niifMeasurementsCtrl.reverse);

// Conciliación fiscal (soporte del formato 2516) e insumos del impuesto diferido
const fiscalReconCtrl = require('../../controllers/accounting/fiscalReconciliation.controller');
router.get('/fiscal-reconciliation/:year/esf', fiscalReconCtrl.esf);
router.get('/fiscal-reconciliation/:year/eri', fiscalReconCtrl.eri);
router.get('/fiscal-reconciliation/:year/export', fiscalReconCtrl.export);
router.get('/fiscal-reconciliation/:year/settings', fiscalReconCtrl.getSettings);
router.put('/fiscal-reconciliation/:year/settings', accountingStaff, fiscalReconCtrl.saveSettings);
router.get('/fiscal-reconciliation/:year/adjustments', fiscalReconCtrl.listAdjustments);
router.post('/fiscal-reconciliation/:year/adjustments', accountingStaff, fiscalReconCtrl.createAdjustment);
router.post('/fiscal-reconciliation/:year/adjustments/copy-previous', accountingStaff, fiscalReconCtrl.copyPrevious);
router.delete('/fiscal-reconciliation/adjustments/:id', accountingStaff, fiscalReconCtrl.deleteAdjustment);

// Saldos iniciales (cartera/CxP/cuentas/inventario al arrancar con Pitbox)
router.get('/opening-balances', openingBalancesCtrl.list);
router.post('/opening-balances/receivable', openingBalancesCtrl.createReceivable);
router.post('/opening-balances/payable', openingBalancesCtrl.createPayable);
router.post('/opening-balances/account', openingBalancesCtrl.createAccount);
router.post('/opening-balances/inventory', openingBalancesCtrl.createInventory);
router.get('/opening-balances/bridge-status', openingBalancesCtrl.getBridgeStatus);
router.post('/opening-balances/bridge-status/close', notAssistant, openingBalancesCtrl.closeBridge);
router.post('/opening-balances/:id/void', openingBalancesCtrl.voidOpeningBalance);
router.post('/opening-balances/:id/payments', openingBalancesCtrl.registerPayment);

// Activos Fijos y Depreciación (Fase 1 del plan de Contabilidad Pitbox).
// '/report' y '/run-depreciation' van ANTES de '/:id' para que Express no
// los capture como si "report"/"run-depreciation" fueran un :id.
router.get('/fixed-assets/report', fixedAssetsCtrl.report);
router.get('/fixed-assets/config', fixedAssetsCtrl.config);
router.get('/fixed-assets/fiscal-report', fixedAssetsCtrl.fiscalReport);
router.post('/fixed-assets/run-depreciation', fixedAssetsCtrl.runDepreciation);
router.get('/fixed-assets', fixedAssetsCtrl.list);
router.get('/fixed-assets/:id', fixedAssetsCtrl.getById);
router.post('/fixed-assets', fixedAssetsCtrl.create);
router.put('/fixed-assets/:id', fixedAssetsCtrl.update);
router.post('/fixed-assets/:id/dispose', fixedAssetsCtrl.dispose);
router.post('/fixed-assets/:id/change-estimate', fixedAssetsCtrl.changeEstimate);
router.post('/fixed-assets/:id/impairments', fixedAssetsCtrl.impair);
router.post('/fixed-assets/:id/usage', fixedAssetsCtrl.usage);

// Créditos y Amortización (Fase 2 del plan de Contabilidad Pitbox).
// '/report' va ANTES de '/:id' por la misma razón que en fixed-assets.
router.get('/loans/report', loansCtrl.report);
router.get('/loans', loansCtrl.list);
router.get('/loans/:id', loansCtrl.getById);
router.post('/loans/preview', loansCtrl.preview);
router.post('/loans', loansCtrl.create);
router.post('/loans/:id/installments/:installmentId/pay', loansCtrl.payInstallment);

// Conciliación Bancaria (Fase 3 del plan de Contabilidad Pitbox).
// Rutas de importación/conciliación anidadas bajo '/bank-accounts/:id/...'
// van ANTES de '/:id' con PUT, por la misma razón que en fixed-assets/loans.
router.get('/bank-accounts', bankAccountsCtrl.list);
router.post('/bank-accounts', bankAccountsCtrl.create);
router.get('/bank-accounts/:id', bankAccountsCtrl.getById);
router.put('/bank-accounts/:id', bankAccountsCtrl.update);

router.post('/bank-accounts/:id/import/preview', uploadStatement.single('file'), bankImportCtrl.preview);
router.post('/bank-accounts/:id/import', uploadStatement.single('file'), bankImportCtrl.runImport);

router.get('/bank-accounts/:id/reconciliation', bankReconciliationCtrl.view);
router.post('/bank-accounts/:id/reconciliation/run-auto-match', bankReconciliationCtrl.runAutoMatch);
router.post('/bank-accounts/:id/reconciliation/:txId/match', bankReconciliationCtrl.matchManually);
router.post('/bank-accounts/:id/reconciliation/:txId/unmatch', bankReconciliationCtrl.unmatch);
router.post('/bank-accounts/:id/reconciliation/:txId/ignore', bankReconciliationCtrl.ignore);

// Información Exógena DIAN (Fase 4 del plan de Contabilidad Pitbox).
// '/manual-records' va ANTES de '/formats/:code' por la misma razón que en
// fixed-assets/loans/bank-accounts.
router.get('/exogena/manual-records', exogenaCtrl.listManualRecords);
router.post('/exogena/manual-records', exogenaCtrl.createManualRecord);
router.put('/exogena/manual-records/:id', exogenaCtrl.updateManualRecord);
router.delete('/exogena/manual-records/:id', exogenaCtrl.deleteManualRecord);

router.get('/exogena/shareholders', exogenaCtrl.listShareholders);
router.post('/exogena/shareholders', exogenaCtrl.createShareholder);
router.put('/exogena/shareholders/:id', exogenaCtrl.updateShareholder);
router.delete('/exogena/shareholders/:id', exogenaCtrl.deleteShareholder);

router.get('/exogena/formats', exogenaCtrl.list);
router.put('/exogena/formats/:code', exogenaCtrl.toggle);
router.get('/exogena/formats/:code/concepts', exogenaCtrl.getConcepts);
router.put('/exogena/formats/:code/concepts', exogenaCtrl.saveConcepts);
router.get('/exogena/formats/:code/readiness', exogenaCtrl.readiness);
router.get('/exogena/formats/:code/generate', exogenaCtrl.generateFile);

module.exports = router;
