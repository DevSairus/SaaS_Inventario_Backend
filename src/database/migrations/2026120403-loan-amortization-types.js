'use strict';

// Tipos de crédito para la tabla de amortización (contabilidad → créditos):
//  - amortization_system: 'frances' (cuota fija), 'aleman' (abono constante a
//    capital, cuota decreciente), 'americano' (solo intereses; el capital se
//    paga en la última cuota).
//  - payment_frequency_months: 1 mensual, 2 bimestral, 3 trimestral,
//    6 semestral, 12 anual. term_months debe ser múltiplo.
//  - rate_type: 'nominal' (tasa anual nominal, se divide entre los períodos
//    del año) o 'efectiva' (efectiva anual, se convierte a la tasa del período).
//  - grace_periods / grace_type: cuotas de gracia al inicio. 'interest_only'
//    = se pagan solo intereses; 'total' = no se paga nada y el interés se
//    capitaliza (suma al saldo del crédito).
// Los créditos existentes quedan igual (francés, mensual, nominal, sin gracia).
//
// Sin calificar con esquema (migrateAllTenantSchemas). Se omite si no existe `loans`.

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$
      DECLARE c record;
      BEGIN
        IF to_regclass('loans') IS NULL THEN RETURN; END IF;
        FOR c IN
          SELECT con.conname FROM pg_constraint con
          WHERE con.conrelid = to_regclass('loans') AND con.contype = 'c'
            AND pg_get_constraintdef(con.oid) ILIKE '%amortization_system%'
        LOOP
          EXECUTE format('ALTER TABLE loans DROP CONSTRAINT %I', c.conname);
        END LOOP;
        ALTER TABLE loans ADD CONSTRAINT loans_amortization_system_check
          CHECK (amortization_system IN ('frances', 'aleman', 'americano'));
        ALTER TABLE loans ADD COLUMN IF NOT EXISTS payment_frequency_months INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE loans ADD COLUMN IF NOT EXISTS rate_type VARCHAR(10) NOT NULL DEFAULT 'nominal';
        ALTER TABLE loans ADD COLUMN IF NOT EXISTS grace_periods INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE loans ADD COLUMN IF NOT EXISTS grace_type VARCHAR(20) NOT NULL DEFAULT 'interest_only';
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('loans') AND conname = 'loans_payment_frequency_check') THEN
          ALTER TABLE loans ADD CONSTRAINT loans_payment_frequency_check CHECK (payment_frequency_months IN (1, 2, 3, 6, 12));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('loans') AND conname = 'loans_rate_type_check') THEN
          ALTER TABLE loans ADD CONSTRAINT loans_rate_type_check CHECK (rate_type IN ('nominal', 'efectiva'));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('loans') AND conname = 'loans_grace_check') THEN
          ALTER TABLE loans ADD CONSTRAINT loans_grace_check CHECK (grace_periods >= 0 AND grace_type IN ('interest_only', 'total'));
        END IF;
      END $$;
    `);
  },

  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('loans') IS NULL THEN RETURN; END IF;
        ALTER TABLE loans DROP CONSTRAINT IF EXISTS loans_grace_check;
        ALTER TABLE loans DROP CONSTRAINT IF EXISTS loans_rate_type_check;
        ALTER TABLE loans DROP CONSTRAINT IF EXISTS loans_payment_frequency_check;
        ALTER TABLE loans DROP COLUMN IF EXISTS grace_type;
        ALTER TABLE loans DROP COLUMN IF EXISTS grace_periods;
        ALTER TABLE loans DROP COLUMN IF EXISTS rate_type;
        ALTER TABLE loans DROP COLUMN IF EXISTS payment_frequency_months;
      END $$;
    `);
  },
};
