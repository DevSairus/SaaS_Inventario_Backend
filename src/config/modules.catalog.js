// backend/src/config/modules.catalog.js
// Catálogo de módulos facturables y sus dependencias duras.
// Fuente única de verdad — usado por moduleAccess.js (backend) y expuesto
// vía GET /api/superadmin/modules-catalog para el frontend de superadmin.

const MODULES_CATALOG = [
  { key: 'workshop', label: 'Taller', dependsOn: ['sales', 'inventory'], reserved: false },
  { key: 'sales', label: 'Ventas', dependsOn: [], reserved: false },
  { key: 'inventory', label: 'Inventario', dependsOn: [], reserved: false },
  { key: 'receivables', label: 'Cartera', dependsOn: ['sales'], reserved: false },
  { key: 'treasury', label: 'Tesorería', dependsOn: ['sales', 'inventory'], reserved: false },
  { key: 'accounting', label: 'Contabilidad', dependsOn: ['treasury', 'sales', 'inventory'], reserved: false },
  { key: 'ai_assistant', label: 'NEXA (Asistente IA)', dependsOn: [], reserved: false },
  // CRM: núcleo (pipeline, interacciones, vista 360°) sirve a cualquier
  // vertical; la conversión cotización→OT se especializa cuando además
  // 'workshop' está activo (ver workOrders.controller.js: convertQuoteToWorkOrder).
  { key: 'crm', label: 'CRM', dependsOn: ['sales'], reserved: false },
  // Integración de leads de Meta (Facebook/Instagram Lead Ads) dentro del
  // pipeline del CRM. Costo separado del CRM base porque en modo "servicio
  // Pitbox" (sin cuenta propia de Meta) hay infraestructura compartida de
  // por medio -- ver TenantMetaConfig.provider_mode.
  { key: 'crm_meta_leads', label: 'CRM: Integración con Meta', dependsOn: ['crm'], reserved: false },
  // Módulo Ensambladora -- operación diaria del centro autorizado (CSA/PDV)
  // sincronizada con el Core Ensambladora (sistema independiente, ver
  // ensambladora-vehiculos-diseno.md). Depende de 'workshop' porque extiende
  // el patrón WorkOrder para alistamiento/entrega/revisión/garantía (que a su
  // vez ya trae 'sales' e 'inventory' por dependencia transitiva).
  { key: 'ensambladora', label: 'Ensambladora', dependsOn: ['workshop'], reserved: false },
  // Nómina Electrónica -- genera comprobantes de nómina (devengos/deducciones,
  // Fase 1: Employee/PayrollConcept/PayrollPeriod/PayrollDocument/Ajuste).
  // Depende de 'accounting' porque cada comprobante genera un asiento
  // automático, y de 'treasury' porque el pago al empleado se concilia como
  // egreso.
  { key: 'payroll', label: 'Nómina Electrónica', dependsOn: ['accounting', 'treasury'], reserved: false },
  // Proyectos (obras: energía solar, instalaciones) -- cada compra, gasto,
  // venta y traslado puede llevar el proyecto; bodega por proyecto, BOM
  // desde Excel con reserva y estado de resultados por obra. Usa Tesorería
  // (gastos) cuando está activa, pero no depende de ella.
  { key: 'projects', label: 'Proyectos', dependsOn: ['sales', 'inventory'], reserved: false },
  // Consultorio oftálmico (optometría u oftalmología) -- pacientes, agenda,
  // historia clínica, fórmula, cobro de la consulta y, cuando aplica, RIPS.
  // Ver "00 - Documentación/Módulo_Consultorio_Oftálmico_para_Pitbox_diseño_funcional_y_normativo.md".
  { key: 'ophthalmic_clinic', label: 'Consultorio oftálmico', dependsOn: ['sales', 'inventory'], reserved: false },
  // Óptica del consultorio: catálogo de monturas y lentes, pedido de gafas a
  // partir de la fórmula, compra al laboratorio, control de calidad, entrega y
  // garantía. Las compras viven en 'inventory' (no hay módulo de compras aparte).
  { key: 'ophthalmic_optical', label: 'Óptica', dependsOn: ['ophthalmic_clinic', 'inventory'], reserved: false },
];

const MODULES_BY_KEY = MODULES_CATALOG.reduce((acc, m) => {
  acc[m.key] = m;
  return acc;
}, {});

const MODULE_KEYS = MODULES_CATALOG.map((m) => m.key);

module.exports = { MODULES_CATALOG, MODULES_BY_KEY, MODULE_KEYS };
