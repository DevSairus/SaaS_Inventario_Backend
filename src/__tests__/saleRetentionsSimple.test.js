// Ventas de una empresa del Régimen SIMPLE: el cliente solo le practica ReteIVA.
const taxService = require('../services/taxService');

const items = [{ item_type: 'product', subtotal: 5000000, tax_amount: 950000 }];
const tenant = (regime) => ({
  fiscal_profile: { regime, uvt_value: 52374 },
  retentions: [{ code: '07', rate: 2.5, enabled: true }, { code: '05', rate: 15, enabled: true }, { code: '06', rate: 7, enabled: true }],
});
const customer = { withholding_agent: true };

describe('retenciones en venta y Régimen SIMPLE', () => {
  it('empresa ordinaria: ReteFuente, ReteIVA y ReteICA', () => {
    const r = taxService.calculateRetentions(items, tenant('ordinario'), customer);
    expect(r.retefuente.amount).toBe(125000);
    expect(r.reteiva.amount).toBe(142500);
    expect(r.reteica.amount).toBe(35000);
  });

  it('empresa SIMPLE: solo ReteIVA', () => {
    const r = taxService.calculateRetentions(items, tenant('simple'), customer);
    expect(r.retefuente.amount).toBe(0);
    expect(r.reteica.amount).toBe(0);
    expect(r.reteiva.amount).toBe(142500);
    expect(r.total).toBe(142500);
  });
});
