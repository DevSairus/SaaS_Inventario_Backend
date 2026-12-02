// backend/src/services/ophthalmic/rda.service.js
// RDA de consulta externa (Resumen Digital de Atención, Res. 1888 de 2025):
// Bundle FHIR R4 tipo "document" según la guía MinSalud.Co.RDA 1.0.3 y envío
// al mecanismo de interoperabilidad IHCE (Manual de operaciones 1.4).
//
// Flujo: al firmar la atención se genera el RDA (validación local) y, si la
// sede lo tiene activo con envío automático, se envía en segundo plano. La
// bandeja (Consultorio → RDA) muestra el estado y permite reintentar.
//
// Convenciones del manual IHCE (5.3):
// - Recursos del Bundle con id "Tipo-N" (Encounter-0, Condition-1…).
// - Paciente y profesional con id "TipoDoc-Número" (CC-123), organización
//   con el código de habilitación y sede con "Código-Sede".
// - Referencias con "#" + id. Está aislado en ref() por si el Ministerio
//   confirma otra forma (los ejemplos de la guía usan el id sin "#").
// Las secciones sin datos van con emptyReason "nilknown" (regla 3b).
const crypto = require('crypto');
const { Op } = require('sequelize');
const {
  OcRdaConfig, OcRdaDocument, OcClinicalRecord, OcPatient, OcProfessional, OcSettings, OcExamOrder, OcCharge, OcPayerContract,
} = require('../../models/ophthalmic/OphthalmicModels');
const cat = require('../../data/ophthalmic/rdaCatalogs');
const ripsCat = require('../../data/ophthalmic/ripsCatalogs');
const hb = require('../../data/ophthalmic/healthBilling');
const { COUNTRY_NUMERIC } = require('./rips.service');
const { encryptToken, decryptToken } = require('../../utils/metaTokenCrypto');
const { DIVIPOLA_CITIES_BY_CODE, DIVIPOLA_DEPARTMENTS_BY_CODE } = require('../../data/divipola-colombia');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const { SD, CS, NS, EMPTY_REASON } = cat;

const ref = (id) => ({ reference: `#${id}` });

// Colombia no tiene horario de verano: -05:00 fijo.
function isoCo(date) {
  const d = new Date(new Date(date).getTime() - 5 * 3600 * 1000);
  return `${d.toISOString().slice(0, 19)}-05:00`;
}
const dateCo = (date) => isoCo(date).slice(0, 10);

const cie10Dotted = (code) => {
  const c = String(code || '').toUpperCase().replace('.', '');
  return c.length > 3 ? `${c.slice(0, 3)}.${c.slice(3)}` : c;
};

const NO_ALLERGY_RE = /^(no|ninguna?|niega|n\/?a|sin|no refiere|no conocidas?|negativ[oa])\b/i;

// ── Recursos ────────────────────────────────────────────────────────────────

function personIdentifier(docType, docNumber) {
  return {
    id: 'NationalPersonIdentifier-0',
    use: 'official',
    type: {
      coding: [
        { system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'PN', display: 'Person number' },
        { system: CS('ColombianPersonIdentifier'), code: docType, display: cat.PERSON_ID_DISPLAY[docType] || docType },
      ],
    },
    system: NS('RNEC'),
    value: docNumber,
  };
}

function familyWithParts(first, second) {
  const ext = [{ url: SD('ExtensionFathersFamilyName'), valueString: first }];
  if (second) ext.push({ url: SD('ExtensionMothersFamilyName'), valueString: second });
  return { family: [first, second].filter(Boolean).join(' '), _family: { extension: ext } };
}

function patientResource(p, id) {
  const origin = COUNTRY_NUMERIC[String(p.origin_country || 'CO').toUpperCase()] || '170';
  const residence = String(p.residence_country || 'CO').toUpperCase();
  const city = p.residence_city_code ? DIVIPOLA_CITIES_BY_CODE[p.residence_city_code] : null;
  const zone = cat.RESIDENCE_ZONE_FROM_RIPS[p.residence_zone] || cat.RESIDENCE_ZONE_FROM_RIPS['02'];
  const disability = p.disability_type || (p.disability ? null : '08');
  const extension = [
    { url: SD('ExtensionPatientNationality'), valueCoding: { system: CS('ISO31661'), code: origin } },
    { url: SD('ExtensionPatientEthnicity'), valueCoding: { system: CS('ColombianEthnicGroup'), code: p.ethnicity || '99', display: cat.labelOf(cat.ETHNIC_GROUPS, p.ethnicity || '99') } },
  ];
  if (disability) {
    extension.push({ url: SD('ExtensionPatientDisability'), valueCoding: { system: CS('ColombianDisabilityClassification'), code: disability, display: cat.labelOf(cat.DISABILITY_TYPES, disability) } });
  }
  const sex = cat.GENDER_GROUP[p.sex] || cat.GENDER_GROUP.I;
  return {
    resourceType: 'Patient',
    id,
    meta: { profile: [SD('PatientRDA')] },
    extension,
    identifier: [personIdentifier(p.document_type, p.document_number)],
    active: true,
    name: [{ use: 'official', ...familyWithParts(p.first_last_name, p.second_last_name), given: [p.first_name, p.second_name].filter(Boolean) }],
    gender: cat.GENDER[p.sex] || 'unknown',
    _gender: { extension: [{ url: SD('ExtensionBiologicalGender'), valueCoding: { system: CS('ColombianGenderGroup'), code: sex.code, display: sex.display } }] },
    birthDate: String(p.birth_date).slice(0, 10),
    address: [{
      id: 'HomeAddress-0',
      extension: [{ url: SD('ExtensionResidenceZone'), valueCoding: { system: CS('ColombianResidenceZone'), code: zone.code, display: zone.display } }],
      use: 'home',
      type: 'physical',
      city: city?.name || (residence === 'CO' ? 'Sin dato' : 'Exterior'),
      ...(city ? { _city: { extension: [{ url: SD('ExtensionDivipolaMunicipality'), valueCoding: { system: CS('DIVIPOLA'), code: city.code } }] } } : {}),
      country: residence === 'CO' ? 'Colombia' : residence,
      _country: { extension: [{ url: SD('ExtensionCountryCode'), valueCoding: { system: CS('ISO31661'), code: COUNTRY_NUMERIC[residence] || '170' } }] },
    }],
  };
}

