'use strict';

// Conductor de la OT: a veces el propietario del vehículo (work_orders.customer_id)
// no es quien lo trae ni quien paga, sino quien lo conduce. Si la OT tiene
// conductor distinto (driver_customer_id), el documento que se genera al
// cerrarla (remisión o factura) sale a nombre del conductor, y los abonos que
// sobren o queden de una OT cancelada pasan a anticipo del conductor. Ver
// services/workshop/workOrderBilling.js.
//
// Es un cliente más (customers): la factura electrónica necesita sus datos
// DIAN. NULL = el conductor es el propietario (como hasta ahora).
//
// Sin calificar con esquema: migrateAllTenantSchemas corre esto con el
// search_path de cada tenant. to_regclass porque también corre en `public`.

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('work_orders') IS NOT NULL AND to_regclass('customers') IS NOT NULL THEN
          ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS driver_customer_id UUID
            REFERENCES customers(id) ON DELETE SET NULL ON UPDATE CASCADE;
          CREATE INDEX IF NOT EXISTS idx_work_orders_driver_customer ON work_orders (driver_customer_id) WHERE driver_customer_id IS NOT NULL;
        END IF;
      END $$;
    `);
  },

  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`DROP INDEX IF EXISTS idx_work_orders_driver_customer`);
    await queryInterface.sequelize.query(`ALTER TABLE IF EXISTS work_orders DROP COLUMN IF EXISTS driver_customer_id`);
  },
};
