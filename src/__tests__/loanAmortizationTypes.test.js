// Tabla de amortización: sistemas francés/alemán/americano, periodicidad, tasa E.A. y gracia.
const { computeAmortizationSchedule, computeFrenchAmortizationSchedule, periodRate } = require('../services/accounting/loanAmortization.service');

const base = { principal_amount: 12000000, annual_interest_rate: 12, term_months: 12, first_payment_date: '2027-01-31' };
const sum = (rows, k) => Math.round(rows.reduce((s, r) => s + Number(r[k]), 0) * 100) / 100;
const capitalPaid = (rows) => sum(rows.filter((r) => r.principal_amount > 0), 'principal_amount');

describe('loanAmortization: tipos de crédito', () => {
  it('francés mensual (compatibilidad): cuota fija y saldo final cero', () => {
    const rows = computeFrenchAmortizationSchedule(base);
    expect(rows).toHaveLength(12);
    expect(rows[0].total_amount).toBe(rows[5].total_amount);
    expect(rows[11].balance_after).toBe(0);
    expect(capitalPaid(rows)).toBe(12000000);
    expect(rows[1].due_date).toBe('2027-02-28');
  });

  it('alemán: abono constante a capital y cuota decreciente', () => {
    const rows = computeAmortizationSchedule({ ...base, amortization_system: 'aleman' });
    expect(rows[0].principal_amount).toBe(1000000);
    expect(Math.abs(rows[0].interest_amount - 120000)).toBeLessThan(1);
    expect(rows[1].total_amount).toBeLessThan(rows[0].total_amount);
    expect(rows[11].balance_after).toBe(0);
  });

  it('americano: solo intereses y el capital en la última', () => {
    const rows = computeAmortizationSchedule({ ...base, amortization_system: 'americano' });
    expect(rows.slice(0, 11).every((r) => r.principal_amount === 0 && r.interest_amount === 120000)).toBe(true);
    expect(rows[11].principal_amount).toBe(12000000);
    expect(rows[11].total_amount).toBe(12120000);
  });

  it('trimestral: 4 cuotas cada 3 meses', () => {
    const rows = computeAmortizationSchedule({ ...base, payment_frequency_months: 3 });
    expect(rows).toHaveLength(4);
    expect(rows.map((r) => r.due_date)).toEqual(['2027-01-31', '2027-04-30', '2027-07-31', '2027-10-31']);
    expect(rows[0].interest_amount).toBe(360000); // 12 % nominal / 4
  });

  it('tasa efectiva anual se convierte a la del período', () => {
    expect(periodRate(12.6825, 1, 'efectiva')).toBeCloseTo(0.01, 5);
    const rows = computeAmortizationSchedule({ ...base, rate_type: 'efectiva', annual_interest_rate: 12.6825 });
    expect(Math.abs(rows[0].interest_amount - 120000)).toBeLessThan(1);
  });

  it('gracia solo intereses: primeras cuotas sin capital', () => {
    const rows = computeAmortizationSchedule({ ...base, grace_periods: 3 });
    expect(rows.slice(0, 3).every((r) => r.principal_amount === 0 && r.total_amount === 120000)).toBe(true);
    expect(rows[3].principal_amount).toBeGreaterThan(0);
    expect(capitalPaid(rows)).toBe(12000000);
  });

  it('gracia total: interés capitalizado, sin pago y saldo creciente', () => {
    const rows = computeAmortizationSchedule({ ...base, grace_periods: 2, grace_type: 'total', amortization_system: 'aleman' });
    expect(rows[0]).toMatchObject({ principal_amount: -120000, interest_amount: 120000, total_amount: 0, balance_after: 12120000 });
    expect(rows[1].balance_after).toBe(12241200);
    expect(capitalPaid(rows)).toBe(12241200);
    expect(rows[11].balance_after).toBe(0);
  });

  it('valida plazo múltiplo de la periodicidad y gracia menor al total', () => {
    expect(() => computeAmortizationSchedule({ ...base, term_months: 10, payment_frequency_months: 3 })).toThrow(/múltiplo/);
    expect(() => computeAmortizationSchedule({ ...base, grace_periods: 12 })).toThrow(/gracia/);
  });
});
