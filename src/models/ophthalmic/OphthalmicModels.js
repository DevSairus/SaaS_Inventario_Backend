// backend/src/models/ophthalmic/OphthalmicModels.js
// Consultorio oftálmico (migraciones 2026113001 y 2026113002). Ver
// services/ophthalmic/*. Modelos de tenant (no van en PUBLIC_SCHEMA_MODELS).
// models/index.js los carga antes de registerTenantSchemaHooks.
const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

const PROVIDER_TYPES = ['independent_professional', 'ips'];
const PROFESSIONS = ['optometrist', 'ophthalmologist'];
// Servicios de salud visual que puede tener habilitados la sede (Res. 3100 de
// 2019). Lista corta a propósito: el nombre exacto del servicio en el REPS se
// confirma con el cliente (ver punto "Habilitación" del diseño).
const HABILITATED_SERVICES = ['consulta_optometria', 'consulta_oftalmologia', 'procedimientos', 'ayudas_diagnosticas'];

const opts = (tableName) => ({ tableName, timestamps: true, underscored: true, createdAt: 'created_at', updatedAt: 'updated_at' });

// Configuración del consultorio de una sede (una fila por sede).
const OcSettings = sequelize.define('OcSettings', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
  branch_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'branches', key: 'id' } },
  provider_type: { type: DataTypes.STRING(30), allowNull: false, defaultValue: 'independent_professional', validate: { isIn: [PROVIDER_TYPES] } },
  provider_name: { type: DataTypes.STRING(200), allowNull: true },
  reps_code: { type: DataTypes.STRING(20), allowNull: true },
  habilitated_services: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
  habilitation_valid_until: { type: DataTypes.DATEONLY, allowNull: true },
  responsible_name: { type: DataTypes.STRING(150), allowNull: true },
  responsible_document: { type: DataTypes.STRING(30), allowNull: true },
  responsible_profession: { type: DataTypes.STRING(20), allowNull: true, validate: { isIn: [PROFESSIONS] } },
  responsible_registration: { type: DataTypes.STRING(50), allowNull: true },
  health_billing_enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  rips_for_private_patients: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  dispenses_optical: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  fits_lenses_on_site: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  notes: { type: DataTypes.TEXT, allowNull: true },
  // Fase 1 (migración 2026113002)
  appointment_minutes: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 20 },
  informed_consent_text: { type: DataTypes.TEXT, allowNull: true },
  auto_reminders: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  // Fase 5 (migración 2026120101): recordatorio de control por vencimiento de la fórmula.
  rx_reminders_auto: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  rx_reminder_days: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 30 },
  // Agendamiento en línea (migración 2026120204). online_hours: { "0".."6": { open, close } | null } (0 = domingo).
  online_booking_enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  online_hours: {
    type: DataTypes.JSONB,
    allowNull: false,
    defaultValue: { 1: { open: '08:00', close: '18:00' }, 2: { open: '08:00', close: '18:00' }, 3: { open: '08:00', close: '18:00' }, 4: { open: '08:00', close: '18:00' }, 5: { open: '08:00', close: '18:00' }, 6: { open: '08:00', close: '12:00' } },
  },
  online_types: { type: DataTypes.JSONB, allowNull: false, defaultValue: ['consulta_optometria', 'control'] },
  online_professional_ids: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
  online_min_notice_hours: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 2 },
  online_max_days: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 30 },
  online_blocked_dates: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
  online_message: { type: DataTypes.TEXT, allowNull: true },
  // Duración por tipo de cita y espaciado de cupos en línea (migración 2026120205).
  appointment_minutes_by_type: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
  online_slot_step_minutes: { type: DataTypes.INTEGER, allowNull: true },
  online_buffer_minutes: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  updated_by: { type: DataTypes.UUID, allowNull: true },
}, opts('oc_settings'));

