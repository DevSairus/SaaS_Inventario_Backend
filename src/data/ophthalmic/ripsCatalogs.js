// backend/src/data/ophthalmic/ripsCatalogs.js
//
// Códigos del objeto "usuarios" del RIPS que se capturan desde la ficha del
// paciente (Fase 1 del Consultorio oftálmico). Son DATOS VERSIONADOS, no
// reglas: cuando SISPRO publique otra versión de las tablas de referencia,
// se cambia este archivo (y VERSION) sin tocar la lógica.
//
// Fuente: tablas de referencia del RIPS de la Res. 2275 de 2023, que la
// Res. 948 de 2026 mantiene en su esquema. POR VERIFICAR contra el Documento
// Técnico 1 vigente en el micrositio de SISPRO antes de la Fase 6 (envío al
// MUV): si un código cambió, el validador local de la Fase 6 lo detecta.
//
// El frontend los recibe por la API (GET /api/ophthalmic/patients/catalogs).

// Fase 6 (1-dic-2026): verificado contra el DT1 v003 (15-jul-2026) de la
// Res. 948 de 2026 y las tablas de SISPRO consultadas ese día
// (TipoIdPISIS, RIPSTipoUsuarioVersion2, RIPSFinalidadConsultaVersion2,
// RIPSCausaExternaVersion2, RIPSTipoDiagnosticoPrincipalVersion2).
const VERSION = 'RIPS — DT1 v003 Res. 948/2026 (tablas SISPRO al 2026-12-01)';

// tipoDocumentoIdentificacion. `dian`: tipo de documento DIAN equivalente
// para crear o ligar el cliente que se factura (null = no se liga solo).
const DOCUMENT_TYPES = [
  { code: 'CC', label: 'Cédula de ciudadanía', dian: '13' },
  { code: 'CE', label: 'Cédula de extranjería', dian: '22' },
  { code: 'CD', label: 'Carné diplomático', dian: '42' },
  { code: 'PA', label: 'Pasaporte', dian: '41' },
  { code: 'SC', label: 'Salvoconducto de permanencia', dian: null },
  { code: 'PE', label: 'Permiso especial de permanencia', dian: '47' },
  { code: 'PT', label: 'Permiso por protección temporal', dian: '48' },
  { code: 'RC', label: 'Registro civil', dian: '11' },
  { code: 'TI', label: 'Tarjeta de identidad', dian: '12' },
  { code: 'CN', label: 'Certificado de nacido vivo', dian: null },
  { code: 'AS', label: 'Adulto sin identificar', dian: null },
  { code: 'MS', label: 'Menor sin identificar', dian: null },
  { code: 'DE', label: 'Documento extranjero', dian: '42' },
  { code: 'SI', label: 'Sin identificación', dian: null },
  { code: 'PC', label: 'Permiso por protección temporal (tutor)', dian: null },
];

// tipoUsuario
const USER_TYPES = [
  { code: '01', label: 'Contributivo cotizante' },
  { code: '02', label: 'Contributivo beneficiario' },
  { code: '03', label: 'Contributivo adicional' },
  { code: '04', label: 'Subsidiado' },
  { code: '05', label: 'No afiliado' },
  { code: '06', label: 'Especial o excepción cotizante' },
  { code: '07', label: 'Especial o excepción beneficiario' },
  { code: '08', label: 'Personas privadas de la libertad (Fondo Nacional de Salud)' },
  { code: '09', label: 'Tomador / amparado ARL' },
  { code: '10', label: 'Tomador / amparado SOAT' },
  { code: '11', label: 'Tomador / amparado planes voluntarios de salud' },
  { code: '12', label: 'Particular' },
  { code: '13', label: 'Especial o excepción no cotizante (Ley 352 de 1997)' },
  { code: '14', label: 'Lesionado en accidente de tránsito sin SOAT' },
];

// Sexo del paciente como se captura en la ficha (H/M/I). OJO: el RIPS usa
// otra codificación (codSexo: M masculino, F femenino, I) — la traduce
// RIPS_SEX (no cambiar los códigos guardados).
const SEXES = [
  { code: 'H', label: 'Hombre' },
  { code: 'M', label: 'Mujer' },
  { code: 'I', label: 'Indeterminado / intersexual' },
];

// codZonaTerritorialResidencia
const ZONES = [
  { code: '01', label: 'Rural' },
  { code: '02', label: 'Urbana' },
];