function practitionerResource(prof, user, id) {
  const lastNames = String(user?.last_name || '').trim().split(/\s+/).filter(Boolean);
  const given = String(user?.first_name || '').trim().split(/\s+/).filter(Boolean);
  const code = prof.rethus_code || cat.DEFAULT_RETHUS[prof.profession];
  return {
    resourceType: 'Practitioner',
    id,
    meta: { profile: [SD('PractitionerRDA')] },
    identifier: [personIdentifier(prof.document_type, prof.document_number)],
    active: true,
    name: [{ use: 'official', ...familyWithParts(lastNames[0] || '', lastNames.slice(1).join(' ') || null), given }],
    qualification: [{
      identifier: [{
        use: 'official',
        type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'LN', display: 'License number' }] },
        system: NS('RETHUS'),
        value: prof.registration_number,
      }],
      code: { coding: [{ system: CS('RETHUSqualification'), code, display: cat.RETHUS_QUALIFICATIONS.find((q) => q.code === code)?.label || code }] },
    }],
  };
}

function eapbResource(contract, payerName) {
  return {
    resourceType: 'Organization',
    id: contract.eapb_code,
    meta: { profile: [SD('HealthBenefitPlanAdminOrganizationRDA')] },
    identifier: [{
      use: 'official',
      type: {
        coding: [
          { system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'NIIP', display: 'National Insurance Payor Identifier' },
          { system: CS('ColombianOrganizationIdentifiers'), code: 'EAPB', display: 'Entidad Administradora de Planes de Beneficios' },
        ],
      },
      system: NS('EAPB'),
      value: contract.eapb_code,
    }],
    active: true,
    name: payerName || contract.name,
  };
}

const section = (title, code, display, entries) => ({
  title,
  code: { coding: [{ system: 'http://loinc.org', code, display }] },
  ...(entries && entries.length ? { entry: entries } : { emptyReason: EMPTY_REASON }),
});

/**
 * Bundle del RDA de consulta externa. Función pura: todo llega en ctx.
 * ctx = { enc, record, patient, professional, user, settings, config, contract, payerName, exams, pdfBase64, bundleId, now }
 */
