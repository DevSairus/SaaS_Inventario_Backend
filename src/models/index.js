const { sequelize } = require('../config/database');
const { registerTenantSchemaHooks } = require('../config/registerTenantSchemaHooks');

// Autenticación
const Tenant = require('./auth/Tenant');
const User = require('./auth/User');
const Branch = require('./Branch');
const UserBranch = require('./UserBranch');
const Permission = require('./auth/Permission');
const RolePermission = require('./auth/RolePermission');
const TenantRolePermission = require('./auth/TenantRolePermission');

// Contabilidad
const ChartOfAccount = require('./accounting/ChartOfAccount');
const FiscalPeriod = require('./accounting/FiscalPeriod');
const DeferredRevenue = require('./accounting/DeferredRevenue');
const { RecurringInvoice, RecurringInvoiceRun } = require('./sales/RecurringInvoice');
const JournalEntry = require('./accounting/JournalEntry');
const JournalEntryLine = require('./accounting/JournalEntryLine');
const AccountMapping = require('./accounting/AccountMapping');
const AccountMappingAudit = require('./accounting/AccountMappingAudit');
const AccountMigration = require('./accounting/AccountMigration');
const FormDraft = require('./common/FormDraft');
const Attachment = require('./common/Attachment');
const { IcaMunicipality, IcaActivity, IcaSettlement, SimpleReceipt } = require('./tax/IcaModels');
const OpeningBalance = require('./accounting/OpeningBalance');
const FixedAsset = require('./accounting/FixedAsset');
const FixedAssetDepreciationEntry = require('./accounting/FixedAssetDepreciationEntry');
const FixedAssetUsage = require('./accounting/FixedAssetUsage');
const FixedAssetImpairment = require('./accounting/FixedAssetImpairment');
const Loan = require('./accounting/Loan');
const LoanInstallment = require('./accounting/LoanInstallment');
const BankAccount = require('./accounting/BankAccount');
const BankImportTemplate = require('./accounting/BankImportTemplate');
const BankTransaction = require('./accounting/BankTransaction');
const ExogenaFormatConfig = require('./accounting/ExogenaFormatConfig');
const ExogenaConceptMapping = require('./accounting/ExogenaConceptMapping');
const ExogenaManualRecord = require('./accounting/ExogenaManualRecord');
const ExogenaShareholder = require('./accounting/ExogenaShareholder');

// Inventario
const Category = require('./inventory/Category');
const Product = require('./inventory/Product');
const Supplier = require('./inventory/Supplier');
const Purchase = require('./inventory/Purchase');
const PurchaseItem = require('./inventory/PurchaseItem');
const Warehouse = require('./inventory/Warehouse');
const WarehouseLocation = require('./inventory/WarehouseLocation');
const InventoryMovement = require('./inventory/InventoryMovement');
const InventoryAdjustment = require('./inventory/InventoryAdjustment');
const InventoryAdjustmentItem = require('./inventory/InventoryAdjustmentItem');
const PhysicalCount = require('./inventory/PhysicalCount');
const PhysicalCountItem = require('./inventory/PhysicalCountItem');
const Combo = require('./inventory/Combo');
const ComboItem = require('./inventory/ComboItem');
const StockAlert = require('./StockAlert');
const CostAlert = require('./inventory/CostAlert');
const SupplierOrderList = require('./inventory/SupplierOrderList');
const SupplierOrderListItem = require('./inventory/SupplierOrderListItem');
const PriceAdjustment = require('./inventory/PriceAdjustment');
const PriceAdjustmentItem = require('./inventory/PriceAdjustmentItem');
const PayableAlert = require('./PayableAlert');

// NUEVOS - Movimientos Avanzados
const SupplierReturn = require('./inventory/SupplierReturn');
const SupplierReturnItem = require('./inventory/SupplierReturnItem');
const Transfer = require('./inventory/Transfer');
const TransferItem = require('./inventory/TransferItem');
const InternalConsumption = require('./inventory/InternalConsumption');
const InternalConsumptionItem = require('./inventory/InternalConsumptionItem');

// Ventas
const Customer = require('./sales/Customer');
const Sale = require('./sales/Sale');
const SaleItem = require('./sales/SaleItem');
const CustomerReturn = require('./sales/CustomerReturn');
const CustomerReturnItem = require('./sales/CustomerReturnItem');
const ReturnStatusEvent = require('./inventory/ReturnStatusEvent');
const { attachReturnStateMachine } = require('../services/returns/returnStateMachine');

// NUEVOS MODELOS
const Invoice = require('./billing/Invoice');
const SubscriptionPlan = require('./subscriptions/SubscriptionPlan');
const TenantSubscription = require('./subscriptions/TenantSubscription');
const SubscriptionInvoice = require('./subscriptions/SubscriptionInvoice');
const SuperAdminMercadoPagoConfig = require('./payments/SuperAdminMercadoPagoConfig');
const TenantMercadoPagoConfig = require('./payments/TenantMercadoPagoConfig');
const NcfConfig = require('./payments/NcfConfig');
const MetaConfig = require('./payments/MetaConfig');
const TenantMetaConfig = require('./payments/TenantMetaConfig');

// ✅ NUEVO - Sistema de Anuncios
const Announcement = require('./Announcement');
const UserAnnouncementView = require('./UserAnnouncementView');
const AuditLog = require('../models/AuditLog');
// ✅ NUEVO - Blog (superadmin)
const BlogPost = require('./BlogPost');
// ✅ NUEVO - Taller
const Vehicle = require('./workshop/Vehicle');
const WorkOrder = require('./workshop/WorkOrder');
const WorkOrderItem = require('./workshop/WorkOrderItem');
const WorkOrderQuoteRequest = require('./workshop/WorkOrderQuoteRequest');
// Habeas Data / autorización de ingreso de vehículo
const LegalDocumentVersion = require('./legal/LegalDocumentVersion');
const CustomerConsent = require('./legal/CustomerConsent');
const WorkshopAppointmentConfig = require('./workshop/WorkshopAppointmentConfig');
const WorkshopBay = require('./workshop/WorkshopBay');
const WorkshopAppointment = require('./workshop/WorkshopAppointment');
const CommissionSettlement = require('./workshop/CommissionSettlement');
const CommissionSettlementItem = require('./workshop/CommissionSettlementItem');
const ProductCommissionSettlement = require('./workshop/ProductCommissionSettlement');
const ProductCommissionSettlementItem = require('./workshop/ProductCommissionSettlementItem');
// ✅ NUEVO - Diagramas interactivos de intervención (fase 3)
const DiagramTemplate = require('./workshop/DiagramTemplate');
const DiagramTemplateSetting = require('./workshop/DiagramTemplateSetting');
const WorkOrderDiagnosisMark = require('./workshop/WorkOrderDiagnosisMark');
const SaleDiagnosisMark = require('./sales/SaleDiagnosisMark');
// ✅ NUEVO - Comisiones de técnicos por categoría de trabajo (ver
// plan-comisiones-tecnicos-por-sistema.md)
const CommissionCategory = require('./workshop/CommissionCategory');
const TechnicianCommissionRate = require('./workshop/TechnicianCommissionRate');
const DiagramSystemCommissionMap = require('./workshop/DiagramSystemCommissionMap');
// ✅ NUEVO - Portal del vehículo / mantenimientos (ver
// plan-portal-mantenimiento-vehiculo.md)
const MaintenanceType = require('./workshop/MaintenanceType');
const VehicleMaintenanceRecord = require('./workshop/VehicleMaintenanceRecord');
const VehicleReminderLog = require('./workshop/VehicleReminderLog');
// Hoja de vida 360 + peritajes (migración 2026112701)
const VehicleOwner = require('./workshop/VehicleOwner');
const VehicleRuntSnapshot = require('./workshop/VehicleRuntSnapshot');
const InspectionTemplate = require('./workshop/InspectionTemplate');
const VehicleInspection = require('./workshop/VehicleInspection');
const VehicleInspectionItem = require('./workshop/VehicleInspectionItem');

// ✅ NUEVO - CRM (Fase 1)
const CustomerInteraction = require('./crm/CustomerInteraction');
// ✅ NUEVO - CRM (Fase 2)
const Opportunity = require('./crm/Opportunity');
const FollowUpTask = require('./crm/FollowUpTask');
const CustomerTag = require('./crm/CustomerTag');
const CustomerTagAssignment = require('./crm/CustomerTagAssignment');
// ✅ NUEVO - CRM (Fase B.3 / B.4)
const CrmPipelineStage = require('./crm/CrmPipelineStage');
const CrmLossReason = require('./crm/CrmLossReason');
const CrmMessageTemplate = require('./crm/CrmMessageTemplate');
// ✅ NUEVO - CRM (Fase C.1) — motor de automatizaciones configurables
const CrmAutomationRule = require('./crm/CrmAutomationRule');
const CrmAutomationRuleLog = require('./crm/CrmAutomationRuleLog');
// ✅ NUEVO - CRM Gamificación (Fase 1) — metas, progreso y settings por tenant
const CrmGoal = require('./crm/CrmGoal');
const CrmGoalProgress = require('./crm/CrmGoalProgress');
const CrmGamificationSettings = require('./crm/CrmGamificationSettings');
const CrmRewardRule = require('./crm/CrmRewardRule');
const CrmReward = require('./crm/CrmReward');
// WhatsApp Cloud API + coexistencia
const WaConversation = require('./crm/WaConversation');
const WaMessage = require('./crm/WaMessage');
const WaTemplate = require('./crm/WaTemplate');
const WaReminderJob = require('./crm/WaReminderJob');
const WaCampaign = require('./crm/WaCampaign');
const WaCampaignRecipient = require('./crm/WaCampaignRecipient');

// ✅ NUEVO - Módulo Ensambladora (sincronización con Core Ensambladora, Fase 0)
const EnsambladoraSyncCredential = require('./ensambladora/EnsambladoraSyncCredential');
const EnsambladoraEventoSync = require('./ensambladora/EnsambladoraEventoSync');
// ✅ NUEVO - Módulo Ensambladora, Fase 1 (cache local de vehículos consultados)
const VehiculoCache = require('./ensambladora/VehiculoCache');
// ✅ NUEVO - Módulo Ensambladora, Fase 2 (ciclo de vida: venta, alistamiento, entrega)
const EnsambladoraVenta = require('./ensambladora/EnsambladoraVenta');
const EnsambladoraOrdenAlistamiento = require('./ensambladora/EnsambladoraOrdenAlistamiento');
const EnsambladoraOrdenEntrega = require('./ensambladora/EnsambladoraOrdenEntrega');
// ✅ NUEVO - Módulo Ensambladora, Fase 3 (revisiones periódicas)
const EnsambladoraOrdenRevision = require('./ensambladora/EnsambladoraOrdenRevision');
// ✅ NUEVO - Módulo Ensambladora, Fase 4 (garantías)
const EnsambladoraOrdenGarantia = require('./ensambladora/EnsambladoraOrdenGarantia');
// ✅ NUEVO - Módulo Ensambladora, Fase 7 (técnicos/asesores, RUNT)
const EnsambladoraTecnicoAsesor = require('./ensambladora/EnsambladoraTecnicoAsesor');
const EnsambladoraRuntSolicitud = require('./ensambladora/EnsambladoraRuntSolicitud');
// ✅ NUEVO - Módulo Ensambladora (cotización de moto no vendida)
const EnsambladoraCotizacion = require('./ensambladora/EnsambladoraCotizacion');
// ✅ NUEVO - Módulo Ensambladora (auditoría de acciones sobre garantía/alistamiento/etc)
const EnsambladoraAuditLog = require('./ensambladora/EnsambladoraAuditLog');

