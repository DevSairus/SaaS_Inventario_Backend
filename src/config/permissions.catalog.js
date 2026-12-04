// backend/src/config/permissions.catalog.js
//
// Permisos por empresa: acciones que cada empresa puede dar o quitar a
// cualquier rol (Ajustes → Roles y permisos). `roles` es el valor por
// defecto y replica lo que hacían las listas fijas de checkRole() antes de
// existir este catálogo, así que una empresa que no toca nada sigue igual.
// Lo que cada empresa cambia vive en tenant_role_permissions
// (services/tenantPermissions.service.js). super_admin siempre puede.
//
// locked: no se puede quitar al rol admin (evita que una empresa se quede
// sin nadie que administre los permisos).

const TENANT_ROLES = ['admin', 'manager', 'accountant', 'accounting_assistant', 'seller', 'warehouse_keeper', 'inventory_lead', 'technician', 'user', 'viewer'];

const ROLE_LABELS = {
  admin: 'Administrador',
  manager: 'Gerente',
  accountant: 'Contador',
  accounting_assistant: 'Auxiliar contable',
  seller: 'Vendedor',
  warehouse_keeper: 'Bodeguero',
  inventory_lead: 'Líder de inventarios',
  technician: 'Técnico',
  user: 'Usuario',
  viewer: 'Visualizador',
};

const ALL = TENANT_ROLES;
const MGMT = ['admin', 'manager'];

