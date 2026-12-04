require('dotenv').config();
const validateEnv = require('./config/validateEnv');
try { validateEnv(); } catch (e) { console.error('[ENV] Advertencia:', e.message); }

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const swaggerUi = require('swagger-ui-express');
const swaggerSpec = require('./config/swagger');

const { testConnection } = require('./config/database');
const { runMigrations } = require('./database/migrator');
const { withAdvisoryLockBlocking } = require('./utils/advisoryLock');
const { authMiddleware, checkRole } = require('./middleware/auth');
const { tenantMiddleware } = require('./middleware/tenant');
const { branchMiddleware } = require('./middleware/branch');
const { requireModule, requireAnyModule } = require('./middleware/checkModule');
const { generalLimiter, authLimiter } = require('./middleware/rateLimiter');

// Cargar asociaciones de modelos (debe ejecutarse antes de cualquier ruta)
require('./models');

const app = express();

// ✅ CRÍTICO para Vercel y cualquier proxy inverso:
// Sin esto, express-rate-limit no puede leer IPs reales desde X-Forwarded-For,
// lo que hace que TODOS los usuarios compartan el mismo cupo de rate limit
// y tenants distintos se bloqueen entre sí.
app.set('trust proxy', 1);

// ================= MIDDLEWARE =================
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'"],  // unsafe-eval necesario para algunos bundlers en dev
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "blob:", "https:"],
      connectSrc: ["'self'"],
      fontSrc: ["'self'", "data:"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
    }
  },
  crossOriginEmbedderPolicy: false, // evita romper PDF embeds
}));
app.set('etag', false);

const allowedOrigins = [
  'http://localhost:5172',
  'http://localhost:3000',
  'https://saa-s-inventario-frontend.vercel.app',
  'https://pitbox.esc-datacore.com',
  ...(process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',').map(o => o.trim()) : []),
  ...(process.env.FRONTEND_URL ? [process.env.FRONTEND_URL.trim()] : []),
].filter(Boolean);

// Patrones adicionales: cualquier preview/branch de Vercel del proyecto frontend
const allowedOriginPatterns = [
  /^https:\/\/saa-s-inventario-frontend[\w-]*\.vercel\.app$/,
  /^https:\/\/saa-s-inventario-frontend-[\w-]+-devsairus-projects\.vercel\.app$/,
];

// En desarrollo, permite Vite en LAN (p. ej. http://192.168.x.x:5172) para
// probar el link público desde el celular en la misma red.
if (process.env.NODE_ENV !== 'production') {
  allowedOriginPatterns.push(
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,
    /^http:\/\/(192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}):\d+$/
  );
}
const corsOptions = {
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    if (allowedOriginPatterns.some(pattern => pattern.test(origin))) return callback(null, true);
    console.warn(`[CORS] Bloqueado para: ${origin}`);
    callback(new Error(`CORS bloqueado para: ${origin}`));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  // x-branch-id: header custom usado por branchMiddleware (Fase 3 multi-sede) para
  // indicar la sede activa en cada request; sin incluirlo aquí el navegador bloquea
  // el preflight de TODAS las rutas que lo envían (branches, warehouses, sales, etc.)
  allowedHeaders: ['Content-Type', 'Authorization', 'x-branch-id'],
  // Sin esto, el frontend (dominio distinto en producción) no puede leer
  // Content-Disposition en respuestas blob -- necesario para que
  // ExogenaPage.jsx tome el nombre de archivo real (Dmuisca_...) que arma
  // el backend en vez de inventar uno genérico.
  exposedHeaders: ['Content-Disposition'],
  optionsSuccessStatus: 200, // algunos navegadores (IE11) usan 204 y fallan
};

// Responder preflight OPTIONS en TODAS las rutas antes de cualquier middleware
app.options('*', cors(corsOptions));
app.use(cors(corsOptions));
app.use(morgan('dev'));
app.use(express.json({
  limit: '2mb',
  verify: (req, res, buf) => {
    // Se guarda el body crudo para poder validar firmas HMAC de webhooks
    // entrantes (ej. NCF) sin depender de reserializar el JSON parseado,
    // que podría no coincidir byte a byte con lo que se firmó del otro lado.
    req.rawBody = buf;
  },
}));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// ================= SWAGGER =================
const swaggerUiOptions = {
  customSiteTitle: 'Pitbox API — Docs',
  customCssUrl: 'https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/5.11.0/swagger-ui.min.css',
  customJs: [
    'https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/5.11.0/swagger-ui-bundle.min.js',
    'https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/5.11.0/swagger-ui-standalone-preset.min.js',
  ],
  customCss: `
    .swagger-ui .topbar { background: linear-gradient(135deg, #4f46e5, #7c3aed); }
    .swagger-ui .topbar .download-url-wrapper { display: none; }
    .swagger-ui .info .title { color: #1e1b4b; }
    .swagger-ui .btn.authorize { background: #4f46e5; border-color: #4f46e5; }
    .swagger-ui .btn.authorize svg { fill: #fff; }
  `,
  swaggerOptions: { persistAuthorization: true, displayRequestDuration: true, docExpansion: 'none', filter: true },
};