// Paciente (migración 2026113002). Los códigos salen de data/ophthalmic/ripsCatalogs.js.
const OcPatient = sequelize.define('OcPatient', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
  customer_id: { type: DataTypes.UUID, allowNull: true },
  document_type: { type: DataTypes.STRING(2), allowNull: false },
  document_number: { type: DataTypes.STRING(20), allowNull: false },
  first_name: { type: DataTypes.STRING(60), allowNull: false },
  second_name: { type: DataTypes.STRING(60), allowNull: true },
  first_last_name: { type: DataTypes.STRING(60), allowNull: false },
  second_last_name: { type: DataTypes.STRING(60), allowNull: true },
  birth_date: { type: DataTypes.DATEONLY, allowNull: false },
  sex: { type: DataTypes.STRING(1), allowNull: false },
  user_type: { type: DataTypes.STRING(2), allowNull: false, defaultValue: '12' },
  residence_country: { type: DataTypes.STRING(2), allowNull: false, defaultValue: 'CO' },
  residence_city_code: { type: DataTypes.STRING(5), allowNull: true },
  residence_zone: { type: DataTypes.STRING(2), allowNull: true },
  origin_country: { type: DataTypes.STRING(2), allowNull: false, defaultValue: 'CO' },
  disability: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  // RDA (migración 2026120202): códigos del Ministerio (ColombianEthnicGroup,
  // ColombianDisabilityClassification; 08 = sin discapacidad).
  ethnicity: { type: DataTypes.STRING(2), allowNull: false, defaultValue: '99' },
  disability_type: { type: DataTypes.STRING(2), allowNull: true },
  phone: { type: DataTypes.STRING(30), allowNull: true },
  mobile: { type: DataTypes.STRING(30), allowNull: true },
  email: { type: DataTypes.STRING(150), allowNull: true },
  address: { type: DataTypes.STRING(250), allowNull: true },
  occupation: { type: DataTypes.STRING(100), allowNull: true },
  insurer_name: { type: DataTypes.STRING(150), allowNull: true },
  guardian_name: { type: DataTypes.STRING(150), allowNull: true },
  guardian_document: { type: DataTypes.STRING(30), allowNull: true },
  guardian_relationship: { type: DataTypes.STRING(50), allowNull: true },
  guardian_phone: { type: DataTypes.STRING(30), allowNull: true },
  notes: { type: DataTypes.TEXT, allowNull: true },
  is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  created_by: { type: DataTypes.UUID, allowNull: true },
}, opts('oc_patients'));

const APPOINTMENT_STATUSES = ['programada', 'confirmada', 'en_sala', 'atendida', 'no_asistio', 'cancelada'];
const APPOINTMENT_TYPES = ['consulta_optometria', 'consulta_oftalmologia', 'control', 'ayuda_diagnostica', 'adaptacion_lentes_contacto'];

