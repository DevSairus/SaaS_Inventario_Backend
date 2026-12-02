'use strict';

// Consultorio oftálmico — RDA (Resumen Digital de Atención, Res. 1888 de 2025)
// e interoperabilidad de la historia clínica con el Ministerio (IHCE).
//
//   oc_rda_config     conexión al mecanismo IHCE por sede (establecimiento):
//                     URL base, token OAuth2 (Microsoft Entra), client id y
//                     secreto, scope y llave de suscripción (cifrados),
//                     código de la sede en el REPS, modalidad y entorno de
//                     atención, envío automático y ambiente (simulación,
//                     pruebas, producción).
//   oc_rda_documents  un RDA por atención firmada: Bundle FHIR generado,
//                     validación local, envío, respuesta del Ministerio.
//   oc_patients       pertenencia étnica y tipo de discapacidad (el RDA los
//                     exige con los códigos del Ministerio).
//   oc_professionals  código de cualificación RETHUS (P10 optometría, Q06
//                     oftalmología…).
//   oc_payer_contracts código de la EAPB (EPS000…) para la sección de pagadores.
//
// Sin calificar con esquema (migrateAllTenantSchemas); to_regclass porque
// también corre en `public`.

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('oc_encounters') IS NOT NULL AND to_regclass('branches') IS NOT NULL THEN
          CREATE TABLE IF NOT EXISTS oc_rda_config (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            branch_id UUID NOT NULL REFERENCES branches(id) ON UPDATE CASCADE,
            enabled BOOLEAN NOT NULL DEFAULT FALSE,
            environment VARCHAR(12) NOT NULL DEFAULT 'simulacion',
            base_url VARCHAR(255),
            token_url VARCHAR(255),
            client_id VARCHAR(120),
            client_secret_enc TEXT,
            scope VARCHAR(255),
            subscription_key_enc TEXT,
            location_code VARCHAR(4),
            care_modality VARCHAR(2) NOT NULL DEFAULT '01',
            care_environment VARCHAR(2) NOT NULL DEFAULT '05',
            auto_send BOOLEAN NOT NULL DEFAULT TRUE,
            last_test_at TIMESTAMP WITH TIME ZONE,
            last_test_ok BOOLEAN,
            last_test_message VARCHAR(500),
            updated_by UUID,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            CONSTRAINT oc_rda_config_branch_uq UNIQUE (tenant_id, branch_id),
            CONSTRAINT oc_rda_config_env_chk CHECK (environment IN ('simulacion', 'pruebas', 'produccion'))
          );

          CREATE TABLE IF NOT EXISTS oc_rda_documents (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            branch_id UUID NOT NULL,
            encounter_id UUID NOT NULL REFERENCES oc_encounters(id) ON UPDATE CASCADE,
            patient_id UUID NOT NULL,
            kind VARCHAR(12) NOT NULL DEFAULT 'consulta',
            record_version INTEGER NOT NULL DEFAULT 1,
            status VARCHAR(12) NOT NULL DEFAULT 'generado',
            bundle JSONB NOT NULL,
            issues JSONB NOT NULL DEFAULT '[]'::jsonb,
            environment VARCHAR(12),
            simulated BOOLEAN NOT NULL DEFAULT FALSE,
            http_status INTEGER,
            response JSONB,
            rda_identifier VARCHAR(150),
            last_error VARCHAR(1000),
            attempts INTEGER NOT NULL DEFAULT 0,
            sent_at TIMESTAMP WITH TIME ZONE,
            accepted_at TIMESTAMP WITH TIME ZONE,
            created_by UUID,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            CONSTRAINT oc_rda_documents_status_chk CHECK (status IN ('generado', 'con_errores', 'enviado', 'aceptado', 'rechazado', 'duplicado', 'error', 'reemplazado'))
          );
          CREATE INDEX IF NOT EXISTS oc_rda_documents_encounter_idx ON oc_rda_documents (tenant_id, encounter_id);
          CREATE INDEX IF NOT EXISTS oc_rda_documents_status_idx ON oc_rda_documents (tenant_id, status, created_at);

          ALTER TABLE oc_patients ADD COLUMN IF NOT EXISTS ethnicity VARCHAR(2) NOT NULL DEFAULT '99';
          ALTER TABLE oc_patients ADD COLUMN IF NOT EXISTS disability_type VARCHAR(2);
          -- Sin discapacidad marcada = 08; con discapacidad queda por precisar (NULL).
          UPDATE oc_patients SET disability_type = '08' WHERE disability_type IS NULL AND disability = FALSE;

          ALTER TABLE oc_professionals ADD COLUMN IF NOT EXISTS rethus_code VARCHAR(10);
        END IF;
        IF to_regclass('oc_payer_contracts') IS NOT NULL THEN
          ALTER TABLE oc_payer_contracts ADD COLUMN IF NOT EXISTS eapb_code VARCHAR(10);
        END IF;
      END $$;
    `);
  },

  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DROP TABLE IF EXISTS oc_rda_documents;
      DROP TABLE IF EXISTS oc_rda_config;
      ALTER TABLE IF EXISTS oc_patients DROP COLUMN IF EXISTS ethnicity, DROP COLUMN IF EXISTS disability_type;
      ALTER TABLE IF EXISTS oc_professionals DROP COLUMN IF EXISTS rethus_code;
      ALTER TABLE IF EXISTS oc_payer_contracts DROP COLUMN IF EXISTS eapb_code;
    `);
  },
};
