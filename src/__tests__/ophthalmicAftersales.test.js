// Consultorio y óptica, Fase 5: seguimiento público, plazos de tecnovigilancia y módulos alternativos.
jest.mock('../config/database', () => ({ sequelize: { transaction: jest.fn(), query: jest.fn(), define: jest.fn(() => ({ belongsTo: jest.fn(), hasMany: jest.fn(), hasOne: jest.fn() })) } }));
jest.mock('../services/moduleAccess', () => ({ getEffectiveModulesForTenantId: jest.fn() }));

const tecno = require('../data/ophthalmic/tecnovigilancia');
const { publicView } = require('../services/ophthalmic/opticalAftersales.service');
const { getEffectiveModulesForTenantId } = require('../services/moduleAccess');
const { requireModule, requireAnyModule } = require('../middleware/checkModule');

describe('tecnovigilancia: plazo de reporte al INVIMA', () => {
  test('serio: 72 horas desde la detección', () => {
    expect(tecno.deadlineFor('serio', '2026-12-01')).toBe('2026-12-04');
  });
  test('no serio: primeros días del mes siguiente al trimestre', () => {
    expect(tecno.deadlineFor('no_serio', '2026-11-15')).toBe('2027-01-10');
    expect(tecno.deadlineFor('no_serio', '2026-01-02')).toBe('2026-04-10');
  });
  test('sin severidad o fecha inválida: sin plazo', () => {
    expect(tecno.deadlineFor(null, '2026-12-01')).toBeNull();
    expect(tecno.deadlineFor('serio', 'x')).toBeNull();
  });
});

describe('seguimiento público del pedido', () => {
  const order = {
    number: 'OO-000007', status: 'calidad_ok', kind: 'gafa_completa', promised_date: '2026-12-05',
    approved_at: new Date('2026-12-01T15:00:00Z'), lab_ordered_at: new Date('2026-12-01T16:00:00Z'),
    received_at: new Date('2026-12-03T15:00:00Z'), qc_passed_at: new Date('2026-12-03T17:00:00Z'), delivered_at: null,
    // Lo que NUNCA debe salir en el enlace público:
    lens_spec: { tipo_lente: 'Progresivo' }, measurements: { dp: 62 }, total: 836500, patient_id: 'p1', prescription_id: 'rx1',
  };
  const view = publicView(order, { tenant: { company_name: 'Óptica X' }, branch: { name: 'Centro' }, patient: { first_name: 'MARÍA' } });

  test('muestra estado, pasos con fecha y la sede', () => {
    expect(view.ready).toBe(true);
    expect(view.patient_first_name).toBe('María');
    expect(view.steps.map((s) => s.done)).toEqual([true, true, true, true, false]);
    expect(view.steps[3].date).toBe('2026-12-03');
    expect(view.branch.name).toBe('Centro');
  });
  test('no expone fórmula, medidas, valores ni identificadores', () => {
    const json = JSON.stringify(view);
    for (const k of ['lens_spec', 'measurements', 'total', 'patient_id', 'prescription_id', 'Progresivo', '836500']) expect(json).not.toContain(k);
  });
  test('solo montura: sin pasos de laboratorio; cancelado: sin pasos cumplidos', () => {
    expect(publicView({ ...order, kind: 'solo_montura' }, {}).steps.map((s) => s.key)).toEqual(['aprobado', 'calidad_ok', 'entregado']);
    const c = publicView({ ...order, status: 'cancelado' }, {});
    expect(c.steps.every((s) => !s.done && !s.date)).toBe(true);
    expect(c.promised_date).toBeNull();
  });
});

describe('requireAnyModule (Herramientas: Proyectos o Consultorio)', () => {
  const run = async (mw, modules) => {
    getEffectiveModulesForTenantId.mockResolvedValue(modules);
    const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
    const next = jest.fn();
    await mw({ tenant_id: 't1' }, res, next);
    return { next, res };
  };
  test('pasa con cualquiera de los módulos', async () => {
    expect((await run(requireAnyModule(['projects', 'ophthalmic_clinic']), ['ophthalmic_clinic'])).next).toHaveBeenCalled();
    expect((await run(requireAnyModule(['projects', 'ophthalmic_clinic']), ['projects'])).next).toHaveBeenCalled();
  });
  test('403 sin ninguno; requireModule con un solo módulo no cambia', async () => {
    const { next, res } = await run(requireAnyModule(['projects', 'ophthalmic_clinic']), ['sales']);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    const single = await run(requireModule('projects'), ['sales']);
    expect(single.res.json.mock.calls[0][0].module).toBe('projects');
  });
});