// Módulo Proyectos (Fase 1: proyectos, presupuesto, BOM, estado de resultados)
const Project = require('./projects/Project');
const ProjectBudgetLine = require('./projects/ProjectBudgetLine');
const ProjectBomItem = require('./projects/ProjectBomItem');
const ProjectTimeEntry = require('./projects/ProjectTimeEntry');
const ProjectLaborAllocation = require('./projects/ProjectLaborAllocation');
const ProjectBudgetAlert = require('./projects/ProjectBudgetAlert');
const ProjectCut = require('./projects/ProjectCut');
const ProjectCutItem = require('./projects/ProjectCutItem');
// Herramientas (Fase 3): hoja de vida, asignaciones con acta, eventos
const Tool = require('./tools/Tool');
const ToolAssignment = require('./tools/ToolAssignment');
const ToolEvent = require('./tools/ToolEvent');
// Cotizador solar (Fase 3)
const SolarSetting = require('./solar/SolarSetting');
const SolarStudy = require('./solar/SolarStudy');
const SolarLead = require('./solar/SolarLead');
// Motor de aprobaciones (Fase 2): órdenes de compra por monto/proyecto
const ApprovalRule = require('./approvals/ApprovalRule');
const ApprovalRequest = require('./approvals/ApprovalRequest');
const ApprovalToken = require('./approvals/ApprovalToken');
// Lotes de pago a proveedores con archivo plano del banco (Fase 2)
const PaymentBatch = require('./finance/PaymentBatch');
const PaymentBatchItem = require('./finance/PaymentBatchItem');
const BankPaymentTemplate = require('./finance/BankPaymentTemplate');

// ✅ NUEVO - Catálogo normalizado de vehículos (Fase 6)
const VehicleBrand = require('./workshop/VehicleBrand');
const VehicleLine = require('./workshop/VehicleLine');

// DIAN - Facturación Electrónica
const DianResolution = require('./dian/DianResolution');
const DianEvent = require('./dian/DianEvent');
// DIAN - Documento Soporte (adquisiciones a no obligados a facturar) —
// origen purchase o expense, ver Documento-Soporte-Plan-v2.md §1
const SupportDocument = require('./dian/SupportDocument');
const SupportDocumentAdjustment = require('./dian/SupportDocumentAdjustment');
// RADIAN — eventos 030/031/032/033/034 sobre facturas electrónicas
const RadianEvent = require('./dian/RadianEvent');
const RadianAlert = require('./dian/RadianAlert');
const DianReceivedDocument = require('./dian/DianReceivedDocument');

// ✅ NUEVO - Tesorería
const Expense = require('./finance/Expense');
const CashSession = require('./finance/CashSession');
const Receipt = require('./finance/Receipt');
const CustomerAdvance = require('./finance/CustomerAdvance');
const CustomerAdvanceApplication = require('./finance/CustomerAdvanceApplication');
const CustomerAdvanceAlert = require('./finance/CustomerAdvanceAlert');

// ✅ NUEVO - Asistente de IA (Fase 1 solo lectura + Fase 2 propuestas)
const AiConversation = require('./ai/AiConversation');
const AiMessage = require('./ai/AiMessage');
const AiProposal = require('./ai/AiProposal');

// ✅ NUEVO - Nómina Electrónica (Fase 1: modelo de datos núcleo — ver
// Plan-Implementacion-Nomina-Electronica-Nexora.md)
const Employee = require('./payroll/Employee');
const PayrollConcept = require('./payroll/PayrollConcept');
const PayrollPeriod = require('./payroll/PayrollPeriod');
const PayrollDocument = require('./payroll/PayrollDocument');
const PayrollDocumentAdjustment = require('./payroll/PayrollDocumentAdjustment');
const PayrollNovedad = require('./payroll/PayrollNovedad');
const PayrollSetting = require('./payroll/PayrollSetting');
const PayrollPayment = require('./payroll/PayrollPayment');
const PayrollVacationSettlement = require('./payroll/PayrollVacationSettlement');
const PayrollOpeningBalance = require('./payroll/PayrollOpeningBalance');
const PayrollPeriodEvent = require('./payroll/PayrollPeriodEvent');

// ✅ NUEVO - Módulo de Soporte
const SupportTicket = require('./support/SupportTicket');
const SupportTicketMessage = require('./support/SupportTicketMessage');
const SupportTicketAttachment = require('./support/SupportTicketAttachment');
const RemoteSupportSession = require('./support/RemoteSupportSession');
// ============= RELACIONES EXISTENTES =============
// Las asociaciones de Purchase, PurchaseItem, Supplier, Product e inventario base
// están definidas en ./inventory/index.js. Se requiere aquí para garantizar que
// estén inicializadas cuando otros controllers (ej: supplierReturns) usen este módulo.
require('./inventory');
Tenant.hasMany(User, { foreignKey: 'tenant_id', as: 'users' });
User.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });

// ============= RELACIONES - MULTI-SEDE (Fase 1/2) =============

// Branch ↔ Tenant
Branch.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Tenant.hasMany(Branch, { foreignKey: 'tenant_id', as: 'branches' });

// Branch ↔ Warehouse (1 sede : N bodegas — ver migración add-warehouse-default-per-branch;
// `warehouse` expone solo la bodega marcada is_default=true, `warehouses` expone todas)
Branch.hasMany(Warehouse, { foreignKey: 'branch_id', as: 'warehouses' });
Branch.hasOne(Warehouse, { foreignKey: 'branch_id', as: 'warehouse', scope: { is_default: true } });
Warehouse.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch' });

// Branch ↔ User (N:M vía UserBranch)
Branch.belongsToMany(User, { through: UserBranch, foreignKey: 'branch_id', otherKey: 'user_id', as: 'users' });
User.belongsToMany(Branch, { through: UserBranch, foreignKey: 'user_id', otherKey: 'branch_id', as: 'branches' });

// UserBranch ↔ User / Branch (acceso directo a la tabla intermedia, usado por branchMiddleware)
UserBranch.belongsTo(User, { foreignKey: 'user_id', as: 'user' });
User.hasMany(UserBranch, { foreignKey: 'user_id', as: 'branch_assignments' });
UserBranch.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch' });
Branch.hasMany(UserBranch, { foreignKey: 'branch_id', as: 'user_assignments' });

// Branch ↔ Sale / Purchase (historial independiente por sede)
Branch.hasMany(Sale, { foreignKey: 'branch_id', as: 'sales' });
Sale.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch' });
Branch.hasMany(Purchase, { foreignKey: 'branch_id', as: 'purchases' });
Purchase.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch' });

Purchase.belongsTo(User, { foreignKey: 'user_id', as: 'user' });
User.hasMany(Purchase, { foreignKey: 'user_id', as: 'purchases' });

// Expense ↔ Tenant / Branch / Supplier / User (Tesorería)
Tenant.hasMany(Expense, { foreignKey: 'tenant_id', as: 'expenses' });
Expense.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Branch.hasMany(Expense, { foreignKey: 'branch_id', as: 'expenses' });
Expense.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch' });
Supplier.hasMany(Expense, { foreignKey: 'supplier_id', as: 'expenses' });
Expense.belongsTo(Supplier, { foreignKey: 'supplier_id', as: 'supplier' });
Expense.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });

// CashSession ↔ Tenant / Branch / User (Aperturas y cierres de caja)
Tenant.hasMany(CashSession, { foreignKey: 'tenant_id', as: 'cash_sessions' });
CashSession.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Branch.hasMany(CashSession, { foreignKey: 'branch_id', as: 'cash_sessions' });
CashSession.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch' });
CashSession.belongsTo(User, { foreignKey: 'opened_by', as: 'opener' });
CashSession.belongsTo(User, { foreignKey: 'closed_by', as: 'closer' });
User.hasMany(Expense, { foreignKey: 'created_by', as: 'created_expenses' });

// Receipt ↔ Tenant / Branch / CashSession / User (Recibos de caja)
Tenant.hasMany(Receipt, { foreignKey: 'tenant_id', as: 'receipts' });
Receipt.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Branch.hasMany(Receipt, { foreignKey: 'branch_id', as: 'receipts' });
Receipt.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch' });
CashSession.hasMany(Receipt, { foreignKey: 'cash_session_id', as: 'receipts' });
Receipt.belongsTo(CashSession, { foreignKey: 'cash_session_id', as: 'cash_session' });
Receipt.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });

// CustomerAdvance ↔ Tenant / Branch / Customer / CashSession / User (Anticipos de Clientes)
Tenant.hasMany(CustomerAdvance, { foreignKey: 'tenant_id', as: 'customer_advances' });
CustomerAdvance.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Branch.hasMany(CustomerAdvance, { foreignKey: 'branch_id', as: 'customer_advances' });
CustomerAdvance.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch' });
Customer.hasMany(CustomerAdvance, { foreignKey: 'customer_id', as: 'advances' });
CustomerAdvance.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer' });
CashSession.hasMany(CustomerAdvance, { foreignKey: 'cash_session_id', as: 'customer_advances' });
CustomerAdvance.belongsTo(CashSession, { foreignKey: 'cash_session_id', as: 'cash_session' });
CustomerAdvance.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });
CustomerAdvance.belongsTo(User, { foreignKey: 'voided_by', as: 'voider' });

// CustomerAdvanceApplication ↔ CustomerAdvance / Sale (tabla puente N:M)
CustomerAdvance.hasMany(CustomerAdvanceApplication, { foreignKey: 'advance_id', as: 'applications' });
CustomerAdvanceApplication.belongsTo(CustomerAdvance, { foreignKey: 'advance_id', as: 'advance' });
Sale.hasMany(CustomerAdvanceApplication, { foreignKey: 'sale_id', as: 'advance_applications' });
CustomerAdvanceApplication.belongsTo(Sale, { foreignKey: 'sale_id', as: 'sale' });
CustomerAdvanceApplication.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });

// CustomerAdvanceAlert ↔ Tenant / CustomerAdvance / Customer / User (antigüedad de anticipos, Fase 4.2)
Tenant.hasMany(CustomerAdvanceAlert, { foreignKey: 'tenant_id', as: 'customer_advance_alerts' });
CustomerAdvanceAlert.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
CustomerAdvance.hasMany(CustomerAdvanceAlert, { foreignKey: 'advance_id', as: 'alerts' });
CustomerAdvanceAlert.belongsTo(CustomerAdvance, { foreignKey: 'advance_id', as: 'advance' });
Customer.hasMany(CustomerAdvanceAlert, { foreignKey: 'customer_id', as: 'advance_alerts' });
CustomerAdvanceAlert.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer' });
CustomerAdvanceAlert.belongsTo(User, { foreignKey: 'resolved_by', as: 'resolver' });

// OpeningBalance ↔ Tenant / Branch / Customer / Supplier / JournalEntry / User
// (Saldos iniciales de cartera/CxP al arrancar con Pitbox)
Tenant.hasMany(OpeningBalance, { foreignKey: 'tenant_id', as: 'opening_balances' });
OpeningBalance.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Branch.hasMany(OpeningBalance, { foreignKey: 'branch_id', as: 'opening_balances' });
OpeningBalance.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch' });
Customer.hasMany(OpeningBalance, { foreignKey: 'customer_id', as: 'opening_balances' });
OpeningBalance.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer' });
Supplier.hasMany(OpeningBalance, { foreignKey: 'supplier_id', as: 'opening_balances' });
OpeningBalance.belongsTo(Supplier, { foreignKey: 'supplier_id', as: 'supplier' });
OpeningBalance.belongsTo(JournalEntry, { foreignKey: 'journal_entry_id', as: 'journal_entry' });
OpeningBalance.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });
OpeningBalance.belongsTo(User, { foreignKey: 'voided_by', as: 'voider' });

InventoryMovement.belongsTo(User, { foreignKey: 'user_id', as: 'user' });
User.hasMany(InventoryMovement, { foreignKey: 'user_id', as: 'movements' });

InventoryAdjustment.belongsTo(User, { foreignKey: 'user_id', as: 'user' });
User.hasMany(InventoryAdjustment, { foreignKey: 'user_id', as: 'adjustments' });