// Cita (migración 2026113002).
const OcAppointment = sequelize.define('OcAppointment', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
  branch_id: { type: DataTypes.UUID, allowNull: false },
  patient_id: { type: DataTypes.UUID, allowNull: false },
  professional_id: { type: DataTypes.UUID, allowNull: false },
  scheduled_at: { type: DataTypes.DATE, allowNull: false },
  duration_minutes: { type: DataTypes.INTEGER, allowNull: false },
  appointment_type: { type: DataTypes.STRING(30), allowNull: false, defaultValue: 'consulta_optometria', validate: { isIn: [APPOINTMENT_TYPES] } },
  reason: { type: DataTypes.TEXT, allowNull: true },
  status: { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'programada', validate: { isIn: [APPOINTMENT_STATUSES] } },
  payer_type: { type: DataTypes.STRING(30), allowNull: false, defaultValue: 'particular' },
  payer_name: { type: DataTypes.STRING(150), allowNull: true },
  user_type: { type: DataTypes.STRING(2), allowNull: true },
  confirmed_at: { type: DataTypes.DATE, allowNull: true },
  confirmed_by: { type: DataTypes.UUID, allowNull: true },
  admitted_at: { type: DataTypes.DATE, allowNull: true },
  admitted_by: { type: DataTypes.UUID, allowNull: true },
  informed_consent_at: { type: DataTypes.DATE, allowNull: true },
  informed_consent_by: { type: DataTypes.UUID, allowNull: true },
  informed_consent_method: { type: DataTypes.STRING(20), allowNull: true },
  informed_consent_hash: { type: DataTypes.STRING(64), allowNull: true },
  attended_at: { type: DataTypes.DATE, allowNull: true },
  cancelled_at: { type: DataTypes.DATE, allowNull: true },
  cancelled_reason: { type: DataTypes.STRING(250), allowNull: true },
  previous_scheduled_at: { type: DataTypes.DATE, allowNull: true },
  rescheduled_count: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  reminder_sent_at: { type: DataTypes.DATE, allowNull: true },
  reminder_error: { type: DataTypes.STRING(250), allowNull: true },
  notes: { type: DataTypes.TEXT, allowNull: true },
  // Agendamiento en línea (migración 2026120204)
  source: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'interno' },
  public_token: { type: DataTypes.STRING(48), allowNull: true },
  booking_ip: { type: DataTypes.STRING(64), allowNull: true },
  data_consent_at: { type: DataTypes.DATE, allowNull: true },
  created_by: { type: DataTypes.UUID, allowNull: true },
}, opts('oc_appointments'));

OcAppointment.belongsTo(OcPatient, { foreignKey: 'patient_id', as: 'patient' });
OcPatient.hasMany(OcAppointment, { foreignKey: 'patient_id', as: 'appointments' });

// ── Fase 2 (migración 2026113003) ────────────────────────────────────────────

// Perfil profesional de un usuario: solo con perfil activo se firma.
const OcProfessional = sequelize.define('OcProfessional', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
  user_id: { type: DataTypes.UUID, allowNull: false },
  profession: { type: DataTypes.STRING(20), allowNull: false, validate: { isIn: [PROFESSIONS] } },
  document_type: { type: DataTypes.STRING(2), allowNull: false },
  document_number: { type: DataTypes.STRING(20), allowNull: false },
  registration_number: { type: DataTypes.STRING(50), allowNull: false },
  specialty: { type: DataTypes.STRING(100), allowNull: true },
  signature_image: { type: DataTypes.TEXT, allowNull: true },
  rethus_code: { type: DataTypes.STRING(10), allowNull: true }, // RDA: RETHUSqualification
  is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
}, opts('oc_professionals'));

const ENCOUNTER_STATUSES = ['borrador', 'firmada', 'anulada'];

// Atención: editable mientras es borrador; lo firmado vive en OcClinicalRecord.
const OcEncounter = sequelize.define('OcEncounter', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
  branch_id: { type: DataTypes.UUID, allowNull: false },
  patient_id: { type: DataTypes.UUID, allowNull: false },
  appointment_id: { type: DataTypes.UUID, allowNull: true },
  professional_id: { type: DataTypes.UUID, allowNull: false },
  encounter_type: { type: DataTypes.STRING(30), allowNull: false },
  template_key: { type: DataTypes.STRING(40), allowNull: false },
  template_version: { type: DataTypes.INTEGER, allowNull: false },
  started_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
  status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'borrador', validate: { isIn: [ENCOUNTER_STATUSES] } },
  draft_content: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
  draft_rips: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
  user_type: { type: DataTypes.STRING(2), allowNull: true },
  payer_type: { type: DataTypes.STRING(30), allowNull: true },
  payer_name: { type: DataTypes.STRING(150), allowNull: true },
  current_version: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  signed_at: { type: DataTypes.DATE, allowNull: true },
  annulled_at: { type: DataTypes.DATE, allowNull: true },
  annulled_by: { type: DataTypes.UUID, allowNull: true },
  annulled_reason: { type: DataTypes.STRING(500), allowNull: true },
  created_by: { type: DataTypes.UUID, allowNull: true },
}, opts('oc_encounters'));