function buildBundle(ctx) {
  const { enc, record, patient, professional, user, settings, config, contract, exams = [], pdfBase64, bundleId, now } = ctx;
  const r = record.rips || {};
  const c = record.content || {};
  const patientId = `${patient.document_type}-${patient.document_number}`;
  const practId = `${professional.document_type}-${professional.document_number}`;
  const orgId = String(settings?.reps_code || '');
  const locationId = `${orgId}-${config?.location_code || '01'}`;
  const service = cat.REPS_SERVICE_BY_PROFESSION[professional.profession] || cat.REPS_SERVICE_BY_PROFESSION.optometrist;
  const cups = hb.CONSULT_CUPS.find((x) => x.code === r.cups_code);
  const cause = ripsCat.CONSULT_CAUSES.find((x) => x.code === r.cause_code);
  const purpose = ripsCat.CONSULT_PURPOSES.find((x) => x.code === r.purpose_code);
  const period = { start: isoCo(enc.started_at), end: isoCo(enc.signed_at || record.signed_at) };
  const diagnoses = (r.diagnoses || []).slice(0, 4);

  const conditions = diagnoses.map((d, i) => ({
    resourceType: 'Condition',
    id: `Condition-${i}`,
    meta: { profile: [SD('ConditionRDA')] },
    clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active', display: 'Active' }] },
    verificationStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status', code: 'confirmed', display: 'Confirmed' }] },
    code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: cie10Dotted(d.code), display: d.description || cie10Dotted(d.code) }] },
    subject: ref(patientId),
  }));

  const diagnosisEntries = conditions.map((cond, i) => (i === 0
    ? {
      id: 'MainDiagnosis',
      extension: [{
        url: SD('ExtensionDiagnosisType'),
        valueCodeableConcept: { coding: [{ system: CS('RIPSTipoDiagnosticoPrincipalVersion2'), code: r.diagnosis_type, display: cat.DIAGNOSIS_TYPE_DISPLAY[r.diagnosis_type] }] },
      }],
      condition: ref(cond.id),
      use: { coding: [{ system: CS('ColombianDiagnosisRole'), code: '8319008', display: 'diagnóstico primario' }] },
      rank: 1,
    }
    : {
      id: `Comorbidity-${i}`,
      condition: ref(cond.id),
      use: { coding: [{ system: CS('ColombianDiagnosisRole'), code: '398192003', display: 'comorbilidades' }] },
      rank: i + 1,
    }));

  const modality = cat.TECH_MODALITIES.find((m) => m.code === (config?.care_modality || '01')) || cat.TECH_MODALITIES[0];
  const environment = cat.CARE_ENVIRONMENTS.find((m) => m.code === (config?.care_environment || '05')) || cat.CARE_ENVIRONMENTS[0];
  const encounter = {
    resourceType: 'Encounter',
    id: 'Encounter-0',
    meta: { profile: [SD('EncounterAmbulatoryRDA')] },
    identifier: [{ id: 'EncounterIdentifier', use: 'usual', system: NS('Encounters'), value: enc.id }],
    status: 'finished',
    class: { system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'AMB', display: 'ambulatory' },
    type: [
      { coding: [{ system: CS('ColombianTechModality'), code: modality.code, display: modality.label }] },
      { coding: [{ system: CS('GrupoServicios'), code: '01', display: 'Consulta externa' }] },
      { coding: [{ system: CS('REPShealthcareServices'), code: service.code, display: service.display }] },
      { coding: [{ system: CS('EntornoAtencion'), code: environment.code, display: environment.label }] },
    ],
    serviceType: { coding: [{ system: CS('CUPS'), code: r.cups_code, display: (cups?.label || r.cups_code || '').toUpperCase() }] },
    subject: ref(patientId),
    participant: [{
      id: 'AttenderPhysician',
      type: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ParticipationType', code: 'ATND', display: 'attender' }] }],
      individual: ref(practId),
    }],
    period,
    reasonCode: [{ coding: [{ system: CS('RIPSCausaExternaVersion2'), code: r.cause_code, display: (cause?.label || r.cause_code || '').toUpperCase() }] }],
    diagnosis: diagnosisEntries,
    location: [{ location: ref(locationId) }],
    serviceProvider: ref(orgId),
  };

  // Alergias: la historia las trae en texto libre; se envían como tipo "Otra" con el texto.
  const allergyText = String(c.alergias || '').trim();
  const allergies = allergyText && !NO_ALLERGY_RE.test(allergyText)
    ? [{
      resourceType: 'AllergyIntolerance',
      id: 'AllergyIntolerance-0',
      meta: { profile: [SD('AllergyIntoleranceRDA')] },
      clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical', code: 'active', display: 'Active' }] },
      verificationStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification', code: 'confirmed', display: 'Confirmed' }] },
      code: { coding: [{ system: CS('TipoAlergia'), code: '06', display: 'Otra' }], text: allergyText.slice(0, 500) },
      patient: ref(patientId),
      encounter: ref('Encounter-0'),
    }]
    : [];

  // Órdenes: solo las ayudas diagnósticas con CUPS (el perfil lo exige).
  const examTypes = new Map(ripsCat.EXAM_TYPES.map((t) => [t.code, t.label]));
  const serviceRequests = exams.filter((e) => e.status !== 'anulada' && e.cups_code).map((e, i) => ({
    resourceType: 'ServiceRequest',
    id: `ServiceRequest-${i}`,
    meta: { profile: [SD('ServiceRequestRDA')] },
    status: 'active',
    intent: 'order',
    category: [{ coding: [{ system: CS('ColombianHealthTechnologyCategory'), code: '01', display: 'Procedimiento en salud' }] }],
    code: { coding: [{ system: CS('CUPS'), code: e.cups_code, display: (e.exam_type === 'otro' ? e.exam_name : examTypes.get(e.exam_type) || e.exam_type || '').toUpperCase() }] },
    subject: ref(patientId),
    encounter: ref('Encounter-0'),
    authoredOn: dateCo(e.created_at),
    requester: ref(practId),
    reasonCode: [{ coding: [{ system: CS('RIPSFinalidadConsultaVersion2'), code: r.purpose_code, display: (purpose?.label || r.purpose_code || '').toUpperCase() }] }],
  }));

  const documentReference = {
    resourceType: 'DocumentReference',
    id: 'DocumentReference-0',
    meta: { profile: [SD('DocumentReferenceEPIRDA')] },
    masterIdentifier: { system: NS('EPI'), value: `${enc.id}-v${record.version}` },
    status: 'current',
    type: {
      coding: [
        { system: 'http://loinc.org', code: '18842-5', display: 'Discharge summary' },
        { system: CS('ColombianDocumentTypes'), code: 'EPI', display: 'Epicrisis' },
      ],
    },
    category: [{ coding: [{ system: 'http://loinc.org', code: '55108-5', display: 'Clinical presentation Document' }] }],
    subject: ref(patientId),
    date: isoCo(now),
    author: [ref(practId)],
    custodian: { reference: 'Organization/MinSalud' },
    description: 'Epicrisis del encuentro de atención en salud - RDA',
    securityLabel: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-Confidentiality', code: 'R', display: 'restricted' }] }],
    content: [{ attachment: { data: pdfBase64 || '' }, format: { system: 'urn:ietf:bcp:13', code: 'application/pdf', display: 'PDF' } }],
    context: { encounter: [ref('Encounter-0')] },
  };

  const patientRes = patientResource(patient, patientId);
  const practRes = practitionerResource(professional, user, practId);

  // Pagadores: particular = el propio paciente; EPS con código EAPB = la EAPB.
  const payerEntries = [];
  const payerResources = [];
  if (enc.payer_type === 'particular') payerEntries.push(ref(patientId));
  else if (contract?.eapb_code) {
    payerResources.push(eapbResource(contract, ctx.payerName));
    payerEntries.push(ref(contract.eapb_code));
  }

  const composition = {
    resourceType: 'Composition',
    id: bundleId,
    meta: { profile: [SD('CompositionAmbulatoryRDA')] },
    status: 'final',
    type: { coding: [{ system: 'http://loinc.org', code: '51845-6', display: 'Outpatient Consult note' }] },
    subject: ref(patientId),
    encounter: ref('Encounter-0'),
    date: isoCo(now),
    author: [ref(practId)],
    title: 'RDA Consulta',
    confidentiality: 'N',
    attester: [{ mode: 'legal', party: ref(practId) }],
    custodian: ref(orgId),
    event: [{ period }],
    section: [
      section('Entidad(es) responsable(s) por el plan de beneficios en salud (consulta)', '48768-6', 'Payment sources Document', payerEntries),
      section('Otros datos demográficos', '74208-0', 'Demographic information + History of occupation Document', []),
      section('Datos incapacidad (SIPE – Sistema de Incapacidades y Prestaciones Economicas)', '105583-9', 'Worker Sick leave form', []),
      section('Historial de medicamentos', '10160-0', 'History of Medication use Narrative', []),
      section('Historial de alergias, intolerancias y reacciones adversas', '48765-2', 'Allergies and adverse reactions Document', allergies.map((a) => ref(a.id))),
      section('Historial de diagnósticos de problemas de salud', '11450-4', 'Problem list - Reported', conditions.map((x) => ref(x.id))),
      section('Factores de riesgo', '75492-9', 'Risk assessment and screening note', []),
      section('Órdenes, prescripciones o solicitudes de servicio', '61146-1', 'Orders for services Document', serviceRequests.map((x) => ref(x.id))),
      { title: 'Documentos de soporte', code: { coding: [{ system: 'http://loinc.org', code: '55107-7', display: 'Addendum Document' }] }, entry: [ref(documentReference.id)] },
    ],
  };

  return {
    resourceType: 'Bundle',
    identifier: { system: NS('identifier-RDA'), value: bundleId },
    type: 'document',
    timestamp: isoCo(now),
    entry: [composition, patientRes, practRes, ...payerResources, encounter, ...conditions, ...allergies, ...serviceRequests, documentReference]
      .map((resource) => ({ resource })),
  };
}

