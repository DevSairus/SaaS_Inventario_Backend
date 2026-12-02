// Consultorio oftálmico, Fase 2: validación de la historia clínica, RIPS de la consulta y fórmula.
jest.mock('../config/database', () => ({ sequelize: { transaction: jest.fn(), query: jest.fn(), define: jest.fn(() => ({ belongsTo: jest.fn(), hasMany: jest.fn() })) } }));

const templates = require('../data/ophthalmic/clinicalTemplates');
const { validateContent, validateRips, sha256, canonical } = require('../services/ophthalmic/clinicalContent');
const rx = require('../services/ophthalmic/prescriptions.service');

const opto = templates.latestTemplate('optometria');

describe('plantillas', () => {
  test('cada plantilla tiene claves únicas y tipos conocidos', () => {
    const TYPES = ['text', 'textarea', 'number', 'select', 'diopter', 'axis', 'va'];
    for (const t of templates.TEMPLATES) {
      const keys = t.sections.flatMap((s) => s.fields.map((f) => f.key));
      expect(new Set(keys).size).toBe(keys.length);
      t.sections.flatMap((s) => s.fields).forEach((f) => expect(TYPES).toContain(f.type));
      expect(templates.getTemplate(t.key, t.version)).toBe(t);
    }
  });

  test('cada tipo de cita tiene plantilla por defecto', () => {
    Object.values(templates.DEFAULT_BY_APPOINTMENT_TYPE).forEach((k) => expect(templates.latestTemplate(k)).toBeTruthy());
  });
});

describe('contenido de la historia clínica', () => {
  test('normaliza valores ópticos y descarta claves ajenas a la plantilla', () => {
    const out = validateContent(opto, {
      motivo_consulta: '  Visión borrosa de lejos ',
      subj_esfera: { od: '-1,25', oi: '-1.50' },
      subj_eje: { od: '90', oi: '' },
      av_lejos_sc: { od: '20/40', oi: 'cd 1 m' },
      campo_inventado: 'x',
    });
    expect(out.motivo_consulta).toBe('Visión borrosa de lejos');
    expect(out.subj_esfera).toEqual({ od: -1.25, oi: -1.5 });
    expect(out.subj_eje).toEqual({ od: 90, oi: null });
    expect(out.av_lejos_sc).toEqual({ od: '20/40', oi: 'CD 1 M' });
    expect(out.campo_inventado).toBeUndefined();
  });

  test('rechaza valores fuera de rango o de paso', () => {
    expect(() => validateContent(opto, { subj_esfera: { od: '-1.30' } })).toThrow(/0,25/);
    expect(() => validateContent(opto, { subj_eje: { od: '181' } })).toThrow(/eje/);
    expect(() => validateContent(opto, { pio: { od: '120' } })).toThrow(/máximo/);
    expect(() => validateContent(opto, { av_lejos_sc: { od: 'bien' } })).toThrow(/agudeza/);
    expect(() => validateContent(opto, { correccion_actual: 'Monóculo' })).toThrow(/opción/);
  });

  test('para firmar exige los obligatorios (en ambos ojos)', () => {
    expect(() => validateContent(opto, { motivo_consulta: 'x', av_lejos_sc: { od: '20/20' } }, { forSign: true }))
      .toThrow(/Lejos sin corrección \(ambos ojos\).*Plan de manejo/);
    expect(validateContent(opto, { motivo_consulta: 'x', plan: 'gafas', av_lejos_sc: { od: '20/20', oi: '20/25' } }, { forSign: true }))
      .toMatchObject({ plan: 'gafas' });
  });
});

describe('RIPS de la consulta', () => {
  const ok = { cups_code: '890207', purpose_code: '15', cause_code: '38', diagnosis_type: '01', diagnoses: [{ code: 'h52.1', description: 'Miopía' }] };

  test('normaliza CIE-10 y exige lo del RIPS para firmar', () => {
    expect(validateRips(ok, { forSign: true }).diagnoses).toEqual([{ code: 'H521', description: 'Miopía' }]);
    expect(() => validateRips({ ...ok, diagnoses: [] }, { forSign: true })).toThrow(/diagnóstico principal/);
    expect(() => validateRips({ ...ok, cups_code: '' }, { forSign: true })).toThrow(/CUPS/);
  });

  test('rechaza códigos inválidos', () => {
    expect(() => validateRips({ cups_code: '12' })).toThrow(/CUPS/);
    expect(() => validateRips({ diagnoses: [{ code: '52.1' }] })).toThrow(/CIE-10/);
    expect(() => validateRips({ purpose_code: '99' })).toThrow(/Finalidad/);
  });
});

describe('hash canónico', () => {
  test('no depende del orden de las claves', () => {
    expect(sha256({ a: 1, b: { c: 2, d: [1, 2] } })).toBe(sha256({ b: { d: [1, 2], c: 2 }, a: 1 }));
    expect(canonical({ b: 1, a: undefined })).toBe('{"b":1}');
  });
});

describe('fórmula', () => {
  const base = {
    od: { esfera: '-2.00', cilindro: '-0.75', eje: '180', dnp: '31.5' },
    oi: { esfera: '-1.75' },
    dp: '63',
  };

  test('gafas: valida, limpia el eje sin cilindro y escribe la cantidad en letras', () => {
    const d = rx.parseData('gafas', { ...base, oi: { esfera: '-1.75', eje: '90' } });
    expect(d.od).toMatchObject({ esfera: -2, cilindro: -0.75, eje: 180, dnp: 31.5 });
    expect(d.oi.eje).toBeNull();
    expect(d.cantidad_texto).toBe('un (1) par');
    expect(d.tipo_lente).toBe('Monofocal');
    expect(d.uso).toBe('Permanente');
  });

  test('gafas: cilindro sin eje, prisma sin base y sin distancia pupilar se rechazan', () => {
    expect(() => rx.parseData('gafas', { ...base, od: { esfera: '-1', cilindro: '-1' } })).toThrow(/Eje OD/);
    expect(() => rx.parseData('gafas', { ...base, od: { esfera: '-1', prisma: '2' } })).toThrow(/Base del prisma/);
    expect(() => rx.parseData('gafas', { od: { esfera: '-1' }, oi: { esfera: '-1' } })).toThrow(/distancia pupilar/);
    expect(() => rx.parseData('gafas', { ...base, oi: {} })).toThrow(/Esfera OI/);
  });

  test('lentes de contacto: curva base y diámetro, cantidad por ojo', () => {
    const d = rx.parseData('lentes_contacto', { od: { esfera: '-3.00', curva_base: '8.6', diametro: '14.2' }, oi: { esfera: '-2.75' }, cantidad: 2 });
    expect(d.od).toMatchObject({ curva_base: 8.6, diametro: 14.2 });
    expect(d.cantidad_texto).toBe('dos (2) cajas o unidades por ojo');
  });

  test('cantidad en letras', () => {
    expect(rx.quantityInWords(3)).toBe('tres (3) pares');
  });
});