// Historia clínica firmada: solo inserción (trigger en la base de datos).
const OcClinicalRecord = sequelize.define('OcClinicalRecord', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
  encounter_id: { type: DataTypes.UUID, allowNull: false },
  patient_id: { type: DataTypes.UUID, allowNull: false },
  version: { type: DataTypes.INTEGER, allowNull: false },
  template_key: { type: DataTypes.STRING(40), allowNull: false },
  template_version: { type: DataTypes.INTEGER, allowNull: false },
  content: { type: DataTypes.JSONB, allowNull: false },
  rips: { type: DataTypes.JSONB, allowNull: false },
  correction_reason: { type: DataTypes.STRING(500), allowNull: true },
  signed_by: { type: DataTypes.UUID, allowNull: false },
  signed_at: { type: DataTypes.DATE, allowNull: false },
  professional_snapshot: { type: DataTypes.JSONB, allowNull: false },
  previous_hash: { type: DataTypes.STRING(64), allowNull: true },
  content_hash: { type: DataTypes.STRING(64), allowNull: false },
  // Firma digital con el certificado de FE de la empresa (migración 2026120206).
  digital_signature: { type: DataTypes.TEXT, allowNull: true },
  signature_certificate: { type: DataTypes.JSONB, allowNull: true },
}, { tableName: 'oc_clinical_records', timestamps: true, underscored: true, createdAt: 'created_at', updatedAt: false });

// Fórmula (art. 17, Decreto 1030 de 2007): inmutable.
const OcPrescription = sequelize.define('OcPrescription', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
  number: { type: DataTypes.STRING(20), allowNull: false },
  encounter_id: { type: DataTypes.UUID, allowNull: false },
  clinical_record_id: { type: DataTypes.UUID, allowNull: false },
  patient_id: { type: DataTypes.UUID, allowNull: false },
  branch_id: { type: DataTypes.UUID, allowNull: false },
  kind: { type: DataTypes.STRING(20), allowNull: false, validate: { isIn: [['gafas', 'lentes_contacto']] } },
  data: { type: DataTypes.JSONB, allowNull: false },
  valid_until: { type: DataTypes.DATEONLY, allowNull: false },
  issued_by: { type: DataTypes.UUID, allowNull: false },
  issued_at: { type: DataTypes.DATE, allowNull: false },
  professional_snapshot: { type: DataTypes.JSONB, allowNull: false },
  provider_snapshot: { type: DataTypes.JSONB, allowNull: false },
  patient_snapshot: { type: DataTypes.JSONB, allowNull: false },
  content_hash: { type: DataTypes.STRING(64), allowNull: false },
  // Firma digital con el certificado de FE de la empresa (migración 2026120206).
  digital_signature: { type: DataTypes.TEXT, allowNull: true },
  signature_certificate: { type: DataTypes.JSONB, allowNull: true },
}, { tableName: 'oc_prescriptions', timestamps: true, underscored: true, createdAt: 'created_at', updatedAt: false });

const OcExamOrder = sequelize.define('OcExamOrder', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
  encounter_id: { type: DataTypes.UUID, allowNull: false },
  patient_id: { type: DataTypes.UUID, allowNull: false },
  exam_type: { type: DataTypes.STRING(30), allowNull: false },
  exam_name: { type: DataTypes.STRING(150), allowNull: true },
  cups_code: { type: DataTypes.STRING(10), allowNull: true },
  eye: { type: DataTypes.STRING(2), allowNull: false, defaultValue: 'AO', validate: { isIn: [['OD', 'OI', 'AO']] } },
  indication: { type: DataTypes.TEXT, allowNull: true },
  status: { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'ordenada', validate: { isIn: [['ordenada', 'con_resultado', 'anulada']] } },
  result_text: { type: DataTypes.TEXT, allowNull: true },
  result_at: { type: DataTypes.DATE, allowNull: true },
  result_by: { type: DataTypes.UUID, allowNull: true },
  ordered_by: { type: DataTypes.UUID, allowNull: true },
}, opts('oc_exam_orders'));