// Swagger solo disponible fuera de producción
if (process.env.NODE_ENV !== 'production') {
  app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, swaggerUiOptions));
  app.get('/api/docs.json', (req, res) => { res.setHeader('Content-Type', 'application/json'); res.send(swaggerSpec); });
} else {
  // En producción — docs solo para super_admin autenticado
  const { authMiddleware: _am } = require('./middleware/auth');
  const { checkRole: _cr } = require('./middleware/auth');
  app.use('/api/docs', _am, _cr('super_admin'), swaggerUi.serve, swaggerUi.setup(swaggerSpec, swaggerUiOptions));
  app.get('/api/docs.json', _am, _cr('super_admin'), (req, res) => { res.setHeader('Content-Type', 'application/json'); res.send(swaggerSpec); });
}

// ================= ROUTES =================
const authRoutes                    = require('./routes/auth/auth.routes');
const productsRoutes                = require('./routes/inventory/products.routes');
const categoriesRoutes              = require('./routes/inventory/categories.routes');
const suppliersRoutes               = require('./routes/inventory/suppliers.routes');
const purchasesRoutes               = require('./routes/inventory/purchases.routes');
const movementsRoutes               = require('./routes/inventory/movements.routes');
const adjustmentsRoutes             = require('./routes/inventory/adjustments.routes');
const physicalCountsRoutes          = require('./routes/inventory/physicalCounts.routes');
const combosRoutes                  = require('./routes/inventory/combos.routes');
const costAlertsRoutes              = require('./routes/inventory/costAlerts.routes');
const orderListsRoutes              = require('./routes/inventory/orderLists.routes');
const priceAdjustmentsRoutes        = require('./routes/inventory/priceAdjustments.routes');
const warehousesRoutes              = require('./routes/inventory/warehouses.routes');
const warehouseLocationsRoutes      = require('./routes/inventory/warehouseLocations.routes');
const projectsRoutes                = require('./routes/projects/projects.routes');
const toolsRoutes                   = require('./routes/tools.routes');
const solarRoutes                   = require('./routes/solar.routes');
const branchesRoutes                = require('./routes/branches.routes');
const stockAlertsRoutes             = require('./routes/stockAlerts.routes');
const formDraftsRoutes              = require('./routes/formDrafts.routes');
const consentsRoutes                = require('./routes/consents.routes');
const payableAlertsRoutes           = require('./routes/payableAlerts.routes');
const notificationsBundleRoutes     = require('./routes/notificationsBundle.routes');
const superadminRoutes              = require('./routes/superadmin.routes');
const salesRoutes                   = require('./routes/sales.routes');
const customersRoutes               = require('./routes/customers.routes');
const tenantRoutes                  = require('./routes/tenant.routes');
const reportsRoutes                 = require('./routes/reports.routes');
const dashboardRoutes               = require('./routes/dashboard.routes');
const invoiceImportRoutes           = require('./routes/invoiceImport.routes');
const accountingRoutes              = require('./routes/accounting/accounting.routes');
const aiAssistantRoutes              = require('./routes/ai/aiAssistant.routes');
const permissionsRoutes             = require('./routes/permissions.routes');
const rolePermissionsRoutes         = require('./routes/rolePermissions.routes');
const attachmentsRoutes             = require('./routes/attachments.routes');
const approvalsRoutes               = require('./routes/approvals.routes');
const paymentBatchesRoutes          = require('./routes/paymentBatches.routes');
const vehiclesRoutes                = require('./routes/workshop/vehicles.routes');
const workOrdersRoutes              = require('./routes/workshop/workOrders.routes');
const appointmentsRoutes            = require('./routes/workshop/appointments.routes');
const commissionSettlementsRoutes   = require('./routes/workshop/commissionSettlements.routes');
const commissionCategoriesRoutes    = require('./routes/workshop/commissionCategories.routes');
const maintenanceTypesRoutes        = require('./routes/workshop/maintenanceTypes.routes');
const runtRoutes                    = require('./routes/workshop/runt.routes');
const diagramTemplatesRoutes        = require('./routes/workshop/diagramTemplates.routes');
const inspectionsRoutes             = require('./routes/workshop/inspections.routes');
const userRoutes                    = require('./routes/user.routes');

// Movimientos Avanzados
const supplierReturnsRoutes         = require('./routes/inventory/supplierReturns.routes');
const transfersRoutes               = require('./routes/inventory/transfers.routes');
const internalConsumptionsRoutes    = require('./routes/inventory/internalConsumptions.routes');
const customerReturnsRoutes         = require('./routes/sales/customerReturns.routes');
const saleWorkshopDiagnosisRoutes   = require('./routes/sales/workshopDiagnosis.routes');
const crmCustomers360Routes         = require('./routes/crm/customers360.routes');
const crmOpportunitiesRoutes        = require('./routes/crm/opportunities.routes');
const crmFollowupsRoutes            = require('./routes/crm/followups.routes');
const crmTagsRoutes                 = require('./routes/crm/tags.routes');
const crmDashboardRoutes            = require('./routes/crm/dashboard.routes');
const crmMetaIntegrationRoutes      = require('./routes/crm/metaIntegration.routes');
const crmPipelineStagesRoutes       = require('./routes/crm/pipelineStages.routes');
const crmLossReasonsRoutes          = require('./routes/crm/lossReasons.routes');
const crmMessageTemplatesRoutes     = require('./routes/crm/messageTemplates.routes');
const crmAutomationRulesRoutes      = require('./routes/crm/automationRules.routes');
const crmGoalsRoutes                = require('./routes/crm/goals.routes');
const crmRewardRulesRoutes          = require('./routes/crm/rewardRules.routes');
const crmRewardsRoutes              = require('./routes/crm/rewards.routes');
const crmGamificationSettingsRoutes = require('./routes/crm/gamificationSettings.routes');
const crmWhatsappCloudRoutes        = require('./routes/crm/whatsappCloud.routes');