// Quién paga la atención (no es un código RIPS: decide la modalidad de pago y
// el contrato en la Fase 6).
const PAYER_TYPES = [
  { code: 'particular', label: 'Particular' },
  { code: 'eps', label: 'EPS' },
  { code: 'plan_complementario', label: 'Plan complementario / medicina prepagada' },
  { code: 'poliza', label: 'Póliza / SOAT / ARL' },
  { code: 'otro', label: 'Otro pagador' },
];

// ── Fase 2: datos de la consulta (objeto "consultas" del RIPS) ──
// Subconjuntos pertinentes a salud visual de las tablas de SISPRO; POR
// VERIFICAR contra el DT1 vigente (la Fase 6 trae las tablas completas).

// finalidadTecnologiaSalud
const CONSULT_PURPOSES = [
  { code: '11', label: 'Valoración integral para la promoción y mantenimiento' },
  { code: '12', label: 'Detección temprana de enfermedad general' },
  { code: '13', label: 'Detección temprana de enfermedad laboral' },
  { code: '15', label: 'Diagnóstico' },
  { code: '16', label: 'Tratamiento' },
  { code: '17', label: 'Rehabilitación' },
  { code: '44', label: 'Otra' },
];

// causaMotivoAtencion
const CONSULT_CAUSES = [
  { code: '38', label: 'Enfermedad general' },
  { code: '39', label: 'Enfermedad laboral' },
  { code: '40', label: 'Promoción y mantenimiento de la salud' },
  { code: '21', label: 'Accidente de trabajo' },
  { code: '22', label: 'Accidente en el hogar' },
  { code: '23', label: 'Accidente de tránsito de origen común' },
  { code: '26', label: 'Otro tipo de accidente' },
  { code: '28', label: 'Lesión por agresión' },
  { code: '37', label: 'Evento adverso en salud' },
];

// tipoDiagnosticoPrincipal
const DIAGNOSIS_TYPES = [
  { code: '01', label: 'Impresión diagnóstica' },
  { code: '02', label: 'Confirmado nuevo' },
  { code: '03', label: 'Confirmado repetido' },
];

// Ayudas diagnósticas que se ordenan desde la atención (no es tabla RIPS: el
// CUPS de cada una se escribe en la orden y se valida en la Fase 6).
const EXAM_TYPES = [
  { code: 'campimetria', label: 'Campimetría computarizada' },
  { code: 'oct', label: 'Tomografía óptica coherente (OCT)' },
  { code: 'topografia', label: 'Topografía corneal' },
  { code: 'paquimetria', label: 'Paquimetría' },
  { code: 'biometria', label: 'Biometría ocular' },
  { code: 'retinografia', label: 'Retinografía / fotografía de fondo de ojo' },
  { code: 'ecografia', label: 'Ecografía ocular' },
  { code: 'recuento_endotelial', label: 'Recuento endotelial' },
  { code: 'oct_segmento_anterior', label: 'OCT de segmento anterior' },
  { code: 'tomografia_corneal', label: 'Tomografía corneal (Scheimpflug)' },
  { code: 'angiografia_fluoresceina', label: 'Angiografía con fluoresceína' },
  { code: 'angio_oct', label: 'Angiotomografía (OCT-A)' },
  { code: 'ubm', label: 'Biomicroscopía ultrasónica (UBM)' },
  { code: 'electrorretinograma', label: 'Electrorretinograma' },
  { code: 'potenciales_evocados', label: 'Potenciales evocados visuales' },
  { code: 'aberrometria', label: 'Aberrometría' },
  { code: 'foto_segmento_anterior', label: 'Fotografía de segmento anterior' },
  { code: 'meibografia', label: 'Meibografía' },
  { code: 'otro', label: 'Otro' },
];

const codes = (list) => list.map((x) => x.code);
const RIPS_SEX = { H: 'M', M: 'F', I: 'I' };
const DIAN_BY_DOCUMENT = Object.fromEntries(DOCUMENT_TYPES.map((d) => [d.code, d.dian]));

module.exports = {
  VERSION, DOCUMENT_TYPES, USER_TYPES, SEXES, RIPS_SEX, ZONES, PAYER_TYPES, DIAN_BY_DOCUMENT,
  CONSULT_PURPOSES, CONSULT_CAUSES, DIAGNOSIS_TYPES, EXAM_TYPES, codes,
};