const OcDocumentAnnulment = sequelize.define('OcDocumentAnnulment', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
  entity_type: { type: DataTypes.STRING(30), allowNull: false },
  entity_id: { type: DataTypes.UUID, allowNull: false },
  reason: { type: DataTypes.STRING(500), allowNull: false },
  annulled_by: { type: DataTypes.UUID, allowNull: false },
  annulled_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
}, { tableName: 'oc_document_annulments', timestamps: false });

OcEncounter.belongsTo(OcPatient, { foreignKey: 'patient_id', as: 'patient' });
OcEncounter.belongsTo(OcAppointment, { foreignKey: 'appointment_id', as: 'appointment' });
OcEncounter.hasMany(OcClinicalRecord, { foreignKey: 'encounter_id', as: 'records' });
OcEncounter.hasMany(OcPrescription, { foreignKey: 'encounter_id', as: 'prescriptions' });
OcEncounter.hasMany(OcExamOrder, { foreignKey: 'encounter_id', as: 'exam_orders' });
OcClinicalRecord.belongsTo(OcEncounter, { foreignKey: 'encounter_id', as: 'encounter' });
OcPrescription.belongsTo(OcEncounter, { foreignKey: 'encounter_id', as: 'encounter' });
OcPrescription.belongsTo(OcPatient, { foreignKey: 'patient_id', as: 'patient' });

// ── Fase 3 (migración 2026113004) ────────────────────────────────────────────

// Tarifa por tipo de cita: el producto de servicio que se factura.
const OcTariff = sequelize.define('OcTariff', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
  appointment_type: { type: DataTypes.STRING(30), allowNull: false, validate: { isIn: [APPOINTMENT_TYPES] } },
  product_id: { type: DataTypes.UUID, allowNull: false },
}, opts('oc_tariffs'));

// Cobro de una cita (factura de Ventas + pago moderador).
const COPAY_CONCEPTS = ['01', '02', '03', '05']; // copago, cuota moderadora, pagos compartidos PVS, no aplica
const OcCharge = sequelize.define('OcCharge', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
  branch_id: { type: DataTypes.UUID, allowNull: false },
  appointment_id: { type: DataTypes.UUID, allowNull: false },
  encounter_id: { type: DataTypes.UUID, allowNull: true },
  patient_id: { type: DataTypes.UUID, allowNull: false },
  billed_to: { type: DataTypes.STRING(10), allowNull: false, validate: { isIn: [['patient', 'payer']] } },
  payer_type: { type: DataTypes.STRING(30), allowNull: false },
  customer_id: { type: DataTypes.UUID, allowNull: false },
  product_id: { type: DataTypes.UUID, allowNull: false },
  sale_id: { type: DataTypes.UUID, allowNull: true },
  tariff_amount: { type: DataTypes.DECIMAL(15, 2), allowNull: false },
  copay_concept: { type: DataTypes.STRING(2), allowNull: false, defaultValue: '05', validate: { isIn: [COPAY_CONCEPTS] } },
  copay_amount: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
  paid_amount: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
  payment_method: { type: DataTypes.STRING(30), allowNull: true },
  status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'pendiente', validate: { isIn: [['pendiente', 'facturado', 'fallido', 'anulado']] } },
  message: { type: DataTypes.STRING(500), allowNull: true },
  created_by: { type: DataTypes.UUID, allowNull: true },
  // Fase 6 (migración 2026120102): contrato, autorización y datos de la factura en salud.
  contract_id: { type: DataTypes.UUID, allowNull: true },
  authorization_number: { type: DataTypes.STRING(30), allowNull: true },
  health_snapshot: { type: DataTypes.JSONB, allowNull: true },
  // Factura SS-Recaudo del pago moderador al paciente (migración 2026120206).
  copay_sale_id: { type: DataTypes.UUID, allowNull: true },
}, opts('oc_charges'));