// Anuncios
const announcementsRoutes           = require('./routes/announcements.routes');

// Soporte
const supportRoutes                 = require('./routes/support.routes');
const superadminSupportRoutes       = require('./routes/superadmin/support.routes');

// Blog editorial (SEO)
const superadminBlogRoutes          = require('./routes/superadmin/blog.routes');
const superadminPlatformUsersRoutes = require('./routes/superadmin/platformUsers.routes');

// Cartera
const accountsReceivableRoutes      = require('./routes/accounts-receivable.routes');
const accountsPayableRoutes         = require('./routes/accounts-payable.routes');
const expensesRoutes                = require('./routes/expenses.routes');
const cashflowRoutes                = require('./routes/cashflow.routes');
const cashSessionsRoutes            = require('./routes/cashSessions.routes');
const receiptsRoutes                = require('./routes/receipts.routes');
const posTicketsRoutes              = require('./routes/posTickets.routes');
const customerAdvancesRoutes        = require('./routes/customer-advances.routes');
const customerAdvanceAlertsRoutes   = require('./routes/customer-advance-alerts.routes');

// Públicas y Cron
const publicRoutes                  = require('./routes/public.routes');
const cronRoutes                    = require('./routes/cron.routes');

// ✅ DIAN — Facturación Electrónica
const whatsappRoutes  = require('./routes/whatsapp.routes');
const publicPdfRoutes = require('./routes/publicPdf.routes');
const ncfWebhookRoutes = require('./routes/ncfWebhook.routes');
const metaWebhookRoutes = require('./routes/metaWebhook.routes');
const dianRoutes                    = require('./routes/dian.routes');
const radianRoutes                  = require('./routes/radian.routes');
const ensambladoraSyncRoutes        = require('./routes/ensambladora/sync.routes');
const ensambladoraEventsRoutes      = require('./routes/ensambladora/events.routes');
const ensambladoraVehiculosRoutes   = require('./routes/ensambladora/vehiculos.routes');
const ensambladoraCicloVidaRoutes   = require('./routes/ensambladora/ciclovida.routes');
const ensambladoraGarantiasRoutes   = require('./routes/ensambladora/garantias.routes');
const ensambladoraLiquidacionesRoutes = require('./routes/ensambladora/liquidaciones.routes');
const ensambladoraTecnicosRoutes    = require('./routes/ensambladora/tecnicos.routes');
const ensambladoraRuntRoutes        = require('./routes/ensambladora/runt.routes');
const ensambladoraAuditoriaRoutes   = require('./routes/ensambladora/auditoria.routes');

// Nómina Electrónica
const employeesRoutes               = require('./routes/payroll/employees.routes');
const payrollConceptsRoutes         = require('./routes/payroll/payrollConcepts.routes');
const payrollPeriodsRoutes          = require('./routes/payroll/payrollPeriods.routes');
const payrollNovedadesRoutes        = require('./routes/payroll/payrollNovedades.routes');
const payrollDocumentsRoutes        = require('./routes/payroll/payrollDocuments.routes');
const payrollSettingsRoutes         = require('./routes/payroll/payrollSettings.routes');
const payrollCertificatesRoutes     = require('./routes/payroll/payrollCertificates.routes');
const payrollTerminationRoutes      = require('./routes/payroll/payrollTermination.routes');
const payrollVacationsRoutes        = require('./routes/payroll/payrollVacations.routes');
const payrollOpeningBalancesRoutes  = require('./routes/payroll/payrollOpeningBalances.routes');
const payrollDashboardRoutes        = require('./routes/payroll/payrollDashboard.routes');
const payrollPilaRoutes             = require('./routes/payroll/pila.routes');

// Rate limiting global
app.use('/api/', generalLimiter);

// ── Rutas PÚBLICAS (sin auth) ──
app.use('/api/public', publicRoutes);
app.use('/api/cron', cronRoutes);
app.use('/api/auth', authRoutes);

// ── Super Admin (sin tenant) ──
// Ruta pública para PDFs compartidos (sin auth, token JWT temporal)
app.use('/api/public/pdf', publicPdfRoutes);

