// RDA de consulta externa: estructura del Bundle según MinSalud.Co.RDA 1.0.3.
jest.mock('../models/ophthalmic/OphthalmicModels', () => ({}));
jest.mock('../services/ophthalmic/rips.service', () => ({ COUNTRY_NUMERIC: { CO: '170', VE: '862' } }));
jest.mock('../utils/metaTokenCrypto', () => ({ encryptToken: (x) => `enc:${x}`, decryptToken: (x) => String(x).replace(/^enc:/, '') }));

const rda = require('../services/ophthalmic/rda.service');

const base = () => ({
  enc: { id: 'enc-1', started_at: '2026-12-02T14:00:00Z', signed_at: '2026-12-02T14:30:00Z', payer_type: 'particular' },
  record: {
    version: 1,
    signed_at: '2026-12-02T14:30:00Z',
    content: { motivo_consulta: 'Visión borrosa', alergias: 'Penicilina' },
    rips: { cups_code: '890207', purpose_code: '15', cause_code: '38', diagnosis_type: '01', diagnoses: [{ code: 'H521', description: 'Miopía' }, { code: 'H522' }] },
  },
  patient: {
    document_type: 'CC', document_number: '1020304050', first_name: 'Ana', second_name: 'María', first_last_name: 'Pérez', second_last_name: 'Gómez',
    birth_date: '1990-05-01', sex: 'M', residence_country: 'CO', origin_country: 'CO', residence_city_code: '05001', residence_zone: '02', ethnicity: '99', disability: false, disability_type: '08',
  },
  professional: { profession: 'optometrist', document_type: 'CC', document_number: '7654321', registration_number: 'RT-123', rethus_code: null },
  user: { first_name: 'Luis', last_name: 'Gómez Ruiz' },
  settings: { reps_code: '050010123401' },
  config: { location_code: '01', care_modality: '01', care_environment: '05' },
  exams: [
    { status: 'ordenada', cups_code: '951101', exam_type: 'campimetria', created_at: '2026-12-02T14:20:00Z' },
    { status: 'ordenada', cups_code: null, exam_type: 'oct', created_at: '2026-12-02T14:20:00Z' },
  ],
  contract: null,
  pdfBase64: Buffer.from('%PDF-1.4 prueba').toString('base64'),
  bundleId: 'b-1',
  now: new Date('2026-12-02T14:31:00Z'),
});

const byType = (bundle, type) => bundle.entry.map((e) => e.resource).filter((r) => r.resourceType === type);

