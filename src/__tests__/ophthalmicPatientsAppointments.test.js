// Consultorio oftálmico, Fase 1: pacientes, agenda y admisión.
const mockState = { patients: [], appointments: [], customers: [], settings: null, queries: [] };

const mockRow = (store, values) => {
  const row = {
    ...values,
    get: () => ({ ...row, get: undefined, update: undefined }),
    update: jest.fn(async (v) => { Object.assign(row, v); return row; }),
  };
  store.push(row);
  return row;
};
const mockMatch = (row, where) => Object.entries(where).every(([k, v]) => {
  if (k === 'id' && v && typeof v === 'object') return true; // Op.ne en duplicados
  if (v && typeof v === 'object' && !Array.isArray(v)) return true; // rangos: se filtran en la prueba
  if (Array.isArray(v)) return v.includes(row[k]);
  return row[k] === v;
});

jest.mock('../config/database', () => ({
  sequelize: {
    transaction: jest.fn(async (cb) => cb({})),
    query: jest.fn(async (sql) => { mockState.queries.push(sql); return []; }),
  },
}));
jest.mock('../models/ophthalmic/OphthalmicModels', () => ({
  APPOINTMENT_TYPES: ['consulta_optometria', 'control'],
  associateCore: jest.fn(),
  OcSettings: { findOne: jest.fn(async () => mockState.settings) },
  OcPatient: {
    findOne: jest.fn(async ({ where }) => mockState.patients.find((p) => mockMatch(p, where)) || null),
    create: jest.fn(async (v) => mockRow(mockState.patients, { id: `p${mockState.patients.length + 1}`, is_active: true, ...v })),
  },
  OcAppointment: {
    findOne: jest.fn(async ({ where }) => mockState.appointments.find((a) => mockMatch(a, where)) || null),
    findAll: jest.fn(async ({ where }) => mockState.appointments.filter((a) => a.professional_id === where.professional_id
      && ['programada', 'confirmada', 'en_sala'].includes(a.status) && a.id !== where.id?.[Object.getOwnPropertySymbols(where.id || {})[0]])),
    create: jest.fn(async (v) => mockRow(mockState.appointments, { id: `a${mockState.appointments.length + 1}`, rescheduled_count: 0, status: 'programada', ...v })),
  },
}));
jest.mock('../models', () => ({
  Customer: {
    findOne: jest.fn(async ({ where }) => mockState.customers.find((c) => mockMatch(c, where)) || null),
    create: jest.fn(async (v) => mockRow(mockState.customers, { id: `c${mockState.customers.length + 1}`, ...v })),
  },
  Branch: { findOne: jest.fn(async ({ where }) => (where.id === 'b1' ? { id: 'b1', name: 'Centro' } : null)) },
  User: { findOne: jest.fn(async ({ where }) => (where.id === 'u-prof' ? { id: 'u-prof', first_name: 'Ana', last_name: 'Ruiz' } : null)) },
  Tenant: { findByPk: jest.fn(async () => ({ id: 't1', company_name: 'Visión', business_config: { timezone: 'America/Bogota' } })) },
}));
jest.mock('../services/accounting/thirdPartySetup.service', () => ({
  pendingFields: () => ({ accounting_setup_status: 'pending' }),
  notifyNewThirdParty: jest.fn(async () => ({})),
}));

const patients = require('../services/ophthalmic/patients.service');
const appts = require('../services/ophthalmic/appointments.service');

const BASE = {
  document_type: 'CC', document_number: '1.020.304.050', first_name: 'maría', first_last_name: 'gómez',
  birth_date: '1985-04-10', sex: 'M', residence_city_code: '11001', mobile: '3001234567',
};

beforeEach(() => {
  mockState.patients = [];
  mockState.appointments = [];
  mockState.customers = [];
  mockState.settings = { appointment_minutes: 20, informed_consent_text: 'Autorizo el examen visual.' };
  mockState.queries = [];
});