app.use('/api/superadmin', authMiddleware, superadminRoutes);
app.use('/api/superadmin/blog', authMiddleware, superadminBlogRoutes);
app.use('/api/superadmin/support', authMiddleware, superadminSupportRoutes);
app.use('/api/superadmin/platform-users', authMiddleware, superadminPlatformUsersRoutes);
app.use('/api/webhooks/ncf', ncfWebhookRoutes);
app.use('/api/webhooks/meta', metaWebhookRoutes);
app.use('/api/webhooks/ensambladora/sync', ensambladoraSyncRoutes);

// ── Anuncios (sin tenant) ──
app.use('/api/announcements', authMiddleware, announcementsRoutes);

// ── Soporte (con tenant) ──
app.use('/api/support', authMiddleware, tenantMiddleware, supportRoutes);

// ── Permisos (sin tenant) ──
app.use('/api/permissions', authMiddleware, permissionsRoutes);
app.use('/api/role-permissions', authMiddleware, tenantMiddleware, rolePermissionsRoutes);
app.use('/api/attachments', authMiddleware, tenantMiddleware, attachmentsRoutes);
app.use('/api/approvals', authMiddleware, tenantMiddleware, approvalsRoutes);

// ── Taller ──
app.use('/api/workshop/vehicles/runt',         authMiddleware, tenantMiddleware, runtRoutes);
app.use('/api/workshop/vehicles',              authMiddleware, tenantMiddleware, vehiclesRoutes);
app.use('/api/workshop/work-orders',           authMiddleware, tenantMiddleware, branchMiddleware, workOrdersRoutes);
app.use('/api/workshop/appointments',          authMiddleware, tenantMiddleware, branchMiddleware, appointmentsRoutes);
app.use('/api/workshop/board',                 authMiddleware, tenantMiddleware, branchMiddleware, requireModule('workshop'), require('./routes/workshop/workshopBoard.routes'));
app.use('/api/workshop/commission-settlements',authMiddleware, tenantMiddleware, commissionSettlementsRoutes);
app.use('/api/workshop/commission-categories', authMiddleware, tenantMiddleware, commissionCategoriesRoutes);
app.use('/api/workshop/maintenance-types',     authMiddleware, tenantMiddleware, maintenanceTypesRoutes);
// Tempario (tiempos y tarifas de mano de obra) y productividad de técnicos
app.use('/api/workshop/labor-times',           authMiddleware, tenantMiddleware, requireModule('workshop'), require('./routes/workshop/laborTimes.routes'));
app.use('/api/workshop/diagram-templates',     authMiddleware, tenantMiddleware, diagramTemplatesRoutes);
app.use('/api/workshop/inspections',           authMiddleware, tenantMiddleware, branchMiddleware, requireModule('workshop'), inspectionsRoutes);

// ── Inventario ──
app.use('/api/products',                       authMiddleware, tenantMiddleware, productsRoutes);
app.use('/api/categories',                     authMiddleware, tenantMiddleware, categoriesRoutes);
// requireModule seguro aquí: tesorería, contabilidad y nómina (que también usan
// proveedores) dependen de 'inventory' en modules.catalog.js.
app.use('/api/inventory/suppliers',            authMiddleware, tenantMiddleware, requireModule('inventory'), suppliersRoutes);
app.use('/api/inventory/purchases',            authMiddleware, tenantMiddleware, branchMiddleware, purchasesRoutes);
app.use('/api/inventory/movements',            authMiddleware, tenantMiddleware, branchMiddleware, movementsRoutes);
app.use('/api/inventory/adjustments',          authMiddleware, tenantMiddleware, adjustmentsRoutes);
app.use('/api/inventory/physical-counts',      authMiddleware, tenantMiddleware, physicalCountsRoutes);
app.use('/api/inventory/combos',               authMiddleware, tenantMiddleware, combosRoutes);
app.use('/api/inventory/cost-alerts',          authMiddleware, tenantMiddleware, costAlertsRoutes);
app.use('/api/inventory/order-lists',          authMiddleware, tenantMiddleware, requireModule('inventory'), orderListsRoutes);
app.use('/api/inventory/price-adjustments',    authMiddleware, tenantMiddleware, requireModule('inventory'), priceAdjustmentsRoutes);
app.use('/api/inventory/warehouses',           authMiddleware, tenantMiddleware, warehousesRoutes);
app.use('/api/inventory/locations',            authMiddleware, tenantMiddleware, warehouseLocationsRoutes);
app.use('/api/branches',                       authMiddleware, tenantMiddleware, branchesRoutes);
app.use('/api/stock-alerts',                   authMiddleware, tenantMiddleware, stockAlertsRoutes);
app.use('/api/form-drafts',                    authMiddleware, tenantMiddleware, formDraftsRoutes);
app.use('/api/consents',                       authMiddleware, tenantMiddleware, consentsRoutes);
app.use('/api/payable-alerts',                 authMiddleware, tenantMiddleware, requireModule('treasury'), payableAlertsRoutes);
app.use('/api/notifications',                  authMiddleware, tenantMiddleware, branchMiddleware, notificationsBundleRoutes);
app.use('/api/dashboard',                      authMiddleware, tenantMiddleware, dashboardRoutes);