PhysicalCount.belongsTo(User, { foreignKey: 'generated_by', as: 'generated_by_user' });
PhysicalCount.belongsTo(User, { foreignKey: 'applied_by', as: 'applied_by_user' });
User.hasMany(PhysicalCount, { foreignKey: 'generated_by', as: 'generated_physical_counts' });

StockAlert.belongsTo(Product, { foreignKey: 'product_id', as: 'product' });
Product.hasMany(StockAlert, { foreignKey: 'product_id', as: 'alerts' });

StockAlert.belongsTo(User, { foreignKey: 'resolved_by', as: 'resolver' });
User.hasMany(StockAlert, { foreignKey: 'resolved_by', as: 'resolved_alerts' });

StockAlert.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Tenant.hasMany(StockAlert, { foreignKey: 'tenant_id', as: 'stock_alerts' });

// CostAlert ↔ Product / User (variación del costo de compra y precio retenido)
CostAlert.belongsTo(Product, { foreignKey: 'product_id', as: 'product' });
Product.hasMany(CostAlert, { foreignKey: 'product_id', as: 'cost_alerts' });
CostAlert.belongsTo(User, { foreignKey: 'resolved_by', as: 'resolver' });

// PriceAdjustment (ajuste de precio de venta AJP-, solo base_price) ↔ ítems / producto / usuario
PriceAdjustment.hasMany(PriceAdjustmentItem, { foreignKey: 'adjustment_id', as: 'items', onDelete: 'CASCADE' });
PriceAdjustmentItem.belongsTo(PriceAdjustment, { foreignKey: 'adjustment_id', as: 'adjustment' });
PriceAdjustmentItem.belongsTo(Product, { foreignKey: 'product_id', as: 'product' });
PriceAdjustment.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });

// SupplierOrderList (lista de pedido a proveedor, sin precios) ↔ ítems / proveedor / compra / usuarios
SupplierOrderList.hasMany(SupplierOrderListItem, { foreignKey: 'list_id', as: 'items', onDelete: 'CASCADE' });
SupplierOrderListItem.belongsTo(SupplierOrderList, { foreignKey: 'list_id', as: 'list' });
SupplierOrderListItem.belongsTo(Product, { foreignKey: 'product_id', as: 'product' });
SupplierOrderListItem.belongsTo(User, { foreignKey: 'added_by', as: 'adder' });
SupplierOrderList.belongsTo(Supplier, { foreignKey: 'supplier_id', as: 'supplier' });
Supplier.hasMany(SupplierOrderList, { foreignKey: 'supplier_id', as: 'order_lists' });
SupplierOrderList.belongsTo(Purchase, { foreignKey: 'purchase_id', as: 'purchase' });
SupplierOrderList.belongsTo(User, { foreignKey: 'ordered_by', as: 'orderer' });
SupplierOrderList.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });
SupplierOrderList.belongsTo(User, { foreignKey: 'cancelled_by', as: 'canceller' });

// PayableAlert ↔ Tenant / Purchase / User (antigüedad de cuentas por pagar)
Tenant.hasMany(PayableAlert, { foreignKey: 'tenant_id', as: 'payable_alerts' });
PayableAlert.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Purchase.hasMany(PayableAlert, { foreignKey: 'purchase_id', as: 'alerts' });
PayableAlert.belongsTo(Purchase, { foreignKey: 'purchase_id', as: 'purchase' });
PayableAlert.belongsTo(User, { foreignKey: 'resolved_by', as: 'resolver' });

// Relaciones de Suscripciones
Tenant.hasMany(TenantSubscription, { foreignKey: 'tenant_id', as: 'subscriptions' });
TenantSubscription.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });

// Plan efectivo del tenant (fuente de verdad de límites y módulos,
// independiente del estado de la suscripción de facturación)
Tenant.belongsTo(SubscriptionPlan, { foreignKey: 'plan_id', as: 'subscriptionPlan' });
SubscriptionPlan.hasMany(Tenant, { foreignKey: 'plan_id', as: 'tenants' });

// Módulo Ensambladora — credenciales y outbox/inbox de sincronización
Tenant.hasOne(EnsambladoraSyncCredential, { foreignKey: 'tenant_id', as: 'ensambladora_credential' });
EnsambladoraSyncCredential.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Tenant.hasMany(EnsambladoraEventoSync, { foreignKey: 'tenant_id', as: 'ensambladora_eventos_sync' });
EnsambladoraEventoSync.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });

// ── Contabilidad ──────────────────────────────────────────────────
Tenant.hasMany(ChartOfAccount, { foreignKey: 'tenant_id', as: 'chart_of_accounts' });
ChartOfAccount.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });

ChartOfAccount.belongsTo(ChartOfAccount, { foreignKey: 'parent_id', as: 'parent' });
ChartOfAccount.hasMany(ChartOfAccount, { foreignKey: 'parent_id', as: 'children' });

Tenant.hasMany(FiscalPeriod, { foreignKey: 'tenant_id', as: 'fiscal_periods' });
FiscalPeriod.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });

Tenant.hasMany(JournalEntry, { foreignKey: 'tenant_id', as: 'journal_entries' });
JournalEntry.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
JournalEntry.belongsTo(FiscalPeriod, { foreignKey: 'period_id', as: 'period' });
FiscalPeriod.hasMany(JournalEntry, { foreignKey: 'period_id', as: 'entries' });

JournalEntry.belongsTo(JournalEntry, { foreignKey: 'reversal_of_entry_id', as: 'reversalOf' });
JournalEntry.belongsTo(JournalEntry, { foreignKey: 'reversed_by_entry_id', as: 'reversedBy' });
JournalEntry.hasMany(JournalEntryLine, { foreignKey: 'entry_id', as: 'lines' });
JournalEntryLine.belongsTo(JournalEntry, { foreignKey: 'entry_id', as: 'entry' });
JournalEntryLine.belongsTo(ChartOfAccount, { foreignKey: 'account_id', as: 'account' });
ChartOfAccount.hasMany(JournalEntryLine, { foreignKey: 'account_id', as: 'lines' });

Tenant.hasMany(AccountMapping, { foreignKey: 'tenant_id', as: 'account_mappings' });
AccountMapping.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
AccountMapping.belongsTo(ChartOfAccount, { foreignKey: 'account_id', as: 'account' });

// FixedAsset ↔ Tenant / Branch / ChartOfAccount / FixedAssetDepreciationEntry
Tenant.hasMany(FixedAsset, { foreignKey: 'tenant_id', as: 'fixed_assets' });
FixedAsset.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Branch.hasMany(FixedAsset, { foreignKey: 'branch_id', as: 'fixed_assets' });
FixedAsset.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch' });
FixedAsset.belongsTo(ChartOfAccount, { foreignKey: 'asset_account_id', as: 'asset_account' });
FixedAsset.belongsTo(ChartOfAccount, { foreignKey: 'accumulated_depreciation_account_id', as: 'accumulated_depreciation_account' });
FixedAsset.belongsTo(ChartOfAccount, { foreignKey: 'sale_account_id', as: 'sale_account' });
FixedAsset.belongsTo(JournalEntry, { foreignKey: 'disposal_journal_entry_id', as: 'disposal_entry' });
FixedAsset.belongsTo(User, { foreignKey: 'created_by', as: 'created_by_user' });

FixedAsset.hasMany(FixedAssetDepreciationEntry, { foreignKey: 'fixed_asset_id', as: 'depreciation_entries' });
FixedAssetDepreciationEntry.belongsTo(FixedAsset, { foreignKey: 'fixed_asset_id', as: 'fixed_asset' });
FixedAssetDepreciationEntry.belongsTo(JournalEntry, { foreignKey: 'journal_entry_id', as: 'journal_entry' });
FixedAsset.hasMany(FixedAssetUsage, { foreignKey: 'fixed_asset_id', as: 'usage' });
FixedAsset.hasMany(FixedAssetImpairment, { foreignKey: 'fixed_asset_id', as: 'impairments' });
FixedAssetImpairment.belongsTo(JournalEntry, { foreignKey: 'journal_entry_id', as: 'journal_entry' });
Tenant.hasMany(FixedAssetDepreciationEntry, { foreignKey: 'tenant_id', as: 'fixed_asset_depreciation_entries' });
FixedAssetDepreciationEntry.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });

// Loan ↔ Tenant / Branch / ChartOfAccount / LoanInstallment
Tenant.hasMany(Loan, { foreignKey: 'tenant_id', as: 'loans' });
Loan.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Branch.hasMany(Loan, { foreignKey: 'branch_id', as: 'loans' });
Loan.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch' });
Loan.belongsTo(ChartOfAccount, { foreignKey: 'liability_account_id', as: 'liability_account' });
Loan.belongsTo(ChartOfAccount, { foreignKey: 'interest_expense_account_id', as: 'interest_expense_account' });
Loan.belongsTo(User, { foreignKey: 'created_by', as: 'created_by_user' });

Loan.hasMany(LoanInstallment, { foreignKey: 'loan_id', as: 'installments' });
LoanInstallment.belongsTo(Loan, { foreignKey: 'loan_id', as: 'loan' });

// ExogenaFormatConfig / ExogenaConceptMapping / ExogenaManualRecord ↔ Tenant
Tenant.hasMany(ExogenaFormatConfig, { foreignKey: 'tenant_id', as: 'exogena_format_configs' });
ExogenaFormatConfig.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Tenant.hasMany(ExogenaConceptMapping, { foreignKey: 'tenant_id', as: 'exogena_concept_mappings' });
ExogenaConceptMapping.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Tenant.hasMany(ExogenaManualRecord, { foreignKey: 'tenant_id', as: 'exogena_manual_records' });
ExogenaManualRecord.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
ExogenaManualRecord.belongsTo(User, { foreignKey: 'created_by', as: 'created_by_user' });
Tenant.hasMany(ExogenaShareholder, { foreignKey: 'tenant_id', as: 'exogena_shareholders' });
ExogenaShareholder.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
ExogenaShareholder.belongsTo(User, { foreignKey: 'created_by', as: 'created_by_user' });
LoanInstallment.belongsTo(JournalEntry, { foreignKey: 'journal_entry_id', as: 'journal_entry' });
Tenant.hasMany(LoanInstallment, { foreignKey: 'tenant_id', as: 'loan_installments' });
LoanInstallment.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });

// BankAccount ↔ Tenant / ChartOfAccount / BankImportTemplate / BankTransaction
Tenant.hasMany(BankAccount, { foreignKey: 'tenant_id', as: 'bank_accounts' });
BankAccount.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
BankAccount.belongsTo(ChartOfAccount, { foreignKey: 'chart_of_account_id', as: 'chart_of_account' });
BankAccount.belongsTo(User, { foreignKey: 'created_by', as: 'created_by_user' });

BankAccount.hasMany(BankImportTemplate, { foreignKey: 'bank_account_id', as: 'import_templates' });
BankImportTemplate.belongsTo(BankAccount, { foreignKey: 'bank_account_id', as: 'bank_account' });
Tenant.hasMany(BankImportTemplate, { foreignKey: 'tenant_id', as: 'bank_import_templates' });
BankImportTemplate.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });

BankAccount.hasMany(BankTransaction, { foreignKey: 'bank_account_id', as: 'transactions' });
BankTransaction.belongsTo(BankAccount, { foreignKey: 'bank_account_id', as: 'bank_account' });
BankTransaction.belongsTo(JournalEntryLine, { foreignKey: 'matched_journal_entry_line_id', as: 'matched_line' });
Tenant.hasMany(BankTransaction, { foreignKey: 'tenant_id', as: 'bank_transactions' });
BankTransaction.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });

