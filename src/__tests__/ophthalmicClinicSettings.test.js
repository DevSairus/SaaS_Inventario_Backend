// Consultorio oftálmico, Fase 0: catálogo de módulos/permisos y configuración por sede.
const mockRows = new Map(); // branch_id -> fila
const mockRow = (values) => ({
  ...values,
  get: () => ({ ...values }),
  update: jest.fn(async (v) => mockRow({ ...values, ...v })),
});

jest.mock('../models/ophthalmic/OphthalmicModels', () => {
  const actual = jest.requireActual('../models/ophthalmic/OphthalmicModels');
  return {
    ...actual,
    OcSettings: {
      findOne: jest.fn(async ({ where }) => mockRows.get(where.branch_id) || null),
      findAll: jest.fn(async () => [...mockRows.values()]),
      create: jest.fn(async (v) => { const r = mockRow(v); mockRows.set(v.branch_id, r); return r; }),
    },
  };
});
jest.mock('../models', () => ({
  Branch: {
    findOne: jest.fn(async ({ where }) => (where.id === 'b1' || where.id === 'b2' ? { id: where.id } : null)),
    findAll: jest.fn(async () => [{ id: 'b1', name: 'Centro', code: 'C' }, { id: 'b2', name: 'Norte', code: 'N' }]),
  },
  TenantRolePermission: { findAll: jest.fn(async () => []) },
}));
jest.mock('../services/moduleAccess', () => ({
  getEffectiveModulesForTenantId: jest.fn(async (tenantId) => (tenantId === 'with-clinic' ? ['sales', 'inventory', 'ophthalmic_clinic'] : ['sales', 'inventory'])),
}));

const { MODULES_BY_KEY } = require('../config/modules.catalog');
const { PERMISSIONS } = require('../config/permissions.catalog');
const permissions = require('../services/tenantPermissions.service');
const service = require('../services/ophthalmic/clinicSettings.service');

beforeEach(() => mockRows.clear());

describe('catálogos', () => {
  test('los dos módulos existen y la óptica depende del consultorio', () => {
    expect(MODULES_BY_KEY.ophthalmic_clinic.dependsOn).toEqual(['sales', 'inventory']);
    expect(MODULES_BY_KEY.ophthalmic_optical.dependsOn).toContain('ophthalmic_clinic');
  });

  test('todo permiso con módulo apunta a un módulo del catálogo', () => {
    PERMISSIONS.filter((p) => p.module).forEach((p) => expect(MODULES_BY_KEY[p.module]).toBeDefined());
  });

  test('leer la historia clínica no viene por defecto para vendedor ni gerente', () => {
    const p = PERMISSIONS.find((x) => x.key === 'ophthalmic.clinical.read');
    expect(p.roles).not.toContain('seller');
    expect(p.roles).not.toContain('manager');
  });

  test('la matriz de roles solo muestra los permisos del consultorio a quien tiene el módulo', async () => {
    const without = await permissions.getMatrix('no-clinic');
    const withIt = await permissions.getMatrix('with-clinic');
    expect(without.permissions.some((p) => p.key.startsWith('ophthalmic.'))).toBe(false);
    expect(withIt.permissions.some((p) => p.key === 'ophthalmic.settings')).toBe(true);
    // Óptica no está activa en ninguno de los dos.
    expect(withIt.permissions.some((p) => p.key.startsWith('optical.'))).toBe(false);
    // Los permisos sin módulo siguen saliendo siempre.
    expect(without.permissions.some((p) => p.key === 'purchases.write')).toBe(true);
  });
});

describe('configuración del consultorio por sede', () => {
  test('sede sin configurar: valores por defecto y lista de faltantes', async () => {
    const s = await service.getForBranch('t1', 'b1');
    expect(s.configured).toBe(false);
    expect(s.provider_type).toBe('independent_professional');
    expect(s.missing).toContain('Código de habilitación (REPS)');
  });

  test('guardar normaliza el REPS y completa la sede', async () => {
    const { settings } = await service.saveForBranch('t1', 'b1', {
      provider_type: 'ips', provider_name: 'Visión Clara SAS', reps_code: '11001-23456-01',
      habilitated_services: ['consulta_optometria', 'inventado'],
      responsible_name: 'Ana Pérez', responsible_profession: 'optometrist', responsible_registration: 'RETHUS 123',
      health_billing_enabled: false, rips_for_private_patients: true,
    }, 'u1');
    expect(settings.configured).toBe(true);
    expect(settings.reps_code).toBe('110012345601');
    expect(settings.habilitated_services).toEqual(['consulta_optometria']);
    expect(settings.rips_for_private_patients).toBe(false); // sin facturación en salud no hay RIPS
    expect(settings.missing).toEqual([]);
  });

  test('REPS con letras o muy corto se rechaza', async () => {
    await expect(service.saveForBranch('t1', 'b1', { reps_code: '12345' })).rejects.toMatchObject({ status: 400 });
    await expect(service.saveForBranch('t1', 'b1', { reps_code: 'ABC1234567' })).rejects.toMatchObject({ status: 400 });
  });

  test('sede de otra empresa: 404', async () => {
    await expect(service.saveForBranch('t1', 'otra', {})).rejects.toMatchObject({ status: 404 });
  });

  test('listado de sedes con su estado', async () => {
    await service.saveForBranch('t1', 'b2', { reps_code: '1100123456' });
    const rows = await service.listBranches('t1');
    expect(rows.map((r) => [r.branch_id, r.configured])).toEqual([['b1', false], ['b2', true]]);
    expect(rows[1].missing).toContain('Profesional responsable');
  });
});
