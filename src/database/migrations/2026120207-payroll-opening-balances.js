'use strict';

// Saldo inicial de nómina por empleado y año: lo acumulado en el sistema
// anterior hasta la fecha de corte (empresas que empiezan a usar Pitbox a
// mitad de año). Lo usan:
//   - el cierre anual de cesantías e intereses (base prestacional y días del
//     año antes de Pitbox; cesantías e intereses ya provisionados allá);
//   - la liquidación de retiro (prima ya pagada en el semestre);
//   - el certificado de ingresos y retenciones (formulario 220).
// Opcionalmente genera el asiento de saldo inicial del pasivo de cesantías e
// intereses por empleado (contra la cuenta puente de saldos iniciales).
//
// Sin calificar con esquema (migrateAllTenantSchemas). Se omite si no existe
// `employees` (schema public).

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('employees') IS NOT NULL THEN
          CREATE TABLE IF NOT EXISTS payroll_opening_balances (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL,
            employee_id UUID NOT NULL REFERENCES employees(id),
            year INTEGER NOT NULL,
            cutoff_date DATE NOT NULL,
            base_prestacional NUMERIC(15,2) NOT NULL DEFAULT 0,
            dias_trabajados INTEGER NOT NULL DEFAULT 0,
            cesantias NUMERIC(15,2) NOT NULL DEFAULT 0,
            intereses_cesantias NUMERIC(15,2) NOT NULL DEFAULT 0,
            prima_pagada_semestre NUMERIC(15,2) NOT NULL DEFAULT 0,
            ingresos_gravados NUMERIC(15,2) NOT NULL DEFAULT 0,
            auxilio_transporte NUMERIC(15,2) NOT NULL DEFAULT 0,
            cesantias_pagadas NUMERIC(15,2) NOT NULL DEFAULT 0,
            aportes_salud NUMERIC(15,2) NOT NULL DEFAULT 0,
            aportes_pension NUMERIC(15,2) NOT NULL DEFAULT 0,
            pension_voluntaria NUMERIC(15,2) NOT NULL DEFAULT 0,
            aportes_afc NUMERIC(15,2) NOT NULL DEFAULT 0,
            retencion_fuente NUMERIC(15,2) NOT NULL DEFAULT 0,
            journal_entry_id UUID,
            notes TEXT,
            created_by UUID,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            CONSTRAINT payroll_opening_balances_uq UNIQUE (tenant_id, employee_id, year)
          );
        END IF;
      END $$;
    `);
  },

  down: async (queryInterface) => {
    await queryInterface.sequelize.query('DROP TABLE IF EXISTS payroll_opening_balances;');
  },
};