function validateCommon(bundle, ctx, err, warn) {
  const { patient: p, professional: pro, settings, config } = ctx;
  if (bundle.type !== 'document') err('Bundle.type', 'El Bundle debe ser tipo document');
  if (bundle.entry[0]?.resource?.resourceType !== 'Composition') err('Bundle.entry[0]', 'La primera entrada debe ser la Composition');

  if (!/^\d{10,12}$/.test(String(settings?.reps_code || ''))) err('Organization', 'La sede no tiene código de habilitación REPS válido (Configuración del consultorio)');
  if (!config?.location_code) warn('Location', 'Falta el número de sede en el REPS (Configuración → RDA); se usa 01');

  if (!p.document_type || !p.document_number) err('Patient.identifier', 'Paciente sin documento');
  if (['AS', 'MS'].includes(p.document_type)) warn('Patient.identifier', 'Paciente sin identificación: el Ministerio lo crea como nuevo');
  if (!p.first_name || !p.first_last_name) err('Patient.name', 'Paciente sin primer nombre o primer apellido');
  if (!p.birth_date) err('Patient.birthDate', 'Paciente sin fecha de nacimiento');
  if (!['H', 'M', 'I'].includes(p.sex)) err('Patient.gender', 'Paciente sin sexo');
  if (String(p.residence_country || 'CO').toUpperCase() === 'CO' && !DIVIPOLA_CITIES_BY_CODE[p.residence_city_code]) err('Patient.address.city', 'Paciente sin municipio de residencia (DIVIPOLA)');
  if (!p.residence_zone) warn('Patient.address', 'Paciente sin zona de residencia; se envía urbana');
  if (!p.disability_type && p.disability) err('Patient.extension', 'El paciente tiene discapacidad: indica el tipo en su ficha');
  if (!COUNTRY_NUMERIC[String(p.origin_country || 'CO').toUpperCase()]) err('Patient.extension', `País de nacionalidad sin código numérico: ${p.origin_country}`);

  if (!pro) err('Practitioner', 'El profesional que firmó no tiene perfil profesional');
  else {
    if (!pro.document_type || !pro.document_number) err('Practitioner.identifier', 'Profesional sin documento');
    if (!pro.registration_number) err('Practitioner.qualification', 'Profesional sin registro (RETHUS)');
    if (!ctx.user?.last_name) err('Practitioner.name', 'El usuario del profesional no tiene apellidos');
  }
}

function collector() {
  const issues = [];
  return {
    issues,
    err: (path, message) => issues.push({ level: 'error', path, message }),
    warn: (path, message) => issues.push({ level: 'warning', path, message }),
  };
}

/** Validación local del RDA consulta (reglas del manual 5.4 y cardinalidades de los perfiles). */
function validate(bundle, ctx) {
  const { issues, err, warn } = collector();
  const { record, exams = [] } = ctx;
  const r = record.rips || {};
  validateCommon(bundle, ctx, err, warn);

  if (!r.cups_code) err('Encounter.serviceType', 'La consulta no tiene CUPS');
  if (!r.cause_code) err('Encounter.reasonCode', 'La consulta no tiene causa de la atención');
  if (!r.diagnoses?.length) err('Encounter.diagnosis', 'La consulta no tiene diagnóstico principal');
  if (!r.diagnosis_type) err('Encounter.diagnosis', 'Falta el tipo de diagnóstico principal');
  (r.diagnoses || []).forEach((d, i) => { if (!d.description) warn(`Condition-${i}`, `Diagnóstico ${d.code} sin descripción: se envía el código como texto`); });
  const withoutCups = exams.filter((e) => e.status !== 'anulada' && !e.cups_code).length;
  if (withoutCups) warn('ServiceRequest', `${withoutCups} orden(es) sin CUPS no se incluyen en el RDA`);
  if (ctx.enc.payer_type !== 'particular' && !ctx.contract?.eapb_code) warn('Composition.section[pagadores]', 'Sin código EAPB del pagador (contrato): la sección de pagadores va vacía');
  if (!ctx.pdfBase64) err('DocumentReference', 'No se pudo generar el PDF de epicrisis');
  else if (Buffer.byteLength(ctx.pdfBase64, 'base64') > 5 * 1024 * 1024) err('DocumentReference', 'El PDF supera 5 MB');
  return issues;
}

// ── RDA paciente (antecedentes manifestados por el paciente) ───────────────

/**
 * Bundle del RDA paciente (CompositionPatientStatementRDA): problemas de
 * salud, alergias, medicamentos y antecedentes familiares que declara el
 * paciente. Se toma en el contexto de una atención (periodo, profesional, sede).
 * ctx = { enc, record, patient, professional, user, settings, config, statement, bundleId, now }
 */
