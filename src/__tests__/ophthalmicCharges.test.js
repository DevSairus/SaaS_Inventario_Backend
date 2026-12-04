// Consultorio oftálmico, Fase 3: reglas del cobro de la consulta.
const mockState = {};
const mockRow = (v) => { const r = { ...v, get: () => ({ ...r }), update: jest.fn(async (x) => Object.assign(r, x)) }; return r; };

jest.mock('../config/database', () => ({ sequelize: { transaction: jest.fn(async (cb) => { const t = { LOCK: { UPDATE: 'u' }, commit: jest.fn(), rollback: jest.fn() }; return cb ? cb(t) : t; }), query: jest.fn() } }));
jest.mock('../services/accounting/journalEntry.service', () => ({
  getMappedAccountId: jest.fn(async (t, ev) => `acc-${ev}`),
  createDraftEntry: jest.fn(async (t, e) => { mockState.entry = e; return e; }),
}));
jest.mock('../models/ophthalmic/OphthalmicModels', () => ({
  APPOINTMENT_TYPES: ['consulta_optometria', 'control'],
  COPAY_CONCEPTS: ['01', '02', '03', '05'],
  OcTariff: { findOne: jest.fn(async () => ({ product_id: 'prod' })) },
  OcAppointment: { findOne: jest.fn(async () => mockState.appt) },
  OcPatient: { findOne: jest.fn(async () => ({ id: 'pat', customer_id: mockState.patientCustomer, first_name: 'ANA', first_last_name: 'RUIZ', document_type: 'CC', document_number: '1' })) },
  OcEncounter: { findOne: jest.fn(async () => null) },
  // Fase 6: la sede factura en salud (REPS de 12 dígitos).
  OcSettings: { findOne: jest.fn(async () => mockState.settings) },
  OcCharge: {
    findOne: jest.fn(async () => mockState.existing || null),
    create: jest.fn(async (v) => { mockState.created = mockRow(v); return mockState.created; }),
  },
}));
jest.mock('../models', () => ({
  Product: { findOne: jest.fn(async () => ({ id: 'prod', product_type: 'service', is_active: true, sale_price: '60000', has_tax: false, tax_config: { iva_status: 'excluido' } })) },
  Customer: { findOne: jest.fn(async ({ where }) => ({ id: where.id })) },
  Tenant: { findByPk: jest.fn(async () => ({ id: 't1', business_config: {} })) },
  // Ventas creadas por el cobro (borrador hasta confirmar).
  Sale: {
    findOne: jest.fn(async ({ where }) => {
      mockState.sales = mockState.sales || {};
      if (!mockState.sales[where.id]) mockState.sales[where.id] = mockRow({ id: where.id, status: 'draft', sale_number: `F-${where.id}`, paid_amount: 0, total_amount: 60000, payment_history: [], branch_id: 'b1', customer_id: 'eps1' });
      const r = mockState.sales[where.id];
      r.reload = jest.fn(async () => r);
      return r;
    }),
  },
}));
jest.mock('../controllers/sales/sales.controller', () => ({
  create: jest.fn(async (req, res) => {
    mockState.creates = [...(mockState.creates || []), req.body];
    mockState.createBody = req.body;
    res.json({ success: true, data: { id: mockState.creates.length === 1 ? 'sale1' : `sale${mockState.creates.length}` } });
  }),
  confirm: jest.fn(async (req, res) => {
    mockState.confirms = [...(mockState.confirms || []), { id: req.params.id, ...req.body }];
    mockState.confirmBody = req.body;
    if (!mockState.confirmFails && mockState.sales?.[req.params.id]) mockState.sales[req.params.id].status = 'completed';
    if (mockState.confirmFails) return res.status(400).json({ success: false, message: 'No hay una caja abierta en esta sede' });
    return res.json({ success: true, data: { id: 'sale1', sale_number: 'F1' } });
  }),
}));

const svc = require('../services/ophthalmic/charges.service');
const user = { id: 'u1', role: 'admin' };

// charges.service deja el asiento del pago moderador en setImmediate: se
// espera a que corra antes de cerrar la prueba (si no, corre con el entorno
// de Jest ya cerrado y puede tumbar a otras pruebas).
afterEach(async () => { await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r)); });

beforeEach(() => {
  Object.keys(mockState).forEach((k) => delete mockState[k]);
  mockState.appt = { id: 'a1', branch_id: 'b1', patient_id: 'pat', status: 'en_sala', appointment_type: 'consulta_optometria', payer_type: 'particular', user_type: '01', scheduled_at: new Date('2026-12-01T15:00:00Z') };
  mockState.settings = { health_billing_enabled: true, reps_code: '050010123401' };
  mockState.patientCustomer = 'cust-pat';
});

test('particular: factura al paciente por la tarifa y se paga completa', async () => {
  await svc.charge('t1', 'a1', null, { payment_method: 'Efectivo' }, user);
  expect(mockState.createBody).toMatchObject({ customer_id: 'cust-pat', document_type: 'factura', items: [{ product_id: 'prod', item_type: 'service', unit_price: 60000 }] });
  expect(mockState.confirmBody).toMatchObject({ payment_method: 'Efectivo', paid_amount: 60000, credit_days: 0 });
  expect(mockState.created).toMatchObject({ billed_to: 'patient', status: 'facturado', sale_id: 'sale1', copay_concept: '05' });
});