// ── Fase 6: RIPS y pagadores (migración 2026120102) ──
const OcPayerContract = sequelize.define('OcPayerContract', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
  customer_id: { type: DataTypes.UUID, allowNull: false },
  name: { type: DataTypes.STRING(150), allowNull: false },
  cucon: { type: DataTypes.STRING(80), allowNull: true }, // SHA-256 hex (64) — migración 2026120103
  eapb_code: { type: DataTypes.STRING(10), allowNull: true }, // RDA: código de la EAPB (EPS000), migración 2026120202
  contract_number: { type: DataTypes.STRING(60), allowNull: true },
  payment_modality: { type: DataTypes.STRING(4), allowNull: false },
  coverage: { type: DataTypes.STRING(4), allowNull: false },
  policy_number: { type: DataTypes.STRING(60), allowNull: true },
  valid_from: { type: DataTypes.DATEONLY, allowNull: true },
  valid_to: { type: DataTypes.DATEONLY, allowNull: true },
  credit_days: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 30 },
  is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  notes: { type: DataTypes.TEXT, allowNull: true },
  created_by: { type: DataTypes.UUID, allowNull: true },
}, opts('oc_payer_contracts'));

const OcRipsConfig = sequelize.define('OcRipsConfig', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
  muv_base_url: { type: DataTypes.STRING(255), allowNull: true },
  sispro_document_type: { type: DataTypes.STRING(4), allowNull: true },
  sispro_document_number: { type: DataTypes.STRING(20), allowNull: true },
  sispro_password_enc: { type: DataTypes.TEXT, allowNull: true },
  auto_send: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  last_test_at: { type: DataTypes.DATE, allowNull: true },
  last_test_ok: { type: DataTypes.BOOLEAN, allowNull: true },
  last_test_message: { type: DataTypes.STRING(500), allowNull: true },
  updated_by: { type: DataTypes.UUID, allowNull: true },
}, opts('oc_rips_config'));

const RIPS_DOC_STATUSES = ['generado', 'con_errores', 'validado', 'enviado', 'aceptado', 'rechazado', 'reemplazado'];
const OcRipsDocument = sequelize.define('OcRipsDocument', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
  branch_id: { type: DataTypes.UUID, allowNull: false },
  sale_id: { type: DataTypes.UUID, allowNull: false },
  note_sale_id: { type: DataTypes.UUID, allowNull: true },
  kind: { type: DataTypes.STRING(15), allowNull: false, validate: { isIn: [['factura', 'nota_credito', 'nota_debito', 'nota_ajuste']] } },
  revision: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
  invoice_number: { type: DataTypes.STRING(40), allowNull: true },
  note_number: { type: DataTypes.STRING(40), allowNull: true },
  payer_customer_id: { type: DataTypes.UUID, allowNull: true },
  total: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
  spec_version: { type: DataTypes.STRING(120), allowNull: false },
  rips_json: { type: DataTypes.JSONB, allowNull: false },
  local_errors: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
  status: { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'generado', validate: { isIn: [RIPS_DOC_STATUSES] } },
  muv_response: { type: DataTypes.JSONB, allowNull: true },
  muv_errors: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
  cuv: { type: DataTypes.STRING(120), allowNull: true },
  sent_at: { type: DataTypes.DATE, allowNull: true },
  accepted_at: { type: DataTypes.DATE, allowNull: true },
  filing_deadline: { type: DataTypes.DATE, allowNull: true },
  filed_at: { type: DataTypes.DATEONLY, allowNull: true },
  filing_reference: { type: DataTypes.STRING(80), allowNull: true },
  simulated: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  created_by: { type: DataTypes.UUID, allowNull: true },
}, opts('oc_rips_documents'));

