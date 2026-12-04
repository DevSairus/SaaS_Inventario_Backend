'use strict';

// El número de factura de una compra es único POR PROVEEDOR, no por empresa:
// la numeración la pone cada proveedor y dos pueden tener la misma
// ("FE3739"). El índice tenant_invoice_number_unique (2026090901) bloqueaba
// la factura de un proveedor porque otro ya tenía ese número: la compra no se
// podía registrar y el sistema decía que ya existía (caso Amortiguadores y
// freno de Oriente, dic-2026). Se reemplaza por (tenant, proveedor, número).
// El CUFE sigue único por empresa (purchases_tenant_cufe_unique).
//
// No cambia datos: la regla nueva es menos estricta que la anterior, así que
// lo que ya existe la cumple. Sin calificar con esquema (migrateAllTenantSchemas).

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('purchases') IS NULL THEN RETURN; END IF;
        CREATE UNIQUE INDEX IF NOT EXISTS tenant_supplier_invoice_number_unique
          ON purchases (tenant_id, supplier_id, invoice_number) WHERE invoice_number IS NOT NULL;
        DROP INDEX IF EXISTS tenant_invoice_number_unique;
      END $$;
    `);
  },

  down: async (queryInterface) => {
    // Volver a la regla por empresa falla si ya hay dos proveedores con el
    // mismo número; en ese caso se deja el índice por proveedor.
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('purchases') IS NULL THEN RETURN; END IF;
        BEGIN
          CREATE UNIQUE INDEX IF NOT EXISTS tenant_invoice_number_unique
            ON purchases (tenant_id, invoice_number) WHERE invoice_number IS NOT NULL;
          DROP INDEX IF EXISTS tenant_supplier_invoice_number_unique;
        EXCEPTION WHEN unique_violation THEN
          RAISE NOTICE 'Hay números de factura repetidos entre proveedores: se conserva tenant_supplier_invoice_number_unique';
        END;
      END $$;
    `);
  },
};
