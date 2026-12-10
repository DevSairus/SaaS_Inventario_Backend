// Facturar varias OT/remisiones del mismo cliente en una sola factura
// (services/sales/pendingBilling.service.js).
jest.mock('../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models', () => ({
  Sale: { findAll: jest.fn() },
  SaleItem: {},
  WorkOrder: { findAll: jest.fn() },
  WorkOrderItem: {},
  Customer: { findOne: jest.fn(), findAll: jest.fn() },
  Vehicle: {},
  User: {},
  Tenant: { findByPk: jest.fn() },
}));
jest.mock('../services/dian/dianService', () => ({ resolveDocumentBranchId: jest.fn(async () => 'branch-1') }));
jest.mock('../controllers/workshop/workOrders.controller', () => ({ generateSaleCore: jest.fn() }));
jest.mock('../services/sales/remisionInvoicing.service', () => {
  const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, extra });
  return {
    httpError,
    INVOICEABLE_STATUSES: ['completed', 'pending'],
    isEnabled: () => true,
    isCurrentMonth: () => true,
    loadTenantWithFeature: jest.fn(async () => ({})),
    remisionBlockers: jest.fn(async () => []),
    loadDianReadyCustomer: jest.fn(async () => ({})),
    requireActiveResolution: jest.fn(async () => ({})),
    consolidateRemisiones: jest.fn(),
  };
});

const { Sale, WorkOrder } = require('../models');
const { generateSaleCore } = require('../controllers/workshop/workOrders.controller');
const invoicing = require('../services/sales/remisionInvoicing.service');
const { billPending, groupingBlockers, technicianWarning } = require('../services/sales/pendingBilling.service');

const order = (id, extra = {}) => ({
  id, order_number: `OT-${id}`, customer_id: 'c1', status: 'listo', sale_id: null, warehouse_id: 'w1',
  discount_amount: 0, items: [{ id: `i${id}`, approval_status: 'aprobado' }],
  technician: { first_name: 'Ana', last_name: 'Ruiz' }, ...extra,
});
const remision = (id, extra = {}) => ({
  id, sale_number: `REM-${id}`, customer_id: 'c1', branch_id: 'branch-1', discount_amount: 0,
  technician_name: 'Ana Ruiz', items: [], ...extra,
});
const user = { id: 'u1', tenant_id: 't1' };

beforeEach(() => {
  jest.clearAllMocks();
  WorkOrder.findAll.mockResolvedValue([]);
  Sale.findAll.mockResolvedValue([]);
});

describe('billPending', () => {
  test('pide al menos dos documentos', async () => {
    await expect(billPending({ tenantId: 't1', user, workOrderIds: ['1'] })).rejects.toMatchObject({ status: 400 });
  });

  test('clientes distintos: no cierra ninguna OT', async () => {
    WorkOrder.findAll.mockResolvedValue([order('1'), order('2', { customer_id: 'c2' })]);
    await expect(billPending({ tenantId: 't1', user, workOrderIds: ['1', '2'] }))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining('mismo cliente') });
    expect(generateSaleCore).not.toHaveBeenCalled();
  });

  test('OT con descuento general o sin ítems aprobados se rechaza antes de cerrar', async () => {
    WorkOrder.findAll.mockResolvedValue([
      order('1', { discount_amount: 5000 }),
      order('2', { items: [{ id: 'x', approval_status: 'rechazado' }] }),
    ]);
    const err = await billPending({ tenantId: 't1', user, workOrderIds: ['1', '2'] }).catch((e) => e);
    expect(err.message).toContain('OT-1 tiene descuento general');
    expect(err.message).toContain('OT-2 no tiene ítems aprobados');
    expect(generateSaleCore).not.toHaveBeenCalled();
  });

  test('remisión de otra sede bloquea', async () => {
    WorkOrder.findAll.mockResolvedValue([order('1')]);
    Sale.findAll.mockResolvedValue([remision('9', { branch_id: 'branch-2' })]);
    await expect(billPending({ tenantId: 't1', user, workOrderIds: ['1'], saleIds: ['9'] }))
      .rejects.toMatchObject({ message: expect.stringContaining('misma sede') });
  });

  test('cierra cada OT con remisión y agrupa todo; avisa técnicos distintos', async () => {
    WorkOrder.findAll.mockResolvedValue([order('1'), order('2', { technician: { first_name: 'Luis' } })]);
    Sale.findAll.mockResolvedValue([remision('9')]);
    generateSaleCore
      .mockResolvedValueOnce({ status: 201, body: { data: { sale_id: 's1', sale_number: 'REM-10' } } })
      .mockResolvedValueOnce({ status: 201, body: { data: { sale_id: 's2', sale_number: 'REM-11' } } });
    invoicing.consolidateRemisiones.mockResolvedValue({ sale_id: 'f1', sale_number: 'FE-1', remision_numbers: ['REM-9', 'REM-10', 'REM-11'] });

    const r = await billPending({ tenantId: 't1', user, branchId: 'branch-1', workOrderIds: ['1', '2'], saleIds: ['9'], creditDays: 30 });

    expect(generateSaleCore).toHaveBeenCalledTimes(2);
    expect(generateSaleCore.mock.calls[0][0]).toMatchObject({
      params: { id: '1' }, user, branch_id: 'branch-1', body: { document_type: 'remision', credit_days: 30 },
    });
    expect(invoicing.consolidateRemisiones).toHaveBeenCalledWith(expect.objectContaining({ saleIds: ['9', 's1', 's2'], userId: 'u1' }));
    expect(r.sale_number).toBe('FE-1');
    expect(r.created_remisiones.map((c) => c.sale_number)).toEqual(['REM-10', 'REM-11']);
    expect(r.warnings[0]).toContain('técnicos distintos');
  });

  test('si una OT falla, informa las remisiones ya creadas y no agrupa', async () => {
    WorkOrder.findAll.mockResolvedValue([order('1'), order('2')]);
    generateSaleCore
      .mockResolvedValueOnce({ status: 201, body: { data: { sale_id: 's1', sale_number: 'REM-10' } } })
      .mockResolvedValueOnce({ status: 400, body: { message: 'Stock insuficiente para Filtro' } });
    const err = await billPending({ tenantId: 't1', user, workOrderIds: ['1', '2'] }).catch((e) => e);
    expect(err.status).toBe(409);
    expect(err.message).toContain('Stock insuficiente');
    expect(err.message).toContain('OT-1 → REM-10');
    expect(err.extra.created_remisiones).toHaveLength(1);
    expect(invoicing.consolidateRemisiones).not.toHaveBeenCalled();
  });
});

describe('groupingBlockers', () => {
  test('descuento del documento que no está en las líneas', () => {
    expect(groupingBlockers(remision('1', { discount_amount: 1000, items: [{ discount_amount: 1000 }] }))).toEqual([]);
    expect(groupingBlockers(remision('2', { discount_amount: 3000, items: [{ discount_amount: 1000 }] }))[0])
      .toContain('descuento general');
    expect(groupingBlockers(remision('3', { aiu_enabled: true }))[0]).toContain('AIU');
  });
});

describe('technicianWarning', () => {
  test('solo avisa si hay más de un técnico', () => {
    expect(technicianWarning([{ technician_name: 'Ana' }, { technician_name: 'Ana' }])).toBeNull();
    expect(technicianWarning([{ technician_name: 'Ana' }, { technician_name: null }])).toContain('sin técnico');
  });
});
