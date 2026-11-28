// Kardex general (services/inventory/inventoryReport.service.js): validación
// de filtros. El cálculo se verificó contra datos reales: saldo final a hoy =
// current_stock × average_cost y saldo inicial + entradas − salidas ± traslados = final.
jest.mock('../models', () => ({}));
const { parseFilters } = require('../services/inventory/inventoryReport.service');

test('fechas por defecto y validación', () => {
  const f = parseFilters({});
  expect(f.from).toMatch(/^\d{4}-\d{2}-01$/);
  expect(f.status).toBe('active');
  expect(f.stock).toBe('all');
  expect(() => parseFilters({ from: '2026-12-01', to: '2026-11-01' })).toThrow('posterior');
  expect(() => parseFilters({ from: '01/11/2026' })).toThrow('inválidas');
});

test('ids, opciones y valores fuera de lista', () => {
  expect(() => parseFilters({ warehouse_id: "1' OR 1=1" })).toThrow('Bodega inválido');
  const f = parseFilters({ from: '2026-01-01', to: '2026-01-31', only_moved: 'true', stock: 'raro', group: 'sales', direction: 'x' });
  expect(f.only_moved).toBe(true);
  expect(f.stock).toBe('all');
  expect(f.group).toBe('sales');
  expect(f.direction).toBeNull();
});

// Regularización de saldos sin soporte (stockRegularization.service): el lote
// se valida antes de tocar la base. Flujo completo (vista previa → aplicar →
// kardex cuadra → deshacer) verificado contra tenant_pitbox_demo.
const stockRegularization = require('../services/inventory/stockRegularization.service');

test('deshacer regularización exige un lote válido', async () => {
  await expect(stockRegularization.undo('t', 'no-es-uuid')).rejects.toMatchObject({ statusCode: 400 });
});

// Inventario físico en línea (physicalCountLive.service): validaciones previas
// a tocar la base. Flujo completo (escáner suma, conteo ciego, venta después
// de contar → se ajusta conteo − stock al contar, AJ- de entrada y salida)
// verificado contra tenant_pitbox_demo.
const physicalCountLive = require('../services/inventory/physicalCountLive.service');

test('conteo en línea rechaza cantidades inválidas', async () => {
  await expect(physicalCountLive.record({ tenantId: 't', countId: 'c', productId: 'p', quantity: 'abc' })).rejects.toMatchObject({ statusCode: 400 });
  await expect(physicalCountLive.record({ tenantId: 't', countId: 'c', productId: 'p', quantity: -2, mode: 'set' })).rejects.toMatchObject({ statusCode: 400 });
});
