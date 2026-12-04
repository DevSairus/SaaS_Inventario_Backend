'use strict';

// Bitácora de cambios de cuenta en una línea de asiento (contabilidad →
// asientos → "Cambiar cuenta"). Solo se cambia la cuenta: valores, tercero,
// fecha y documento de origen no se tocan. Cada cambio guarda la cuenta
// anterior y la nueva, el motivo obligatorio, el documento de origen del
// asiento (source_type/source_id) y quién lo hizo.
//
// Sin calificar con esquema (migrateAllTenantSchemas). Se omite si no existe
// `journal_entry_lines` (schema public).

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('journal_entry_lines') IS NOT NULL THEN
          CREATE TABLE IF NOT EXISTS journal_line_account_changes (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL,
            entry_id UUID NOT NULL,
            line_id UUID NOT NULL,
            from_account_id UUID NOT NULL,
            to_account_id UUID NOT NULL,
            entry_status VARCHAR(10),
            source_type VARCHAR(40),
            source_id UUID,
            reason TEXT NOT NULL,
            created_by UUID,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );
          CREATE INDEX IF NOT EXISTS idx_jlac_entry ON journal_line_account_changes (entry_id);
          CREATE INDEX IF NOT EXISTS idx_jlac_tenant_date ON journal_line_account_changes (tenant_id, created_at);
        END IF;
      END $$;
    `);
  },

  down: async (queryInterface) => {
    await queryInterface.sequelize.query('DROP TABLE IF EXISTS journal_line_account_changes');
  },
};