function buildPatientBundle(ctx) {
  const { enc, record, patient, professional, user, settings, config, statement, bundleId, now } = ctx;
  const data = statement.data || {};
  const patientId = `${patient.document_type}-${patient.document_number}`;
  const practId = `${professional.document_type}-${professional.document_number}`;
  const orgId = String(settings?.reps_code || '');
  const locationId = `${orgId}-${config?.location_code || '01'}`;
  const modality = cat.TECH_MODALITIES.find((m) => m.code === (config?.care_modality || '01')) || cat.TECH_MODALITIES[0];
  const icd = (code) => (code ? [{ system: 'http://hl7.org/fhir/sid/icd-10', code: cie10Dotted(code), display: cie10Dotted(code) }] : undefined);

  const conditions = (data.problems || []).map((x, i) => ({
    resourceType: 'Condition',
    id: `Condition-${i}`,
    meta: { profile: [SD('ConditionStatementRDA')] },
    clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active', display: 'Active' }] },
    verificationStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status', code: 'unconfirmed', display: 'Unconfirmed' }] },
    code: { ...(x.code ? { coding: icd(x.code) } : {}), text: x.text || cie10Dotted(x.code) },
    subject: ref(patientId),
  }));
  const allergies = (data.allergies || []).map((x, i) => ({
    resourceType: 'AllergyIntolerance',
    id: `AllergyIntolerance-${i}`,
    meta: { profile: [SD('AllergyIntoleranceStatementRDA')] },
    clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical', code: 'active', display: 'Active' }] },
    verificationStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification', code: 'unconfirmed', display: 'Unconfirmed' }] },
    code: { coding: [{ system: CS('TipoAlergia'), code: x.type, display: cat.labelOf(cat.ALLERGY_TYPES, x.type) }], text: x.text },
    patient: ref(patientId),
  }));
  const medications = (data.medications || []).map((x, i) => ({
    resourceType: 'MedicationStatement',
    id: `MedicationStatement-${i}`,
    meta: { profile: [SD('MedicationStatementRDA')] },
    status: 'active',
    medicationCodeableConcept: { text: x.text },
    subject: ref(patientId),
    informationSource: ref(patientId),
    ...(x.dosage ? { dosage: [{ text: x.dosage }] } : {}),
  }));
  const family = (data.family || []).map((x, i) => ({
    resourceType: 'FamilyMemberHistory',
    id: `FamilyMemberHistory-${i}`,
    meta: { profile: [SD('FamilyMemberHistoryRDA')] },
    status: 'completed',
    patient: ref(patientId),
    relationship: { coding: [{ system: CS('ParentescoAntecedente'), code: x.relationship, display: cat.labelOf(cat.FAMILY_RELATIONSHIPS, x.relationship) }] },
    condition: [{ code: { ...(x.code ? { coding: icd(x.code) } : {}), text: x.text || cie10Dotted(x.code) } }],
  }));

  const composition = {
    resourceType: 'Composition',
    id: bundleId,
    meta: { profile: [SD('CompositionPatientStatementRDA')] },
    identifier: { system: NS('identifier-RDA'), value: bundleId },
    status: 'final',
    type: { coding: [{ system: 'http://loinc.org', code: '102089-0', display: 'FHIR resource patient medical record' }] },
    subject: ref(patientId),
    date: isoCo(now),
    author: [ref(practId)],
    title: 'Resumen Digital de Atención en Salud - RDA de antecedentes manifestados por el paciente',
    confidentiality: 'N',
    attester: [{ mode: 'legal', party: ref(patientId) }],
    custodian: ref(orgId),
    event: [{
      code: [
        { coding: [{ system: CS('ColombianTechModality'), code: modality.code, display: modality.label }] },
        { coding: [{ system: CS('GrupoServicios'), code: '01', display: 'Consulta externa' }] },
      ],
      period: { start: isoCo(enc.started_at), end: isoCo(enc.signed_at || record.signed_at) },
      detail: [ref(locationId)],
    }],
    section: [
      section('Historial de diagnósticos de problemas de salud', '11450-4', 'Problem list - Reported', conditions.map((x) => ref(x.id))),
      section('Historial de alergias, intolerancias y reacciones adversas', '48765-2', 'Allergies and adverse reactions Document', allergies.map((x) => ref(x.id))),
      section('Historial de medicamentos', '10160-0', 'History of Medication use Narrative', medications.map((x) => ref(x.id))),
      section('Historial de antecedentes familiares', '10157-6', 'History of family member diseases Narrative', family.map((x) => ref(x.id))),
    ],
  };

  return {
    resourceType: 'Bundle',
    identifier: { system: NS('identifier-RDA'), value: bundleId },
    type: 'document',
    timestamp: isoCo(now),
    entry: [composition, patientResource(patient, patientId), practitionerResource(professional, user, practId), ...conditions, ...allergies, ...medications, ...family]
      .map((resource) => ({ resource })),
  };
}

function validatePatientBundle(bundle, ctx) {
  const { issues, err, warn } = collector();
  validateCommon(bundle, ctx, err, warn);
  if (!ctx.statement) err('Composition.section', 'El paciente no tiene antecedentes registrados');
  return issues;
}

// ── Configuración por sede ─────────────────────────────────────────────────

const CONFIG_FIELDS = ['enabled', 'environment', 'base_url', 'token_url', 'client_id', 'scope', 'location_code', 'care_modality', 'care_environment', 'auto_send'];

async function configRow(tenantId, branchId) {
  try {
    return await OcRdaConfig.findOne({ where: { tenant_id: tenantId, branch_id: branchId } });
  } catch (e) {
    if (e.parent?.code === '42P01') return null;
    throw e;
  }
}

function configDto(row, branchId) {
  const x = row ? { ...row.get({ plain: true }) } : { branch_id: branchId, enabled: false, environment: 'simulacion', care_modality: '01', care_environment: '05', auto_send: true };
  const out = {
    ...x,
    has_client_secret: Boolean(x.client_secret_enc),
    has_subscription_key: Boolean(x.subscription_key_enc),
  };
  delete out.client_secret_enc;
  delete out.subscription_key_enc;
  const missing = [];
  if (x.environment !== 'simulacion') {
    if (!x.base_url) missing.push('URL base');
    if (!x.token_url) missing.push('URL del token');
    if (!x.client_id) missing.push('client id');
    if (!x.client_secret_enc) missing.push('client secret');
    if (!x.scope) missing.push('scope');
    if (!x.subscription_key_enc) missing.push('llave de suscripción');
  }
  if (!x.location_code) missing.push('número de sede en el REPS');
  out.missing = missing;
  return out;
}

async function getConfig(tenantId, branchId) {
  return configDto(await configRow(tenantId, branchId), branchId);
}

const httpsUrl = (v, label) => {
  const s = String(v || '').trim();
  if (!s) return null;
  let u;
  try { u = new URL(s); } catch { throw httpError(400, `${label}: URL inválida`); }
  // http solo para un simulador local (pruebas); el Ministerio exige TLS.
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname))) throw httpError(400, `${label}: debe ser https`);
  return s.replace(/\/+$/, '');
};