// Estas rutas específicas ANTES de /api/sales para evitar conflicto con /:id
app.use('/api/sales/customer-returns',         authMiddleware, tenantMiddleware, branchMiddleware, requireModule('receivables'), customerReturnsRoutes);
app.use('/api/inventory/supplier-returns',     authMiddleware, tenantMiddleware, branchMiddleware, requireModule('receivables'), supplierReturnsRoutes);
app.use('/api/inventory/transfers',            authMiddleware, tenantMiddleware, branchMiddleware, requireModule('inventory'), transfersRoutes);
app.use('/api/inventory/internal-consumptions',authMiddleware, tenantMiddleware, branchMiddleware, requireModule('inventory'), internalConsumptionsRoutes);
app.use('/api/projects',                       authMiddleware, tenantMiddleware, branchMiddleware, requireModule('projects'), projectsRoutes);
// Herramientas: Proyectos, y equipos diagnósticos del consultorio oftálmico (Fase 5).
app.use('/api/tools',                          authMiddleware, tenantMiddleware, requireAnyModule(['projects', 'ophthalmic_clinic']), toolsRoutes);
app.use('/api/solar',                          authMiddleware, tenantMiddleware, branchMiddleware, requireModule('projects'), solarRoutes);
// Consultorio oftálmico (Fase 0: configuración por sede). Ver routes/ophthalmic/ophthalmic.routes.js.
app.use('/api/ophthalmic',                     authMiddleware, tenantMiddleware, branchMiddleware, requireModule('ophthalmic_clinic'), require('./routes/ophthalmic/ophthalmic.routes'));
// Óptica del consultorio (Fase 4). Ver routes/ophthalmic/optical.routes.js.
app.use('/api/optical',                        authMiddleware, tenantMiddleware, branchMiddleware, requireModule('ophthalmic_optical'), require('./routes/ophthalmic/optical.routes'));

// ── Ventas (genéricas — después de las específicas) ──
app.use('/api/sales',                          authMiddleware, tenantMiddleware, branchMiddleware, salesRoutes);
// Mapa de intervención + conversión a OT en cotizaciones — mismo prefijo
// /api/sales, pero solo para tenants con el módulo Taller activo.
app.use('/api/sales',                          authMiddleware, tenantMiddleware, branchMiddleware, requireModule('workshop'), saleWorkshopDiagnosisRoutes);
app.use('/api/customers',                      authMiddleware, tenantMiddleware, customersRoutes);
// CRM (Fase 1): interacciones, vista 360°, asignación de cuenta. Núcleo
// genérico — no depende de Taller (ver módulo 'crm' en modules.catalog.js).
app.use('/api/crm/customers',                  authMiddleware, tenantMiddleware, branchMiddleware, requireModule('crm'), crmCustomers360Routes);
app.use('/api/crm/opportunities',              authMiddleware, tenantMiddleware, branchMiddleware, requireModule('crm'), crmOpportunitiesRoutes);
app.use('/api/crm/followups',                  authMiddleware, tenantMiddleware, branchMiddleware, requireModule('crm'), crmFollowupsRoutes);
app.use('/api/crm/tags',                       authMiddleware, tenantMiddleware, branchMiddleware, requireModule('crm'), crmTagsRoutes);
app.use('/api/crm/dashboard',                  authMiddleware, tenantMiddleware, branchMiddleware, requireModule('crm'), crmDashboardRoutes);
app.use('/api/crm/meta-integration',           authMiddleware, tenantMiddleware, branchMiddleware, requireModule('crm_meta_leads'), crmMetaIntegrationRoutes);
app.use('/api/crm/pipeline-stages',            authMiddleware, tenantMiddleware, branchMiddleware, requireModule('crm'), crmPipelineStagesRoutes);
app.use('/api/crm/loss-reasons',                authMiddleware, tenantMiddleware, branchMiddleware, requireModule('crm'), crmLossReasonsRoutes);
app.use('/api/crm/message-templates',          authMiddleware, tenantMiddleware, branchMiddleware, requireModule('crm'), crmMessageTemplatesRoutes);
app.use('/api/crm/automation-rules',           authMiddleware, tenantMiddleware, branchMiddleware, requireModule('crm'), crmAutomationRulesRoutes);
app.use('/api/crm/goals',                      authMiddleware, tenantMiddleware, branchMiddleware, requireModule('crm'), crmGoalsRoutes);
app.use('/api/crm/reward-rules',                authMiddleware, tenantMiddleware, branchMiddleware, requireModule('crm'), crmRewardRulesRoutes);
app.use('/api/crm/rewards',                    authMiddleware, tenantMiddleware, branchMiddleware, requireModule('crm'), crmRewardsRoutes);
app.use('/api/crm/gamification-settings',      authMiddleware, tenantMiddleware, branchMiddleware, requireModule('crm'), crmGamificationSettingsRoutes);
app.use('/api/crm/whatsapp',                   authMiddleware, tenantMiddleware, branchMiddleware, requireModule('crm'), crmWhatsappCloudRoutes);
app.use('/api/accounts-receivable',            authMiddleware, tenantMiddleware, requireModule('receivables'), accountsReceivableRoutes);
app.use('/api/accounts-payable',               authMiddleware, tenantMiddleware, branchMiddleware, requireModule('treasury'), accountsPayableRoutes);
app.use('/api/expenses',                       authMiddleware, tenantMiddleware, branchMiddleware, requireModule('treasury'), expensesRoutes);
app.use('/api/payment-batches',                authMiddleware, tenantMiddleware, requireModule('treasury'), paymentBatchesRoutes);
app.use('/api/cashflow',                       authMiddleware, tenantMiddleware, branchMiddleware, requireModule('treasury'), cashflowRoutes);
app.use('/api/cash-sessions',                  authMiddleware, tenantMiddleware, branchMiddleware, requireModule('treasury'), cashSessionsRoutes);
app.use('/api/receipts',                       authMiddleware, tenantMiddleware, branchMiddleware, requireModule('treasury'), receiptsRoutes);
app.use('/api/pos-tickets',                    authMiddleware, tenantMiddleware, branchMiddleware, posTicketsRoutes);
app.use('/api/customer-advances',              authMiddleware, tenantMiddleware, branchMiddleware, requireModule('receivables'), customerAdvancesRoutes);
app.use('/api/customer-advance-alerts',        authMiddleware, tenantMiddleware, branchMiddleware, requireModule('receivables'), customerAdvanceAlertsRoutes);
app.use('/api/tenant',                         authMiddleware, tenantMiddleware, tenantRoutes);
app.use('/api/inventory/reports',              authMiddleware, tenantMiddleware, branchMiddleware, reportsRoutes);
// Informes fiscales sin contabilidad (renta): no dependen del módulo contable.
app.use('/api/fiscal-reports',                 authMiddleware, tenantMiddleware, require('./routes/fiscalReports.routes'));
app.use('/api/invoice-import',                 authMiddleware, tenantMiddleware, branchMiddleware, invoiceImportRoutes);
app.use('/api/users',                          authMiddleware, tenantMiddleware, userRoutes);