Tenant.hasMany(AccountMappingAudit, { foreignKey: 'tenant_id', as: 'account_mapping_audits' });
AccountMappingAudit.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
AccountMappingAudit.belongsTo(ChartOfAccount, { foreignKey: 'previous_account_id', as: 'previous_account' });
AccountMappingAudit.belongsTo(ChartOfAccount, { foreignKey: 'new_account_id', as: 'new_account' });
AccountMappingAudit.belongsTo(User, { foreignKey: 'changed_by', as: 'changed_by_user' });
AccountMigration.belongsTo(ChartOfAccount, { foreignKey: 'from_account_id', as: 'from_account' });
AccountMigration.belongsTo(ChartOfAccount, { foreignKey: 'to_account_id', as: 'to_account' });
AccountMigration.belongsTo(User, { foreignKey: 'created_by', as: 'created_by_user' });

SubscriptionPlan.hasMany(TenantSubscription, { foreignKey: 'plan_id', as: 'subscriptions' });
TenantSubscription.belongsTo(SubscriptionPlan, { foreignKey: 'plan_id', as: 'plan' });

TenantSubscription.hasMany(SubscriptionInvoice, { foreignKey: 'subscription_id', as: 'invoices' });
SubscriptionInvoice.belongsTo(TenantSubscription, { foreignKey: 'subscription_id', as: 'subscription' });

SubscriptionInvoice.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
SubscriptionInvoice.belongsTo(SubscriptionPlan, { foreignKey: 'plan_id', as: 'plan' });

Invoice.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Invoice.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });

TenantMercadoPagoConfig.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Tenant.hasOne(TenantMercadoPagoConfig, { foreignKey: 'tenant_id', as: 'mercadopago_config' });

TenantMetaConfig.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Tenant.hasOne(TenantMetaConfig, { foreignKey: 'tenant_id', as: 'meta_config' });

Permission.hasMany(RolePermission, { foreignKey: 'permission_id', as: 'role_permissions' });
RolePermission.belongsTo(Permission, { foreignKey: 'permission_id', as: 'permission' });

// Relaciones de Ventas
Customer.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Tenant.hasMany(Customer, { foreignKey: 'tenant_id', as: 'customers' });

Customer.hasMany(Sale, { foreignKey: 'customer_id', as: 'sales' });
Sale.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer' });

Sale.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Tenant.hasMany(Sale, { foreignKey: 'tenant_id', as: 'sales' });

Sale.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });
User.hasMany(Sale, { foreignKey: 'created_by', as: 'created_sales' });

// Técnico asignado en venta directa
Sale.belongsTo(User, { foreignKey: 'technician_id', as: 'technician' });
User.hasMany(Sale, { foreignKey: 'technician_id', as: 'technician_sales' });

Sale.hasMany(SaleItem, { foreignKey: 'sale_id', as: 'items' });
SaleItem.belongsTo(Sale, { foreignKey: 'sale_id', as: 'sale' });

// Factura consolidada ↔ remisiones agrupadas (services/sales/remisionInvoicing.service.js)
Sale.hasMany(Sale, { foreignKey: 'invoiced_in_sale_id', as: 'invoiced_remisiones' });
Sale.belongsTo(Sale, { foreignKey: 'invoiced_in_sale_id', as: 'consolidated_invoice' });

SaleItem.belongsTo(Product, { foreignKey: 'product_id', as: 'product' });
Product.hasMany(SaleItem, { foreignKey: 'product_id', as: 'sale_items' });

// ============= NUEVAS RELACIONES - MOVIMIENTOS AVANZADOS =============

// CustomerReturn - Sale
CustomerReturn.belongsTo(Sale, { foreignKey: 'sale_id', as: 'sale' });
Sale.hasMany(CustomerReturn, { foreignKey: 'sale_id', as: 'returns' });

// CustomerReturn - Customer
CustomerReturn.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer' });
Customer.hasMany(CustomerReturn, { foreignKey: 'customer_id', as: 'returns' });

// CustomerReturn - CustomerReturnItem
CustomerReturn.hasMany(CustomerReturnItem, { foreignKey: 'return_id', as: 'items' });
CustomerReturnItem.belongsTo(CustomerReturn, { foreignKey: 'return_id', as: 'return' });

// CustomerReturnItem - SaleItem
CustomerReturnItem.belongsTo(SaleItem, { foreignKey: 'sale_item_id', as: 'saleItem' });
SaleItem.hasMany(CustomerReturnItem, { foreignKey: 'sale_item_id', as: 'return_items' });

// CustomerReturnItem - Product
CustomerReturnItem.belongsTo(Product, { foreignKey: 'product_id', as: 'product' });
Product.hasMany(CustomerReturnItem, { foreignKey: 'product_id', as: 'customer_return_items' });

// Máquina de estados + bitácora de las devoluciones de venta y de compra (req. 3.5 / 4.2).
// Un solo hook por modelo: valida la transición y registra quién y cuándo.
attachReturnStateMachine(CustomerReturn, 'customer', () => ReturnStatusEvent);
attachReturnStateMachine(SupplierReturn, 'supplier', () => ReturnStatusEvent);

// SupplierReturn - Purchase
SupplierReturn.belongsTo(Purchase, { foreignKey: 'purchase_id', as: 'purchase' });
Purchase.hasMany(SupplierReturn, { foreignKey: 'purchase_id', as: 'returns' });

// SupplierReturn - Supplier
SupplierReturn.belongsTo(Supplier, { foreignKey: 'supplier_id', as: 'supplier' });
Supplier.hasMany(SupplierReturn, { foreignKey: 'supplier_id', as: 'returns' });

// SupplierReturn - SupplierReturnItem
SupplierReturn.hasMany(SupplierReturnItem, { foreignKey: 'return_id', as: 'items' });
SupplierReturnItem.belongsTo(SupplierReturn, { foreignKey: 'return_id', as: 'return' });

// SupplierReturnItem - Product
SupplierReturnItem.belongsTo(Product, { foreignKey: 'product_id', as: 'product' });
Product.hasMany(SupplierReturnItem, { foreignKey: 'product_id', as: 'supplier_return_items' });

// SupplierReturnItem - PurchaseItem
SupplierReturnItem.belongsTo(PurchaseItem, { foreignKey: 'purchase_item_id', as: 'purchaseItem' });
PurchaseItem.hasMany(SupplierReturnItem, { foreignKey: 'purchase_item_id', as: 'return_items' });

// Transfer - Warehouse (from/to)
Transfer.belongsTo(Warehouse, { foreignKey: 'from_warehouse_id', as: 'fromWarehouse' });
Transfer.belongsTo(Warehouse, { foreignKey: 'to_warehouse_id', as: 'toWarehouse' });
Warehouse.hasMany(Transfer, { foreignKey: 'from_warehouse_id', as: 'outgoing_transfers' });
Warehouse.hasMany(Transfer, { foreignKey: 'to_warehouse_id', as: 'incoming_transfers' });

// Transfer - TransferItem
Transfer.hasMany(TransferItem, { foreignKey: 'transfer_id', as: 'items' });
TransferItem.belongsTo(Transfer, { foreignKey: 'transfer_id', as: 'transfer' });

// TransferItem - Product
TransferItem.belongsTo(Product, { foreignKey: 'product_id', as: 'product' });
Product.hasMany(TransferItem, { foreignKey: 'product_id', as: 'transfer_items' });

// InternalConsumption - Warehouse
InternalConsumption.belongsTo(Warehouse, { foreignKey: 'warehouse_id', as: 'warehouse' });
Warehouse.hasMany(InternalConsumption, { foreignKey: 'warehouse_id', as: 'consumptions' });

// InternalConsumption - InternalConsumptionItem
InternalConsumption.hasMany(InternalConsumptionItem, { foreignKey: 'consumption_id', as: 'items' });
InternalConsumptionItem.belongsTo(InternalConsumption, { foreignKey: 'consumption_id', as: 'consumption' });

// InternalConsumptionItem - Product
InternalConsumptionItem.belongsTo(Product, { foreignKey: 'product_id', as: 'product' });
Product.hasMany(InternalConsumptionItem, { foreignKey: 'product_id', as: 'consumption_items' });

// ✅ NUEVAS RELACIONES - SISTEMA DE ANUNCIOS =============

// Announcement - User (creator)
Announcement.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });
User.hasMany(Announcement, { foreignKey: 'created_by', as: 'created_announcements' });

// UserAnnouncementView - User
UserAnnouncementView.belongsTo(User, { foreignKey: 'user_id', as: 'user' });
User.hasMany(UserAnnouncementView, { foreignKey: 'user_id', as: 'announcement_views' });

// UserAnnouncementView - Announcement
UserAnnouncementView.belongsTo(Announcement, { foreignKey: 'announcement_id', as: 'announcement' });
Announcement.hasMany(UserAnnouncementView, { foreignKey: 'announcement_id', as: 'views' });

// ✅ NUEVAS RELACIONES - BLOG =============

// BlogPost - User (author)
BlogPost.belongsTo(User, { foreignKey: 'author_id', as: 'author' });
User.hasMany(BlogPost, { foreignKey: 'author_id', as: 'blog_posts' });
// ============= RELACIONES - CATÁLOGO VEHÍCULOS =============

// VehicleBrand ↔ VehicleLine (1:N)
VehicleBrand.hasMany(VehicleLine, { foreignKey: 'brand_id', as: 'lines' });
VehicleLine.belongsTo(VehicleBrand, { foreignKey: 'brand_id', as: 'brand' });

// ============= RELACIONES - TALLER =============

// Vehicle ↔ Customer
Vehicle.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer' });
Customer.hasMany(Vehicle, { foreignKey: 'customer_id', as: 'vehicles' });

// WorkOrder ↔ Vehicle
WorkOrder.belongsTo(Vehicle, { foreignKey: 'vehicle_id', as: 'vehicle' });
Vehicle.hasMany(WorkOrder, { foreignKey: 'vehicle_id', as: 'work_orders' });

// WorkOrder ↔ Customer
WorkOrder.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer' });
Customer.hasMany(WorkOrder, { foreignKey: 'customer_id', as: 'work_orders' });
// Conductor distinto al propietario: la OT se factura a su nombre.
WorkOrder.belongsTo(Customer, { foreignKey: 'driver_customer_id', as: 'driver' });

// WorkOrder ↔ User (técnico)
WorkOrder.belongsTo(User, { foreignKey: 'technician_id', as: 'technician' });
User.hasMany(WorkOrder, { foreignKey: 'technician_id', as: 'work_orders_assigned' });

// WorkOrder ↔ User (creador)
WorkOrder.belongsTo(User, { foreignKey: 'created_by', as: 'creator_wo' });

// WorkOrder ↔ Warehouse
WorkOrder.belongsTo(Warehouse, { foreignKey: 'warehouse_id', as: 'warehouse' });

// WorkOrder ↔ Sale (remisión generada)
WorkOrder.belongsTo(Sale, { foreignKey: 'sale_id', as: 'sale' });
Sale.hasOne(WorkOrder, { foreignKey: 'sale_id', as: 'work_order' });

// WorkOrderItem ↔ WorkOrder
WorkOrderItem.belongsTo(WorkOrder, { foreignKey: 'work_order_id', as: 'work_order' });
WorkOrder.hasMany(WorkOrderItem, { foreignKey: 'work_order_id', as: 'items' });

// WorkOrderQuoteRequest ↔ WorkOrder / WorkOrderItem
WorkOrderQuoteRequest.belongsTo(WorkOrder, { foreignKey: 'work_order_id', as: 'work_order' });
WorkOrder.hasMany(WorkOrderQuoteRequest, { foreignKey: 'work_order_id', as: 'quote_requests' });
WorkOrderItem.belongsTo(WorkOrderQuoteRequest, { foreignKey: 'quote_request_id', as: 'quote_request' });
WorkOrderQuoteRequest.hasMany(WorkOrderItem, { foreignKey: 'quote_request_id', as: 'items' });