describe('buildBundle (RDA consulta)', () => {
  const ctx = base();
  const bundle = rda.buildBundle(ctx);
  const comp = bundle.entry[0].resource;

  test('documento con Composition primero e identificador', () => {
    expect(bundle.type).toBe('document');
    expect(comp.resourceType).toBe('Composition');
    expect(comp.meta.profile[0]).toMatch(/CompositionAmbulatoryRDA$/);
    expect(bundle.identifier).toEqual({ system: 'https://fhir.minsalud.gov.co/rda/NamingSystem/identifier-RDA', value: 'b-1' });
    expect(bundle.timestamp).toBe('2026-12-02T09:31:00-05:00');
  });

  test('nueve secciones; las vacías con emptyReason y soporte con la epicrisis', () => {
    expect(comp.section).toHaveLength(9);
    const titles = comp.section.map((s) => s.title);
    expect(titles[2]).toBe('Datos incapacidad (SIPE – Sistema de Incapacidades y Prestaciones Economicas)');
    const meds = comp.section.find((s) => s.code.coding[0].code === '10160-0');
    expect(meds.emptyReason.coding[0].code).toBe('nilknown');
    expect(meds.entry).toBeUndefined();
    const support = comp.section.find((s) => s.code.coding[0].code === '55107-7');
    expect(support.entry).toEqual([{ reference: '#DocumentReference-0' }]);
    expect(support.emptyReason).toBeUndefined();
  });

  test('paciente: identificador, nombres, extensiones y zona traducida del RIPS', () => {
    const [p] = byType(bundle, 'Patient');
    expect(p.id).toBe('CC-1020304050');
    expect(p.identifier[0].type.coding.map((c) => c.code)).toEqual(['PN', 'CC']);
    expect(p.name[0]).toMatchObject({ family: 'Pérez Gómez', given: ['Ana', 'María'] });
    expect(p.gender).toBe('female');
    expect(p._gender.extension[0].valueCoding.code).toBe('02');
    const urls = p.extension.map((e) => e.url.split('/').pop());
    expect(urls).toEqual(['ExtensionPatientNationality', 'ExtensionPatientEthnicity', 'ExtensionPatientDisability']);
    expect(p.address[0].extension[0].valueCoding).toMatchObject({ code: '01', display: 'Urbana' }); // RIPS 02 urbana → RDA 01
    expect(p.address[0].city).toBe('Medellín');
    expect(p.address[0]._country.extension[0].valueCoding.code).toBe('170');
  });

  test('profesional con RETHUS por defecto de la profesión', () => {
    const [pr] = byType(bundle, 'Practitioner');
    expect(pr.id).toBe('CC-7654321');
    expect(pr.name[0]).toMatchObject({ family: 'Gómez Ruiz', given: ['Luis'] });
    expect(pr.name[0]._family.extension.map((e) => e.valueString)).toEqual(['Gómez', 'Ruiz']);
    expect(pr.qualification[0].code.coding[0]).toMatchObject({ code: 'P10', display: 'Optometría' });
  });

  test('encuentro ambulatorio: tipos, CUPS, causa, diagnósticos y sede', () => {
    const [e] = byType(bundle, 'Encounter');
    expect(e.class.code).toBe('AMB');
    expect(e.type.map((t) => t.coding[0].code)).toEqual(['01', '01', '337', '05']);
    expect(e.serviceType.coding[0].code).toBe('890207');
    expect(e.reasonCode[0].coding[0].code).toBe('38');
    expect(e.diagnosis[0]).toMatchObject({ id: 'MainDiagnosis', rank: 1, condition: { reference: '#Condition-0' } });
    expect(e.diagnosis[0].extension[0].valueCodeableConcept.coding[0].code).toBe('01');
    expect(e.diagnosis[1]).toMatchObject({ id: 'Comorbidity-1', rank: 2 });
    expect(e.period).toEqual({ start: '2026-12-02T09:00:00-05:00', end: '2026-12-02T09:30:00-05:00' });
    expect(e.location[0].location.reference).toBe('#050010123401-01');
    expect(e.serviceProvider.reference).toBe('#050010123401');
  });

  test('CIE-10 con punto, alergia en texto y solo órdenes con CUPS', () => {
    const conds = byType(bundle, 'Condition');
    expect(conds.map((c) => c.code.coding[0].code)).toEqual(['H52.1', 'H52.2']);
    const [al] = byType(bundle, 'AllergyIntolerance');
    expect(al.code).toMatchObject({ text: 'Penicilina', coding: [{ code: '06' }] });
    const srs = byType(bundle, 'ServiceRequest');
    expect(srs).toHaveLength(1);
    expect(srs[0].code.coding[0].code).toBe('951101');
  });

  test('pagador particular = el paciente; EPS con EAPB = organización', () => {
    expect(comp.section[0].entry).toEqual([{ reference: '#CC-1020304050' }]);
    const eps = rda.buildBundle({ ...base(), enc: { ...base().enc, payer_type: 'eps' }, contract: { eapb_code: 'EPS037', name: 'Contrato' }, payerName: 'EPS Sura' });
    expect(eps.entry[0].resource.section[0].entry).toEqual([{ reference: '#EPS037' }]);
    expect(byType(eps, 'Organization')[0]).toMatchObject({ id: 'EPS037', name: 'EPS Sura' });
    const none = rda.buildBundle({ ...base(), enc: { ...base().enc, payer_type: 'eps' } });
    expect(none.entry[0].resource.section[0].emptyReason).toBeTruthy();
  });

  test('"niega alergias" no genera recurso', () => {
    const b = rda.buildBundle({ ...base(), record: { ...base().record, content: { alergias: 'Niega' } } });
    expect(byType(b, 'AllergyIntolerance')).toHaveLength(0);
  });

  test('epicrisis PDF sin contentType y con custodio MinSalud', () => {
    const [d] = byType(bundle, 'DocumentReference');
    expect(d.content[0].attachment.contentType).toBeUndefined();
    expect(d.content[0].format.code).toBe('application/pdf');
    expect(d.custodian.reference).toBe('Organization/MinSalud');
  });
});

