// src/scripts/tenantResetClassification.js
//
// Única fuente de verdad de qué tablas de un schema de tenant se CONSERVAN
// (configuración) y cuáles se BORRAN (datos transaccionales/de prueba) en un
// reset de entrega (ver resetTenantSchemaForDelivery.js).
//
// Filosofía "modo estricto": si aparece una tabla en el schema que no está
// en NINGUNA de las tres listas de abajo, el script se niega a correr (ver
// resetTenantSchemaForDelivery.js) en vez de adivinar. Cuando agregues un
// módulo/tabla nueva, agrégala acá explícitamente -- a ALWAYS_KEEP si es
// configuración, a ALWAYS_WIPE si es dato transaccional, o a un ASK_GROUP si
// es un caso dudoso (catálogo que puede ser real o de prueba).

// Tablas de configuración que SIEMPRE se conservan.
const ALWAYS_KEEP = [
  // Estructura organizacional
  'branches', 'warehouses', 'user_branches',
  // Permisos por empresa (configuración)
  'tenant_role_permissions',
  // Plantillas de peritaje (configuración)
  'inspection_templates',
  // Reglas de aprobación (configuración)
  'approval_rules',
  // Formatos propios de archivo plano de pagos (configuración)
  'bank_payment_templates',
  // Catálogos/config de inventario que no son "stock" en sí
  'categories', 'price_lists', 'price_list_categories',
  'product_equivalence_groups', 'product_equivalence_group_members',
  'vehicle_brands', 'vehicle_lines',
  // Contabilidad: la ESTRUCTURA (plan de cuentas) se conserva; los saldos,
  // asientos, periodos y consecutivos van en ALWAYS_WIPE.
  'chart_of_accounts', 'account_mappings',
  // Cotizador solar: parámetros de precios de la empresa
  'solar_settings',
  // Consultorio oftálmico: datos del prestador por sede (REPS, responsable)
  'oc_settings', 'oc_professionals', 'oc_tariffs', 'oo_settings', 'oo_lab_profiles', 'oo_product_profiles',
  'oc_payer_contracts', 'oc_rips_config', 'oc_clinical_templates', 'oc_rda_config',
  // CRM: definiciones/plantillas, no las interacciones ni oportunidades
  'crm_message_templates', 'crm_pipeline_stages', 'crm_loss_reasons', 'crm_automation_rules',
  'customer_tags',
  // Taller
  'diagram_templates', 'workshop_appointment_configs',
  // Ensambladora: catálogo de técnicos/asesores (config), no las órdenes/eventos
  'ensambladora_tecnicos_asesores',
  // Config de pagos/integraciones del tenant
  'tenant_mercadopago_config',
  // Tablas que la app SIEMPRE resuelve contra `public` (ver PUBLIC_SCHEMA_MODELS
  // en config/registerTenantSchemaHooks.js) -- existen físicamente acá por
  // migración pero nunca se leen/escriben en el schema del tenant. No aportan
  // nada borrarlas ni falta conservarlas "de verdad", pero hay que
  // clasificarlas para que el modo estricto no las bloquee.
  'support_tickets', 'support_ticket_messages', 'support_ticket_attachments',
  'remote_support_sessions', 'ncf_config', 'meta_config', 'tenant_meta_configs',
  'ensambladora_sync_credentials', 'ensambladora_eventos_sync', 'superadmin_mercadopago_config',
  // Bookkeeping de migraciones -- nunca tocar
  'sequelize_migrations',
];