// CustomerConsent ↔ Customer / WorkOrder / LegalDocumentVersion
CustomerConsent.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer' });
Customer.hasMany(CustomerConsent, { foreignKey: 'customer_id', as: 'consents' });
CustomerConsent.belongsTo(WorkOrder, { foreignKey: 'work_order_id', as: 'work_order' });
WorkOrder.hasMany(CustomerConsent, { foreignKey: 'work_order_id', as: 'consents' });
CustomerConsent.belongsTo(LegalDocumentVersion, { foreignKey: 'document_version_id', as: 'document_version' });

// WorkshopBay ↔ Branch / WorkOrder (pantalla de taller)
WorkshopBay.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch' });
Branch.hasMany(WorkshopBay, { foreignKey: 'branch_id', as: 'workshop_bays' });
WorkOrder.belongsTo(WorkshopBay, { foreignKey: 'bay_id', as: 'bay' });
WorkshopBay.hasMany(WorkOrder, { foreignKey: 'bay_id', as: 'work_orders' });

// WorkshopAppointmentConfig ↔ Branch
WorkshopAppointmentConfig.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch' });
Branch.hasOne(WorkshopAppointmentConfig, { foreignKey: 'branch_id', as: 'appointment_config' });

// WorkshopAppointment ↔ Branch / Customer / Vehicle / WorkOrder / User
WorkshopAppointment.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch' });
WorkshopAppointment.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer' });
WorkshopAppointment.belongsTo(Vehicle, { foreignKey: 'vehicle_id', as: 'vehicle' });
WorkshopAppointment.belongsTo(WorkOrder, { foreignKey: 'converted_to_work_order_id', as: 'work_order' });
WorkshopAppointment.belongsTo(User, { foreignKey: 'confirmed_by', as: 'confirmed_by_user' });

// WorkOrderItem ↔ Product
WorkOrderItem.belongsTo(Product, { foreignKey: 'product_id', as: 'product' });
Product.hasMany(WorkOrderItem, { foreignKey: 'product_id', as: 'work_order_items' });

// DiagramTemplate ↔ Tenant (NULL = biblioteca compartida global)
DiagramTemplate.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });

// DiagramTemplateSetting ↔ DiagramTemplate (activación y categorías extra por taller)
DiagramTemplate.hasMany(DiagramTemplateSetting, { foreignKey: 'diagram_template_id', as: 'settings' });
DiagramTemplateSetting.belongsTo(DiagramTemplate, { foreignKey: 'diagram_template_id', as: 'diagram_template' });

// WorkOrderDiagnosisMark ↔ WorkOrder / DiagramTemplate / Product / User
WorkOrderDiagnosisMark.belongsTo(WorkOrder, { foreignKey: 'work_order_id', as: 'work_order' });
WorkOrder.hasMany(WorkOrderDiagnosisMark, { foreignKey: 'work_order_id', as: 'diagnosis_marks' });
WorkOrderDiagnosisMark.belongsTo(DiagramTemplate, { foreignKey: 'diagram_template_id', as: 'diagram_template' });
DiagramTemplate.hasMany(WorkOrderDiagnosisMark, { foreignKey: 'diagram_template_id', as: 'marks' });
WorkOrderDiagnosisMark.belongsTo(Product, { foreignKey: 'suggested_product_id', as: 'suggested_product' });
WorkOrderDiagnosisMark.belongsTo(WorkOrderItem, { foreignKey: 'generated_item_id', as: 'generated_item' });
WorkOrderDiagnosisMark.belongsTo(User, { foreignKey: 'marked_by', as: 'marked_by_user' });

// SaleDiagnosisMark ↔ Sale / DiagramTemplate / Product / User (espejo de arriba, para cotizaciones)
SaleDiagnosisMark.belongsTo(Sale, { foreignKey: 'sale_id', as: 'sale' });
Sale.hasMany(SaleDiagnosisMark, { foreignKey: 'sale_id', as: 'diagnosis_marks' });
SaleDiagnosisMark.belongsTo(DiagramTemplate, { foreignKey: 'diagram_template_id', as: 'diagram_template' });
DiagramTemplate.hasMany(SaleDiagnosisMark, { foreignKey: 'diagram_template_id', as: 'sale_marks' });
SaleDiagnosisMark.belongsTo(Product, { foreignKey: 'suggested_product_id', as: 'suggested_product' });
SaleDiagnosisMark.belongsTo(SaleItem, { foreignKey: 'generated_item_id', as: 'generated_item' });
SaleDiagnosisMark.belongsTo(User, { foreignKey: 'marked_by', as: 'marked_by_user' });

// Conversión cotización → OT (quote_sale_id es distinto del sale_id ya
// existente en WorkOrder, que es la remisión generada al CERRAR la OT)
WorkOrder.belongsTo(Sale, { foreignKey: 'quote_sale_id', as: 'quote_sale' });
Sale.hasOne(WorkOrder, { foreignKey: 'quote_sale_id', as: 'work_order_from_quote' });
Sale.belongsTo(WorkOrder, { foreignKey: 'converted_to_work_order_id', as: 'converted_work_order' });

// ── CRM (Fase 1) ─────────────────────────────────────────────────────────────
// Customer ↔ User (asesor/vendedor dueño de la cuenta)
Customer.belongsTo(User, { foreignKey: 'owner_user_id', as: 'owner' });
User.hasMany(Customer, { foreignKey: 'owner_user_id', as: 'owned_customers' });

// CustomerInteraction ↔ Customer / User / Sale / WorkOrder
Customer.hasMany(CustomerInteraction, { foreignKey: 'customer_id', as: 'interactions' });
CustomerInteraction.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer' });
CustomerInteraction.belongsTo(User, { foreignKey: 'user_id', as: 'user' });
CustomerInteraction.belongsTo(Sale, { foreignKey: 'related_sale_id', as: 'related_sale' });
CustomerInteraction.belongsTo(WorkOrder, { foreignKey: 'related_work_order_id', as: 'related_work_order' });

// ── CRM (Fase 2) — pipeline, seguimiento y segmentación ──────────────────────
Customer.hasMany(Opportunity, { foreignKey: 'customer_id', as: 'opportunities' });
Opportunity.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer' });
Opportunity.belongsTo(User, { foreignKey: 'owner_user_id', as: 'owner' });
Opportunity.belongsTo(Sale, { foreignKey: 'quote_sale_id', as: 'quote_sale' });
Sale.hasOne(Opportunity, { foreignKey: 'quote_sale_id', as: 'opportunity' });
Opportunity.belongsTo(WorkOrder, { foreignKey: 'work_order_id', as: 'work_order' });
Opportunity.hasMany(FollowUpTask, { foreignKey: 'opportunity_id', as: 'follow_up_tasks' });

Customer.hasMany(FollowUpTask, { foreignKey: 'customer_id', as: 'follow_up_tasks' });
FollowUpTask.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer' });
FollowUpTask.belongsTo(Opportunity, { foreignKey: 'opportunity_id', as: 'opportunity' });
FollowUpTask.belongsTo(User, { foreignKey: 'assigned_to_user_id', as: 'assigned_to' });
FollowUpTask.belongsTo(User, { foreignKey: 'created_by_user_id', as: 'created_by' });

Customer.belongsToMany(CustomerTag, { through: CustomerTagAssignment, foreignKey: 'customer_id', otherKey: 'customer_tag_id', as: 'tags' });
CustomerTag.belongsToMany(Customer, { through: CustomerTagAssignment, foreignKey: 'customer_tag_id', otherKey: 'customer_id', as: 'customers' });

// ── CRM (Fase C.1) — motor de automatizaciones ────────────────────────────
CrmAutomationRule.belongsTo(User, { foreignKey: 'created_by_user_id', as: 'created_by' });
CrmAutomationRule.belongsTo(User, { foreignKey: 'last_round_robin_user_id', as: 'last_round_robin_user' });
CrmAutomationRule.hasMany(CrmAutomationRuleLog, { foreignKey: 'automation_rule_id', as: 'logs' });

WaConversation.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer' });
WaConversation.belongsTo(User, { foreignKey: 'assigned_user_id', as: 'assignee' });
WaConversation.hasMany(WaMessage, { foreignKey: 'conversation_id', as: 'messages' });
WaMessage.belongsTo(WaConversation, { foreignKey: 'conversation_id', as: 'conversation' });
WaMessage.belongsTo(User, { foreignKey: 'sent_by_user_id', as: 'sent_by' });
Customer.hasMany(WaConversation, { foreignKey: 'customer_id', as: 'wa_conversations' });

WaCampaign.hasMany(WaCampaignRecipient, { foreignKey: 'campaign_id', as: 'recipients' });
WaCampaignRecipient.belongsTo(WaCampaign, { foreignKey: 'campaign_id', as: 'campaign' });
WaReminderJob.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer' });
WaCampaign.belongsTo(User, { foreignKey: 'created_by_user_id', as: 'created_by' });
CrmAutomationRuleLog.belongsTo(CrmAutomationRule, { foreignKey: 'automation_rule_id', as: 'rule' });
CrmAutomationRuleLog.belongsTo(Opportunity, { foreignKey: 'opportunity_id', as: 'opportunity' });

// ── CRM Gamificación (Fase 1) ─────────────────────────────────────────────
CrmGoal.belongsTo(User, { foreignKey: 'created_by_user_id', as: 'created_by' });
CrmGoal.hasMany(CrmGoalProgress, { foreignKey: 'goal_id', as: 'progress_entries' });
CrmGoalProgress.belongsTo(CrmGoal, { foreignKey: 'goal_id', as: 'goal' });
// Fase 5 (§10) — recompensas colgadas de la meta y de su regla.
CrmGoal.hasMany(CrmRewardRule, { foreignKey: 'goal_id', as: 'reward_rules' });
CrmRewardRule.belongsTo(CrmGoal, { foreignKey: 'goal_id', as: 'goal' });
CrmRewardRule.hasMany(CrmReward, { foreignKey: 'reward_rule_id', as: 'rewards' });
CrmReward.belongsTo(CrmRewardRule, { foreignKey: 'reward_rule_id', as: 'rule' });
CrmReward.belongsTo(CrmGoal, { foreignKey: 'goal_id', as: 'goal' });
CrmReward.belongsTo(User, { foreignKey: 'user_id', as: 'user' });
CrmReward.belongsTo(Employee, { foreignKey: 'employee_id', as: 'employee' });
CrmReward.belongsTo(PayrollNovedad, { foreignKey: 'payroll_novedad_id', as: 'payroll_novedad' });

// WorkOrderItem ↔ User (técnico responsable del ítem)
WorkOrderItem.belongsTo(User, { foreignKey: 'technician_id', as: 'item_technician' });
User.hasMany(WorkOrderItem, { foreignKey: 'technician_id', as: 'work_order_items_assigned' });

// SaleItem ↔ User (técnico responsable del ítem)
SaleItem.belongsTo(User, { foreignKey: 'technician_id', as: 'item_technician' });
User.hasMany(SaleItem, { foreignKey: 'technician_id', as: 'sale_items_assigned' });

// CommissionSettlement ↔ User (técnico)
CommissionSettlement.belongsTo(User, { foreignKey: 'technician_id', as: 'technician' });
User.hasMany(CommissionSettlement, { foreignKey: 'technician_id', as: 'commission_settlements' });

// CommissionSettlement ↔ User (creador)
CommissionSettlement.belongsTo(User, { foreignKey: 'created_by', as: 'creator_cs' });

// CommissionSettlement ↔ CommissionSettlementItem
CommissionSettlement.hasMany(CommissionSettlementItem, { foreignKey: 'settlement_id', as: 'items' });
CommissionSettlementItem.belongsTo(CommissionSettlement, { foreignKey: 'settlement_id', as: 'settlement' });

// CommissionSettlementItem ↔ WorkOrder
CommissionSettlementItem.belongsTo(WorkOrder, { foreignKey: 'work_order_id', as: 'work_order' });
WorkOrder.hasMany(CommissionSettlementItem, { foreignKey: 'work_order_id', as: 'settlement_items' });