describe('validate', () => {
  test('sin errores con datos completos (avisos por diagnóstico sin descripción y orden sin CUPS)', () => {
    const ctx = base();
    const issues = rda.validate(rda.buildBundle(ctx), ctx);
    expect(issues.filter((i) => i.level === 'error')).toEqual([]);
    expect(issues.map((i) => i.message).join(' ')).toMatch(/H522 sin descripción.*sin CUPS/);
  });

  test('errores: REPS, municipio, discapacidad sin tipo, PDF y CUPS', () => {
    const ctx = base();
    ctx.settings.reps_code = '123';
    ctx.patient.residence_city_code = null;
    ctx.patient.disability = true;
    ctx.patient.disability_type = null;
    ctx.pdfBase64 = null;
    ctx.record.rips.cups_code = null;
    const msgs = rda.validate(rda.buildBundle(ctx), ctx).filter((i) => i.level === 'error').map((i) => i.message).join(' | ');
    expect(msgs).toMatch(/REPS/);
    expect(msgs).toMatch(/municipio/);
    expect(msgs).toMatch(/tipo en su ficha/);
    expect(msgs).toMatch(/PDF/);
    expect(msgs).toMatch(/CUPS/);
  });
});

test('outcomeMessages lee OperationOutcome', () => {
  expect(rda.outcomeMessages({ resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'invalid', diagnostics: 'Paciente no existe en EVOL', expression: ['Patient'] }] }))
    .toEqual(['error · invalid · Paciente no existe en EVOL · Patient']);
});

describe('RDA paciente (antecedentes)', () => {
  const statements = require('../services/ophthalmic/patientStatements.service');

  test('normalize valida tipo de alergia, parentesco y CIE-10; descarta vacíos', () => {
    const d = statements.normalize({
      problems: [{ code: 'e11.9', text: 'Diabetes' }, { text: '' }],
      allergies: [{ type: '01', text: 'Penicilina' }],
      medications: [{ text: 'Metformina 850 mg', dosage: '1 cada 12 h' }],
      family: [{ relationship: '01', code: 'H40', text: 'Glaucoma (madre)' }],
    });
    expect(d.problems).toEqual([{ code: 'E119', text: 'Diabetes' }]);
    expect(d.family[0]).toMatchObject({ relationship: '01', code: 'H40' });
    expect(() => statements.normalize({ allergies: [{ text: 'Polen' }] })).toThrow(/elige el tipo/);
    expect(() => statements.normalize({ family: [{ text: 'Miopía' }] })).toThrow(/parentesco/);
    expect(() => statements.normalize({ problems: [{ code: 'XYZ' }] })).toThrow(/CIE-10/);
  });

  test('Bundle con los cuatro historiales, no confirmados y atestados por el paciente', () => {
    const ctx = base();
    ctx.statement = { id: 'st-1', data: statements.normalize({
      problems: [{ code: 'E119', text: 'Diabetes' }],
      allergies: [{ type: '01', text: 'Penicilina' }],
      medications: [{ text: 'Metformina', dosage: '850 mg c/12 h' }],
      family: [],
    }) };
    const b = rda.buildPatientBundle(ctx);
    const comp = b.entry[0].resource;
    expect(comp.meta.profile[0]).toMatch(/CompositionPatientStatementRDA$/);
    expect(comp.type.coding[0].code).toBe('102089-0');
    expect(comp.encounter).toBeUndefined();
    expect(comp.attester[0].party.reference).toBe('#CC-1020304050');
    expect(comp.event[0].code.map((c) => c.coding[0].code)).toEqual(['01', '01']);
    expect(comp.section.map((s) => s.code.coding[0].code)).toEqual(['11450-4', '48765-2', '10160-0', '10157-6']);
    expect(comp.section[3].emptyReason.coding[0].code).toBe('nilknown');
    const types = b.entry.map((e) => e.resource.resourceType);
    expect(types).toEqual(['Composition', 'Patient', 'Practitioner', 'Condition', 'AllergyIntolerance', 'MedicationStatement']);
    const cond = b.entry[3].resource;
    expect(cond.verificationStatus.coding[0].code).toBe('unconfirmed');
    expect(cond.code).toMatchObject({ text: 'Diabetes', coding: [{ code: 'E11.9' }] });
    expect(b.entry[5].resource).toMatchObject({ status: 'active', medicationCodeableConcept: { text: 'Metformina' }, dosage: [{ text: '850 mg c/12 h' }] });
    expect(rda.validatePatientBundle(b, ctx).filter((i) => i.level === 'error')).toEqual([]);
  });

  test('antecedentes familiares con parentesco y texto', () => {
    const ctx = base();
    ctx.statement = { id: 'st-2', data: { problems: [], allergies: [], medications: [], family: [{ relationship: '04', code: null, text: 'Catarata' }] } };
    const fam = rda.buildPatientBundle(ctx).entry.find((e) => e.resource.resourceType === 'FamilyMemberHistory').resource;
    expect(fam.relationship.coding[0]).toMatchObject({ code: '04', display: 'Abuelos' });
    expect(fam.condition[0].code).toEqual({ text: 'Catarata' });
  });
});