const GLOSA_STATUSES = ['recibida', 'respondida', 'aceptada', 'levantada', 'parcial'];
const OcGlosa = sequelize.define('OcGlosa', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
  sale_id: { type: DataTypes.UUID, allowNull: false },
  received_at: { type: DataTypes.DATEONLY, allowNull: false },
  reference: { type: DataTypes.STRING(80), allowNull: true },
  causal_code: { type: DataTypes.STRING(10), allowNull: false },
  description: { type: DataTypes.TEXT, allowNull: false },
  amount: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
  status: { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'recibida', validate: { isIn: [GLOSA_STATUSES] } },
  response_deadline: { type: DataTypes.DATE, allowNull: true },
  response_code: { type: DataTypes.STRING(10), allowNull: true },
  response_text: { type: DataTypes.TEXT, allowNull: true },
  responded_at: { type: DataTypes.DATEONLY, allowNull: true },
  accepted_amount: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
  adjustment_rips_id: { type: DataTypes.UUID, allowNull: true },
  created_by: { type: DataTypes.UUID, allowNull: true },
}, opts('oc_glosas'));

// Recordatorio de control por vencimiento de la fórmula (Fase 5, migración 2026120101).
const OcRxReminder = sequelize.define('OcRxReminder', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
  prescription_id: { type: DataTypes.UUID, allowNull: false },
  patient_id: { type: DataTypes.UUID, allowNull: false },
  channel: { type: DataTypes.STRING(15), allowNull: false, validate: { isIn: [['whatsapp', 'wa_link', 'crm_task']] } },
  status: { type: DataTypes.STRING(10), allowNull: false, validate: { isIn: [['enviado', 'error']] } },
  error: { type: DataTypes.STRING(255), allowNull: true },
  follow_up_task_id: { type: DataTypes.UUID, allowNull: true },
  automatic: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  created_by: { type: DataTypes.UUID, allowNull: true },
}, { tableName: 'oc_rx_reminders', timestamps: true, underscored: true, createdAt: 'created_at', updatedAt: false });

// Plantilla de historia clínica de la empresa (migración 2026120201). Una fila
// por versión; no se edita (solo is_active).
const OcClinicalTemplate = sequelize.define('OcClinicalTemplate', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
  key: { type: DataTypes.STRING(40), allowNull: false },
  version: { type: DataTypes.INTEGER, allowNull: false },
  base_key: { type: DataTypes.STRING(40), allowNull: true },
  replaces_base: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  name: { type: DataTypes.STRING(120), allowNull: false },
  sections: { type: DataTypes.JSONB, allowNull: false },
  is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  created_by: { type: DataTypes.UUID, allowNull: true },
}, opts('oc_clinical_templates'));

// RDA: conexión IHCE por sede (migración 2026120202).
const OcRdaConfig = sequelize.define('OcRdaConfig', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
  branch_id: { type: DataTypes.UUID, allowNull: false },
  enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  environment: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'simulacion', validate: { isIn: [['simulacion', 'pruebas', 'produccion']] } },
  base_url: { type: DataTypes.STRING(255), allowNull: true },
  token_url: { type: DataTypes.STRING(255), allowNull: true },
  client_id: { type: DataTypes.STRING(120), allowNull: true },
  client_secret_enc: { type: DataTypes.TEXT, allowNull: true },
  scope: { type: DataTypes.STRING(255), allowNull: true },
  subscription_key_enc: { type: DataTypes.TEXT, allowNull: true },
  location_code: { type: DataTypes.STRING(4), allowNull: true },
  care_modality: { type: DataTypes.STRING(2), allowNull: false, defaultValue: '01' },
  care_environment: { type: DataTypes.STRING(2), allowNull: false, defaultValue: '05' },
  auto_send: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  last_test_at: { type: DataTypes.DATE, allowNull: true },
  last_test_ok: { type: DataTypes.BOOLEAN, allowNull: true },
  last_test_message: { type: DataTypes.STRING(500), allowNull: true },
  updated_by: { type: DataTypes.UUID, allowNull: true },
}, opts('oc_rda_config'));