// WorkOrder ↔ CommissionSettlement (liquidación en la que fue incluida)
WorkOrder.belongsTo(CommissionSettlement, { foreignKey: 'settlement_id', as: 'commission_settlement' });

// ProductCommissionSettlement ↔ User
ProductCommissionSettlement.belongsTo(User, { foreignKey: 'user_id', as: 'user_pcs' });
User.hasMany(ProductCommissionSettlement, { foreignKey: 'user_id', as: 'product_commission_settlements' });
ProductCommissionSettlement.belongsTo(User, { foreignKey: 'created_by', as: 'creator_pcs' });

// ProductCommissionSettlement ↔ Items
ProductCommissionSettlement.hasMany(ProductCommissionSettlementItem, { foreignKey: 'settlement_id', as: 'items' });
ProductCommissionSettlementItem.belongsTo(ProductCommissionSettlement, { foreignKey: 'settlement_id', as: 'settlement' });

// ProductCommissionSettlementItem ↔ WorkOrder
ProductCommissionSettlementItem.belongsTo(WorkOrder, { foreignKey: 'work_order_id', as: 'work_order' });
WorkOrder.hasMany(ProductCommissionSettlementItem, { foreignKey: 'work_order_id', as: 'product_settlement_items' });

// WorkOrder ↔ ProductCommissionSettlement
WorkOrder.belongsTo(ProductCommissionSettlement, { foreignKey: 'product_settlement_id', as: 'product_commission_settlement' });

// Sale ↔ ProductCommissionSettlement (ventas directas liquidadas en productos)
Sale.belongsTo(ProductCommissionSettlement, { foreignKey: 'product_settlement_id', as: 'product_commission_settlement' });
// Sale ↔ CommissionSettlement (ventas directas liquidadas en servicios)
Sale.belongsTo(CommissionSettlement, { foreignKey: 'labor_settlement_id', as: 'labor_commission_settlement' });

// CommissionSettlementItem ↔ Sale (item de venta directa)
CommissionSettlementItem.belongsTo(Sale, { foreignKey: 'sale_id', as: 'sale' });
// ProductCommissionSettlementItem ↔ Sale (item de venta directa)
ProductCommissionSettlementItem.belongsTo(Sale, { foreignKey: 'sale_id', as: 'sale' });

// ── Comisiones por categoría de trabajo ──────────────────────────────────
CommissionCategory.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });

CommissionCategory.hasMany(TechnicianCommissionRate, { foreignKey: 'commission_category_id', as: 'technician_rates' });
TechnicianCommissionRate.belongsTo(CommissionCategory, { foreignKey: 'commission_category_id', as: 'category' });
TechnicianCommissionRate.belongsTo(User, { foreignKey: 'technician_id', as: 'technician' });
User.hasMany(TechnicianCommissionRate, { foreignKey: 'technician_id', as: 'commission_rates' });

CommissionCategory.hasMany(DiagramSystemCommissionMap, { foreignKey: 'commission_category_id', as: 'diagram_mappings' });
DiagramSystemCommissionMap.belongsTo(CommissionCategory, { foreignKey: 'commission_category_id', as: 'category' });

CommissionCategory.hasMany(Category, { foreignKey: 'commission_category_id', as: 'catalog_categories' });
Category.belongsTo(CommissionCategory, { foreignKey: 'commission_category_id', as: 'commission_category' });

CommissionCategory.hasMany(WorkOrderItem, { foreignKey: 'commission_category_id', as: 'work_order_items' });
WorkOrderItem.belongsTo(CommissionCategory, { foreignKey: 'commission_category_id', as: 'commission_category' });

CommissionCategory.hasMany(CommissionSettlementItem, { foreignKey: 'commission_category_id', as: 'settlement_items' });
CommissionSettlementItem.belongsTo(CommissionCategory, { foreignKey: 'commission_category_id', as: 'commission_category' });

// ── Mantenimientos del vehículo (portal del cliente) ─────────────────────
MaintenanceType.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
MaintenanceType.hasMany(VehicleMaintenanceRecord, { foreignKey: 'maintenance_type_id', as: 'records' });
VehicleMaintenanceRecord.belongsTo(MaintenanceType, { foreignKey: 'maintenance_type_id', as: 'maintenance_type' });
Vehicle.hasMany(VehicleMaintenanceRecord, { foreignKey: 'vehicle_id', as: 'maintenance_records' });
VehicleMaintenanceRecord.belongsTo(Vehicle, { foreignKey: 'vehicle_id', as: 'vehicle' });
WorkOrder.hasMany(VehicleMaintenanceRecord, { foreignKey: 'work_order_id', as: 'maintenance_records' });
VehicleMaintenanceRecord.belongsTo(WorkOrder, { foreignKey: 'work_order_id', as: 'work_order' });

// Recordatorios de vencimiento de SOAT / técnico-mecánica (vehicleReminderService.js)
Vehicle.hasMany(VehicleReminderLog, { foreignKey: 'vehicle_id', as: 'reminder_logs' });
VehicleReminderLog.belongsTo(Vehicle, { foreignKey: 'vehicle_id', as: 'vehicle' });

// Hoja de vida 360 + peritajes
Vehicle.hasMany(VehicleOwner, { foreignKey: 'vehicle_id', as: 'owners' });
VehicleOwner.belongsTo(Vehicle, { foreignKey: 'vehicle_id', as: 'vehicle' });
VehicleOwner.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer' });
VehicleOwner.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });
Vehicle.hasMany(VehicleRuntSnapshot, { foreignKey: 'vehicle_id', as: 'runt_snapshots' });
VehicleRuntSnapshot.belongsTo(Vehicle, { foreignKey: 'vehicle_id', as: 'vehicle' });
VehicleRuntSnapshot.belongsTo(User, { foreignKey: 'consulted_by', as: 'consultant' });
Vehicle.hasMany(VehicleInspection, { foreignKey: 'vehicle_id', as: 'inspections' });
VehicleInspection.belongsTo(Vehicle, { foreignKey: 'vehicle_id', as: 'vehicle' });
VehicleInspection.belongsTo(Customer, { foreignKey: 'owner_customer_id', as: 'owner' });
VehicleInspection.belongsTo(Customer, { foreignKey: 'requester_customer_id', as: 'requester' });
VehicleInspection.belongsTo(User, { foreignKey: 'inspector_id', as: 'inspector' });
VehicleInspection.belongsTo(InspectionTemplate, { foreignKey: 'template_id', as: 'template' });
VehicleInspection.belongsTo(VehicleRuntSnapshot, { foreignKey: 'runt_snapshot_id', as: 'runt_snapshot' });
VehicleInspection.belongsTo(WorkOrder, { foreignKey: 'work_order_id', as: 'work_order' });
VehicleInspection.belongsTo(Sale, { foreignKey: 'sale_id', as: 'sale' });
VehicleInspection.hasMany(VehicleInspectionItem, { foreignKey: 'inspection_id', as: 'items' });
VehicleInspectionItem.belongsTo(VehicleInspection, { foreignKey: 'inspection_id', as: 'inspection' });
// Historial de propietarios: cualquier camino que cree el vehículo o le
// cambie customer_id (ficha, OT, OT rápida, citas, ventas) deja la fila en
// vehicle_owners. Vehicle.update estático (sin individualHooks) no pasa por
// aquí, pero ninguno de esos cambia el propietario. ownerChangeBy / ownerChangeDate /
// ownerChangeNotes son opciones propias que puede pasar quien llama.
Vehicle.addHook('afterCreate', 'vehicleOwnerHistory', async (vehicle, options) => {
  if (!vehicle.customer_id) return;
  await VehicleOwner.create({
    tenant_id: vehicle.tenant_id, vehicle_id: vehicle.id, customer_id: vehicle.customer_id,
    started_at: new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' }),
    source: 'inicial', created_by: options.ownerChangeBy || null,
  }, { transaction: options.transaction });
});
Vehicle.addHook('afterUpdate', 'vehicleOwnerHistory', async (vehicle, options) => {
  if (!vehicle.changed('customer_id')) return;
  const { recordOwnerChange } = require('../services/workshop/vehicle360.service');
  await recordOwnerChange(vehicle, vehicle.previous('customer_id'), vehicle.customer_id, options.ownerChangeBy || null, {
    transaction: options.transaction, date: options.ownerChangeDate, notes: options.ownerChangeNotes,
  });
});

// ── Cruce con nómina (categoría DIAN "Comisiones") ───────────────────────
CommissionSettlement.belongsTo(Employee, { foreignKey: 'employee_id', as: 'employee' });
CommissionSettlement.belongsTo(PayrollNovedad, { foreignKey: 'payroll_novedad_id', as: 'payroll_novedad' });

// ============= RELACIONES - DIAN =============

// DianResolution ↔ Tenant
DianResolution.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Tenant.hasMany(DianResolution, { foreignKey: 'tenant_id', as: 'dian_resolutions' });

// DianReceivedDocument (Excel de documentos recibidos del portal DIAN)
DianReceivedDocument.belongsTo(Purchase, { foreignKey: 'purchase_id', as: 'purchase' });
DianReceivedDocument.belongsTo(Expense, { foreignKey: 'expense_id', as: 'expense' });
DianReceivedDocument.belongsTo(Supplier, { foreignKey: 'supplier_id', as: 'supplier' });

// DianEvent ↔ Tenant
DianEvent.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Tenant.hasMany(DianEvent, { foreignKey: 'tenant_id', as: 'dian_events' });

// DianEvent ↔ Sale
DianEvent.belongsTo(Sale, { foreignKey: 'sale_id', as: 'sale' });
Sale.hasMany(DianEvent, { foreignKey: 'sale_id', as: 'dian_events' });

// DianEvent ↔ Purchase (se conserva para filtrar eventos por compra sin JOIN)
DianEvent.belongsTo(Purchase, { foreignKey: 'purchase_id', as: 'purchase' });
Purchase.hasMany(DianEvent, { foreignKey: 'purchase_id', as: 'dian_events' });

// DianEvent ↔ SupportDocument (Documento Soporte, origen purchase o expense)
DianEvent.belongsTo(SupportDocument, { foreignKey: 'support_document_id', as: 'support_document' });
SupportDocument.hasMany(DianEvent, { foreignKey: 'support_document_id', as: 'dian_events' });

// RadianEvent ↔ Tenant / Purchase / Sale
RadianEvent.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
RadianEvent.belongsTo(Purchase, { foreignKey: 'purchase_id', as: 'purchase' });
Purchase.hasMany(RadianEvent, { foreignKey: 'purchase_id', as: 'radian_events' });
RadianEvent.belongsTo(Sale, { foreignKey: 'sale_id', as: 'sale' });
Sale.hasMany(RadianEvent, { foreignKey: 'sale_id', as: 'radian_events' });
RadianEvent.belongsTo(User, { foreignKey: 'issuer_user_id', as: 'issuer' });

// RadianAlert ↔ Tenant / Purchase / Sale
RadianAlert.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
RadianAlert.belongsTo(Purchase, { foreignKey: 'purchase_id', as: 'purchase' });
Purchase.hasMany(RadianAlert, { foreignKey: 'purchase_id', as: 'radian_alerts' });
RadianAlert.belongsTo(Sale, { foreignKey: 'sale_id', as: 'sale' });
Sale.hasMany(RadianAlert, { foreignKey: 'sale_id', as: 'radian_alerts' });

// SupportDocument ↔ Tenant / Branch / Purchase / Expense / User
SupportDocument.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
SupportDocument.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch' });
SupportDocument.belongsTo(Purchase, { foreignKey: 'purchase_id', as: 'purchase' });
Purchase.hasOne(SupportDocument, { foreignKey: 'purchase_id', as: 'support_document' });
SupportDocument.belongsTo(Expense, { foreignKey: 'expense_id', as: 'expense' });
Expense.hasOne(SupportDocument, { foreignKey: 'expense_id', as: 'support_document' });
SupportDocument.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });

