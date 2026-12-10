const { groupTransactionsByMethod, methodLabel } = require('../services/finance/cashMethodReport.service');

describe('cashMethodReport.groupTransactionsByMethod', () => {
  const tx = [
    { source: 'sale', reference: 'FV-1', detail: 'Ana', method: 'efectivo', direction: 'in', amount: 50000, at: '2026-12-10T15:00:00Z' },
    { source: 'sale', reference: 'FV-2', detail: 'Luis', method: 'nequi', direction: 'in', amount: 30000, at: '2026-12-10T14:00:00Z', bank_account_id: 'b1' },
    { source: 'expense', reference: 'GA-1', detail: 'Aseo', method: 'Efectivo', direction: 'out', amount: 12000, at: '2026-12-10T16:00:00Z' },
    { source: 'sale', reference: 'FV-3', detail: 'Eva', method: 'tarjeta_debito', direction: 'in', amount: 80000, at: '2026-12-10T13:00:00Z' },
    { source: 'sale', reference: 'FV-4', detail: 'Eva', method: 'bono', direction: 'in', amount: 5000, date: '2026-12-10' },
    { source: 'sale', reference: 'FV-5', detail: 'cero', method: 'efectivo', direction: 'in', amount: 0 },
  ];

  it('agrupa por medio, con base de apertura, subtotales y gran total', () => {
    const r = groupTransactionsByMethod({ transactions: tx, openingAmount: 100000, bankNames: { b1: 'Bancolombia ···1234' }, openedAt: '2026-12-10T12:00:00Z' });

    expect(r.groups.map((g) => g.key)).toEqual(['efectivo', 'tarjeta', 'transferencia', 'otro']);
    const cash = r.groups[0];
    expect(cash.rows[0].source).toBe('opening');
    expect(cash.rows.map((x) => x.reference)).toEqual(['', 'FV-1', 'GA-1']);
    expect(cash.total_in).toBe(150000);
    expect(cash.total_out).toBe(12000);
    expect(cash.net).toBe(138000);
    expect(cash.count).toBe(2);

    expect(r.groups[2].rows[0].method_label).toBe('Nequi · Bancolombia ···1234');
    expect(r.groups[1].rows[0].method_label).toBe('Tarjeta débito');
    expect(r.groups[3].rows[0].method_label).toBe('Bono');

    expect(r.total_in).toBe(265000);
    expect(r.total_out).toBe(12000);
    expect(r.net).toBe(253000);
    expect(r.count).toBe(5);
  });

  it('omite medios sin movimientos y la base en cero', () => {
    const r = groupTransactionsByMethod({ transactions: [tx[3]], openingAmount: 0 });
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0].key).toBe('tarjeta');
    expect(r.opening_amount).toBe(0);
  });

  it('nombra medios desconocidos sin perder el original', () => {
    expect(methodLabel('cheque')).toBe('Cheque');
    expect(methodLabel('pago_movil')).toBe('Pago movil');
    expect(methodLabel('')).toBe('Sin medio');
  });
});