const RDA_STATUSES = ['generado', 'con_errores', 'enviado', 'aceptado', 'rechazado', 'duplicado', 'error', 'reemplazado'];
const OcRdaDocument = sequelize.define('OcRdaDocument', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
  branch_id: { type: DataTypes.UUID, allowNull: false },
  encounter_id: { type: DataTypes.UUID, allowNull: false },
  patient_id: { type: DataTypes.UUID, allowNull: false },
  kind: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'consulta' },
  record_version: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
  status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'generado', validate: { isIn: [RDA_STATUSES] } },
  bundle: { type: DataTypes.JSONB, allowNull: false },
  issues: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
  environment: { type: DataTypes.STRING(12), allowNull: true },
  simulated: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  http_status: { type: DataTypes.INTEGER, allowNull: true },
  response: { type: DataTypes.JSONB, allowNull: true },
  rda_identifier: { type: DataTypes.STRING(150), allowNull: true },
  last_error: { type: DataTypes.STRING(1000), allowNull: true },
  attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  sent_at: { type: DataTypes.DATE, allowNull: true },
  accepted_at: { type: DataTypes.DATE, allowNull: true },
  statement_id: { type: DataTypes.UUID, allowNull: true }, // RDA paciente (migración 2026120203)
  created_by: { type: DataTypes.UUID, allowNull: true },
}, opts('oc_rda_documents'));

// Antecedentes manifestados por el paciente (migración 2026120203). Solo
// inserción (trigger): cada cambio es una versión nueva.
const OcPatientStatement = sequelize.define('OcPatientStatement', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'tenants', key: 'id' } },
  patient_id: { type: DataTypes.UUID, allowNull: false },
  encounter_id: { type: DataTypes.UUID, allowNull: true },
  version: { type: DataTypes.INTEGER, allowNull: false },
  data: { type: DataTypes.JSONB, allowNull: false },
  content_hash: { type: DataTypes.STRING(64), allowNull: false },
  created_by: { type: DataTypes.UUID, allowNull: true },
}, { tableName: 'oc_patient_statements', timestamps: true, underscored: true, createdAt: 'created_at', updatedAt: false });

OcCharge.belongsTo(OcPatient, { foreignKey: 'patient_id', as: 'patient' });
OcCharge.belongsTo(OcAppointment, { foreignKey: 'appointment_id', as: 'appointment' });

// Asociaciones con modelos centrales (User, Branch, Customer): las hace
// models/index.js, que además carga este archivo ANTES de
// registerTenantSchemaHooks para que las tablas resuelvan al schema del
// tenant. associateCore() solo asegura que models/index ya cargó.
function associateCore() {
  require('../index');
}

module.exports = {
  OcSettings, OcPatient, OcAppointment, OcProfessional, OcEncounter, OcClinicalRecord, OcPrescription, OcExamOrder, OcDocumentAnnulment,
  OcTariff, OcCharge, OcRxReminder, OcClinicalTemplate, OcRdaConfig, OcRdaDocument, OcPatientStatement, RDA_STATUSES, COPAY_CONCEPTS,
  OcPayerContract, OcRipsConfig, OcRipsDocument, OcGlosa, RIPS_DOC_STATUSES, GLOSA_STATUSES,
  associateCore,
  PROVIDER_TYPES, PROFESSIONS, HABILITATED_SERVICES, APPOINTMENT_STATUSES, APPOINTMENT_TYPES, ENCOUNTER_STATUSES,
};