// SupportDocumentAdjustment ↔ Tenant / SupportDocument / User
SupportDocumentAdjustment.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
SupportDocumentAdjustment.belongsTo(SupportDocument, { foreignKey: 'support_document_id', as: 'support_document' });
SupportDocument.hasMany(SupportDocumentAdjustment, { foreignKey: 'support_document_id', as: 'adjustments' });
SupportDocumentAdjustment.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });

// Asistente de IA
AiConversation.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
AiConversation.belongsTo(User, { foreignKey: 'user_id', as: 'user' });
AiConversation.hasMany(AiMessage, { foreignKey: 'conversation_id', as: 'messages' });
AiMessage.belongsTo(AiConversation, { foreignKey: 'conversation_id', as: 'conversation' });

// Asistente de IA — propuestas (Fase 2)
AiConversation.hasMany(AiProposal, { foreignKey: 'conversation_id', as: 'proposals' });
AiProposal.belongsTo(AiConversation, { foreignKey: 'conversation_id', as: 'conversation' });
AiProposal.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
AiProposal.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });
AiProposal.belongsTo(User, { foreignKey: 'reviewed_by', as: 'reviewer' });

// ============= RELACIONES - MÓDULO DE SOPORTE =============


// SupportTicket ↔ Tenant
SupportTicket.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Tenant.hasMany(SupportTicket, { foreignKey: 'tenant_id', as: 'support_tickets' });

// SupportTicket ↔ User (creador / agente asignado)
SupportTicket.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });
User.hasMany(SupportTicket, { foreignKey: 'created_by', as: 'created_support_tickets' });
SupportTicket.belongsTo(User, { foreignKey: 'assigned_agent_id', as: 'assigned_agent' });
User.hasMany(SupportTicket, { foreignKey: 'assigned_agent_id', as: 'assigned_support_tickets' });

// SupportTicketMessage ↔ SupportTicket / User
SupportTicket.hasMany(SupportTicketMessage, { foreignKey: 'ticket_id', as: 'messages' });
SupportTicketMessage.belongsTo(SupportTicket, { foreignKey: 'ticket_id', as: 'ticket' });
SupportTicketMessage.belongsTo(User, { foreignKey: 'author_id', as: 'author' });
User.hasMany(SupportTicketMessage, { foreignKey: 'author_id', as: 'support_ticket_messages' });

// SupportTicketAttachment ↔ SupportTicket / SupportTicketMessage
SupportTicket.hasMany(SupportTicketAttachment, { foreignKey: 'ticket_id', as: 'attachments' });
SupportTicketAttachment.belongsTo(SupportTicket, { foreignKey: 'ticket_id', as: 'ticket' });
SupportTicketMessage.hasMany(SupportTicketAttachment, { foreignKey: 'message_id', as: 'attachments' });
SupportTicketAttachment.belongsTo(SupportTicketMessage, { foreignKey: 'message_id', as: 'message' });

// RemoteSupportSession ↔ SupportTicket / Tenant / User (agente / cliente)
SupportTicket.hasMany(RemoteSupportSession, { foreignKey: 'ticket_id', as: 'remote_sessions' });
RemoteSupportSession.belongsTo(SupportTicket, { foreignKey: 'ticket_id', as: 'ticket' });
RemoteSupportSession.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Tenant.hasMany(RemoteSupportSession, { foreignKey: 'tenant_id', as: 'remote_support_sessions' });
RemoteSupportSession.belongsTo(User, { foreignKey: 'agent_id', as: 'agent' });
User.hasMany(RemoteSupportSession, { foreignKey: 'agent_id', as: 'agent_remote_sessions' });
RemoteSupportSession.belongsTo(User, { foreignKey: 'user_id', as: 'user' });
User.hasMany(RemoteSupportSession, { foreignKey: 'user_id', as: 'client_remote_sessions' });

// Nómina — Employee ↔ Tenant / Branch / User
Employee.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
Employee.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch' });
Employee.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });

// Nómina — PayrollConcept ↔ Tenant
PayrollConcept.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });

// Nómina — PayrollPeriod ↔ Tenant / Branch / User
PayrollPeriod.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
PayrollPeriod.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch' });
PayrollPeriod.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });
PayrollPeriod.belongsTo(User, { foreignKey: 'closed_by', as: 'closer' });

// Nómina — PayrollDocument ↔ Tenant / Branch / Employee / PayrollPeriod
PayrollDocument.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
PayrollDocument.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch' });
PayrollDocument.belongsTo(Employee, { foreignKey: 'employee_id', as: 'employee' });
PayrollDocument.belongsTo(PayrollPeriod, { foreignKey: 'payroll_period_id', as: 'period' });
PayrollDocument.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });
PayrollPeriod.hasMany(PayrollDocument, { foreignKey: 'payroll_period_id', as: 'documents' });
Employee.hasMany(PayrollDocument, { foreignKey: 'employee_id', as: 'payrollDocuments' });

// Nómina — PayrollDocumentAdjustment ↔ Tenant / PayrollDocument
PayrollDocumentAdjustment.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
PayrollDocumentAdjustment.belongsTo(PayrollDocument, { foreignKey: 'payroll_document_id', as: 'payrollDocument' });
PayrollDocumentAdjustment.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });
PayrollDocument.hasMany(PayrollDocumentAdjustment, { foreignKey: 'payroll_document_id', as: 'adjustments' });

// Nómina — PayrollNovedad ↔ Tenant / Employee / PayrollPeriod / PayrollConcept
PayrollNovedad.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
PayrollNovedad.belongsTo(Employee, { foreignKey: 'employee_id', as: 'employee' });
PayrollNovedad.belongsTo(PayrollPeriod, { foreignKey: 'payroll_period_id', as: 'period' });
PayrollNovedad.belongsTo(PayrollConcept, { foreignKey: 'payroll_concept_id', as: 'concept' });
PayrollNovedad.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });
PayrollPeriod.hasMany(PayrollNovedad, { foreignKey: 'payroll_period_id', as: 'novedades' });
Employee.hasMany(PayrollNovedad, { foreignKey: 'employee_id', as: 'novedades' });

// Nómina — PayrollSetting ↔ Tenant / User (1:1 por tenant)
PayrollSetting.belongsTo(Tenant, { foreignKey: 'tenant_id', as: 'tenant' });
PayrollSetting.belongsTo(User, { foreignKey: 'updated_by', as: 'updater' });

// Nómina — liquidaciones de vacaciones fuera de período (6.5)
PayrollVacationSettlement.belongsTo(Employee, { foreignKey: 'employee_id', as: 'employee' });
PayrollOpeningBalance.belongsTo(Employee, { foreignKey: 'employee_id', as: 'employee' });
PayrollVacationSettlement.belongsTo(PayrollPeriod, { foreignKey: 'payroll_period_id', as: 'period' });

// Nómina — PayrollPayment (desembolsos) ↔ PayrollPeriod / BankAccount / PayrollDocument
PayrollPayment.belongsTo(PayrollPeriod, { foreignKey: 'payroll_period_id', as: 'period' });
PayrollPeriod.hasMany(PayrollPayment, { foreignKey: 'payroll_period_id', as: 'payments' });
PayrollPayment.belongsTo(BankAccount, { foreignKey: 'bank_account_id', as: 'bankAccount' });
PayrollPayment.hasMany(PayrollDocument, { foreignKey: 'payment_id', as: 'documents' });
PayrollDocument.belongsTo(PayrollPayment, { foreignKey: 'payment_id', as: 'payment' });

// Proyectos ↔ cliente / cotización / bodega / responsable; presupuesto y BOM.
// Los documentos que llevan project_id (compras, gastos, ventas, traslados,
// bodegas, pedidos) se consultan por esa columna, sin asociación inversa.
Project.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer' });
Project.belongsTo(Sale, { foreignKey: 'quote_id', as: 'quote' });
Project.belongsTo(Warehouse, { foreignKey: 'warehouse_id', as: 'warehouse' });
Project.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch' });
Project.belongsTo(User, { foreignKey: 'manager_id', as: 'manager' });
Project.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });
Project.belongsTo(User, { foreignKey: 'closed_by', as: 'closer' });
Project.hasMany(ProjectBudgetLine, { foreignKey: 'project_id', as: 'budget_lines', onDelete: 'CASCADE' });
ProjectBudgetLine.belongsTo(Project, { foreignKey: 'project_id', as: 'project' });
ProjectBudgetLine.belongsTo(Product, { foreignKey: 'product_id', as: 'product' });
Project.hasMany(ProjectBomItem, { foreignKey: 'project_id', as: 'bom_items', onDelete: 'CASCADE' });
ProjectBomItem.belongsTo(Project, { foreignKey: 'project_id', as: 'project' });
ProjectBomItem.belongsTo(Product, { foreignKey: 'product_id', as: 'product' });
Transfer.belongsTo(Project, { foreignKey: 'project_id', as: 'project' });
// Quién creó, envió, recibió y cerró el traslado (detalle del traslado).
Transfer.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });
Transfer.belongsTo(User, { foreignKey: 'sent_by', as: 'sender' });
Transfer.belongsTo(User, { foreignKey: 'received_by', as: 'receiver' });
Transfer.belongsTo(User, { foreignKey: 'closed_by', as: 'closer' });
Purchase.belongsTo(Project, { foreignKey: 'project_id', as: 'project' });
Expense.belongsTo(Project, { foreignKey: 'project_id', as: 'project' });
Sale.belongsTo(Project, { foreignKey: 'project_id', as: 'project' });
SupplierOrderList.belongsTo(Project, { foreignKey: 'project_id', as: 'project' });

