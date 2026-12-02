// backend/src/data/ophthalmic/healthBilling.js
//
// Factura electrónica en salud y RIPS (Resolución 948 de 2026). DATOS
// VERSIONADOS: cuando MinSalud publique otra versión de los Documentos
// Técnicos o de las tablas de SISPRO se cambia este archivo, no la lógica.
//
// Fuentes (consultadas el 1-dic-2026):
//   - DT1 v003 (15-jul-2026): datos y validación del RIPS como soporte de la FEV.
//   - DT2 v001 (jul-2026): campos del sector salud en la FEV (extensión
//     "Interoperabilidad" y PrepaidPayment).
//   - Tablas de referencia de SISPRO (web.sispro.gov.co/WebPublico/Consultas):
//     modalidadPago, coberturaPlan, facturaSinContrato, ModalidadAtencion,
//     GrupoServicios, Servicios, CUPSRips, conceptoRecaudo, TipoNota.
//   - Manual de consumo de la API Docker FEV-RIPS v4.3 (nov-2025).
//   - Res. 2284 de 2023, anexo 3: manual único de devoluciones, glosas y respuestas.

const SPEC_VERSION = 'DT1 v003 / DT2 v001 — Res. 948 de 2026 (tablas SISPRO al 2026-12-01)';

// "Tipo, identificador:año del acto administrativo" de la extensión. DT2 da
// el patrón "Resolución NNNN:AAAA"; el valor exacto está POR CONFIRMAR.
const ACT_REFERENCE = 'Resolución 0948:2026';

// Tipo de operación (CustomizationID) de la factura en salud. SS-CUFE:
// acredita pagos moderadores o anticipos ya recaudados (el método de
// cálculo resta PrepaidAmount del total). SS-SinAporte: sin recaudo.
const OPERATION_TYPES = [
  { code: 'SS-CUFE', label: 'Con recaudo (copago, cuota moderadora o anticipo) o paciente particular' },
  { code: 'SS-SinAporte', label: 'Sin aporte ni recaudo' },
];

// MODALIDAD_PAGO (tabla modalidadPago; 05 deshabilitada)
const PAYMENT_MODALITIES = [
  { code: '01', label: 'Pago individual por caso / conjunto integral de atenciones / paquete / canasta' },
  { code: '02', label: 'Pago global prospectivo' },
  { code: '03', label: 'Pago por capitación' },
  { code: '04', label: 'Pago por evento' },
];

// COBERTURA_PLAN_BENEFICIOS (tabla coberturaPlan). `userTypes`, `modalities`
// y `concepts`: combinaciones permitidas (columnas Extra_I/II/III); null =
// la tabla no restringe. La 01 (UPC genérica) está INACTIVA: usar 16 o 17.
const COVERAGES = [
  { code: '15', label: 'Particular', userTypes: ['12'], modalities: ['01', '04'], concepts: ['04', '05'] },
  { code: '16', label: 'Plan de beneficios con cargo a la UPC — régimen contributivo', userTypes: ['01', '02', '03'], modalities: ['01', '02', '03', '04'], concepts: ['01', '02', '04', '05'] },
  { code: '17', label: 'Plan de beneficios con cargo a la UPC — régimen subsidiado', userTypes: ['04'], modalities: null, concepts: null },
  { code: '10', label: 'Plan complementario en salud', userTypes: ['11'], modalities: null, concepts: ['03', '04', '05'] },
  { code: '11', label: 'Medicina prepagada', userTypes: ['11'], modalities: null, concepts: ['03', '04', '05'] },
  { code: '12', label: 'Otras pólizas en salud', userTypes: ['11'], modalities: ['01', '04'], concepts: ['03', '04', '05'] },
  { code: '04', label: 'SOAT', userTypes: ['10'], modalities: ['01', '04'], concepts: ['05'] },
  { code: '05', label: 'ARL (riesgos laborales)', userTypes: ['09'], modalities: null, concepts: null },
];

// FACTURA_SIN_CONTRATO (tabla facturaSinContrato): obligatoria cuando no va
// NUMERO_CONTRATO (CUCON).
const NO_CONTRACT_REASONS = [
  { code: '01', label: 'Urgencias' },
  { code: '02', label: 'ADRES, SOAT o planes voluntarios' },
  { code: '03', label: 'Tutela u órdenes judiciales' },
  { code: '04', label: 'Portabilidad o asignación masiva' },
  { code: '05', label: 'Casos excepcionales' },
  { code: '06', label: 'Órganos para trasplante' },
  { code: '07', label: 'Atención a pacientes particulares' },
  { code: '08', label: 'Vacunación (PAI)' },
  { code: '09', label: 'Plan de choque' },
];

// conceptoRecaudo: 04 (anticipo) solo va en el XML, nunca en el RIPS.
const COLLECTION_CONCEPTS = [
  { code: '01', label: 'Copago' },
  { code: '02', label: 'Cuota moderadora' },
  { code: '03', label: 'Pagos compartidos en planes voluntarios' },
  { code: '04', label: 'Anticipo' },
  { code: '05', label: 'No aplica' },
];

// modalidadGrupoServicioTecSal (ModalidadAtencion; no existe la 05)
const CARE_MODALITIES = [
  { code: '01', label: 'Intramural' },
  { code: '02', label: 'Extramural unidad móvil' },
  { code: '03', label: 'Extramural domiciliaria' },
  { code: '04', label: 'Extramural jornada de salud' },
  { code: '06', label: 'Telemedicina interactiva' },
  { code: '07', label: 'Telemedicina no interactiva' },
  { code: '08', label: 'Telexperticia' },
  { code: '09', label: 'Telemonitoreo' },
];