async function saveConfig(tenantId, branchId, body, userId) {
  const { Branch } = require('../../models');
  const branch = await Branch.findOne({ where: { id: branchId, tenant_id: tenantId }, attributes: ['id'] });
  if (!branch) throw httpError(404, 'Sede no encontrada');
  const v = { updated_by: userId || null };
  for (const k of CONFIG_FIELDS) if (body[k] !== undefined) v[k] = body[k];
  if (v.environment !== undefined && !['simulacion', 'pruebas', 'produccion'].includes(v.environment)) throw httpError(400, 'Ambiente inválido');
  if (v.base_url !== undefined) v.base_url = httpsUrl(v.base_url, 'URL base');
  if (v.token_url !== undefined) v.token_url = httpsUrl(v.token_url, 'URL del token');
  if (v.client_id !== undefined) v.client_id = String(v.client_id || '').trim().slice(0, 120) || null;
  if (v.scope !== undefined) v.scope = String(v.scope || '').trim().slice(0, 255) || null;
  if (v.location_code !== undefined) {
    v.location_code = String(v.location_code || '').trim() || null;
    if (v.location_code && !/^\d{1,4}$/.test(v.location_code)) throw httpError(400, 'Número de sede inválido (ej. 01)');
  }
  if (v.care_modality !== undefined && !cat.codes(cat.TECH_MODALITIES).includes(v.care_modality)) throw httpError(400, 'Modalidad inválida');
  if (v.care_environment !== undefined && !cat.codes(cat.CARE_ENVIRONMENTS).includes(v.care_environment)) throw httpError(400, 'Entorno inválido');
  if (v.enabled !== undefined) v.enabled = v.enabled === true || v.enabled === 'true';
  if (v.auto_send !== undefined) v.auto_send = v.auto_send === true || v.auto_send === 'true';
  if (body.client_secret) v.client_secret_enc = encryptToken(String(body.client_secret));
  if (body.subscription_key) v.subscription_key_enc = encryptToken(String(body.subscription_key));
  const row = await configRow(tenantId, branchId);
  const saved = row ? await row.update(v) : await OcRdaConfig.create({ tenant_id: tenantId, branch_id: branchId, ...v });
  tokenCache.delete(saved.id);
  return configDto(saved, branchId);
}

// ── Cliente IHCE ───────────────────────────────────────────────────────────

const tokenCache = new Map(); // config.id → { token, exp }

async function fetchWithTimeout(url, options, ms = 60000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: ac.signal });
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('El Ministerio no respondió a tiempo');
    throw new Error(e.cause?.code ? `${e.cause.code} ${e.cause.message || ''}`.trim() : e.message || 'Error de red');
  } finally {
    clearTimeout(t);
  }
}

async function getToken(cfg) {
  const cached = tokenCache.get(cfg.id);
  if (cached && cached.exp > Date.now() + 60000) return cached.token;
  const form = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: cfg.client_id || '',
    client_secret: cfg.client_secret_enc ? decryptToken(cfg.client_secret_enc) : '',
    scope: cfg.scope || '',
  });
  const res = await fetchWithTimeout(cfg.token_url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString() }, 30000);
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.access_token) {
    throw new Error(`Token rechazado (${res.status}): ${json?.error_description || json?.error || 'sin detalle'}`.slice(0, 480));
  }
  tokenCache.set(cfg.id, { token: json.access_token, exp: Date.now() + (Number(json.expires_in) || 3599) * 1000 });
  return json.access_token;
}

function outcomeMessages(json) {
  if (json?.resourceType !== 'OperationOutcome') return [];
  return (json.issue || []).map((i) => [i.severity, i.code, i.details?.text || i.diagnostics, (i.expression || i.location || []).join(', ')].filter(Boolean).join(' · '));
}

async function testConnection(tenantId, branchId) {
  const row = await configRow(tenantId, branchId);
  if (!row) throw httpError(400, 'Guarda primero la configuración del RDA');
  let ok = false;
  let message;
  if (row.environment === 'simulacion') {
    ok = true;
    message = 'Ambiente de simulación: no se conecta al Ministerio';
  } else {
    const missing = configDto(row, branchId).missing.filter((m) => m !== 'número de sede en el REPS');
    if (missing.length) throw httpError(400, `Falta: ${missing.join(', ')}`);
    try {
      tokenCache.delete(row.id);
      await getToken(row);
      ok = true;
      message = 'Token obtenido: las credenciales son válidas';
    } catch (e) {
      message = e.message;
    }
  }
  await row.update({ last_test_at: new Date(), last_test_ok: ok, last_test_message: String(message).slice(0, 500) });
  return { ok, message };
}

// ── Generación y envío ─────────────────────────────────────────────────────