const PERMISSIONS = [
  // ── Inventario ──
  // Un permiso por acción y recurso (crear / editar / eliminar / aprobar), para
  // poder dar "crear" sin "eliminar". Los valores por defecto replican lo que
  // hacía cada permiso único anterior (inventory.<recurso>.write), así que una
  // empresa que no toca nada sigue igual; la migración 2026111301 copia lo que
  // cada empresa ya había cambiado a los permisos nuevos.
  { key: 'inventory.products.create', group: 'Inventario', label: 'Crear productos', hint: 'Incluye la importación masiva desde Excel.', roles: [...MGMT, 'warehouse_keeper', 'inventory_lead'] },
  { key: 'inventory.products.edit', group: 'Inventario', label: 'Editar productos', hint: 'Incluye desactivar, equivalencias, aplicaciones a vehículos, imagen y ubicación en bodega.', roles: [...MGMT, 'warehouse_keeper', 'inventory_lead'] },
  { key: 'inventory.products.delete', group: 'Inventario', label: 'Eliminar productos', hint: 'Borrado permanente de un producto sin movimientos.', roles: [...MGMT, 'warehouse_keeper', 'inventory_lead'] },
  { key: 'inventory.costs.edit', group: 'Inventario', label: 'Fijar costos de productos', hint: 'El costo inicial al crear un producto. Después el costo solo cambia con compras y ajustes.', roles: [...MGMT, 'warehouse_keeper'] },
  { key: 'inventory.categories.create', group: 'Inventario', label: 'Crear categorías', roles: [...MGMT, 'warehouse_keeper'] },
  { key: 'inventory.categories.edit', group: 'Inventario', label: 'Editar y desactivar categorías', roles: [...MGMT, 'warehouse_keeper'] },
  { key: 'inventory.categories.delete', group: 'Inventario', label: 'Eliminar categorías', roles: [...MGMT, 'warehouse_keeper'] },
  { key: 'inventory.warehouses.create', group: 'Inventario', label: 'Crear bodegas', roles: [...MGMT, 'warehouse_keeper'] },
  { key: 'inventory.warehouses.edit', group: 'Inventario', label: 'Editar bodegas', roles: [...MGMT, 'warehouse_keeper'] },
  { key: 'inventory.warehouses.delete', group: 'Inventario', label: 'Eliminar bodegas', roles: [...MGMT, 'warehouse_keeper'] },
  { key: 'inventory.locations.create', group: 'Inventario', label: 'Crear ubicaciones de bodega', hint: 'Pasillo / estante / nivel donde se guarda cada producto.', roles: [...MGMT, 'warehouse_keeper', 'inventory_lead'] },
  { key: 'inventory.locations.edit', group: 'Inventario', label: 'Editar ubicaciones de bodega', roles: [...MGMT, 'warehouse_keeper', 'inventory_lead'] },
  { key: 'inventory.locations.delete', group: 'Inventario', label: 'Eliminar ubicaciones de bodega', hint: 'Los productos que estaban en la ubicación quedan sin ubicación.', roles: [...MGMT, 'warehouse_keeper', 'inventory_lead'] },
  { key: 'inventory.adjustments.create', group: 'Inventario', label: 'Crear ajustes de inventario', roles: [...MGMT, 'warehouse_keeper'] },
  { key: 'inventory.adjustments.edit', group: 'Inventario', label: 'Editar ajustes de inventario (borrador)', roles: [...MGMT, 'warehouse_keeper'] },
  { key: 'inventory.adjustments.delete', group: 'Inventario', label: 'Eliminar y cancelar ajustes de inventario', roles: [...MGMT, 'warehouse_keeper'] },
  { key: 'inventory.adjustments.approve', group: 'Inventario', label: 'Confirmar ajustes de inventario', hint: 'Confirmar mueve el stock y genera el asiento contable.', roles: [...MGMT, 'warehouse_keeper'] },
  { key: 'inventory.transfers.create', group: 'Inventario', label: 'Crear traslados entre bodegas', roles: [...MGMT, 'warehouse_keeper', 'inventory_lead'] },
  { key: 'inventory.transfers.write', group: 'Inventario', label: 'Enviar, recibir y cancelar traslados', roles: [...MGMT, 'warehouse_keeper', 'inventory_lead'] },
  { key: 'inventory.transfers.close', group: 'Inventario', label: 'Cerrar traslados y remisiones recibidas', hint: 'Un traslado cerrado ya no se puede editar ni anular.', roles: [...MGMT, 'warehouse_keeper', 'inventory_lead'] },
  { key: 'inventory.transfers.delete', group: 'Inventario', label: 'Eliminar traslados', roles: [...MGMT, 'warehouse_keeper', 'inventory_lead'] },
  { key: 'inventory.physical_counts.create', group: 'Inventario', label: 'Crear conteos físicos y revisar el archivo subido', hint: 'Genera la sesión, descarga la plantilla y previsualiza el conteo sin aplicarlo.', roles: [...MGMT, 'warehouse_keeper', 'inventory_lead'] },
  { key: 'inventory.physical_counts.approve', group: 'Inventario', label: 'Aplicar conteos físicos', hint: 'Aplicar genera los ajustes de inventario por sobrantes y faltantes.', roles: [...MGMT, 'warehouse_keeper', 'inventory_lead'] },
  { key: 'inventory.consumptions.approve', group: 'Inventario', label: 'Aprobar consumos internos', roles: MGMT },
  { key: 'inventory.consumptions.delete', group: 'Inventario', label: 'Eliminar consumos internos', roles: [...MGMT, 'warehouse_keeper'] },
  { key: 'inventory.price_adjustments.write', group: 'Inventario', label: 'Ajustes de precios', roles: MGMT },
  // Corregir el costo promedio desde el ajuste de precio (kárdex + asiento).
  { key: 'inventory.cost_correction', group: 'Inventario', label: 'Corregir el costo de productos (con kárdex y asiento)', roles: ['admin'] },
  // ── Compras ──
  { key: 'purchases.write', group: 'Compras', label: 'Crear, confirmar y recibir compras', roles: ALL },
  // ── Tesorería ──
  { key: 'expenses.write', group: 'Tesorería', label: 'Ver y registrar gastos', roles: [...MGMT, 'accountant'] },
  { key: 'expenses.delete', group: 'Tesorería', label: 'Eliminar gastos', roles: MGMT },
  { key: 'payables.pay', group: 'Tesorería', label: 'Registrar pagos a proveedores', roles: [...MGMT, 'accountant'] },
  { key: 'payments.schedule', group: 'Tesorería', label: 'Programar lotes de pago', roles: [...MGMT, 'accountant'] },
  { key: 'payments.approve', group: 'Tesorería', label: 'Aprobar lotes de pago y generar el archivo del banco', roles: MGMT },
  // ── Proyectos ──
  { key: 'projects.manage', group: 'Proyectos', label: 'Crear y editar proyectos, presupuesto y lista de materiales', roles: MGMT },
  { key: 'projects.stock', group: 'Proyectos', label: 'Reservar, pedir y despachar materiales a la obra', roles: [...MGMT, 'warehouse_keeper', 'inventory_lead'] },
  { key: 'projects.pnl', group: 'Proyectos', label: 'Ver rentabilidad y costos de los proyectos', roles: [...MGMT, 'accountant'] },
  { key: 'projects.billing', group: 'Proyectos', label: 'Cortes de obra y facturas parciales', hint: 'Armar y aprobar cortes, facturarlos y liberar la retención de garantía.', roles: [...MGMT, 'accountant'] },
  { key: 'projects.time.write', group: 'Proyectos', label: 'Registrar horas de trabajo por proyecto', roles: [...MGMT, 'technician', 'warehouse_keeper', 'inventory_lead'] },
  { key: 'projects.maintenance.manage', group: 'Proyectos', label: 'Planes de mantenimiento: equipos, frecuencia y tareas', hint: 'Crear y editar planes de mantenimiento de las instalaciones y sus equipos, y reprogramar o cancelar visitas.', roles: MGMT },
  { key: 'projects.maintenance.visit', group: 'Proyectos', label: 'Registrar visitas de mantenimiento', hint: 'Diligenciar el checklist, las observaciones y la firma del cliente al cerrar una visita.', roles: [...MGMT, 'technician'] },
  { key: 'solar.quote', group: 'Proyectos', label: 'Cotizador solar: estudios, cotizaciones y proyecto desde el estudio', roles: [...MGMT, 'seller'] },
  { key: 'solar.configure', group: 'Proyectos', label: 'Configurar precios y parámetros del cotizador solar', roles: MGMT },
  // ── Taller: peritajes ──
  { key: 'workshop.inspections.write', group: 'Taller', label: 'Hacer peritajes (crear, diligenciar, fotos y finalizar)', roles: [...MGMT, 'technician'] },
  { key: 'workshop.inspections.cancel', group: 'Taller', label: 'Anular peritajes finalizados', roles: MGMT },
  { key: 'workshop.inspections.templates', group: 'Taller', label: 'Configurar plantillas de peritaje', roles: MGMT },
  { key: 'workshop.vehicles.owners', group: 'Taller', label: 'Corregir el historial de propietarios de un vehículo', roles: MGMT },
  // ── Herramientas ──
  { key: 'tools.manage', group: 'Herramientas', label: 'Registrar herramientas, mantenimientos, calibraciones y bajas', roles: [...MGMT, 'warehouse_keeper', 'inventory_lead'] },
  { key: 'tools.assign', group: 'Herramientas', label: 'Entregar y recibir herramientas (actas)', roles: [...MGMT, 'warehouse_keeper', 'inventory_lead'] },
  // ── Consultorio oftálmico ──
  // `module`: el permiso solo aparece en Roles y permisos de las empresas que
  // tienen ese módulo (tenantPermissions.service.js#getMatrix).
  // Historia clínica, fórmula y anulación: solo admin y técnico por defecto
  // (el rol que usan optómetras y oftalmólogos). Leer la historia clínica es
  // un permiso aparte de la agenda y la caja; firmar exige además perfil
  // profesional (Fase 2).
  { key: 'ophthalmic.settings', module: 'ophthalmic_clinic', group: 'Consultorio oftálmico', label: 'Configurar el consultorio de la sede', hint: 'Tipo de prestador, código REPS, servicios habilitados, profesional responsable y facturación en salud.', roles: MGMT },
  { key: 'ophthalmic.patients.write', module: 'ophthalmic_clinic', group: 'Consultorio oftálmico', label: 'Crear y editar pacientes', roles: [...MGMT, 'seller', 'technician', 'user'] },
  { key: 'ophthalmic.appointments.write', module: 'ophthalmic_clinic', group: 'Consultorio oftálmico', label: 'Agendar, reprogramar y cancelar citas', roles: [...MGMT, 'seller', 'technician', 'user'] },
  { key: 'ophthalmic.clinical.read', module: 'ophthalmic_clinic', group: 'Consultorio oftálmico', label: 'Ver historias clínicas', hint: 'Dato sensible: cada lectura queda en la auditoría.', roles: ['admin', 'technician'] },
  { key: 'ophthalmic.clinical.write', module: 'ophthalmic_clinic', group: 'Consultorio oftálmico', label: 'Registrar atenciones e historia clínica', hint: 'Firmar exige además perfil profesional (optómetra u oftalmólogo con registro).', roles: ['admin', 'technician'] },
  { key: 'ophthalmic.prescriptions.write', module: 'ophthalmic_clinic', group: 'Consultorio oftálmico', label: 'Emitir fórmulas', hint: 'Solo las firma un profesional con registro.', roles: ['admin', 'technician'] },
  { key: 'ophthalmic.clinical.annul', module: 'ophthalmic_clinic', group: 'Consultorio oftálmico', label: 'Anular documentos clínicos', hint: 'La historia clínica no se edita ni se borra: se anula con motivo y queda la versión anterior.', roles: ['admin'] },
  { key: 'ophthalmic.billing', module: 'ophthalmic_clinic', group: 'Consultorio oftálmico', label: 'Cobrar y facturar consultas', hint: 'Particular, copago y cuota moderadora.', roles: [...MGMT, 'accountant', 'seller', 'user'] },
  { key: 'ophthalmic.rips', module: 'ophthalmic_clinic', group: 'Consultorio oftálmico', label: 'RIPS, contratos con pagadores y radicación', roles: [...MGMT, 'accountant'] },
  // ── Óptica ──
  { key: 'optical.catalog', module: 'ophthalmic_optical', group: 'Óptica', label: 'Configurar el catálogo de monturas y lentes', roles: [...MGMT, 'warehouse_keeper', 'inventory_lead'] },
  { key: 'optical.orders.write', module: 'ophthalmic_optical', group: 'Óptica', label: 'Cotizar y crear pedidos de gafas', roles: [...MGMT, 'seller', 'technician', 'user'] },
  { key: 'optical.lab_purchases', module: 'ophthalmic_optical', group: 'Óptica', label: 'Pedir al laboratorio y recibir', hint: 'Incluye los certificados de capacidad de producción de los laboratorios proveedores.', roles: [...MGMT, 'warehouse_keeper', 'inventory_lead'] },
  { key: 'optical.qc', module: 'ophthalmic_optical', group: 'Óptica', label: 'Control de calidad contra la fórmula', roles: [...MGMT, 'technician'] },
  { key: 'optical.delivery', module: 'ophthalmic_optical', group: 'Óptica', label: 'Entregar gafas (acta de entrega)', roles: [...MGMT, 'technician', 'seller'] },
  { key: 'optical.warranty', module: 'ophthalmic_optical', group: 'Óptica', label: 'Garantías, quejas e incidentes', roles: MGMT },
  // ── Documentos ──
  { key: 'attachments.write', group: 'Documentos', label: 'Adjuntar soportes (PDF, XML, fotos)', roles: ALL.filter((r) => r !== 'viewer') },
  { key: 'attachments.delete', group: 'Documentos', label: 'Eliminar adjuntos', roles: MGMT },
  // ── Administración ──
  { key: 'approvals.configure', group: 'Administración', label: 'Configurar reglas de aprobación', roles: ['admin'] },
  { key: 'permissions.manage', group: 'Administración', label: 'Administrar roles y permisos', roles: ['admin'], locked: true },
];

const PERMISSIONS_BY_KEY = Object.fromEntries(PERMISSIONS.map((p) => [p.key, p]));

// El auxiliar contable parte con los mismos permisos por defecto del contador
// (cada empresa los puede quitar en Ajustes → Roles y permisos).
for (const p of PERMISSIONS) {
  if (p.roles.includes('accountant') && !p.roles.includes('accounting_assistant')) p.roles.push('accounting_assistant');
}

module.exports = { TENANT_ROLES, ROLE_LABELS, PERMISSIONS, PERMISSIONS_BY_KEY };
