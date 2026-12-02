'use strict';

// Consultorio oftálmico — agendamiento de citas en línea (enlace público para
// redes sociales: /citas/:slug).
//
//   oc_settings.online_*    configuración por sede: activo, horario por día de
//                           la semana, tipos de cita y profesionales ofrecidos,
//                           anticipación mínima, días hacia adelante, fechas
//                           bloqueadas y mensaje para el paciente.
//   oc_appointments.source  'interno' (agenda) u 'online' (enlace público).
//   oc_appointments.public_token  enlace del paciente para ver o cancelar.
//   oc_appointments.booking_ip / data_consent_at  constancia de la
//                           autorización de tratamiento de datos (Ley 1581).
//
// Sin calificar con esquema (migrateAllTenantSchemas); to_regclass porque
// también corre en `public`.

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('oc_settings') IS NOT NULL AND to_regclass('oc_appointments') IS NOT NULL THEN
          ALTER TABLE oc_settings ADD COLUMN IF NOT EXISTS online_booking_enabled BOOLEAN NOT NULL DEFAULT FALSE;
          ALTER TABLE oc_settings ADD COLUMN IF NOT EXISTS online_hours JSONB NOT NULL DEFAULT '{"1":{"open":"08:00","close":"18:00"},"2":{"open":"08:00","close":"18:00"},"3":{"open":"08:00","close":"18:00"},"4":{"open":"08:00","close":"18:00"},"5":{"open":"08:00","close":"18:00"},"6":{"open":"08:00","close":"12:00"}}'::jsonb;
          ALTER TABLE oc_settings ADD COLUMN IF NOT EXISTS online_types JSONB NOT NULL DEFAULT '["consulta_optometria","control"]'::jsonb;
          ALTER TABLE oc_settings ADD COLUMN IF NOT EXISTS online_professional_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
          ALTER TABLE oc_settings ADD COLUMN IF NOT EXISTS online_min_notice_hours INTEGER NOT NULL DEFAULT 2;
          ALTER TABLE oc_settings ADD COLUMN IF NOT EXISTS online_max_days INTEGER NOT NULL DEFAULT 30;
          ALTER TABLE oc_settings ADD COLUMN IF NOT EXISTS online_blocked_dates JSONB NOT NULL DEFAULT '[]'::jsonb;
          ALTER TABLE oc_settings ADD COLUMN IF NOT EXISTS online_message TEXT;

          ALTER TABLE oc_appointments ADD COLUMN IF NOT EXISTS source VARCHAR(10) NOT NULL DEFAULT 'interno';
          ALTER TABLE oc_appointments ADD COLUMN IF NOT EXISTS public_token VARCHAR(48);
          ALTER TABLE oc_appointments ADD COLUMN IF NOT EXISTS booking_ip VARCHAR(64);
          ALTER TABLE oc_appointments ADD COLUMN IF NOT EXISTS data_consent_at TIMESTAMP WITH TIME ZONE;
          CREATE UNIQUE INDEX IF NOT EXISTS uq_oc_appointments_public_token ON oc_appointments (public_token) WHERE public_token IS NOT NULL;
        END IF;
      END $$;
    `);
  },

  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DROP INDEX IF EXISTS uq_oc_appointments_public_token;
      ALTER TABLE IF EXISTS oc_appointments DROP COLUMN IF EXISTS source, DROP COLUMN IF EXISTS public_token,
        DROP COLUMN IF EXISTS booking_ip, DROP COLUMN IF EXISTS data_consent_at;
      ALTER TABLE IF EXISTS oc_settings DROP COLUMN IF EXISTS online_booking_enabled, DROP COLUMN IF EXISTS online_hours,
        DROP COLUMN IF EXISTS online_types, DROP COLUMN IF EXISTS online_professional_ids, DROP COLUMN IF EXISTS online_min_notice_hours,
        DROP COLUMN IF EXISTS online_max_days, DROP COLUMN IF EXISTS online_blocked_dates, DROP COLUMN IF EXISTS online_message;
    `);
  },
};