// ✅ DIAN — Facturación Electrónica (con tenant)
app.use('/api/whatsapp',                      authMiddleware, whatsappRoutes);
app.use('/api/dian',                           authMiddleware, tenantMiddleware, branchMiddleware, dianRoutes);
app.use('/api/radian',                         authMiddleware, tenantMiddleware, branchMiddleware, radianRoutes);
// Contabilidad: mismo mecanismo que ya usa el resto de la app (checkRole +
// requireModule). Roles reales del sistema (ver User.js): super_admin, admin,
// manager, seller, warehouse_keeper, accountant, user, viewer, technician,
// support — de esos, solo admin/super_admin/manager/accountant tienen
// sentido para tocar libros contables. requireModule('accounting') además
// exige que el tenant tenga el módulo contratado (antes no se validaba acá,
// solo se ocultaba el menú en el frontend).
// Sin esta línea, cualquier usuario autenticado del tenant (un vendedor, un
// bodeguero) podía postear, anular o reversar asientos, o cambiar el mapeo
// de cuentas — no había segregación de funciones.
// Selector de cuenta bancaria al cobrar/pagar: cualquier usuario del tenant
// (cajero, vendedor), por eso va fuera del checkRole contable de abajo.
app.get('/api/bank-account-options',           authMiddleware, tenantMiddleware, require('./controllers/accounting/bankAccounts.controller').options);
app.use('/api/accounting',                     authMiddleware, tenantMiddleware, branchMiddleware, requireModule('accounting'), checkRole('admin', 'super_admin', 'manager', 'accountant'), accountingRoutes);
app.use('/api/ai-assistant',                   authMiddleware, tenantMiddleware, branchMiddleware, requireModule('ai_assistant'), aiAssistantRoutes);
app.use('/api/ensambladora/sync',              authMiddleware, tenantMiddleware, branchMiddleware, requireModule('ensambladora'), ensambladoraEventsRoutes);
app.use('/api/ensambladora/vehiculos',          authMiddleware, tenantMiddleware, branchMiddleware, requireModule('ensambladora'), ensambladoraVehiculosRoutes);
app.use('/api/ensambladora/garantias',          authMiddleware, tenantMiddleware, branchMiddleware, requireModule('ensambladora'), ensambladoraGarantiasRoutes);
app.use('/api/ensambladora/tecnicos',           authMiddleware, tenantMiddleware, branchMiddleware, requireModule('ensambladora'), ensambladoraTecnicosRoutes);
app.use('/api/ensambladora/runt',               authMiddleware, tenantMiddleware, branchMiddleware, requireModule('ensambladora'), ensambladoraRuntRoutes);
app.use('/api/ensambladora/auditoria',          authMiddleware, tenantMiddleware, branchMiddleware, requireModule('ensambladora'), ensambladoraAuditoriaRoutes);
app.use('/api/ensambladora',                    authMiddleware, tenantMiddleware, branchMiddleware, requireModule('ensambladora'), ensambladoraLiquidacionesRoutes);
app.use('/api/ensambladora',                    authMiddleware, tenantMiddleware, branchMiddleware, requireModule('ensambladora'), ensambladoraCicloVidaRoutes);

