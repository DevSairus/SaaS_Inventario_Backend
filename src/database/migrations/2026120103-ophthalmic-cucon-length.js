'use strict';

// Consultorio, Fase 6 — el CUCON es un SHA-256 en hexadecimal (64
// caracteres, Res. 948 de 2026 art. 3 num. 3); la columna quedó en 60 en
// 2026120102 y lo cortaba. Se amplía a 80.

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('oc_payer_contracts') IS NOT NULL THEN
          ALTER TABLE oc_payer_contracts ALTER COLUMN cucon TYPE VARCHAR(80);
        END IF;
      END $$;
    `);
  },
  down: async () => {},
};
