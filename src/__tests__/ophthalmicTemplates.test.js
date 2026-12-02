// Plantillas de historia clínica personalizadas por empresa y oftalmología v2.
jest.mock('../models/ophthalmic/OphthalmicModels', () => ({ OcClinicalTemplate: {} }));

const builtins = require('../data/ophthalmic/clinicalTemplates');
const svc = require('../services/ophthalmic/clinicalTemplates.service');
const { validateContent } = require('../services/ophthalmic/clinicalContent');

const opto = builtins.latestTemplate('optometria');
const asInput = (t) => t.sections.map((s) => ({ key: s.key, title: s.title, fields: s.fields.map((f) => ({ key: f.key })) }));

describe('oftalmología v2', () => {
  const v2 = builtins.getTemplate('oftalmologia', 2);
  test('existe, es la vigente y conserva la v1', () => {
    expect(v2).toBeTruthy();
    expect(builtins.latestTemplate('oftalmologia').version).toBe(2);
    expect(builtins.getTemplate('oftalmologia', 1)).toBeTruthy();
  });
  test('claves de campo únicas y exámenes nuevos', () => {
    const keys = v2.sections.flatMap((s) => s.fields.map((f) => f.key));
    expect(new Set(keys).size).toBe(keys.length);
    ['paquimetria', 'schirmer', 'but', 'copa_disco', 'amsler', 'hertel', 'dpar'].forEach((k) => expect(keys).toContain(k));
  });
  test('valida valores de los exámenes nuevos', () => {
    const out = validateContent(v2, { paquimetria: { od: 540, oi: '545' }, amsler: { od: 'Normal' }, copa_disco: { od: 0.3 } });
    expect(out.paquimetria).toEqual({ od: 540, oi: 545 });
    expect(() => validateContent(v2, { paquimetria: { od: 100 } })).toThrow(/mínimo 300/);
    expect(() => validateContent(v2, { amsler: { od: 'Raro' } })).toThrow(/opción inválida/);
  });
});

describe('buildSections', () => {
  test('copia los campos de la base y permite ocultar opcionales', () => {
    const input = asInput(opto).map((s) => (s.key === 'queratometria' ? null : s)).filter(Boolean);
    const sections = svc.buildSections(opto, input);
    expect(sections.find((s) => s.key === 'queratometria')).toBeUndefined();
    const av = sections.find((s) => s.key === 'agudeza_visual').fields.find((f) => f.key === 'av_lejos_sc');
    expect(av).toMatchObject({ type: 'va', eyes: true, required: true });
  });

  test('no deja quitar obligatorios', () => {
    const input = asInput(opto).map((s) => ({ ...s, fields: s.fields.filter((f) => f.key !== 'motivo_consulta') }));
    expect(() => svc.buildSections(opto, input)).toThrow(/obligatorios: Motivo de consulta/);
  });

  test('ignora cambios de tipo en campos de la base y acepta renombrar', () => {
    const input = asInput(opto);
    input[0].fields[0] = { key: 'motivo_consulta', type: 'number', required: false, label: 'Motivo' };
    const f = svc.buildSections(opto, input)[0].fields[0];
    expect(f).toMatchObject({ key: 'motivo_consulta', type: 'textarea', required: true, label: 'Motivo' });
  });

  test('campos propios: clave x_, tipos y listas', () => {
    const input = [...asInput(opto), {
      key: 'lentes_contacto',
      title: 'Lentes de contacto',
      fields: [
        { key: 'x_marca', label: 'Marca', type: 'text' },
        { key: 'x_reemplazo', label: 'Reemplazo', type: 'select', options: ['Diario', 'Mensual', 'Mensual'] },
        { key: 'x_dk', label: 'Dk/t', type: 'number', min: 0, max: 200, unit: 'unid.', eyes: true },
        { key: 'x_fecha_cirugia', label: 'Fecha de cirugía', type: 'date' },
      ],
    }];
    const s = svc.buildSections(opto, input).pop();
    expect(s.fields[1].options).toEqual(['Diario', 'Mensual']);
    expect(s.fields[2]).toMatchObject({ eyes: true, min: 0, max: 200, unit: 'unid.' });
    const t = { sections: [s] };
    expect(validateContent(t, { x_fecha_cirugia: '2025-03-10' }).x_fecha_cirugia).toBe('2025-03-10');
    expect(() => validateContent(t, { x_fecha_cirugia: '10/03/2025' })).toThrow(/fecha inválida/);
  });

  test('rechaza claves que no son x_ ni de la base, repetidas o listas cortas', () => {
    const extra = (fields) => [...asInput(opto), { key: 'extra', title: 'Extra', fields }];
    expect(() => svc.buildSections(opto, extra([{ key: 'pio_nueva', label: 'X', type: 'text' }]))).toThrow(/clave inválida/);
    expect(() => svc.buildSections(opto, extra([{ key: 'k1' }]))).toThrow(/Campo repetido/);
    expect(() => svc.buildSections(opto, extra([{ key: 'x_a', label: 'A', type: 'select', options: ['Uno'] }]))).toThrow(/entre 2 y 30/);
    expect(() => svc.buildSections(opto, extra([{ key: 'x_a', label: 'A', type: 'script' }]))).toThrow(/tipo de campo/);
  });

  test('plantilla desde cero solo con campos propios', () => {
    const s = svc.buildSections(null, [{ key: 'tamizaje', title: 'Tamizaje', fields: [{ key: 'x_resultado', label: 'Resultado', type: 'textarea', required: true }] }]);
    expect(s[0].fields[0]).toMatchObject({ key: 'x_resultado', required: true, custom: true });
  });
});