test('pagador con moderador (Res. 948): factura SS-Recaudo al paciente + factura a la EPS a crédito + cruce 281505', async () => {
  mockState.appt.payer_type = 'eps';
  await svc.charge('t1', 'a1', null, { payer_customer_id: 'eps1', copay_concept: '01', copay_amount: 6000, payment_method: 'Tarjeta', credit_days: 45, no_contract_reason: '05', payment_modality: '04', coverage: '16' }, user);
  // 1) Factura del copago al paciente, pagada ya.
  expect(mockState.creates[0]).toMatchObject({ customer_id: 'cust-pat', payment_terms: 0, items: [{ item_type: 'service', unit_price: 6000 }] });
  expect(mockState.creates[0].notes).toMatch(/SS-Recaudo/);
  expect(mockState.confirms[0]).toMatchObject({ id: 'sale1', paid_amount: 6000, payment_method: 'Tarjeta', credit_days: 0 });
  // 2) Factura de la EPS por la tarifa completa, toda a crédito.
  expect(mockState.creates[1]).toMatchObject({ customer_id: 'eps1', items: [{ unit_price: 60000 }] });
  expect(mockState.confirms[1]).toMatchObject({ id: 'sale2', paid_amount: 0, credit_days: 45 });
  expect(mockState.created).toMatchObject({ billed_to: 'payer', copay_concept: '01', copay_amount: 6000, copay_sale_id: 'sale1', sale_id: 'sale2', status: 'facturado' });
  // 3) Cruce: la cartera de la EPS baja en el copago.
  const eps = mockState.sales.sale2;
  expect(Number(eps.paid_amount)).toBe(6000);
  expect(eps.payment_history[0]).toMatchObject({ source: 'oc_copay', copay_sale_id: 'sale1', amount: 6000 });
  await new Promise((r) => setImmediate(r));
  expect(mockState.entry.lines).toEqual([
    expect.objectContaining({ account_id: 'acc-health_copay_third_party', debit: 6000 }),
    expect.objectContaining({ account_id: 'acc-sale_receivable', credit: 6000 }),
  ]);
  // Reintento: no vuelve a cruzar.
  await svc.applyCopayToPayerSale('t1', 'sale2', { id: 'sale1' }, 6000, 'u1');
  expect(eps.payment_history).toHaveLength(1);
});

test('pagador sin moderador: todo a crédito', async () => {
  mockState.appt.payer_type = 'eps';
  await svc.charge('t1', 'a1', null, { payer_customer_id: 'eps1', copay_concept: '05', copay_amount: 999, no_contract_reason: '05', payment_modality: '04', coverage: '16' }, user);
  expect(mockState.confirmBody.paid_amount).toBe(0);
  expect(mockState.created.copay_amount).toBe(0);
});

test('validaciones', async () => {
  mockState.appt.status = 'programada';
  await expect(svc.charge('t1', 'a1', null, {}, user)).rejects.toMatchObject({ status: 409 });
  mockState.appt.status = 'atendida';
  mockState.appt.payer_type = 'eps';
  await expect(svc.charge('t1', 'a1', null, { copay_concept: '02', copay_amount: 1 }, user)).rejects.toThrow(/pagador/);
  await expect(svc.charge('t1', 'a1', null, { payer_customer_id: 'e', copay_concept: '02', copay_amount: 70000 }, user)).rejects.toThrow(/superar/);
  await expect(svc.charge('t1', 'a1', null, { payer_customer_id: 'e', copay_concept: '02' }, user)).rejects.toThrow(/valor/);
  mockState.appt.payer_type = 'particular';
  mockState.patientCustomer = null;
  await expect(svc.charge('t1', 'a1', null, {}, user)).rejects.toThrow(/no tiene cliente/);
});

test('ya cobrada: 409; fallida: se reintenta sobre la misma venta', async () => {
  mockState.existing = mockRow({ id: 'c1', status: 'facturado' });
  await expect(svc.charge('t1', 'a1', null, {}, user)).rejects.toMatchObject({ status: 409 });

  mockState.existing = mockRow({ id: 'c1', status: 'fallido', sale_id: 'sale-old', customer_id: 'cust-pat' });
  mockState.confirmFails = true;
  await expect(svc.charge('t1', 'a1', null, {}, user)).rejects.toThrow(/caja abierta/);
  expect(mockState.existing).toMatchObject({ status: 'fallido', message: 'No hay una caja abierta en esta sede' });
  expect(mockState.createBody).toBeUndefined(); // no crea otra venta

  mockState.confirmFails = false;
  await svc.charge('t1', 'a1', null, {}, user);
  expect(mockState.existing).toMatchObject({ status: 'facturado', sale_id: 'sale-old' });
});

test('Fase 6: datos de la factura en salud congelados en el cobro', async () => {
  await svc.charge('t1', 'a1', null, { payment_method: 'Efectivo' }, user);
  expect(mockState.created.health_snapshot).toMatchObject({ operation: 'SS-CUFE', coverage: '15', payment_modality: '04', no_contract_reason: '07', user_type: '12', service_date: '2026-12-01' });

  mockState.appt.payer_type = 'eps';
  await expect(svc.charge('t1', 'a1', null, { payer_customer_id: 'eps1', copay_concept: '02', copay_amount: 4500 }, user)).rejects.toThrow(/contrato/);
  await svc.charge('t1', 'a1', null, { payer_customer_id: 'eps1', copay_concept: '02', copay_amount: 4500, no_contract_reason: '01', payment_modality: '04', coverage: '16', authorization_number: 'A1' }, user);
  expect(mockState.created).toMatchObject({ authorization_number: 'A1', health_snapshot: { coverage: '16', concept: '02', copay_amount: 4500, no_contract_reason: '01' } });

  mockState.settings = { health_billing_enabled: false };
  mockState.appt.payer_type = 'particular';
  await svc.charge('t1', 'a1', null, { payment_method: 'Efectivo' }, user);
  expect(mockState.created.health_snapshot).toBeNull();
});