describe('pacientes', () => {
  test('crea el paciente con datos RIPS normalizados y un cliente DIAN nuevo', async () => {
    const { patient, customerCreated } = await patients.create('t1', BASE, 'u1');
    expect(patient.document_number).toBe('1020304050');
    expect(patient.first_name).toBe('MARÍA');
    expect(patient.user_type).toBe('12');
    expect(patient.residence_city_name).toBe('Bogotá D.C.');
    expect(customerCreated).toBe(true);
    expect(mockState.customers[0]).toMatchObject({ tax_id: '1020304050', document_type: '13', city_code: '11001' });
  });

  test('si ya hay un cliente con ese documento se liga sin crear otro', async () => {
    mockRow(mockState.customers, { id: 'c-old', tenant_id: 't1', tax_id: '1020304050' });
    const { patient, customerCreated } = await patients.create('t1', BASE, 'u1');
    expect(customerCreated).toBe(false);
    expect(patient.customer_id).toBe('c-old');
    expect(mockState.customers).toHaveLength(1);
  });

  test('documento sin equivalente DIAN: paciente sin cliente y con aviso', async () => {
    const { patient } = await patients.create('t1', { ...BASE, document_type: 'MS', document_number: 'MS001' }, 'u1');
    expect(patient.customer_id).toBeNull();
    expect(patient.warnings.join(' ')).toMatch(/Sin cliente/);
  });

  test('menor sin acompañante: aviso', async () => {
    const { patient } = await patients.create('t1', { ...BASE, document_type: 'TI', birth_date: '2015-01-01' }, 'u1');
    expect(patient.warnings.join(' ')).toMatch(/menor de edad/);
  });

  test('validaciones RIPS', async () => {
    await expect(patients.create('t1', { ...BASE, document_type: 'XX' })).rejects.toMatchObject({ status: 400 });
    await expect(patients.create('t1', { ...BASE, sex: 'F' })).rejects.toMatchObject({ status: 400 });
    await expect(patients.create('t1', { ...BASE, user_type: '99' })).rejects.toMatchObject({ status: 400 });
    await expect(patients.create('t1', { ...BASE, residence_city_code: '' })).rejects.toThrow(/municipio/);
    await expect(patients.create('t1', { ...BASE, birth_date: '2999-01-01' })).rejects.toThrow(/futura/);
  });

  test('documento repetido: 409', async () => {
    await patients.create('t1', BASE, 'u1');
    await expect(patients.create('t1', BASE, 'u1')).rejects.toMatchObject({ status: 409 });
  });

  test('edad cumplida', () => {
    expect(patients.ageOn('2000-06-15', '2026-06-14')).toBe(25);
    expect(patients.ageOn('2000-06-15', '2026-06-15')).toBe(26);
  });
});

describe('agenda', () => {
  const book = (time, extra = {}) => appts.create('t1', 'b1', {
    patient_id: 'p1', professional_id: 'u-prof', date: '2026-12-02', time, ...extra,
  }, 'u1');

  beforeEach(async () => { await patients.create('t1', BASE, 'u1'); });

  test('agenda en hora local de la empresa con la duración de la sede', async () => {
    const a = await book('08:00');
    expect(new Date(a.scheduled_at).toISOString()).toBe('2026-12-02T13:00:00.000Z'); // Bogotá UTC-5
    expect(a.duration_minutes).toBe(20);
    expect(mockState.queries.some((q) => q.includes('pg_advisory_xact_lock'))).toBe(true);
  });

  test('no deja cruzar dos citas del mismo profesional', async () => {
    await book('08:00');
    await expect(book('08:10')).rejects.toMatchObject({ status: 409 });
    await expect(book('08:20')).resolves.toBeDefined(); // empieza justo cuando termina la anterior
  });

  test('profesional de otra empresa o inactivo: 400', async () => {
    await expect(book('09:00', { professional_id: 'otro' })).rejects.toMatchObject({ status: 400 });
  });

  test('admisión exige consentimiento y fija tipo de usuario y pagador', async () => {
    const a = await book('08:00');
    await expect(appts.admit('t1', a.id, null, {}, 'u1')).rejects.toThrow(/consentimiento/);
    await expect(appts.admit('t1', a.id, null, { informed_consent: true, payer_type: 'eps' }, 'u1')).rejects.toThrow(/pagador/);
    const { appointment } = await appts.admit('t1', a.id, null, { informed_consent: true, user_type: '01', payer_type: 'eps', payer_name: 'EPS Sura' }, 'u1');
    expect(appointment).toMatchObject({ status: 'en_sala', user_type: '01', payer_type: 'eps', payer_name: 'EPS Sura', informed_consent_method: 'firma_fisica' });
    expect(appointment.informed_consent_hash).toHaveLength(64);
  });

  test('transiciones inválidas: 409', async () => {
    const a = await book('08:00');
    await appts.cancel('t1', a.id, null, 'El paciente no puede');
    await expect(appts.confirm('t1', a.id, null, 'u1')).rejects.toMatchObject({ status: 409 });
    await expect(appts.cancel('t1', a.id, null, 'otra vez')).rejects.toMatchObject({ status: 409 });
  });

  test('cancelar exige motivo', async () => {
    const a = await book('08:00');
    await expect(appts.cancel('t1', a.id, null, '  ')).rejects.toMatchObject({ status: 400 });
  });

  test('una cita de otra sede no se ve desde la sede activa', async () => {
    const a = await book('08:00');
    await expect(appts.confirm('t1', a.id, 'b2', 'u1')).rejects.toMatchObject({ status: 404 });
  });

  test('reagendar vuelve a programada y limpia el recordatorio', async () => {
    const a = await book('08:00');
    await appts.confirm('t1', a.id, null, 'u1');
    mockState.appointments[0].reminder_sent_at = new Date();
    const moved = await appts.reschedule('t1', a.id, null, { date: '2026-12-03', time: '10:00' });
    expect(moved).toMatchObject({ status: 'programada', rescheduled_count: 1, reminder_sent_at: null });
    expect(moved.previous_scheduled_at).toBeDefined();
  });
});
