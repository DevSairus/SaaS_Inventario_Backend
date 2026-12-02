'use strict';

// Óptica, Fase 4 — el pedido de gafas guarda subtotal e impuestos además del
// total, calculados con taxService.calculateItemTaxes (lo mismo que hará la
// factura): montura gravada, lentes excluidos. Sin esto el total del pedido
// (y con él el abono mínimo y el saldo) no incluía el IVA de la montura.

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('oo_orders') IS NOT NULL THEN
          ALTER TABLE oo_orders ADD COLUMN IF NOT EXISTS subtotal DECIMAL(15, 2) NOT NULL DEFAULT 0;
          ALTER TABLE oo_orders ADD COLUMN IF NOT EXISTS tax_amount DECIMAL(15, 2) NOT NULL DEFAULT 0;
        END IF;
      END $$;
    `);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('oo_orders') IS NOT NULL THEN
          ALTER TABLE oo_orders DROP COLUMN IF EXISTS subtotal;
          ALTER TABLE oo_orders DROP COLUMN IF EXISTS tax_amount;
        END IF;
      END $$;
    `);
  },
};