// ── Nómina Electrónica (Fase 1: Employee/PayrollConcept/PayrollPeriod) ──
app.use('/api/payroll/employees',              authMiddleware, tenantMiddleware, branchMiddleware, requireModule('payroll'), employeesRoutes);
app.use('/api/payroll/concepts',               authMiddleware, tenantMiddleware, branchMiddleware, requireModule('payroll'), payrollConceptsRoutes);
app.use('/api/payroll/periods',                authMiddleware, tenantMiddleware, branchMiddleware, requireModule('payroll'), payrollPeriodsRoutes);
app.use('/api/payroll/novedades',              authMiddleware, tenantMiddleware, branchMiddleware, requireModule('payroll'), payrollNovedadesRoutes);
app.use('/api/payroll/documents',              authMiddleware, tenantMiddleware, branchMiddleware, requireModule('payroll'), payrollDocumentsRoutes);
app.use('/api/payroll/settings',               authMiddleware, tenantMiddleware, branchMiddleware, requireModule('payroll'), payrollSettingsRoutes);
app.use('/api/payroll/certificates',           authMiddleware, tenantMiddleware, branchMiddleware, requireModule('payroll'), payrollCertificatesRoutes);
app.use('/api/payroll/termination',            authMiddleware, tenantMiddleware, branchMiddleware, requireModule('payroll'), payrollTerminationRoutes);
app.use('/api/payroll/vacations',               authMiddleware, tenantMiddleware, branchMiddleware, requireModule('payroll'), payrollVacationsRoutes);
app.use('/api/payroll/opening-balances',        authMiddleware, tenantMiddleware, branchMiddleware, requireModule('payroll'), payrollOpeningBalancesRoutes);
app.use('/api/payroll/dashboard',               authMiddleware, tenantMiddleware, branchMiddleware, requireModule('payroll'), payrollDashboardRoutes);
app.use('/api/payroll/pila',                    authMiddleware, tenantMiddleware, branchMiddleware, requireModule('payroll'), payrollPilaRoutes);

const path = require('path');
// /uploads/logos eliminado — logos ahora en Cloudinary (Vercel stateless)
// Archivos de soporte (fallback local cuando no hay Cloudinary)
app.use('/uploads', express.static(path.join(__dirname, '../uploads')));

// ================= HEALTH =================
app.get('/api/health', (req, res) => {
  res.json({ success: true, message: 'API funcionando correctamente', timestamp: new Date().toISOString() });
});

app.get('/api/test-db', async (req, res) => {
  const connected = await testConnection();
  res.json({ success: connected, message: connected ? 'Base de datos conectada' : 'Error de conexión' });
});

// ================= ERRORS =================
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({
    success: false,
    message: 'Error interno del servidor',
    error: process.env.NODE_ENV === 'development' ? err.message : undefined
  });
});

app.use((req, res) => {
  res.status(404).json({ success: false, message: 'Ruta no encontrada' });
});

// ================= START =================
// Vercel = serverless: no llamar app.listen(), usar module.exports = app
// Local / Railway / Render: levantar servidor normal
const isVercel = !!process.env.VERCEL;

