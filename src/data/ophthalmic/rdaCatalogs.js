// backend/src/data/ophthalmic/rdaCatalogs.js
// Catálogos y URLs del RDA (Resumen Digital de Atención, Res. 1888 de 2025).
// Fuente: guía de implementación FHIR "MinSalud.Co.RDA" v1.0.3 (paquete
// minsalud.fhir.co.rda#1.0.3, generado 2025-12-29), CodeSystems descargados de
// https://vulcano.ihcecol.gov.co/guia/ el 2026-12-02, y Manual de operaciones
// IHCE v1.4 (abril de 2026).
//
// OJO con dos traducciones frente al RIPS:
// - Zona de residencia: RIPS 01 rural / 02 urbana; RDA (ColombianResidenceZone)
//   01 urbana / 02 rural.
// - Sexo: la ficha guarda H/M/I; el RDA usa gender (male/female/other) y
//   ColombianGenderGroup 01 hombre / 02 mujer / 03 indeterminado.

const VERSION = 'MinSalud.Co.RDA 1.0.3 · Manual IHCE 1.4 (abril 2026)';

const BASE = 'https://fhir.minsalud.gov.co/rda';
const SD = (name) => `${BASE}/StructureDefinition/${name}`;
const CS = (name) => `${BASE}/CodeSystem/${name}`;
const NS = (name) => `${BASE}/NamingSystem/${name}`;

// Operaciones del mecanismo IHCE (se concatenan a la URL base que entrega el Ministerio).
const OPERATIONS = {
  consulta: '/Composition/$enviar-rda-consulta',
  paciente: '/Composition/$enviar-rda-paciente',
};

const ETHNIC_GROUPS = [
  { code: '99', label: 'Ninguna de las anteriores' },
  { code: '1', label: 'Indígena' },
  { code: '2', label: 'ROM (gitano)' },
  { code: '3', label: 'Raizal (San Andrés y Providencia)' },
  { code: '4', label: 'Palenquero de San Basilio' },
  { code: '5', label: 'Negro(a), mulato(a), afrocolombiano(a) o afrodescendiente' },
  { code: '6', label: 'Otras etnias' },
];

const DISABILITY_TYPES = [
  { code: '08', label: 'Sin discapacidad' },
  { code: '01', label: 'Discapacidad física' },
  { code: '02', label: 'Discapacidad visual' },
  { code: '03', label: 'Discapacidad auditiva' },
  { code: '04', label: 'Discapacidad intelectual' },
  { code: '05', label: 'Discapacidad psicosocial' },
  { code: '06', label: 'Sordoceguera' },
  { code: '07', label: 'Discapacidad múltiple' },
];

const TECH_MODALITIES = [
  { code: '01', label: 'Intramural' },
  { code: '02', label: 'Extramural unidad móvil' },
  { code: '03', label: 'Extramural domiciliaria' },
  { code: '04', label: 'Extramural jornada de salud' },
  { code: '06', label: 'Telemedicina interactiva' },
  { code: '07', label: 'Telemedicina no interactiva' },
];

const CARE_ENVIRONMENTS = [
  { code: '05', label: 'Institucional' },
  { code: '01', label: 'Hogar' },
  { code: '02', label: 'Comunitario' },
  { code: '03', label: 'Escolar' },
  { code: '04', label: 'Laboral' },
];

// RETHUSqualification: P = profesión, Q = especialidad médica.
const RETHUS_QUALIFICATIONS = [
  { code: 'P10', label: 'Optometría', profession: 'optometrist' },
  { code: '006', label: 'Optometría', profession: 'optometrist' },
  { code: 'Q06', label: 'Oftalmología', profession: 'ophthalmologist' },
  { code: 'Q0601', label: 'Oftalmología oncológica', profession: 'ophthalmologist' },
  { code: 'Q0602', label: 'Oftalmología pediátrica', profession: 'ophthalmologist' },
  { code: 'P18', label: 'Ortoptista', profession: 'optometrist' },
];
const DEFAULT_RETHUS = { optometrist: 'P10', ophthalmologist: 'Q06' };

// REPShealthcareServices (Encounter.type) por profesión.
const REPS_SERVICE_BY_PROFESSION = {
  optometrist: { code: '337', display: 'OPTOMETRIA' },
  ophthalmologist: { code: '335', display: 'OFTALMOLOGIA' },
};

const GENDER = { H: 'male', M: 'female', I: 'other' };
const GENDER_GROUP = { H: { code: '01', display: 'Hombre' }, M: { code: '02', display: 'Mujer' }, I: { code: '03', display: 'Indeterminado o Intersexual' } };
const RESIDENCE_ZONE_FROM_RIPS = { '02': { code: '01', display: 'Urbana' }, '01': { code: '02', display: 'Rural' } };

const PERSON_ID_DISPLAY = {
  CC: 'Cédula ciudadanía', CE: 'Cédula de extranjería', CD: 'Carné diplomático', PA: 'Pasaporte', SC: 'Salvoconducto de permanencia',
  PE: 'Permiso Especial de Permanencia', PT: 'Permiso Temporal de Permanencia', RC: 'Registro civil', TI: 'Tarjeta de Identidad',
  CN: 'Certificado de nacido vivo', AS: 'Adulto sin identificar', MS: 'Menor sin identificar', DE: 'Documento Extranjero', PC: 'PEP-TUTOR',
};

// TipoAlergia y ParentescoAntecedente (antecedentes del paciente).
const ALLERGY_TYPES = [
  { code: '01', label: 'Medicamento' },
  { code: '02', label: 'Alimento' },
  { code: '03', label: 'Sustancia del ambiente' },
  { code: '04', label: 'Sustancia que entra en contacto con la piel' },
  { code: '05', label: 'Picadura de insectos' },
  { code: '06', label: 'Otra' },
];
const FAMILY_RELATIONSHIPS = [
  { code: '01', label: 'Padres' },
  { code: '02', label: 'Hermanos' },
  { code: '03', label: 'Tíos' },
  { code: '04', label: 'Abuelos' },
];

const DIAGNOSIS_TYPE_DISPLAY = { '01': 'Impresión Diagnóstica', '02': 'Confirmado Nuevo', '03': 'Confirmado Repetido' };

const EMPTY_REASON = {
  coding: [{ system: 'http://terminology.hl7.org/CodeSystem/list-empty-reason', code: 'nilknown', display: 'Nil Known' }],
};

const codes = (list) => list.map((x) => x.code);
const labelOf = (list, code) => list.find((x) => x.code === code)?.label || null;

module.exports = {
  VERSION, BASE, SD, CS, NS, OPERATIONS,
  ETHNIC_GROUPS, DISABILITY_TYPES, TECH_MODALITIES, CARE_ENVIRONMENTS, RETHUS_QUALIFICATIONS, DEFAULT_RETHUS,
  ALLERGY_TYPES, FAMILY_RELATIONSHIPS, REPS_SERVICE_BY_PROFESSION, GENDER, GENDER_GROUP, RESIDENCE_ZONE_FROM_RIPS, PERSON_ID_DISPLAY, DIAGNOSIS_TYPE_DISPLAY,
  EMPTY_REASON, codes, labelOf,
};
