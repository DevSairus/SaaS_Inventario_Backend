// Saldos iniciales de nómina desde Excel: lectura de montos y fechas como los escribe un usuario colombiano.
const { parseMoney, parseDate } = require('../services/payroll/payrollOpeningBalanceImport.service');

describe('payrollOpeningBalanceImport', () => {
  it('montos en formato colombiano, inglés y número de Excel', () => {
    expect(parseMoney('12.345.678,50')).toBe(12345678.5);
    expect(parseMoney('1,234,567.25')).toBe(1234567.25);
    expect(parseMoney('$ 950.000')).toBe(950000);
    expect(parseMoney('61.728')).toBe(61728);
    expect(parseMoney('1500,5')).toBe(1500.5);
    expect(parseMoney('2.5')).toBe(2.5);
    expect(parseMoney(1028806.54)).toBe(1028806.54);
    expect(parseMoney('')).toBe(0);
    expect(Number.isNaN(parseMoney('abc'))).toBe(true);
  });

  it('fechas: Date de Excel, AAAA-MM-DD y DD/MM/AAAA', () => {
    expect(parseDate(new Date(Date.UTC(2026, 5, 30)))).toBe('2026-06-30');
    expect(parseDate('2026-06-30')).toBe('2026-06-30');
    expect(parseDate('30/06/2026')).toBe('2026-06-30');
    expect(parseDate('5/1/2026')).toBe('2026-01-05');
    expect(parseDate('')).toBeNull();
    expect(parseDate('junio')).toBe('invalid');
  });
});