async function context(tenantId, encounterId, branchId = null, { kind = 'consulta' } = {}) {
  const encounters = require('./encounters.service');
  const encounterPdf = require('./encounterPdf.service');
  const { User, Customer } = require('../../models');
  const enc = await encounters.load(tenantId, encounterId, branchId);
  if (enc.status !== 'firmada') throw httpError(409, 'El RDA se genera de una atención firmada');
  const record = await OcClinicalRecord.findOne({ where: { tenant_id: tenantId, encounter_id: enc.id }, order: [['version', 'DESC']] });
  const [patient, professional, user, settings, config, exams, charge] = await Promise.all([
    OcPatient.findOne({ where: { id: enc.patient_id, tenant_id: tenantId } }),
    OcProfessional.findOne({ where: { tenant_id: tenantId, user_id: record.signed_by } }),
    User.findOne({ where: { id: record.signed_by }, attributes: ['id', 'first_name', 'last_name'] }),
    OcSettings.findOne({ where: { tenant_id: tenantId, branch_id: enc.branch_id } }),
    configRow(tenantId, enc.branch_id),
    OcExamOrder.findAll({ where: { tenant_id: tenantId, encounter_id: enc.id }, order: [['created_at', 'ASC']] }),
    enc.appointment_id ? OcCharge.findOne({ where: { tenant_id: tenantId, appointment_id: enc.appointment_id }, order: [['created_at', 'DESC']] }).catch(() => null) : null,
  ]);
  const contract = charge?.contract_id ? await OcPayerContract.findOne({ where: { id: charge.contract_id, tenant_id: tenantId } }) : null;
  const payer = contract ? await Customer.findOne({ where: { id: contract.customer_id }, attributes: ['business_name', 'first_name', 'last_name'] }) : null;
  let pdfBase64 = null;
  if (kind === 'consulta') {
    try {
      pdfBase64 = (await encounterPdf.build(tenantId, enc.id)).buffer.toString('base64');
    } catch { /* lo reporta validate() */ }
  }
  const statement = kind === 'paciente' ? await require('./patientStatements.service').latest(tenantId, enc.patient_id) : null;
  // Snapshot del profesional firmado si el perfil cambió después.
  const snap = record.professional_snapshot || {};
  const pro = professional
    ? { ...professional.get({ plain: true }), document_type: snap.document_type || professional.document_type, document_number: snap.document_number || professional.document_number, registration_number: snap.registration_number || professional.registration_number, profession: snap.profession || professional.profession }
    : null;
  return {
    enc, record, patient, professional: pro, user, settings, config, exams, contract,
    payerName: payer ? (payer.business_name || [payer.first_name, payer.last_name].filter(Boolean).join(' ')) : null,
    pdfBase64,
    statement,
  };
}

const SENT = ['enviado', 'aceptado', 'duplicado'];

/**
 * Genera (o regenera) un RDA de una atención firmada.
 * kind 'consulta': uno por atención. kind 'paciente': uno por versión de los
 * antecedentes del paciente (la última), en el contexto de esta atención.
 */
async function generate(tenantId, encounterId, userId = null, branchId = null, { kind = 'consulta' } = {}) {
  if (!['consulta', 'paciente'].includes(kind)) throw httpError(400, 'Tipo de RDA inválido');
  const ctx = await context(tenantId, encounterId, branchId, { kind });
  if (kind === 'paciente' && !ctx.statement) throw httpError(409, 'Registra primero los antecedentes del paciente');
  const scopeWhere = kind === 'paciente'
    ? { tenant_id: tenantId, kind, statement_id: ctx.statement.id }
    : { tenant_id: tenantId, kind, encounter_id: encounterId };
  const sent = await OcRdaDocument.findOne({ where: { ...scopeWhere, status: { [Op.in]: SENT } } });
  if (sent) {
    throw httpError(409, kind === 'paciente'
      ? 'Esta versión de los antecedentes ya se reportó al Ministerio'
      : 'Esta atención ya tiene un RDA enviado al Ministerio');
  }
  const bundleId = crypto.randomUUID();
  const now = new Date();
  const bundle = kind === 'paciente' ? buildPatientBundle({ ...ctx, bundleId, now }) : buildBundle({ ...ctx, bundleId, now });
  const issues = kind === 'paciente' ? validatePatientBundle(bundle, ctx) : validate(bundle, ctx);
  await OcRdaDocument.update(
    { status: 'reemplazado' },
    { where: { tenant_id: tenantId, kind, ...(kind === 'paciente' ? { patient_id: ctx.enc.patient_id } : { encounter_id: encounterId }), status: { [Op.in]: ['generado', 'con_errores', 'rechazado', 'error'] } } },
  );
  return OcRdaDocument.create({
    tenant_id: tenantId,
    branch_id: ctx.enc.branch_id,
    encounter_id: encounterId,
    patient_id: ctx.enc.patient_id,
    kind,
    statement_id: ctx.statement?.id || null,
    record_version: ctx.record.version,
    status: issues.some((i) => i.level === 'error') ? 'con_errores' : 'generado',
    bundle,
    issues,
    environment: ctx.config?.environment || 'simulacion',
    created_by: userId,
  });
}

async function loadDoc(tenantId, id, branchId = null) {
  const doc = await OcRdaDocument.findOne({ where: { id, tenant_id: tenantId } });
  if (!doc || (branchId && doc.branch_id !== branchId)) throw httpError(404, 'RDA no encontrado');
  return doc;
}

