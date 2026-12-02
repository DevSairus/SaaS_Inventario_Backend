// Óptica, Fase 4: control de calidad contra la fórmula y notas para el laboratorio.
jest.mock('../config/database', () => ({ sequelize: { transaction: jest.fn(), query: jest.fn(), define: jest.fn(() => ({ belongsTo: jest.fn(), hasMany: jest.fn(), hasOne: jest.fn() })) } }));

const tol = require('../data/ophthalmic/opticalTolerances');
const { evaluateQc, labNotes } = require('../services/ophthalmic/opticalOrders.service');

const rx = {
  od: { esfera: -2.0, cilindro: -0.75, eje: 180 },
  oi: { esfera: -8.0, cilindro: -2.5, eje: 10, adicion: 2.0 },
  dp: 62,
};

describe('tolerancias (ANSI Z80.1 simplificada)', () => {
  test('esfera: 0,13 D hasta 6,50 y 2 % por encima', () => {
    expect(tol.sphere(-2)).toBe(0.13);
    expect(tol.sphere(-8)).toBeCloseTo(0.16);
  });
  test('eje según el cilindro; sin cilindro no aplica', () => {
    expect(tol.axis(0)).toBeNull();
    expect(tol.axis(-0.25)).toBe(14);
    expect(tol.axis(-0.75)).toBe(5);
    expect(tol.axis(-2.5)).toBe(2);
  });
});

describe('control de calidad', () => {
  const good = {
    od: { esfera: '-2.00', cilindro: '-0.75', eje: '178' },
    oi: { esfera: '-8.12', cilindro: '-2.50', eje: '11', adicion: '2.00' },
    dp: '62.5',
  };

  test('dentro de tolerancias: aprobado', () => {
    const r = evaluateQc(rx, good);
    expect(r.result).toBe('aprobado');
    expect(r.deviations.find((d) => d.eye === 'od' && d.param === 'eje')).toMatchObject({ deviation: 2, tolerance: 5, ok: true });
  });

  test('el eje es circular: 179° contra 1° son 2° de diferencia', () => {
    const r = evaluateQc({ od: { esfera: 0, cilindro: -1, eje: 1 }, oi: { esfera: 0 } }, { od: { esfera: 0, cilindro: -1, eje: 179 }, oi: { esfera: 0 } });
    expect(r.deviations.find((d) => d.param === 'eje').deviation).toBe(2);
    expect(r.result).toBe('aprobado');
  });

  test('esfera, eje o adición fuera de tolerancia: rechazado, con el detalle', () => {
    const r = evaluateQc(rx, { ...good, od: { esfera: '-2.25', cilindro: '-0.75', eje: '170' }, oi: { ...good.oi, adicion: '2.25' } });
    expect(r.result).toBe('rechazado');
    const bad = r.deviations.filter((d) => !d.ok).map((d) => `${d.eye}.${d.param}`);
    expect(bad).toEqual(['od.esfera', 'od.eje', 'oi.adicion']);
  });

  test('distancia pupilar fuera de 1 mm: rechazado', () => {
    expect(evaluateQc(rx, { ...good, dp: '64' }).result).toBe('rechazado');
  });

  test('faltan medidas obligatorias', () => {
    expect(() => evaluateQc(rx, { od: {}, oi: good.oi })).toThrow(/esfera medida en OD/);
    expect(() => evaluateQc(rx, { od: { esfera: '-2' }, oi: good.oi })).toThrow(/eje medido en OD/);
  });
});

test('notas para el laboratorio con fórmula, medidas y especificación', () => {
  const notes = labNotes(
    { number: 'OO-000001', lens_spec: { tipo_lente: 'Progresivo', material: 'Policarbonato', indice: '1.59', tratamientos: ['Antirreflejo'] }, measurements: { dp: 62, altura_od: 18, altura_oi: 18 }, frame_source: 'stock' },
    { number: 'RX-000001', data: rx },
    { first_name: 'ANA', first_last_name: 'RUIZ', document_type: 'CC', document_number: '1' },
  );
  expect(notes).toContain('OD: esf -2.00 cil -0.75 x 180°');
  expect(notes).toContain('OI: esf -8.00 cil -2.50 x 10° add +2.00');
  expect(notes).toContain('Progresivo · Policarbonato · índice 1.59');
  expect(notes).toContain('altura OD 18 / OI 18');
});