// grupoServicios
const SERVICE_GROUPS = [
  { code: '01', label: 'Consulta externa' },
  { code: '02', label: 'Apoyo diagnóstico y complementación terapéutica' },
  { code: '03', label: 'Internación' },
  { code: '04', label: 'Quirúrgico' },
  { code: '05', label: 'Atención inmediata' },
];

// codServicio (tabla Servicios; NÚMERO en el JSON). 328 es medicina general.
const SERVICES = [
  { code: 337, label: 'Optometría', group: '01' },
  { code: 335, label: 'Oftalmología', group: '01' },
];

// CUPS de consulta (tabla CUPSRips). 890205/890305 son de enfermería.
const CONSULT_CUPS = [
  { code: '890207', label: 'Consulta de primera vez por optometría', service: 337 },
  { code: '890307', label: 'Consulta de control o de seguimiento por optometría', service: 337 },
  { code: '890276', label: 'Consulta de primera vez por especialista en oftalmología', service: 335 },
  { code: '890376', label: 'Consulta de control o de seguimiento por especialista en oftalmología', service: 335 },
  { code: '890476', label: 'Interconsulta por especialista en oftalmología', service: 335 },
];

// Finalidades que implican conceptoRecaudo 05 (sin pago moderador). DT1.
const PURPOSES_WITHOUT_COPAY = ['11', '12', '19', '20', '21', '22', '23', '24', '25', '26', '27'];

// Tipo de documento del profesional en consultas y procedimientos.
const PROFESSIONAL_DOC_TYPES = ['CC', 'CE', 'CD', 'PA', 'SC', 'PE', 'DE', 'PT'];

// TipoNota
const NOTE_TYPES = { credito: 'NC', debito: 'ND', ajuste: 'NA', sin_factura: 'RS' };

// Radicación ante el pagador: 22 días hábiles desde la expedición de la FEV
// (Res. 948, art. 15). Vencido, la factura se anula y se expide otra.
const FILING_BUSINESS_DAYS = 22;

// Glosas y devoluciones (Res. 2284 de 2023, anexo 3): 6 caracteres =
// concepto general (2 letras) + específico (2 dígitos) + aplicación (2 dígitos).
const GLOSA_CONCEPTS = [
  { code: 'DE', label: 'Devolución' },
  { code: 'FA', label: 'Facturación' },
  { code: 'TA', label: 'Tarifas' },
  { code: 'SO', label: 'Soportes' },
  { code: 'AU', label: 'Autorizaciones' },
  { code: 'CO', label: 'Cobertura' },
  { code: 'CL', label: 'Calidad / pertinencia' },
  { code: 'SA', label: 'Seguimiento a los acuerdos' },
];
const GLOSA_CODE_RE = /^(DE|FA|TA|SO|AU|CO|CL|SA)\d{4}$/;
// Grupos de respuesta (verificados); el código completo de 6 caracteres lo
// escribe el usuario según el anexo 3 (p. ej. RE9501 devolución extemporánea,
// RE9502 glosa extemporánea).
const RESPONSE_CODES = [
  { code: 'RE95', label: 'Extemporánea (RE9501 devolución, RE9502 glosa)' },
  { code: 'RE96', label: 'Devolución injustificada' },
  { code: 'RE97', label: 'Glosa injustificada (se levanta)' },
  { code: 'RE98', label: 'Aceptada totalmente' },
  { code: 'RE99', label: 'Aceptada totalmente' },
  { code: 'RE22', label: 'Aceptada parcialmente' },
];
const RESPONSE_CODE_RE = /^RE\d{4}$/;
// Plazo para responder una glosa (Ley 1438 de 2011, art. 57): 15 días
// hábiles. POR CONFIRMAR (no verificado contra fuente primaria).
const GLOSA_RESPONSE_BUSINESS_DAYS = 15;

const codes = (list) => list.map((x) => x.code);
const label = (list, code) => list.find((x) => x.code === code)?.label || null;

/** Errores de la combinación cobertura / tipo de usuario / modalidad / recaudo (tabla coberturaPlan). */
function coverageErrors({ coverage, userType, modality, concept }) {
  const c = COVERAGES.find((x) => x.code === coverage);
  if (!c) return [`Cobertura ${coverage || '(vacía)'} no válida`];
  const out = [];
  if (c.userTypes && userType && !c.userTypes.includes(userType)) out.push(`La cobertura ${c.label} no admite el tipo de usuario ${userType} (admite ${c.userTypes.join(', ')})`);
  if (c.modalities && modality && !c.modalities.includes(modality)) out.push(`La cobertura ${c.label} no admite la modalidad de pago ${modality} (admite ${c.modalities.join(', ')})`);
  if (c.concepts && concept && !c.concepts.includes(concept)) out.push(`La cobertura ${c.label} no admite el concepto de recaudo ${concept} (admite ${c.concepts.join(', ')})`);
  return out;
}

module.exports = {
  SPEC_VERSION, ACT_REFERENCE, OPERATION_TYPES, PAYMENT_MODALITIES, COVERAGES, NO_CONTRACT_REASONS,
  COLLECTION_CONCEPTS, CARE_MODALITIES, SERVICE_GROUPS, SERVICES, CONSULT_CUPS, PURPOSES_WITHOUT_COPAY,
  PROFESSIONAL_DOC_TYPES, NOTE_TYPES, FILING_BUSINESS_DAYS, GLOSA_CONCEPTS, GLOSA_CODE_RE, RESPONSE_CODES, RESPONSE_CODE_RE,
  GLOSA_RESPONSE_BUSINESS_DAYS, codes, label, coverageErrors,
};
