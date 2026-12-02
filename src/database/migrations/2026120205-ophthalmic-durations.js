'use strict';

// Consultorio oftálmico — duración de la cita por tipo y espaciado de los
// cupos del agendamiento en línea.
//
//   oc_settings.appointment_minutes_by_type  { tipo: minutos } (vacío = la
//       duración por defecto de la sede, appointment_minutes). La usan la
//       agenda interna y el agendamiento en línea.
//   oc_settings.online_slot_step_minutes     cada cuánto empieza un horario
//       ofrecido en línea (NULL = según la duración del tipo de cita).
//   oc_settings.online_buffer_minutes        minutos libres después de cada
//       cita (alistar el consultorio) al calcular los cupos en línea.

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('oc_settings') IS NOT NULL THEN
          ALTER TABLE oc_settings ADD COLUMN IF NOT EXISTS appointment_minutes_by_type JSONB NOT NULL DEFAULT '{}'::jsonb;
          ALTER TABLE oc_settings ADD COLUMN IF NOT EXISTS online_slot_step_minutes INTEGER;
          ALTER TABLE oc_settings ADD COLUMN IF NOT EXISTS online_buffer_minutes INTEGER NOT NULL DEFAULT 0;
        END IF;
      END $$;
    `);
  },

  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      ALTER TABLE IF EXISTS oc_settings DROP COLUMN IF EXISTS appointment_minutes_by_type,
        DROP COLUMN IF EXISTS online_slot_step_minutes, DROP COLUMN IF EXISTS online_buffer_minutes;
    `);
  },
};
