'use strict';

// Consultorio oftálmico, Fase 1 — pacientes, agenda, admisión y recordatorios.
// Ver services/ophthalmic/patients.service.js y appointments.service.js.
//
//   oc_patients      paciente con los datos del objeto "usuarios" del RIPS
//                    (tipo y número de documento, nacimiento, sexo, país y
//                    municipio de residencia, zona, incapacidad, país de
//                    origen, tipo de usuario por defecto) + contacto y
//                    acompañante/responsable (Res. 1995 de 1999). customer_id
//                    liga el cliente que se factura y que firma el habeas data;
//                    se liga solo cuando el documento tiene equivalente DIAN.
//   oc_appointments  cita por sede y profesional. Estados:
//                    programada → confirmada → en_sala (admitida) → atendida,
//                    o no_asistio / cancelada. La admisión fija el tipo de
//                    usuario y el pagador de ESA atención (van al RIPS) y deja
//                    constancia del consentimiento informado.
//   oc_settings      + duración por defecto de la cita, texto del
//                    consentimiento informado y recordatorio automático.
//
// Sin calificar con esquema: migrateAllTenantSchemas corre esto con el
// search_path de cada tenant. to_regclass porque también corre en `public`.

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('oc_settings') IS NOT NULL AND to_regclass('customers') IS NOT NULL THEN
          ALTER TABLE oc_settings ADD COLUMN IF NOT EXISTS appointment_minutes INTEGER NOT NULL DEFAULT 20;
          ALTER TABLE oc_settings ADD COLUMN IF NOT EXISTS informed_consent_text TEXT;
          ALTER TABLE oc_settings ADD COLUMN IF NOT EXISTS auto_reminders BOOLEAN NOT NULL DEFAULT false;

          CREATE TABLE IF NOT EXISTS oc_patients (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            customer_id UUID REFERENCES customers(id) ON DELETE SET NULL ON UPDATE CASCADE,
            document_type VARCHAR(2) NOT NULL,
            document_number VARCHAR(20) NOT NULL,
            first_name VARCHAR(60) NOT NULL,
            second_name VARCHAR(60),
            first_last_name VARCHAR(60) NOT NULL,
            second_last_name VARCHAR(60),
            birth_date DATE NOT NULL,
            sex CHAR(1) NOT NULL CHECK (sex IN ('H', 'M', 'I')),
            user_type VARCHAR(2) NOT NULL DEFAULT '12',
            residence_country VARCHAR(2) NOT NULL DEFAULT 'CO',
            residence_city_code VARCHAR(5),
            residence_zone VARCHAR(2) CHECK (residence_zone IS NULL OR residence_zone IN ('01', '02')),
            origin_country VARCHAR(2) NOT NULL DEFAULT 'CO',
            disability BOOLEAN NOT NULL DEFAULT false,
            phone VARCHAR(30),
            mobile VARCHAR(30),
            email VARCHAR(150),
            address VARCHAR(250),
            occupation VARCHAR(100),
            insurer_name VARCHAR(150),
            guardian_name VARCHAR(150),
            guardian_document VARCHAR(30),
            guardian_relationship VARCHAR(50),
            guardian_phone VARCHAR(30),
            notes TEXT,
            is_active BOOLEAN NOT NULL DEFAULT true,
            created_by UUID REFERENCES "public"."users"(id) ON DELETE SET NULL,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS uq_oc_patients_document ON oc_patients (tenant_id, document_type, document_number);
          CREATE INDEX IF NOT EXISTS idx_oc_patients_customer ON oc_patients (customer_id);
          CREATE INDEX IF NOT EXISTS idx_oc_patients_names ON oc_patients (tenant_id, LOWER(first_last_name), LOWER(first_name));

          CREATE TABLE IF NOT EXISTS oc_appointments (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE ON UPDATE CASCADE,
            patient_id UUID NOT NULL REFERENCES oc_patients(id) ON DELETE RESTRICT ON UPDATE CASCADE,
            professional_id UUID NOT NULL REFERENCES "public"."users"(id) ON DELETE RESTRICT,
            scheduled_at TIMESTAMP WITH TIME ZONE NOT NULL,
            duration_minutes INTEGER NOT NULL CHECK (duration_minutes BETWEEN 5 AND 480),
            appointment_type VARCHAR(30) NOT NULL DEFAULT 'consulta_optometria',
            reason TEXT,
            status VARCHAR(15) NOT NULL DEFAULT 'programada'
              CHECK (status IN ('programada', 'confirmada', 'en_sala', 'atendida', 'no_asistio', 'cancelada')),
            payer_type VARCHAR(30) NOT NULL DEFAULT 'particular',
            payer_name VARCHAR(150),
            user_type VARCHAR(2),
            confirmed_at TIMESTAMP WITH TIME ZONE,
            confirmed_by UUID REFERENCES "public"."users"(id) ON DELETE SET NULL,
            admitted_at TIMESTAMP WITH TIME ZONE,
            admitted_by UUID REFERENCES "public"."users"(id) ON DELETE SET NULL,
            informed_consent_at TIMESTAMP WITH TIME ZONE,
            informed_consent_by UUID REFERENCES "public"."users"(id) ON DELETE SET NULL,
            informed_consent_method VARCHAR(20),
            informed_consent_hash VARCHAR(64),
            attended_at TIMESTAMP WITH TIME ZONE,
            cancelled_at TIMESTAMP WITH TIME ZONE,
            cancelled_reason VARCHAR(250),
            previous_scheduled_at TIMESTAMP WITH TIME ZONE,
            rescheduled_count INTEGER NOT NULL DEFAULT 0,
            reminder_sent_at TIMESTAMP WITH TIME ZONE,
            reminder_error VARCHAR(250),
            notes TEXT,
            created_by UUID REFERENCES "public"."users"(id) ON DELETE SET NULL,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE INDEX IF NOT EXISTS idx_oc_appointments_branch_day ON oc_appointments (tenant_id, branch_id, scheduled_at);
          CREATE INDEX IF NOT EXISTS idx_oc_appointments_professional ON oc_appointments (professional_id, scheduled_at);
          CREATE INDEX IF NOT EXISTS idx_oc_appointments_patient ON oc_appointments (patient_id, scheduled_at DESC);
        END IF;
      END $$;
    `);
  },

  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DROP TABLE IF EXISTS oc_appointments;
      DROP TABLE IF EXISTS oc_patients;
      DO $$ BEGIN
        IF to_regclass('oc_settings') IS NOT NULL THEN
          ALTER TABLE oc_settings DROP COLUMN IF EXISTS appointment_minutes;
          ALTER TABLE oc_settings DROP COLUMN IF EXISTS informed_consent_text;
          ALTER TABLE oc_settings DROP COLUMN IF EXISTS auto_reminders;
        END IF;
      END $$;
    `);
  },
};