// Tablas transaccionales/operativas que SIEMPRE se borran.
const ALWAYS_WIPE = [
  // Consultorio oftálmico: pacientes y citas
  'oc_patients', 'oc_appointments', 'oc_encounters', 'oc_clinical_records',
  'oc_prescriptions', 'oc_exam_orders', 'oc_document_annulments', 'oc_charges',
  'oo_orders', 'oo_qc_inspections', 'oo_deliveries', 'oo_incidents', 'oc_rx_reminders',
  'oc_rips_documents', 'oc_glosas', 'oc_rda_documents', 'oc_patient_statements',
  // Ventas
  'sales', 'sale_items', 'sale_diagnosis_marks',
  // Taller
  'work_orders', 'work_order_items', 'work_order_diagnosis_marks', 'work_order_quote_requests',
  'workshop_appointments',
  // Compras
  'purchases', 'purchase_items', 'purchase_details',
  // Inventario (movimientos/ajustes, no el catálogo en sí)
  'inventory_movements', 'inventory_adjustments', 'inventory_adjustment_items',
  'transfers', 'transfer_items',
  'internal_consumptions', 'internal_consumption_items',
  'customer_returns', 'customer_return_items',
  'supplier_returns', 'supplier_return_items',
  'stock_alerts', 'product_warehouse_stock',
  // Contabilidad y fiscal: se resetea todo lo operativo (decisión explícita:
  // saldos iniciales, periodos y consecutivos DIAN del trial no sirven).
  'journal_entries', 'journal_entry_lines', 'account_mapping_audits',
  'opening_balances', 'fiscal_periods', 'dian_resolutions', 'dian_events',
  // Tesorería / cartera
  'expenses', 'receipts', 'invoices', 'payable_alerts', 'cash_sessions',
  // Comisiones
  'commission_settlements', 'commission_settlement_items',
  'product_commission_settlements', 'product_commission_settlement_items',
  // CRM (actividad, no las plantillas/definiciones)
  'opportunities', 'follow_up_tasks', 'customer_interactions', 'customer_tag_assignments',
  'crm_automation_rule_logs',
  // Auditoría / IA / cache
  'audit_logs', 'ai_conversations', 'ai_messages', 'ai_proposals', 'vehiculos_cache',
  // Ensambladora: actividad operativa
  'ensambladora_cotizaciones', 'ensambladora_ventas', 'ensambladora_ordenes_alistamiento',
  'ensambladora_ordenes_entrega', 'ensambladora_ordenes_garantia', 'ensambladora_ordenes_revision',
  'ensambladora_runt_solicitudes', 'ensambladora_audit_logs',
  // Proyectos (sus bodegas quedan como bodegas normales: warehouses.project_id
  // es ON DELETE SET NULL)
  'projects', 'project_budget_lines', 'project_bom_items',
  // Adjuntos de documentos (los archivos privados quedan huérfanos en Cloudinary)
  'attachments',
  'approval_requests', 'approval_tokens',
  'payment_batches', 'payment_batch_items',
  'project_time_entries', 'project_labor_allocations', 'project_budget_alerts',
  'tools', 'tool_assignments', 'tool_events', 'project_material_postings', 'solar_studies', 'project_cuts', 'project_cut_items', 'solar_leads',
  // Hoja de vida 360 + peritajes (2026112701)
  'vehicle_owners', 'vehicle_runt_snapshots', 'vehicle_inspections', 'vehicle_inspection_items',
];

// Casos dudosos: catálogo que puede ser real (el cliente ya lo configuró en
// serio durante el trial) o puramente de prueba. No tienen default -- el
// script SIEMPRE pregunta, cada vez que se corre (ver resetTenantSchemaForDelivery.js).
const ASK_GROUPS = [
  {
    key: 'catalogo_productos',
    label: 'Catálogo de productos (products, product_prices, product_suppliers, product_vehicle_applications, combos)',
    // combos/combo_items van con los productos: combo_items tiene FK a products.
    tables: ['products', 'product_prices', 'product_suppliers', 'product_vehicle_applications', 'combos', 'combo_items'],
    // Si se conserva, el stock se resetea a 0 igual (el stock físico real
    // hay que volver a cargarlo, no tiene sentido arrastrar el de pruebas).
    resetStockIfKept: true,
  },
  {
    key: 'clientes',
    label: 'Clientes (customers, customer_price_lists)',
    tables: ['customers', 'customer_price_lists'],
  },
  {
    key: 'proveedores',
    label: 'Proveedores (suppliers)',
    tables: ['suppliers'],
  },
  {
    key: 'vehiculos',
    label: 'Vehículos de clientes (vehicles)',
    tables: ['vehicles'],
  },
];

function allClassifiedTables() {
  return new Set([
    ...ALWAYS_KEEP,
    ...ALWAYS_WIPE,
    ...ASK_GROUPS.flatMap((g) => g.tables),
  ]);
}

module.exports = { ALWAYS_KEEP, ALWAYS_WIPE, ASK_GROUPS, allClassifiedTables };
