'use strict';

// Inventario físico EN LÍNEA (además del conteo por Excel).
//
//  - physical_counts.count_mode: 'excel' (como hasta hoy: plantilla con el
//    snapshot de los productos) o 'live' (la sesión arranca vacía y se van
//    agregando productos buscándolos o escaneándolos, en uno o varios días).
//  - physical_counts.blind: conteo ciego (quien cuenta no ve la cantidad del
//    sistema; sí la ve quien revisa y aplica).
//  - physical_count_items.counted_at / counted_by: cuándo y quién contó la
//    línea. En 'live', system_qty es el stock al momento de contar: la
//    diferencia que se ajusta es conteo − stock en ese momento, así lo vendido
//    o comprado después de contar no se pierde.
//
// Solo agrega columnas; las sesiones existentes quedan como 'excel'.
module.exports = {
  up: async (queryInterface) => {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q(`ALTER TABLE IF EXISTS physical_counts ADD COLUMN IF NOT EXISTS count_mode VARCHAR(10) NOT NULL DEFAULT 'excel'`);
    await q(`ALTER TABLE IF EXISTS physical_counts ADD COLUMN IF NOT EXISTS blind BOOLEAN NOT NULL DEFAULT false`);
    await q(`ALTER TABLE IF EXISTS physical_count_items ADD COLUMN IF NOT EXISTS counted_at TIMESTAMPTZ`);
    await q(`ALTER TABLE IF EXISTS physical_count_items ADD COLUMN IF NOT EXISTS counted_by UUID`);
  },

  down: async (queryInterface) => {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q('ALTER TABLE IF EXISTS physical_count_items DROP COLUMN IF EXISTS counted_by');
    await q('ALTER TABLE IF EXISTS physical_count_items DROP COLUMN IF EXISTS counted_at');
    await q('ALTER TABLE IF EXISTS physical_counts DROP COLUMN IF EXISTS blind');
    await q('ALTER TABLE IF EXISTS physical_counts DROP COLUMN IF EXISTS count_mode');
  },
};
