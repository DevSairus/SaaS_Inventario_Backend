// "¿Esta factura ya existe?": por CUFE o por número + proveedor (no solo número).
const purchases = [];
const suppliers = [];
jest.mock('../models', () => {
  const { Op } = require('sequelize');
  const matches = (p, where) => Object.entries(where).every(([k, v]) => {
    if (k === 'id' && v && v[Op.ne]) return p.id !== v[Op.ne];
    if (Array.isArray(v)) return v.includes(p[k]);
    return p[k] === v;
  });
  return {
    Purchase: { findOne: jest.fn(async ({ where }) => purchases.find((p) => matches(p, where)) || null) },
    Supplier: { findAll: jest.fn(async () => suppliers) },
  };
});
const { findDuplicateInvoice, duplicateMessage } = require('../utils/purchaseDuplicates');

beforeEach(() => {
  purchases.length = 0; suppliers.length = 0;
  suppliers.push({ id: 'sA', tax_id: '900123456-7' }, { id: 'sB', tax_id: '800999888' });
  purchases.push({ id: 'p1', tenant_id: 't', supplier_id: 'sA', invoice_number: 'FE3739', cufe: 'CUFE-1', purchase_number: 'PC-1', supplier: { name: 'Proveedor A' } });
});

describe('findDuplicateInvoice', () => {
  it('mismo número de OTRO proveedor no es duplicada', async () => {
    expect(await findDuplicateInvoice({ tenantId: 't', invoiceNumber: 'FE3739', supplierId: 'sB' })).toBeNull();
    expect(await findDuplicateInvoice({ tenantId: 't', invoiceNumber: 'FE3739', supplierTaxId: '800999888' })).toBeNull();
  });

  it('mismo número del mismo proveedor (por id o por NIT con/sin DV) sí es duplicada', async () => {
    expect((await findDuplicateInvoice({ tenantId: 't', invoiceNumber: 'FE3739', supplierId: 'sA' }))?.id).toBe('p1');
    expect((await findDuplicateInvoice({ tenantId: 't', invoiceNumber: 'FE3739', supplierTaxId: '900123456' }))?.id).toBe('p1');
    expect((await findDuplicateInvoice({ tenantId: 't', invoiceNumber: 'FE3739', supplierTaxId: '9001234567' }))?.id).toBe('p1');
  });

  it('NIT parecido pero distinto no cuenta como el mismo proveedor', async () => {
    expect(await findDuplicateInvoice({ tenantId: 't', invoiceNumber: 'FE3739', supplierTaxId: '90012345' })).toBeNull();
  });

  it('mismo CUFE es duplicada aunque cambie el número; al editar no choca consigo misma', async () => {
    expect((await findDuplicateInvoice({ tenantId: 't', invoiceNumber: 'OTRO', cufe: 'CUFE-1' }))?.id).toBe('p1');
    expect(await findDuplicateInvoice({ tenantId: 't', invoiceNumber: 'FE3739', supplierId: 'sA', excludeId: 'p1' })).toBeNull();
  });

  it('mensaje con proveedor y compra', () => {
    expect(duplicateMessage(purchases[0])).toBe('Esa factura de Proveedor A ya está registrada en la compra PC-1');
  });
});