Attachment.belongsTo(User, { foreignKey: 'uploaded_by', as: 'uploader' });
ApprovalRule.belongsTo(User, { foreignKey: 'approver_user_id', as: 'approver' });
ApprovalRule.belongsTo(Project, { foreignKey: 'project_id', as: 'project' });
ApprovalRequest.belongsTo(User, { foreignKey: 'requested_by', as: 'requester' });
ApprovalRequest.belongsTo(User, { foreignKey: 'decided_by', as: 'decider' });
ApprovalRequest.belongsTo(Project, { foreignKey: 'project_id', as: 'project' });
ApprovalToken.belongsTo(ApprovalRequest, { foreignKey: 'request_id', as: 'request' });
ApprovalToken.belongsTo(User, { foreignKey: 'user_id', as: 'user' });
PaymentBatch.hasMany(PaymentBatchItem, { foreignKey: 'batch_id', as: 'items', onDelete: 'CASCADE' });
PaymentBatchItem.belongsTo(PaymentBatch, { foreignKey: 'batch_id', as: 'batch' });
PaymentBatch.belongsTo(BankAccount, { foreignKey: 'bank_account_id', as: 'bankAccount' });
PaymentBatch.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });
PaymentBatch.belongsTo(User, { foreignKey: 'approved_by', as: 'approver' });
PaymentBatch.belongsTo(User, { foreignKey: 'paid_by', as: 'payer' });
ProjectTimeEntry.belongsTo(Project, { foreignKey: 'project_id', as: 'project' });
ProjectTimeEntry.belongsTo(Employee, { foreignKey: 'employee_id', as: 'employee' });
ProjectTimeEntry.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });
ProjectLaborAllocation.belongsTo(Project, { foreignKey: 'project_id', as: 'project' });
ProjectLaborAllocation.belongsTo(Employee, { foreignKey: 'employee_id', as: 'employee' });
ProjectLaborAllocation.belongsTo(PayrollPeriod, { foreignKey: 'payroll_period_id', as: 'period' });
Project.hasMany(ProjectBudgetAlert, { foreignKey: 'project_id', as: 'budget_alerts' });
JournalEntryLine.belongsTo(Project, { foreignKey: 'project_id', as: 'project' });
Project.hasMany(ProjectCut, { foreignKey: 'project_id', as: 'cuts' });
ProjectCut.belongsTo(Project, { foreignKey: 'project_id', as: 'project' });
ProjectCut.hasMany(ProjectCutItem, { foreignKey: 'cut_id', as: 'items' });
ProjectCutItem.belongsTo(ProjectCut, { foreignKey: 'cut_id', as: 'cut' });
ProjectCut.belongsTo(Sale, { foreignKey: 'sale_id', as: 'sale' });
ProjectCut.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });
ProjectCut.belongsTo(User, { foreignKey: 'approved_user_id', as: 'approver' });
SolarSetting.belongsTo(Product, { foreignKey: 'panel_product_id', as: 'panel_product' });
SolarSetting.belongsTo(Product, { foreignKey: 'inverter_product_id', as: 'inverter_product' });
SolarStudy.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer' });
SolarStudy.belongsTo(Sale, { foreignKey: 'quote_id', as: 'quote' });
SolarStudy.belongsTo(Project, { foreignKey: 'project_id', as: 'project' });
SolarStudy.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });
SolarLead.belongsTo(SolarStudy, { foreignKey: 'study_id', as: 'study' });
SolarLead.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer' });
Tool.belongsTo(Supplier, { foreignKey: 'supplier_id', as: 'supplier' });
Tool.belongsTo(FixedAsset, { foreignKey: 'fixed_asset_id', as: 'fixed_asset' });
Tool.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });
Tool.hasMany(ToolAssignment, { foreignKey: 'tool_id', as: 'assignments' });
Tool.hasMany(ToolEvent, { foreignKey: 'tool_id', as: 'events' });
ToolAssignment.belongsTo(Tool, { foreignKey: 'tool_id', as: 'tool' });
ToolAssignment.belongsTo(Employee, { foreignKey: 'employee_id', as: 'employee' });
ToolAssignment.belongsTo(User, { foreignKey: 'user_id', as: 'user' });
ToolAssignment.belongsTo(Project, { foreignKey: 'project_id', as: 'project' });
ToolAssignment.belongsTo(User, { foreignKey: 'delivered_by', as: 'deliverer' });
ToolAssignment.belongsTo(User, { foreignKey: 'received_by', as: 'receiver' });
ToolEvent.belongsTo(Tool, { foreignKey: 'tool_id', as: 'tool' });
ToolEvent.belongsTo(Supplier, { foreignKey: 'supplier_id', as: 'supplier' });
ToolEvent.belongsTo(Project, { foreignKey: 'project_id', as: 'project' });
ToolEvent.belongsTo(ToolAssignment, { foreignKey: 'assignment_id', as: 'assignment' });
ToolEvent.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });

// Consultorio oftálmico (models/ophthalmic/OphthalmicModels.js). Se carga AQUÍ,
// antes de registerTenantSchemaHooks: un modelo definido después (cargado
// solo desde su servicio) no recibe el getter de schema y sus queries van a
// `public` en vez del schema del tenant.
const Ophthalmic = require('./ophthalmic/OphthalmicModels');
Ophthalmic.OcAppointment.belongsTo(User, { foreignKey: 'professional_id', as: 'professional', constraints: false });
Ophthalmic.OcAppointment.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch', constraints: false });
Ophthalmic.OcPatient.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer', constraints: false });
Ophthalmic.OcProfessional.belongsTo(User, { foreignKey: 'user_id', as: 'user', constraints: false });
Ophthalmic.OcEncounter.belongsTo(User, { foreignKey: 'professional_id', as: 'professional', constraints: false });
Ophthalmic.OcEncounter.belongsTo(Branch, { foreignKey: 'branch_id', as: 'branch', constraints: false });
Ophthalmic.OcExamOrder.belongsTo(User, { foreignKey: 'ordered_by', as: 'orderer', constraints: false });
Ophthalmic.OcTariff.belongsTo(Product, { foreignKey: 'product_id', as: 'product', constraints: false });
Ophthalmic.OcCharge.belongsTo(Sale, { foreignKey: 'sale_id', as: 'sale', constraints: false });
Ophthalmic.OcCharge.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer', constraints: false });
// Óptica (models/ophthalmic/OpticalModels.js): mismo motivo, antes de los hooks.
const Optical = require('./ophthalmic/OpticalModels');
Optical.OoOrder.belongsTo(Ophthalmic.OcPatient, { foreignKey: 'patient_id', as: 'patient', constraints: false });
Optical.OoOrder.belongsTo(Customer, { foreignKey: 'customer_id', as: 'customer', constraints: false });
Optical.OoOrder.belongsTo(Supplier, { foreignKey: 'lab_supplier_id', as: 'lab', constraints: false });
Optical.OoOrder.belongsTo(Product, { foreignKey: 'frame_product_id', as: 'frame', constraints: false });
Optical.OoOrder.belongsTo(Ophthalmic.OcPrescription, { foreignKey: 'prescription_id', as: 'prescription', constraints: false });
Optical.OoProductProfile.belongsTo(Product, { foreignKey: 'product_id', as: 'product', constraints: false });
Product.hasOne(Optical.OoProductProfile, { foreignKey: 'product_id', as: 'optical_profile', constraints: false });
Optical.OoLabProfile.belongsTo(Supplier, { foreignKey: 'supplier_id', as: 'supplier', constraints: false });
Optical.OoIncident.belongsTo(Ophthalmic.OcPatient, { foreignKey: 'patient_id', as: 'patient', constraints: false });
Optical.OoIncident.belongsTo(Optical.OoOrder, { foreignKey: 'order_id', as: 'order', constraints: false });
Optical.OoIncident.belongsTo(Supplier, { foreignKey: 'lab_supplier_id', as: 'lab', constraints: false });
Optical.OoIncident.belongsTo(Product, { foreignKey: 'product_id', as: 'product', constraints: false });
Optical.OoIncident.belongsTo(User, { foreignKey: 'responsible_user_id', as: 'responsible', constraints: false });

// Debe correr DESPUÉS de que todos los modelos/asociaciones ya se registraron
// en sequelize.models -- de lo contrario los hooks no se agregan a ninguno.
// Sin esto, tenantMiddleware marca el schema del tenant en el contexto pero
// ninguna query de Sequelize lo termina usando (ver comentario en
// src/config/registerTenantSchemaHooks.js).
// Módulo Proyectos: asiento de consumo de materiales al mover stock en bodegas de obra.
require('../services/accounting/projectAccounting.service').registerProjectMaterialHook(InventoryMovement);

registerTenantSchemaHooks(sequelize);

module.exports = {
  // Consultorio oftálmico (attachments.controller.js los busca por nombre)
  OcExamOrder: Ophthalmic.OcExamOrder,
  OoIncident: Optical.OoIncident,
  sequelize,
  VehicleOwner,
  VehicleRuntSnapshot,
  InspectionTemplate,
  VehicleInspection,
  VehicleInspectionItem,
  SolarLead,
  ProjectCut,
  ProjectCutItem,
  SolarSetting,
  SolarStudy,
  Tool,
  ToolAssignment,
  ToolEvent,
  ProjectBudgetAlert,
  ProjectTimeEntry,
  ProjectLaborAllocation,
  PaymentBatch,
  PaymentBatchItem,
  BankPaymentTemplate,
  ApprovalRule,
  ApprovalRequest,
  ApprovalToken,
  Attachment,
  TenantRolePermission,
  Project,
  ProjectBudgetLine,
  ProjectBomItem,
  Tenant,
  User,
  Branch,
  UserBranch,
  Permission,
  RolePermission,
  Category,
  Product,
  Supplier,
  Purchase,
  PurchaseItem,
  Warehouse,
  WarehouseLocation,
  InventoryMovement,
  InventoryAdjustment,
  InventoryAdjustmentItem,
  PhysicalCount,
  PhysicalCountItem,
  Combo,
  ComboItem,
  StockAlert,
  CostAlert,
  SupplierOrderList,
  SupplierOrderListItem,
  PriceAdjustment,
  PriceAdjustmentItem,
  PayableAlert,
  Invoice,
  SubscriptionPlan,
  TenantSubscription,
  SubscriptionInvoice,
  SuperAdminMercadoPagoConfig,
  TenantMercadoPagoConfig,
  NcfConfig,
  MetaConfig,
  TenantMetaConfig,
  Customer,
  Sale,
  SaleItem,
  CustomerReturn,
  CustomerReturnItem,
  ReturnStatusEvent,
  SupplierReturn,
  SupplierReturnItem,
  Transfer,
  TransferItem,
  InternalConsumption,
  InternalConsumptionItem,
  Announcement,
  UserAnnouncementView,
  BlogPost,
  AuditLog,
  Vehicle,
  WorkOrder,
  WorkOrderItem,
  WorkOrderQuoteRequest,
  WorkshopAppointmentConfig,
  WorkshopBay,
  WorkshopAppointment,
  CommissionCategory,
  TechnicianCommissionRate,
  DiagramSystemCommissionMap,
  MaintenanceType,
  VehicleMaintenanceRecord,
  VehicleReminderLog,
  CommissionSettlement,
  CommissionSettlementItem,
  ProductCommissionSettlement,
  ProductCommissionSettlementItem,
  DiagramTemplate,
  DiagramTemplateSetting,
  WorkOrderDiagnosisMark,
  SaleDiagnosisMark,
  DianResolution,
  DianEvent,
  RadianEvent,
  RadianAlert,
  DianReceivedDocument,
  SupportDocument,
  SupportDocumentAdjustment,
  Expense,
  CashSession,
  Receipt,
  CustomerAdvance,
  CustomerAdvanceApplication,
  CustomerAdvanceAlert,
  ChartOfAccount,
  FiscalPeriod,
  DeferredRevenue,
  RecurringInvoice,
  RecurringInvoiceRun,
  JournalEntry,
  JournalEntryLine,
  AccountMapping,
  AccountMappingAudit,
  AccountMigration,
  FormDraft,
  LegalDocumentVersion,
  CustomerConsent,
  IcaMunicipality,
  IcaActivity,
  IcaSettlement,
  SimpleReceipt,
  OpeningBalance,
  FixedAsset,
  FixedAssetDepreciationEntry,
  FixedAssetUsage,
  FixedAssetImpairment,
  Loan,
  ExogenaFormatConfig,
  ExogenaConceptMapping,
  ExogenaManualRecord,
  ExogenaShareholder,
  LoanInstallment,
  BankAccount,
  BankImportTemplate,
  BankTransaction,
  AiConversation,
  AiMessage,
  AiProposal,
  SupportTicket,
  SupportTicketMessage,
  SupportTicketAttachment,
  RemoteSupportSession,
  VehicleBrand,
  VehicleLine,
  CustomerInteraction,
  Opportunity,
  FollowUpTask,
  CustomerTag,
  CustomerTagAssignment,
  CrmPipelineStage,
  CrmLossReason,
  CrmMessageTemplate,
  CrmAutomationRule,
  CrmAutomationRuleLog,
  CrmGoal,
  CrmGoalProgress,
  CrmGamificationSettings,
  CrmRewardRule,
  CrmReward,
  WaConversation,
  WaMessage,
  WaTemplate,
  WaReminderJob,
  WaCampaign,
  WaCampaignRecipient,
  EnsambladoraSyncCredential,
  EnsambladoraEventoSync,
  VehiculoCache,
  EnsambladoraVenta,
  EnsambladoraOrdenAlistamiento,
  EnsambladoraOrdenEntrega,
  EnsambladoraOrdenRevision,
  EnsambladoraOrdenGarantia,
  EnsambladoraTecnicoAsesor,
  EnsambladoraRuntSolicitud,
  EnsambladoraCotizacion,
  EnsambladoraAuditLog,
  Employee,
  PayrollConcept,
  PayrollPeriod,
  PayrollDocument,
  PayrollDocumentAdjustment,
  PayrollNovedad,
  PayrollSetting,
  PayrollPayment,
  PayrollVacationSettlement,
  PayrollOpeningBalance,
  PayrollPeriodEvent,
};