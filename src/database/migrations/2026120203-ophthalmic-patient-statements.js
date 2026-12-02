'use strict';

// Consultorio oftálmico — antecedentes manifestados por el paciente (RDA
// paciente, operación $enviar-rda-paciente de la Res. 1888 de 2025).
//
//   oc_patient_statements  versiones de los antecedentes que declara el
//                          paciente: problemas de salud, alergias, medicamentos
//                          y antecedentes familiares. Hacen parte de la historia
//                          clínica: solo inserción (trigger oc_forbid_change,
//                          el mismo de los registros firmados). Cada versión
//                          guarda la atención en que se tomó y su hash.
//   oc_rda_documents.statement_id  versión de antecedentes que reporta un
//                          RDA paciente (para no reenviar la misma).
//
// Sin calificar con esquema (migrateAllTenantSchemas); to_regclass porque
// también corre en `public`.

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('oc_patients') IS NOT NULL AND to_regclass('oc_rda_documents') IS NOT NULL THEN
          CREATE TABLE IF NOT EXISTS oc_patient_statements (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            patient_id UUID NOT NULL REFERENCES oc_patients(id) ON DELETE RESTRICT,
            encounter_id UUID REFERENCES oc_encounters(id) ON DELETE RESTRICT,
            version INTEGER NOT NULL,
            data JSONB NOT NULL,
            content_hash VARCHAR(64) NOT NULL,
            created_by UUID,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS uq_oc_patient_statements_version ON oc_patient_statements (patient_id, version);
          IF to_regproc('oc_forbid_change') IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM pg_trigger WHERE tgname = 'trg_oc_patient_statements_immutable' AND tgrelid = to_regclass('oc_patient_statements')
          ) THEN
            CREATE TRIGGER trg_oc_patient_statements_immutable BEFORE UPDATE OR DELETE ON oc_patient_statements
              FOR EACH ROW EXECUTE FUNCTION oc_forbid_change();
          END IF;

          ALTER TABLE oc_rda_documents ADD COLUMN IF NOT EXISTS statement_id UUID REFERENCES oc_patient_statements(id) ON DELETE RESTRICT;
        END IF;
      END $$;
    `);
  },

  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      ALTER TABLE IF EXISTS oc_rda_documents DROP COLUMN IF EXISTS statement_id;
      DROP TABLE IF EXISTS oc_patient_statements;
    `);
  },
};