if (!isVercel) {
  const PORT = process.env.PORT || 5000;
  const http = require('http');
  const server = http.createServer(app);

  // Socket.io — señalización para acceso remoto
  const { Server } = require('socket.io');
  const io = new Server(server, {
    cors: {
      origin: process.env.FRONTEND_URL || 'http://localhost:5173',
      methods: ['GET', 'POST'],
      credentials: true,
    },
  });

  // Sin esto, con varias réplicas cada una lleva su propio set de sockets
  // conectados en memoria: un evento emitido (io.emit / io.to(room).emit)
  // desde la réplica que procesó una acción nunca llegaría a un cliente
  // conectado a otra réplica. El adapter de Redis publica cada evento a
  // todas las réplicas suscritas al mismo canal.
  const { redisClient } = require('./config/redisClient');
  if (redisClient) {
    const { createAdapter } = require('@socket.io/redis-adapter');
    const subClient = redisClient.duplicate();
    subClient.on('error', (err) => console.error('[Socket.io] Error en subClient de Redis:', err.message));
    subClient.connect()
      .then(() => {
        io.adapter(createAdapter(redisClient, subClient));
        console.log('[Socket.io] Redis adapter activo -- eventos compartidos entre réplicas');
      })
      .catch((err) => console.error('[Socket.io] No se pudo activar el Redis adapter:', err.message));
  } else {
    console.warn('[Socket.io] REDIS_URL no configurado -- notificaciones en tiempo real NO se comparten entre réplicas');
  }

  require('./services/remoteSupportSignaling')(io);

  // Notificaciones en vivo de tickets
  const { initTicketNotifications } = require('./services/ticketNotifications.socket');
  initTicketNotifications(io);

  // Notificaciones en vivo de cotizaciones de OT aprobadas por el cliente
  const { initQuoteNotifications } = require('./services/quoteNotifications.socket');
  initQuoteNotifications(io);

  // Notificaciones en vivo de nuevas solicitudes de cita de taller
  const { initAppointmentNotifications } = require('./services/appointmentNotifications.socket');
  initAppointmentNotifications(io);

  // Inbox WhatsApp Cloud
  const { initWhatsAppNotifications } = require('./services/whatsappNotifications.socket');
  initWhatsAppNotifications(io);

  // Pantalla de taller (mapa de ocupación por bahía) + avisos desde los hooks
  // de WorkOrder/WorkOrderItem. Ver services/workshop/workshopBoard.service.js.
  const { initWorkshopBoardNotifications } = require('./services/workshopBoard.socket');
  initWorkshopBoardNotifications(io);
  require('./services/workshop/workshopBoard.service').registerBoardHooks();

  server.listen(PORT, async () => {
    console.log('Servidor corriendo en puerto ' + PORT);
    const connected = await testConnection();
    console.log(connected ? 'DB conectada OK' : 'ERROR: DB no conectada');

    // Ejecutar migraciones pendientes automáticamente
    if (connected) {
      // Con varias réplicas, todas arrancan a la vez y todas verían las
      // mismas migraciones como pendientes -- sin coordinación, dos réplicas
      // podrían correr el mismo ALTER TABLE/CREATE INDEX en paralelo. El
      // advisory lock (bloqueante) hace que la primera réplica que llega
      // corra las migraciones mientras las demás esperan; cuando les toca su
      // turno ya no hay nada pendiente y siguen de largo.
      try {
        await withAdvisoryLockBlocking('pitbox:schema-migrations', async () => {
          try {
            await runMigrations();
          } catch (err) {
            console.error('[Migrator] Error ejecutando migraciones:', err.message);
          }

          // Propagar esas mismas migraciones a cada schema de tenant ya
          // cortado (schema-per-tenant) -- sin esto, runMigrations() de arriba
          // solo deja `public` al día y cada tenant migrado se va desalineando
          // con cada release nueva. Desactivable con
          // ENABLE_TENANT_SCHEMA_MIGRATIONS=false (ej. para correrlo aparte a
          // mano en vez de en cada arranque, si el número de tenants crece
          // demasiado para hacerlo en cada deploy).
          if (process.env.ENABLE_TENANT_SCHEMA_MIGRATIONS !== 'false') {
            try {
              const { migrateAllTenantSchemas } = require('./scripts/migrateAllTenantSchemas');
              const result = await migrateAllTenantSchemas();
              console.log(`[Migrator] Schemas de tenant: ${result.ok.length}/${result.total} al día` + (result.failed.length ? `, ${result.failed.length} con errores (ver log arriba)` : ''));
            } catch (err) {
              console.error('[Migrator] Error propagando migraciones a schemas de tenant:', err.message);
            }
          }
        });
      } catch (err) {
        console.error('[Migrator] Error obteniendo el lock de migraciones:', err.message);
      }

      // Siembrar diagramas base si no existen (o actualizar si cambiaron)
      try {
        const { seedDiagramTemplates } = require('./services/seedDiagramTemplates');
        await seedDiagramTemplates();
      } catch (err) {
        console.error('[Seed] Error al sembrar diagram templates:', err.message);
      }

      // Jobs programados (vehicle-reminders, stock-alerts, ncf-sync) --
      // corren dentro de este mismo proceso porque Railway lo mantiene
      // vivo 24/7 (a diferencia de Vercel serverless, donde no aplicaría).
      // Ver src/jobs/scheduler.js -- desactivable con ENABLE_CRON_SCHEDULER=false.
      try {
        const { iniciarScheduler } = require('./jobs/scheduler');
        iniciarScheduler();
      } catch (err) {
        console.error('[Scheduler] Error al iniciar los jobs programados:', err.message);
      }
    }
  });
} else {
  // Warm-up de conexion en serverless
  testConnection().then(async (ok) => {
    if (!ok) {
      console.error('[Vercel] No se pudo conectar a la BD al iniciar');
      return;
    }
    // Ejecutar migraciones pendientes en serverless -- mismo advisory lock
    // que la rama Railway/local, por si hay cold starts concurrentes.
    try {
      await withAdvisoryLockBlocking('pitbox:schema-migrations', async () => {
        try {
          await runMigrations();
        } catch (err) {
          console.error('[Migrator] Error ejecutando migraciones:', err.message);
        }
        // Propagar a cada schema de tenant ya cortado -- ver comentario en la
        // rama Railway/local más arriba.
        if (process.env.ENABLE_TENANT_SCHEMA_MIGRATIONS !== 'false') {
          try {
            const { migrateAllTenantSchemas } = require('./scripts/migrateAllTenantSchemas');
            const result = await migrateAllTenantSchemas();
            console.log(`[Migrator] Schemas de tenant: ${result.ok.length}/${result.total} al día` + (result.failed.length ? `, ${result.failed.length} con errores (ver log arriba)` : ''));
          } catch (err) {
            console.error('[Migrator] Error propagando migraciones a schemas de tenant:', err.message);
          }
        }
      });
    } catch (err) {
      console.error('[Migrator] Error obteniendo el lock de migraciones:', err.message);
    }
    // Siembrar diagramas base
    try {
      const { seedDiagramTemplates } = require('./services/seedDiagramTemplates');
      await seedDiagramTemplates();
    } catch (err) {
      console.error('[Seed] Error al sembrar diagram templates:', err.message);
    }
  });
}

module.exports = app;