/** Envía un RDA generado al Ministerio (o lo simula). */
async function send(tenantId, docId, branchId = null) {
  const doc = await loadDoc(tenantId, docId, branchId);
  if (['aceptado', 'duplicado', 'reemplazado'].includes(doc.status)) throw httpError(409, `El RDA está ${doc.status}`);
  if (doc.status === 'con_errores') throw httpError(400, 'Corrige los errores y vuelve a generar el RDA antes de enviarlo');
  const cfg = await configRow(tenantId, doc.branch_id);
  if (!cfg?.enabled) throw httpError(400, 'El RDA no está activo en esta sede (Consultorio → Configuración → RDA)');
  const now = new Date();
  if (cfg.environment === 'simulacion') {
    return doc.update({
      status: 'aceptado', simulated: true, environment: 'simulacion', http_status: 200, attempts: doc.attempts + 1,
      sent_at: now, accepted_at: now, last_error: null,
      rda_identifier: `SIM-${crypto.createHash('sha256').update(doc.id).digest('hex').slice(0, 24)}`,
      response: { simulated: true, message: 'Ambiente de simulación: no se envió al Ministerio' },
    });
  }
  const missing = configDto(cfg, doc.branch_id).missing.filter((m) => m !== 'número de sede en el REPS');
  if (missing.length) throw httpError(400, `Configuración del RDA incompleta: ${missing.join(', ')}`);
  try {
    const token = await getToken(cfg);
    const res = await fetchWithTimeout(`${cfg.base_url}${cat.OPERATIONS[doc.kind] || cat.OPERATIONS.consulta}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Ocp-Apim-Subscription-Key': decryptToken(cfg.subscription_key_enc),
        'Content-Type': 'application/fhir+json',
        Accept: 'application/fhir+json',
      },
      body: JSON.stringify(doc.bundle),
    }, 120000);
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* no JSON */ }
    const base = { environment: cfg.environment, simulated: false, http_status: res.status, attempts: doc.attempts + 1, sent_at: now, response: json || { raw: text.slice(0, 4000) } };
    if (res.ok) {
      const id = json?.identifier?.value || json?.id || json?.entry?.[0]?.resource?.id || null;
      return doc.update({ ...base, status: 'aceptado', accepted_at: new Date(), rda_identifier: id ? String(id).slice(0, 150) : null, last_error: null });
    }
    if (res.status === 409) {
      return doc.update({ ...base, status: 'duplicado', last_error: (outcomeMessages(json).join(' | ') || 'El Ministerio ya tiene este encuentro').slice(0, 1000) });
    }
    if (res.status === 400 || res.status === 422) {
      return doc.update({ ...base, status: 'rechazado', last_error: (outcomeMessages(json).join(' | ') || text || `HTTP ${res.status}`).slice(0, 1000) });
    }
    if (res.status === 401 || res.status === 403) tokenCache.delete(cfg.id);
    return doc.update({ ...base, status: 'error', last_error: `HTTP ${res.status}: ${(outcomeMessages(json).join(' | ') || text || '').slice(0, 900)}` });
  } catch (e) {
    return doc.update({ status: 'error', attempts: doc.attempts + 1, sent_at: now, environment: cfg.environment, last_error: String(e.message || e).slice(0, 1000) });
  }
}

/** Tras firmar: genera y, si la sede envía automático, envía. Nunca lanza. */
async function autoAfterSign(tenantId, encounterId, userId) {
  const logger = require('../../config/logger');
  try {
    const encounters = require('./encounters.service');
    const enc = await encounters.load(tenantId, encounterId);
    const cfg = await configRow(tenantId, enc.branch_id);
    if (!cfg?.enabled) return null;
    let doc = await generate(tenantId, encounterId, userId);
    if (cfg.auto_send && doc.status === 'generado') doc = await send(tenantId, doc.id);
    await autoPatientStatement(tenantId, encounterId, userId, cfg);
    return doc;
  } catch (e) {
    logger.warn(`RDA automático de la atención ${encounterId}: ${e.message}`);
    return null;
  }
}

/**
 * RDA paciente: si la última versión de los antecedentes no se ha reportado,
 * la genera (en el contexto de esta atención firmada) y la envía si la sede
 * envía automático. Nunca lanza.
 */
async function autoPatientStatement(tenantId, encounterId, userId, cfg = null) {
  const logger = require('../../config/logger');
  try {
    const encounters = require('./encounters.service');
    const enc = await encounters.load(tenantId, encounterId);
    if (enc.status !== 'firmada') return null;
    const config = cfg || await configRow(tenantId, enc.branch_id);
    if (!config?.enabled) return null;
    const st = await require('./patientStatements.service').latest(tenantId, enc.patient_id);
    if (!st) return null;
    const done = await OcRdaDocument.findOne({ where: { tenant_id: tenantId, kind: 'paciente', statement_id: st.id, status: { [Op.in]: [...SENT, 'generado'] } } });
    if (done) return done;
    const doc = await generate(tenantId, encounterId, userId, null, { kind: 'paciente' });
    if (config.auto_send && doc.status === 'generado') return await send(tenantId, doc.id);
    return doc;
  } catch (e) {
    logger.warn(`RDA paciente de la atención ${encounterId}: ${e.message}`);
    return null;
  }
}

function docDto(d, { withBundle = false } = {}) {
  const x = d.get ? d.get({ plain: true }) : d;
  const { bundle, ...rest } = x;
  return withBundle ? x : { ...rest, errors: (x.issues || []).filter((i) => i.level === 'error').length, warnings: (x.issues || []).filter((i) => i.level === 'warning').length };
}

async function forEncounter(tenantId, encounterId) {
  let rows = [];
  try {
    rows = await OcRdaDocument.findAll({ where: { tenant_id: tenantId, encounter_id: encounterId }, order: [['created_at', 'DESC']], limit: 20 });
  } catch (e) {
    if (e.parent?.code !== '42P01') throw e;
  }
  const encounters = require('./encounters.service');
  const enc = await encounters.load(tenantId, encounterId);
  const cfg = await configRow(tenantId, enc.branch_id);
  return { enabled: Boolean(cfg?.enabled), environment: cfg?.environment || null, documents: rows.map((d) => docDto(d)) };
}

/** Bandeja: atenciones firmadas con su RDA (o sin él). */
async function list(tenantId, { status = null, branchId = null, page = 1, limit = 25 } = {}) {
  const where = { tenant_id: tenantId, status: { [Op.ne]: 'reemplazado' } };
  if (status === 'pendientes') where.status = { [Op.in]: ['generado', 'con_errores', 'rechazado', 'error'] };
  else if (status) where.status = status;
  if (branchId) where.branch_id = branchId;
  const { rows, count } = await OcRdaDocument.findAndCountAll({
    where, order: [['created_at', 'DESC']], limit, offset: (page - 1) * limit,
    attributes: { exclude: ['bundle', 'response'] },
  });
  const patients = rows.length ? await OcPatient.findAll({ where: { id: [...new Set(rows.map((r) => r.patient_id))] }, attributes: ['id', 'first_name', 'first_last_name', 'document_type', 'document_number'] }) : [];
  const pm = new Map(patients.map((p) => [p.id, p]));
  return {
    data: rows.map((d) => {
      const p = pm.get(d.patient_id);
      return { ...docDto(d), patient: p ? `${p.first_name} ${p.first_last_name}` : null, patient_document: p ? `${p.document_type} ${p.document_number}` : null };
    }),
    pagination: { page, limit, total: count, pages: Math.ceil(count / limit) },
  };
}

module.exports = {
  buildBundle, validate, buildPatientBundle, validatePatientBundle, autoPatientStatement, getConfig, saveConfig, testConnection, generate, send, autoAfterSign, loadDoc, forEncounter, list,
  docDto, isoCo, cie10Dotted, outcomeMessages, ref,
};
